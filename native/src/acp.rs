//! One immutable view of each ACP step. Only the digest-only snapshot can
//! outlive dispatch. JS owns attachments, tool argument objects and callbacks.
mod budget;
mod replay;
mod tools;
mod usage;

use napi::{Error, Result, bindgen_prelude::Uint32Array};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::Arc};

fn js_whitespace(c: char) -> bool {
    // ECMAScript includes the byte order mark and excludes NEXT LINE.
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

/// The on-disk format is the first 16 lowercase hex digits of SHA-256.
/// An empty string has always been represented by an empty digest.
fn digest(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let bytes = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(16);
    for byte in &bytes[..8] {
        const HEX: &[u8] = b"0123456789abcdef";
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 15) as usize] as char);
    }
    out
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    role: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    call: String,
    text_hash: Option<String>,
    #[serde(default)]
    n: u32,
    // Omitted by older DSH stores. Their original prefix remains resumable.
    #[serde(skip_serializing_if = "Option::is_none")]
    block_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checkpoint: Option<String>,
    // A pre-hash sessions.json used text.slice(0, 160) in UTF-16 units.
    // Never serialize a legacy plaintext field back into a new baseline.
    #[serde(skip_serializing)]
    text: Option<String>,
}

#[napi]
pub struct AcpHistory {
    // Keep each committed step immutable. Retrying a failed turn can restore
    // the earlier handle without copying entries or mutating its digest list.
    batches: Vec<Arc<Vec<Entry>>>,
    length: usize,
}

impl AcpHistory {
    fn rows(&self) -> impl Iterator<Item = &Entry> {
        self.batches.iter().flat_map(|batch| batch.iter())
    }

    fn has_new_checkpoint<'a>(&self, mut tail: impl Iterator<Item = &'a Message>) -> bool {
        let mut checkpoints = None;
        tail.any(|msg| {
            let Some(id) = msg.entry.checkpoint.as_deref().filter(|id| !id.is_empty()) else {
                return false;
            };
            let known = checkpoints.get_or_insert_with(|| {
                self.rows()
                    .filter(|row| row.role != "system")
                    .filter_map(|row| row.checkpoint.as_deref())
                    .collect::<HashSet<_>>()
            });
            !known.contains(id)
        })
    }
}

#[napi]
impl AcpHistory {
    #[napi(constructor)]
    pub fn new(json: String) -> Result<Self> {
        let rows: Vec<Entry> = serde_json::from_str(&json)
            .map_err(|_| Error::from_reason("Invalid ACP session baseline"))?;
        Ok(Self {
            length: rows.len(),
            batches: vec![Arc::new(rows)],
        })
    }

    /// The prefix already passed scalar verification, so no original bodies
    /// need to be transferred to locate a pending MCP result in a long turn.
    #[napi]
    pub fn result_indices(&self, tail: &AcpTurn, ids: Vec<String>) -> Option<Vec<u32>> {
        tool_results(
            self.rows()
                .chain(tail.messages.iter().map(|msg| &msg.entry)),
            ids,
        )
    }

    /// Only the debounced session-store flush needs the JS representation.
    #[napi]
    pub fn serialize(&self) -> Result<String> {
        serde_json::to_string(&self.rows().collect::<Vec<_>>())
            .map_err(|_| Error::from_reason("Cannot serialize ACP session baseline"))
    }
}

// Flat, non-JSON boundary shared with history.js. One (flags, block count,
// call count) triple per message, then only its nonempty string fields. No
// image data, attachment contents, tool arguments or nested JS objects cross.
const ROLE_MASK: u32 = 7;
const USER: u32 = 1;
const ASSISTANT: u32 = 2;
const TOOL: u32 = 3;
const SYSTEM: u32 = 4;
const ID: u32 = 1 << 3;
const CALL: u32 = 1 << 4;
const TEXT: u32 = 1 << 5;
const PARAGRAPHS: u32 = 1 << 6;
const CHECKPOINT: u32 = 1 << 7;
const CHECKPOINT_ID: u32 = 1 << 8;
const MEDIA: u32 = 1 << 9;
const FILE: u32 = 1 << 10;
const IMAGE: u32 = 1 << 11;
const BLOCK_HASH: u32 = 1 << 12;

#[derive(Debug)]
struct Message {
    entry: Entry,
    raw: String,
    paragraphs: Option<String>,
    calls: Vec<(String, String)>,
    flags: u32,
}

impl Message {
    fn body(&self) -> &str {
        self.paragraphs
            .as_deref()
            .unwrap_or_else(|| js_trim(&self.raw))
    }

    fn matches_text(&self, prev: &Entry) -> bool {
        if let Some(hash) = &prev.text_hash {
            self.entry.text_hash.as_ref() == Some(hash)
        } else if let Some(text) = &prev.text {
            self.raw.encode_utf16().take(160).eq(text.encode_utf16())
        } else {
            self.raw.is_empty()
        }
    }

    fn matches(&self, prev: &Entry, full: bool) -> bool {
        let now = &self.entry;
        now.role == prev.role
            && now.call == prev.call
            && (prev.block_hash.is_none() || now.block_hash == prev.block_hash)
            && (!full
                || (now.id == prev.id
                    && now.n == prev.n
                    && now.hash.as_deref().unwrap_or_default()
                        == prev.hash.as_deref().unwrap_or_default()))
            && now.checkpoint.as_deref().unwrap_or_default()
                == prev.checkpoint.as_deref().unwrap_or_default()
            && self.matches_text(prev)
    }
}

#[napi]
pub struct AcpTurn {
    messages: Vec<Message>,
}

#[napi(object)]
#[derive(Debug, PartialEq)]
pub struct AcpComparison {
    pub prefix: bool,
    pub compacted: bool,
}

/// An empty match means a new user turn. A partial or duplicate batch is
/// malformed, not a new prompt. Never acknowledge a matching result twice.
fn tool_results<'a>(rows: impl Iterator<Item = &'a Entry>, ids: Vec<String>) -> Option<Vec<u32>> {
    let wanted: HashSet<_> = ids.iter().map(String::as_str).collect();
    let mut seen = HashSet::with_capacity(wanted.len());
    let mut found = Vec::with_capacity(wanted.len());
    for (i, row) in rows.enumerate() {
        if row.role != "tool" || !wanted.contains(row.call.as_str()) {
            continue;
        }
        if !seen.insert(row.call.as_str()) {
            return None;
        }
        found.push(i as u32);
    }
    (found.is_empty() || seen.len() == wanted.len()).then_some(found)
}

fn malformed() -> Error {
    Error::from_reason("Invalid ACP turn fields")
}

impl AcpTurn {
    fn unpack(layout: &[u32], values: Vec<String>) -> Result<Self> {
        if !layout.len().is_multiple_of(3) {
            return Err(malformed());
        }
        let mut messages = Vec::with_capacity(layout.len() / 3);
        let mut fields = values.into_iter();
        for &[flags, n, count] in layout.as_chunks::<3>().0 {
            let mut read = |flag: u32| -> Result<String> {
                if flags & flag != 0 {
                    fields.next().ok_or_else(malformed)
                } else {
                    Ok(String::new())
                }
            };
            let role = match flags & ROLE_MASK {
                USER => "user".to_owned(),
                ASSISTANT => "assistant".to_owned(),
                TOOL => "tool".to_owned(),
                SYSTEM => "system".to_owned(),
                _ => return Err(malformed()),
            };
            let id = read(ID)?;
            let call = read(CALL)?;
            let raw = read(TEXT)?;
            let paragraphs = (flags & PARAGRAPHS != 0)
                .then(|| read(PARAGRAPHS))
                .transpose()?;
            let explicit_id = read(CHECKPOINT_ID)?;
            // Explicit empty string distinguishes a current text-only row
            // from an old cache with no block identity information.
            let block_hash = Some(read(BLOCK_HASH)?);
            if count as usize > fields.len() / 2 {
                return Err(malformed());
            }
            let mut calls = Vec::with_capacity(count as usize);
            for _ in 0..count {
                calls.push((
                    fields.next().ok_or_else(malformed)?,
                    fields.next().ok_or_else(malformed)?,
                ));
            }
            let text_hash = digest(&raw);
            let hash = (role == "system").then(|| {
                let system = paragraphs.as_deref().unwrap_or_else(|| js_trim(&raw));
                if system == raw {
                    text_hash.clone()
                } else {
                    digest(system)
                }
            });
            let checkpoint = (role == "user"
                && (flags & CHECKPOINT != 0
                    || (raw.contains("<compacted-summary>")
                        && raw.contains("</compacted-summary>"))))
            .then(|| {
                if explicit_id.is_empty() {
                    text_hash.clone()
                } else {
                    explicit_id
                }
            });
            messages.push(Message {
                entry: Entry {
                    role,
                    id,
                    call,
                    text_hash: Some(text_hash),
                    n,
                    block_hash,
                    hash,
                    checkpoint,
                    text: None,
                },
                raw,
                paragraphs,
                calls,
                flags,
            });
        }
        if fields.len() != 0 {
            return Err(malformed());
        }
        Ok(Self { messages })
    }
}

#[napi]
impl AcpTurn {
    #[napi(constructor)]
    pub fn new(layout: Uint32Array, values: Vec<String>) -> Result<Self> {
        Self::unpack(&layout, values)
    }

    #[napi]
    pub fn result_indices(&self, ids: Vec<String>) -> Option<Vec<u32>> {
        tool_results(self.messages.iter().map(|msg| &msg.entry), ids)
    }

    /// Full prefix equality controls resume. Compaction is intentionally
    /// weaker, ignoring only system changes, block counts and message IDs,
    /// while detecting an appended checkpoint even on a matching prefix.
    #[napi]
    pub fn compare(&self, previous: &AcpHistory) -> AcpComparison {
        let prefix = previous.length <= self.messages.len()
            && previous
                .rows()
                .zip(&self.messages)
                .all(|(prev, now)| now.matches(prev, true));
        if previous.length == 0 {
            return AcpComparison {
                prefix,
                compacted: false,
            };
        }
        let mut non_system = self
            .messages
            .iter()
            .filter(|msg| msg.entry.role != "system");
        if !prefix
            && previous
                .rows()
                .filter(|prev| prev.role != "system")
                .any(|prev| {
                    !non_system
                        .next()
                        .is_some_and(|now| now.matches(prev, false))
                })
        {
            return AcpComparison {
                prefix,
                compacted: true,
            };
        }
        let compacted = if prefix {
            previous.has_new_checkpoint(self.messages[previous.length..].iter())
        } else {
            previous.has_new_checkpoint(non_system)
        };
        AcpComparison { prefix, compacted }
    }

    /// Consume transient bodies on dispatch. The snapshot retains only the
    /// fields required by the existing sessions.json schema.
    #[napi]
    pub fn snapshot(&mut self) -> AcpHistory {
        let rows: Vec<Entry> = std::mem::take(&mut self.messages)
            .into_iter()
            .map(|msg| msg.entry)
            .collect();
        AcpHistory {
            length: rows.len(),
            batches: vec![Arc::new(rows)],
        }
    }

    /// The JS adapter has rechecked every prior scalar. Only the new tail
    /// crosses N-API. New checkpoints still force a fresh upstream session.
    #[napi]
    pub fn compare_tail(&self, previous: &AcpHistory) -> AcpComparison {
        AcpComparison {
            prefix: true,
            compacted: previous.length > 0 && previous.has_new_checkpoint(self.messages.iter()),
        }
    }

    #[napi]
    pub fn append_to(&mut self, previous: &AcpHistory) -> AcpHistory {
        let mut batches = previous.batches.clone();
        let length = previous.length + self.messages.len();
        if !self.messages.is_empty() {
            let rows = std::mem::take(&mut self.messages)
                .into_iter()
                .map(|msg| msg.entry)
                .collect();
            batches.push(Arc::new(rows));
        }
        AcpHistory { batches, length }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stored_hashes_and_legacy_text_match_the_bridge() {
        assert_eq!(digest(""), "");
        assert_eq!(digest("abc"), "ba7816bf8f01cfea");
        let mut turn = AcpTurn::unpack(&[USER | TEXT, 1, 0], vec!["abc".into()]).unwrap();
        let old = AcpHistory::new(r#"[{"role":"user","text":"abc","n":1}]"#.into()).unwrap();
        assert_eq!(
            turn.compare(&old),
            AcpComparison {
                prefix: true,
                compacted: false
            }
        );
        assert_eq!(
            turn.snapshot().serialize().unwrap(),
            r#"[{"role":"user","id":"","call":"","textHash":"ba7816bf8f01cfea","n":1,"blockHash":""}]"#
        );
        assert!(turn.messages.is_empty());
    }
    #[test]
    fn compaction_and_prefix_are_distinct() {
        let previous =
            r#"[{"role":"system","text":"old","n":1},{"role":"user","text":"keep","n":1}]"#;
        let prior = AcpHistory::new(previous.into()).unwrap();
        let turn = AcpTurn::unpack(&[USER | TEXT, 1, 0], vec!["keep".into()]).unwrap();
        assert_eq!(
            turn.compare(&prior),
            AcpComparison {
                prefix: false,
                compacted: false
            }
        );
        let earlier = AcpHistory::new(r#"[{"role":"user","text":"keep","n":1}]"#.into()).unwrap();
        let checkpoint = AcpTurn::unpack(
            &[USER | TEXT, 1, 0, USER | CHECKPOINT | TEXT, 1, 0],
            vec!["keep".into(), "new".into()],
        )
        .unwrap();
        assert_eq!(
            checkpoint.compare(&earlier),
            AcpComparison {
                prefix: true,
                compacted: true
            }
        );
    }
    #[test]
    fn detect_edits_in_tool_or_attachment_refs_without_rejecting_old_sessions() {
        let mut original =
            AcpTurn::unpack(&[ASSISTANT | BLOCK_HASH, 1, 0], vec!["old".into()]).unwrap();
        let changed = AcpTurn::unpack(&[ASSISTANT | BLOCK_HASH, 1, 0], vec!["new".into()]).unwrap();
        assert_eq!(
            changed.compare(&original.snapshot()),
            AcpComparison {
                prefix: false,
                compacted: true
            }
        );
        let previous =
            AcpHistory::new(r#"[{"role":"assistant","n":1,"textHash":""}]"#.into()).unwrap();
        assert_eq!(
            changed.compare(&previous),
            AcpComparison {
                prefix: true,
                compacted: false
            }
        );
    }

    #[test]
    fn empty_metadata_in_new_rows_is_not_a_legacy_wildcard() {
        let mut first = AcpTurn::unpack(&[USER, 1, 0], vec![]).unwrap();
        let stored = AcpHistory::new(first.snapshot().serialize().unwrap()).unwrap();
        let image = AcpTurn::unpack(
            &[USER | BLOCK_HASH | IMAGE | MEDIA, 1, 0],
            vec!["new".into()],
        )
        .unwrap();
        assert_eq!(
            image.compare(&stored),
            AcpComparison {
                prefix: false,
                compacted: true
            }
        );
        let old = AcpHistory::new(r#"[{"role":"user","n":1,"textHash":""}]"#.into()).unwrap();
        assert_eq!(
            image.compare(&old),
            AcpComparison {
                prefix: true,
                compacted: false
            }
        );
    }

    #[test]
    fn mcp_result_sets_match_each_announced_call_exactly_once() {
        let ids = || vec!["a".into(), "b".into()];
        let tools = |keys: &[&str]| {
            AcpTurn::unpack(
                &[TOOL | CALL, 1, 0].repeat(keys.len()),
                keys.iter().map(|s| s.to_string()).collect(),
            )
            .unwrap()
        };
        assert_eq!(tools(&["a", "a"]).result_indices(ids()), None);
        assert_eq!(tools(&["a", "b", "a"]).result_indices(ids()), None);
        assert_eq!(tools(&["b"]).result_indices(ids()), None);
        assert_eq!(tools(&["other"]).result_indices(ids()), Some(vec![]));
        assert_eq!(
            tools(&["other", "b", "a"]).result_indices(ids()),
            Some(vec![1, 2])
        );
        let prior = tools(&["other", "a"]).snapshot();
        assert_eq!(prior.result_indices(&tools(&["a"]), ids()), None);
        assert_eq!(
            prior.result_indices(&tools(&["b"]), ids()),
            Some(vec![1, 2])
        );
    }

    #[test]
    fn appending_and_rollback_preserve_old_batches() {
        let mut first = AcpTurn::unpack(&[USER | TEXT, 1, 0], vec!["original".into()]).unwrap();
        let initial = first.snapshot();
        let before = initial.serialize().unwrap();
        let mut tail =
            AcpTurn::unpack(&[USER | CHECKPOINT | TEXT, 1, 0], vec!["new".into()]).unwrap();
        assert!(tail.compare_tail(&initial).compacted);
        let second = tail.append_to(&initial);
        assert_eq!(second.length, 2);
        assert_eq!(initial.serialize().unwrap(), before);
        assert!(Arc::ptr_eq(&initial.batches[0], &second.batches[0]));
        let full = AcpTurn::unpack(
            &[USER | TEXT, 1, 0, USER | CHECKPOINT | TEXT, 1, 0],
            vec!["original".into(), "new".into()],
        )
        .unwrap();
        assert_eq!(
            full.compare(&second),
            AcpComparison {
                prefix: true,
                compacted: false
            }
        );
    }

    #[test]
    fn reject_invalid_transport_data() {
        assert!(AcpTurn::unpack(&[USER], vec![]).is_err());
        assert!(AcpTurn::unpack(&[USER | TEXT, 1, 0], vec![]).is_err());
        assert!(AcpTurn::unpack(&[ASSISTANT, 1, u32::MAX], vec![]).is_err());
    }
}
