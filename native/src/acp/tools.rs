//! MCP name resolution and binary-text filtering. Search each payload once per
//! replacement pass, including malformed or almost-matching data URIs.
use super::js_trim;
use memchr::memchr2;
use napi::{Error, Result, bindgen_prelude::Utf16String};
use napi_derive::napi;
use std::{borrow::Cow, collections::HashSet};

const AWAIT: &str = "dsh_await_result";
const CALL: &str = "dsh_call_tool";

#[napi]
pub struct AcpTools {
    names: HashSet<String>,
}

#[napi]
impl AcpTools {
    #[napi(constructor)]
    pub fn new(names: Vec<Utf16String>) -> Result<Self> {
        let names = names
            .into_iter()
            .map(|name| {
                String::from_utf16(&name)
                    .map_err(|_| Error::from_reason("Malformed UTF-16 tool name"))
            })
            .collect::<Result<_>>()?;
        Ok(Self { names })
    }

    /// A lossy UTF-8 conversion could map an invalid surrogate to a different
    /// registered tool containing U+FFFD. Keep unmatched code units intact.
    #[napi]
    pub fn resolve(&self, raw: Utf16String) -> Utf16String {
        let Ok(name) = String::from_utf16(&raw) else {
            return raw;
        };
        self.resolve_name(name).into()
    }
}

impl AcpTools {
    /// An abbreviated tool name can only be dispatched if it has one match.
    /// Preserve the old spelling on ambiguity so DSH can surface the error.
    fn resolve_name(&self, raw: String) -> String {
        if raw.is_empty() || self.names.contains(&raw) {
            return raw;
        }
        let direct = if matches!(raw.as_str(), AWAIT | CALL) {
            &raw
        } else if let Some(rest) = raw.strip_prefix("mcp_dsh_") {
            if rest == "await_result" { AWAIT } else { rest }
        } else if let Some(rest) = raw.strip_prefix("mcp_") {
            rest.split_once('_').map_or(raw.as_str(), |(_, name)| name)
        } else {
            raw.strip_prefix("dsh_")
                .filter(|name| self.names.is_empty() || self.names.contains(*name))
                .unwrap_or(&raw)
        };
        if self.names.is_empty() || self.names.contains(direct) {
            return direct.to_owned();
        }
        // Both "_name" and "__name" end in "_name".
        let suffix = format!("_{raw}");
        let mut matches = self.names.iter().filter(|name| name.ends_with(&suffix));
        if let Some(only) = matches.next()
            && matches.next().is_none()
        {
            return only.clone();
        }
        direct.to_owned()
    }
}

fn notice(len: usize, dir: &str) -> String {
    format!(
        "[binary payload withheld: {len} characters of base64 image data were removed, because a reply cannot display them]\n\
        To show an image, write it to a file and reference that absolute path:\n  await page.screenshot({{ path: '{dir}/page.png' }})\n\
        then put ![what the image shows]({dir}/page.png) in the reply."
    )
}

#[inline]
fn base64(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/')
}

fn uri_header(bytes: &[u8]) -> Option<usize> {
    const START: &[u8] = b"data:image/";
    const END: &[u8] = b";base64,";
    if !bytes.get(..START.len())?.eq_ignore_ascii_case(START) {
        return None;
    }
    let mut at = START.len();
    while at < bytes.len()
        && (bytes[at].is_ascii_alphanumeric() || matches!(bytes[at], b'.' | b'+' | b'-'))
    {
        at += 1;
    }
    let end = at + END.len();
    (at > START.len() && bytes.get(at..end)?.eq_ignore_ascii_case(END)).then_some(end)
}

fn replace_uris<'a>(text: &'a str, dir: &str) -> (Cow<'a, str>, bool) {
    let bytes = text.as_bytes();
    let mut cursor = 0;
    let mut start = 0;
    let mut found = false;
    let mut out = String::new();
    while let Some(next) = memchr2(b'd', b'D', &bytes[cursor..]) {
        cursor += next;
        let Some(prefix) = uri_header(&bytes[cursor..]) else {
            cursor += 1;
            continue;
        };
        found = true;
        let payload = cursor + prefix;
        let mut end = payload;
        while end < bytes.len() && (base64(bytes[end]) || bytes[end] == b'=') {
            end += 1;
        }
        if end - payload < 200 {
            // A second header can start within the short run.
            cursor = payload;
            continue;
        }
        out.push_str(&text[start..cursor]);
        out.push_str(&notice(end - cursor, dir));
        cursor = end;
        start = end;
    }
    if start == 0 {
        return (Cow::Borrowed(text), found);
    }
    out.push_str(&text[start..]);
    (Cow::Owned(out), found)
}

fn replace_runs(text: &str, dir: &str) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut out = String::new();
    let (mut cursor, mut start, mut first) = (0, 0, 0);
    while bytes.len() - cursor >= 2000 {
        let from = cursor;
        while cursor < bytes.len() && base64(bytes[cursor]) {
            cursor += 1;
        }
        if cursor - from >= 2000 {
            for _ in 0..2 {
                if bytes.get(cursor) == Some(&b'=') {
                    cursor += 1;
                }
            }
            let size = cursor - from;
            if first == 0 {
                first = size;
            }
            out.push_str(&text[start..from]);
            out.push_str(&notice(size, dir));
            start = cursor;
        } else if cursor < bytes.len() {
            cursor += 1;
        }
    }
    if start == 0 {
        return None;
    }
    out.push_str(&text[start..]);
    Some((out, first))
}

fn little_prose(text: &str) -> bool {
    const START: &str = "[binary payload withheld:";
    const END: &str = "in the reply.";
    let mut rest = text;
    let mut prose = String::new();
    while let Some((before, suffix)) = rest.split_once(START) {
        let Some((_, after)) = suffix.split_once(END) else {
            break;
        };
        prose.push_str(before);
        rest = after;
    }
    prose.push_str(rest);
    js_trim(&prose).encode_utf16().take(24).count() < 24
}

/// A missing result means the caller can keep its original JS string.
pub(super) fn sanitize(text: &str, dir: &str) -> Option<String> {
    if text.len() < 2000 || (text.len() < 6000 && text.encode_utf16().take(2000).count() < 2000) {
        return None;
    }
    let (uri_text, uri) = replace_uris(text, dir);
    let (filtered, first) = match replace_runs(&uri_text, dir) {
        Some((value, size)) => (Cow::Owned(value), size),
        None if !uri => return None,
        None => (uri_text, 0),
    };
    if little_prose(&filtered) {
        let size = if uri {
            text.encode_utf16().count()
        } else {
            first
        };
        return Some(notice(size, dir));
    }
    match filtered {
        Cow::Owned(result) => Some(result),
        Cow::Borrowed(_) => None,
    }
}

#[napi]
pub fn acp_sanitize_tool_text(text: String, dir: String) -> Option<String> {
    sanitize(&text, &dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_resolution_prefers_literal_then_unique_suffix() {
        let registry = AcpTools::new(
            [
                "mcp__one__run",
                "mcp__two__run",
                "mcp__web__search",
                "echo",
                "dsh_echo",
            ]
            .into_iter()
            .map(|s| Utf16String::from(s.to_owned()))
            .collect(),
        )
        .unwrap();
        for (query, expected) in [
            ("run", "run"),
            ("search", "mcp__web__search"),
            ("dsh_echo", "dsh_echo"),
            ("mcp_dsh_echo", "echo"),
            ("mcp_other_echo", "echo"),
            ("mcp_dsh_await_result", AWAIT),
            ("mcp__web__search", "mcp__web__search"),
        ] {
            assert_eq!(
                registry.resolve(query.to_owned().into()).to_string(),
                expected
            );
        }
    }

    #[test]
    fn do_not_map_unpaired_surrogates_to_other_tools() {
        let registry = AcpTools::new(vec![String::from("tool_\u{fffd}").into()]).unwrap();
        let malformed = vec![116u16, 111, 111, 108, 95, 0xd800];
        assert_eq!(&*registry.resolve(malformed.clone().into()), malformed);
        assert!(AcpTools::new(vec![malformed.into()]).is_err());
    }

    #[test]
    fn payload_cutoffs_match_acp() {
        assert!(acp_sanitize_tool_text("a".repeat(1999), "/tmp".into()).is_none());
        assert_eq!(
            acp_sanitize_tool_text("a".repeat(2000), "/tmp".into()),
            Some(notice(2000, "/tmp"))
        );
        assert_eq!(
            sanitize(&format!("{}==", "a".repeat(2000)), "/tmp"),
            Some(notice(2002, "/tmp"))
        );
        let input = format!(
            "{} DATA:IMAGE/Png;BASE64,{} 中文",
            "字".repeat(2000),
            "x".repeat(200)
        );
        let stripped = sanitize(&input, "/tmp").unwrap();
        assert!(stripped.contains("222 characters") && stripped.ends_with(" 中文"));
        assert!(sanitize(&" ".repeat(8000), "/tmp").is_none());
    }
}
