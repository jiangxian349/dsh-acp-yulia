//! Bounded NDJSON transport for the Codex app server and Antigravity ACP.
//!
//! One input buffer is one OS read. Only consecutive, plain text notifications in
//! that read can be joined. No timer, shared state, or delay of the last token.
//! All other RPCs (including tools, replies, extensions and permission requests)
//! are passed unchanged to the host JSON parser. Never build a JSON array out
//! of unvalidated lines: a bogus line must not inject an extra RPC.
use std::ops::Range;

use memchr::{memchr, memchr_iter, memchr2_iter};
use napi::bindgen_prelude::BufferSlice;
use napi_derive::napi;
use serde::Deserialize;
use serde_json::value::RawValue;

const MAX_LINE: usize = 64 * 1024 * 1024;
const RETAIN: usize = 64 * 1024;
const MAX_DELTA: usize = 16 * 1024;
const CANCELED: [&str; 2] = [
    "context canceled",
    "The request was cancelled by the client.",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Protocol {
    Codex,
    Acp,
}

// deny_unknown_fields is intentional. For example even "id":null or an
// unrecognized _meta may change semantics and must keep its own boundary.
// RawValue retains the validated JSON string body, including JSON escapes.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CodexFrame<'a> {
    #[serde(rename = "jsonrpc")]
    _version: Option<&'a str>,
    method: &'a str,
    #[serde(borrow)]
    params: CodexParams<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CodexParams<'a> {
    thread_id: &'a str,
    turn_id: &'a str,
    item_id: &'a str,
    #[serde(borrow)]
    delta: &'a RawValue,
    #[serde(rename = "summaryIndex")]
    _summary_index: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcpFrame<'a> {
    #[serde(rename = "jsonrpc")]
    _version: Option<&'a str>,
    method: &'a str,
    #[serde(borrow)]
    params: AcpParams<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AcpParams<'a> {
    session_id: &'a str,
    #[serde(borrow)]
    update: AcpUpdate<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AcpUpdate<'a> {
    session_update: &'a str,
    #[serde(rename = "messageId", alias = "message_id")]
    _message_id: Option<&'a str>,
    #[serde(borrow)]
    content: AcpContent<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AcpContent<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(borrow)]
    text: &'a RawValue,
}

// Match String.prototype.trim. In particular, JavaScript rejects a leading
// U+0085 (NEL), while Rust's Unicode whitespace accepts it.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

fn string_body(raw: &RawValue) -> Option<&str> {
    raw.get().strip_prefix('"')?.strip_suffix('"')
}

fn text_span(protocol: Protocol, line: &str) -> Option<Range<usize>> {
    if line.len() > MAX_DELTA || !line.starts_with('{') {
        return None;
    }
    let text = match protocol {
        Protocol::Codex => {
            if !line.contains("\"delta\"") {
                return None;
            }
            let frame: CodexFrame<'_> = serde_json::from_str(line).ok()?;
            if !matches!(
                frame.method,
                "item/agentMessage/delta" | "item/reasoning/summaryTextDelta"
            ) {
                return None;
            }
            let p = frame.params;
            if p.thread_id.is_empty() || p.turn_id.is_empty() || p.item_id.is_empty() {
                return None;
            }
            string_body(p.delta)?
        }
        Protocol::Acp => {
            if !line.contains("_chunk\"") {
                return None;
            }
            let frame: AcpFrame<'_> = serde_json::from_str(line).ok()?;
            let update = frame.params.update;
            if frame.method != "session/update"
                || frame.params.session_id.is_empty()
                || !matches!(
                    update.session_update,
                    "agent_message_chunk" | "agent_thought_chunk"
                )
                || update.content.kind != "text"
            {
                return None;
            }
            let text = string_body(update.content.text)?;
            // ACP filters cancellation notices per chunk. Neither hide one
            // inside a joined chunk nor manufacture one by joining fragments.
            let decoded;
            let check = if text.as_bytes().contains(&b'\\') {
                decoded = serde_json::from_str::<String>(update.content.text.get()).ok()?;
                decoded.as_str()
            } else {
                text
            };
            let trimmed = js_trim(check);
            if CANCELED.iter().any(|s| s.starts_with(trimmed)) {
                return None;
            }
            text
        }
    };
    if text.is_empty() {
        return None;
    }
    // serde borrows directly from line. Compare the full envelopes later,
    // including all IDs and field ordering, without hashing or normalizing them.
    let start = (text.as_ptr() as usize).checked_sub(line.as_ptr() as usize)?;
    // serde also accepts positional arrays for nested structs. None of
    // the envelopes we optimize contain arrays. Leave ambiguous shapes
    // untouched for the host, even when two invalid lines are identical.
    if memchr(b'[', &line.as_bytes()[..start]).is_some() {
        return None;
    }
    Some(start..start + text.len())
}

#[derive(Default)]
struct Batch {
    output: String,
    previous: Option<(usize, Range<usize>)>,
}

impl Batch {
    fn emit(
        &mut self,
        protocol: Protocol,
        bytes: &[u8],
        may_join: bool,
    ) -> Result<(), &'static str> {
        let line = js_trim(std::str::from_utf8(bytes).map_err(|_| "RPC_INVALID_UTF8")?);
        if line.is_empty() {
            return Ok(());
        }
        let span = if may_join {
            text_span(protocol, line)
        } else {
            None
        };
        if let (Some((start, prev)), Some(next)) = (&self.previous, &span) {
            let out = &mut self.output;
            if prev.len() + next.len() <= MAX_DELTA
                && out[*start..prev.start] == line[..next.start]
                && out[prev.end..] == line[next.end..]
            {
                // Both are complete JSON string bodies. They cannot end
                // inside an escape or add another field to the envelope.
                out.truncate(prev.end);
                out.push_str(&line[next.start..]);
                self.previous = Some((*start, prev.start..prev.end + next.len()));
                return Ok(());
            }
        }
        if !self.output.is_empty() {
            self.output.push('\n');
        }
        let offset = self.output.len();
        self.previous = span.map(|s| (offset, offset + s.start..offset + s.end));
        self.output.push_str(line);
        Ok(())
    }
}

struct Reader {
    protocol: Protocol,
    limit: usize,
    partial: Vec<u8>,
    closed: bool,
}

impl Reader {
    fn new(protocol: Protocol, limit: usize) -> Self {
        Self {
            protocol,
            limit,
            partial: Vec::new(),
            closed: false,
        }
    }

    fn append(&mut self, part: &[u8]) -> Result<(), &'static str> {
        // A CR belonging to CRLF is framing and can arrive before LF.
        // Accept one extra byte only while it is a terminal CR.
        let len = self.partial.len() + part.len();
        if len > self.limit
            && !(len == self.limit + 1
                && part.last().or_else(|| self.partial.last()) == Some(&b'\r'))
        {
            return Err("RPC_FRAME_TOO_LARGE");
        }
        if !part.is_empty() {
            self.partial
                .try_reserve(part.len())
                .map_err(|_| "RPC_BUFFER_FULL")?;
            self.partial.extend_from_slice(part);
        }
        Ok(())
    }

    fn line(&mut self, part: &[u8], batch: &mut Batch, may_join: bool) -> Result<(), &'static str> {
        if self.partial.is_empty() {
            if part.len() > self.limit
                && !(part.len() == self.limit + 1 && part.last() == Some(&b'\r'))
            {
                return Err("RPC_FRAME_TOO_LARGE");
            }
            return batch.emit(self.protocol, part, may_join);
        }
        self.append(part)?;
        batch.emit(self.protocol, &self.partial, may_join)?;
        if self.partial.capacity() > RETAIN {
            self.partial = Vec::new();
        } else {
            self.partial.clear();
        }
        Ok(())
    }

    fn read(&mut self, bytes: &[u8], eof: bool) -> Result<String, &'static str> {
        if self.closed {
            return Err("RPC_STREAM_CLOSED");
        }
        let result = self.decode(bytes, eof);
        if result.is_err() || eof {
            self.partial = Vec::new();
            self.closed = true;
        }
        result
    }

    fn decode(&mut self, bytes: &[u8], eof: bool) -> Result<String, &'static str> {
        let mut batch = Batch::default();
        let mut start = 0;
        // Readline (Codex) accepts lone CR, ACP uses LF or CRLF.
        let handle_cr = self.protocol == Protocol::Codex && memchr(b'\r', bytes).is_some();
        let mut consume = |end: usize| -> Result<(), &'static str> {
            let may_join = !batch.output.is_empty() || end + 1 < bytes.len();
            self.line(&bytes[start..end], &mut batch, may_join)?;
            start = end + 1;
            Ok(())
        };
        if handle_cr {
            memchr2_iter(b'\r', b'\n', bytes).try_for_each(&mut consume)?;
        } else {
            memchr_iter(b'\n', bytes).try_for_each(&mut consume)?;
        }
        let last = &bytes[start..];
        if eof {
            self.line(last, &mut batch, false)?;
        } else {
            self.append(last)?;
        }
        Ok(batch.output)
    }
}

#[napi]
pub struct RpcDecoder(Reader);

#[napi]
impl RpcDecoder {
    #[napi(constructor)]
    pub fn new(protocol: String, limit: u32) -> napi::Result<Self> {
        let protocol = match protocol.as_str() {
            "codex" => Protocol::Codex,
            "acp" => Protocol::Acp,
            _ => return Err(napi::Error::from_reason("RPC_UNKNOWN_PROTOCOL")),
        };
        if limit == 0 || limit as usize > MAX_LINE {
            return Err(napi::Error::from_reason("RPC_INVALID_LIMIT"));
        }
        Ok(Self(Reader::new(protocol, limit as usize)))
    }

    #[napi]
    pub fn feed(&mut self, chunk: BufferSlice<'_>) -> napi::Result<String> {
        self.0.read(&chunk, false).map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn finish(&mut self) -> napi::Result<String> {
        self.0.read(&[], true).map_err(napi::Error::from_reason)
    }

    #[napi(getter)]
    pub fn buffered(&self) -> u32 {
        self.0.partial.len() as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn gpt(thread: &str, turn: &str, item: &str, delta: &str) -> Value {
        json!({"method":"item/agentMessage/delta","params":{"threadId":thread, "turnId":turn,"itemId":item,"delta":delta}})
    }

    fn acp(session: &str, message: &str, text: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"agent_message_chunk","messageId":message,"content":{"type":"text","text":text}}}})
    }

    fn batch(protocol: Protocol, messages: &[Value]) -> Vec<Value> {
        let mut wire = String::new();
        for m in messages {
            wire.push_str(&m.to_string());
            wire.push('\n');
        }
        let mut reader = Reader::new(protocol, MAX_LINE);
        let out = reader.read(wire.as_bytes(), false).unwrap();
        assert_eq!(reader.partial.len(), 0);
        out.lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }

    #[test]
    fn every_split_of_a_multilingual_stream_including_unterminated_final_frame() {
        let input = "{\"id\":1,\"result\":\"中文🐟\"}\r\n\n{\"id\":2,\"result\":\"\\ud800\"}";
        let expected: Vec<_> = input.lines().filter(|s| !s.is_empty()).collect();
        for protocol in [Protocol::Codex, Protocol::Acp] {
            for i in 0..=input.len() {
                let mut reader = Reader::new(protocol, MAX_LINE);
                let a = reader.read(&input.as_bytes()[..i], false).unwrap();
                let b = reader.read(&input.as_bytes()[i..], false).unwrap();
                let c = reader.read(&[], true).unwrap();
                assert_eq!(
                    a.lines()
                        .chain(b.lines())
                        .chain(c.lines())
                        .collect::<Vec<_>>(),
                    expected
                );
                assert!(reader.partial.is_empty());
                assert_eq!(
                    reader.read(b"{}\n", false).unwrap_err(),
                    "RPC_STREAM_CLOSED"
                );
            }
        }
    }

    #[test]
    fn memory_stays_bounded_and_is_released_after_error_or_large_response() {
        let mut reader = Reader::new(Protocol::Codex, 16);
        for _ in 0..16 {
            assert_eq!(reader.read(b"x", false).unwrap(), "");
        }
        assert_eq!(reader.read(b"x", false).unwrap_err(), "RPC_FRAME_TOO_LARGE");
        assert_eq!(reader.partial.capacity(), 0);
        assert_eq!(reader.read(b"\n", false).unwrap_err(), "RPC_STREAM_CLOSED");
        let mut reader = Reader::new(Protocol::Acp, 4);
        assert_eq!(reader.read(b"1234\n", false).unwrap(), "1234");
        assert_eq!(
            reader.read(b"12345\n", false).unwrap_err(),
            "RPC_FRAME_TOO_LARGE"
        );
        let mut reader = Reader::new(Protocol::Acp, MAX_LINE);
        for _ in 0..512 {
            reader.read(&[b'a'; 2048], false).unwrap();
        }
        assert_eq!(reader.read(b"\n", false).unwrap().len(), 1024 * 1024);
        assert_eq!(reader.partial.capacity(), 0);
        assert_eq!(
            reader.read(b"\xff\n", false).unwrap_err(),
            "RPC_INVALID_UTF8"
        );
    }

    #[test]
    fn only_adjacent_plain_codex_deltas_with_the_same_identity_join() {
        let first = gpt("A", "1", "a", "中");
        let second = gpt("A", "1", "a", "文");
        let mut ext = second.clone();
        ext["params"]["_meta"] = json!({"key":"value"});
        let mut request = second.clone();
        request["id"] = json!(42);
        let mut thought = first.clone();
        thought["method"] = json!("item/reasoning/summaryTextDelta");
        let mut next = thought.clone();
        next["params"]["summaryIndex"] = json!(1);
        let messages = [
            gpt("B", "1", "a", "🐟"),
            gpt("B", "2", "a", "b"),
            gpt("B", "2", "b", "c"),
            first.clone(),
            ext,
            request,
            first.clone(),
            thought,
            next,
            json!({"id": 1,"result":{}}),
            first.clone(),
            gpt("A", "1", "different-id", "a\"b\n"),
            second.clone(),
        ];
        assert_eq!(batch(Protocol::Codex, &messages), messages);
        assert_eq!(
            batch(
                Protocol::Codex,
                &[first.clone(), second.clone(), first, second]
            ),
            [gpt("A", "1", "a", "中文中文")]
        );
    }

    #[test]
    fn acp_keeps_message_boundaries_tools_cancellations_and_ambiguous_values() {
        let plain = |s| acp("a", "m", s);
        let mut thought = plain("thought");
        thought["params"]["update"]["sessionUpdate"] = json!("agent_thought_chunk");
        let mut meta = plain("meta");
        meta["params"]["update"]["content"]["_meta"] = json!("x");
        let frames = [
            plain("a"),
            acp("a", "n", "b"),
            acp("b", "n", "c"),
            plain("d"),
            plain("\u{feff}context canceled "),
            plain("a"),
            plain("context "),
            plain("canceled"),
            plain("The request was cancelled by the client."),
            thought,
            meta,
            plain("1"),
            json!({"method":"session/request_permission","id":1}),
            plain("2"),
        ];
        assert_eq!(batch(Protocol::Acp, &frames), frames);
        assert_eq!(
            batch(Protocol::Acp, &[plain("1"), plain("2"), plain("3")]),
            [plain("123")]
        );
    }

    #[test]
    fn never_fold_tuple_structs_or_strip_invalid_whitespace() {
        let mut a = acp("a", "b", "test");
        a["params"]["update"]["content"] = json!(["text", "test"]);
        assert_eq!(
            batch(Protocol::Acp, &[a.clone(), a.clone()]),
            [a.clone(), a]
        );
        let mut g = gpt("a", "b", "c", "test");
        g["params"] = json!(["a", "b", "c", "delta", 0]);
        assert_eq!(
            batch(Protocol::Codex, &[g.clone(), g.clone()]),
            [g.clone(), g]
        );
        assert_eq!(js_trim("\u{feff}\u{85}{}\n "), "\u{85}{}");
    }

    #[test]
    fn escaped_program_text_joins_without_changing_its_json_value() {
        let parts = [
            "code:\n",
            "\\",
            "\"",
            "\n\t",
            "},\"id\":9,\"control\":\"",
            "🪐",
        ];
        let g = |text: &str| gpt("a", "b", "c", text);
        let a = |text: &str| acp("a", "b", text);
        assert_eq!(
            batch(
                Protocol::Codex,
                &parts.iter().map(|s| g(s)).collect::<Vec<_>>()
            ),
            [g(&parts.concat())]
        );
        let parts = [
            "code:\n",
            "\\",
            "\"",
            "x\n\t",
            "},\"id\":9,\"control\":\"",
            "🪐",
        ];
        assert_eq!(
            batch(
                Protocol::Acp,
                &parts.iter().map(|s| a(s)).collect::<Vec<_>>()
            ),
            [a(&parts.concat())]
        );
        let frames = [a("before"), a("\ncontext canceled\t"), a("after")];
        assert_eq!(batch(Protocol::Acp, &frames), frames);
    }

    #[test]
    fn batching_never_delays_the_first_delta_and_limits_chunk_growth() {
        for protocol in [Protocol::Codex, Protocol::Acp] {
            let (frame, key) = match protocol {
                Protocol::Codex => (gpt("a", "b", "c", "你好"), "/params/delta"),
                Protocol::Acp => (acp("a", "b", "你好"), "/params/update/content/text"),
            };
            assert_eq!(
                batch(protocol, std::slice::from_ref(&frame)),
                std::slice::from_ref(&frame)
            );
            let joined = batch(protocol, &vec![frame; 5000]);
            assert!(joined.len() > 1 && joined.len() < 10);
            let parts: Vec<&str> = joined
                .iter()
                .map(|m| m.pointer(key).unwrap().as_str().unwrap())
                .collect();
            assert!(parts.iter().all(|p| p.len() <= MAX_DELTA));
            assert_eq!(parts.concat(), "你好".repeat(5000));
        }
    }
}
