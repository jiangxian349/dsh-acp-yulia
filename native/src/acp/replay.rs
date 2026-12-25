//! Cold replay and live delta selection share classification, but have
//! different duplicate rules. Files and images stay in the JS attachment API.
use super::{
    AcpTurn, FILE, IMAGE, MEDIA, Message, budget::Transcript, digest, js_whitespace, tools,
};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use std::collections::HashSet;

const RUNTIME: &str = "Current runtime context.";
const TIMESTAMP: &str = "Time sampled while preparing turn";
const REMINDER: &str = "<system-reminder>";
const END_REMINDER: &str = "</system-reminder>";
const ENVELOPES: [&str; 6] = [
    RUNTIME,
    TIMESTAMP,
    REMINDER,
    "## Referenced sessions",
    "[model changed:",
    "This is an automatically generated checkpoint",
];
const CATEGORIES: [&str; 3] = ["session-context", "skill-catalog", "runtime-context"];
const TOOL_FOOTER: &str = "\n\n[The transcript above is compacted/replayed context ending with the latest tool result(s). Continue the task directly from those tool results without repeating completed steps.]";
const CHECKPOINT_FOOTER: &str = "\n\n[The transcript above contains a compacted checkpoint and recent context. Continue the task directly without acknowledging the checkpoint.]";
const QUESTION: &str =
    "\n\n[The transcript above is context. Answer ONLY the newest user message: \"";

fn category(text: &str) -> Option<usize> {
    if text.starts_with(REMINDER) {
        if text.contains("The following information describes your current session:")
            || (text.contains("The following information describes your current session.")
                && (text.contains("It replaces earlier versions of this context")
                    || text.contains("Current working directory:")))
        {
            return Some(0);
        }
        if (text.contains("The available skill catalog changed.")
            && text.contains("replaces every earlier"))
            || (text.contains("<available_skills>")
                && (text.contains("The following skills are available in this session")
                    || text.contains("A skill is a reusable set of task-specific instructions")))
        {
            return Some(1);
        }
    }
    text.starts_with(RUNTIME).then_some(2)
}

fn timestamp(text: &str) -> bool {
    text.starts_with(TIMESTAMP)
        || text
            .strip_prefix(REMINDER)
            .and_then(|body| body.strip_suffix(END_REMINDER))
            .is_some_and(|body| {
                body.trim_start_matches(js_whitespace)
                    .starts_with(TIMESTAMP)
                    && !body.contains(END_REMINDER)
            })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Other,
    Timestamp,
    Request,
    MediaContext,
    Context(Option<usize>),
}

impl Message {
    fn classify(&self) -> Kind {
        if self.entry.role != "user" {
            return Kind::Other;
        }
        let text = self.body();
        let media = self.flags & MEDIA != 0;
        if !media && timestamp(text) {
            return Kind::Timestamp;
        }
        if (text.is_empty() && media)
            || (!text.is_empty() && !ENVELOPES.iter().any(|prefix| text.starts_with(prefix)))
        {
            return Kind::Request;
        }
        if media {
            Kind::MediaContext
        } else {
            Kind::Context(category(text))
        }
    }

    fn context_hash(&self) -> String {
        if self.body() == self.raw
            && let Some(hash) = &self.entry.text_hash
        {
            return hash.clone();
        }
        digest(self.body())
    }

    fn write(&self, out: &mut Transcript, screenshot_dir: &str) {
        let role = self.entry.role.as_str();
        let body = self.body();
        if role == "tool" {
            out.begin_line();
            out.push("[tool ");
            out.push(&self.entry.call);
            out.push("]\n");
            let clean = tools::sanitize(body, screenshot_dir);
            out.push(clean.as_deref().unwrap_or(body));
        } else if !body.is_empty() || !self.calls.is_empty() {
            out.begin_line();
            out.push("[");
            out.push(role);
            out.push("]\n");
            out.push(body);
            for (i, (name, id)) in self.calls.iter().enumerate() {
                if i != 0 || !body.is_empty() {
                    out.push("\n");
                }
                out.push("[tool-call ");
                out.push(name);
                out.push(" (");
                out.push(id);
                out.push(")]");
            }
        }
    }
}

fn classify_all(messages: &[Message]) -> (Vec<Kind>, [usize; 3]) {
    let mut latest = [usize::MAX; 3];
    let kinds = messages
        .iter()
        .enumerate()
        .map(|(i, msg)| {
            let kind = msg.classify();
            if let Kind::Context(Some(cat)) = kind {
                latest[cat] = i;
            }
            kind
        })
        .collect();
    (kinds, latest)
}

#[napi(object)]
pub struct AcpReplay {
    pub text: Utf16String,
    pub files: Vec<u32>,
    pub images: Vec<u32>,
    pub snapshots: Vec<(String, String)>,
    pub dropped: u32,
}

#[napi(object)]
pub struct AcpDelta {
    pub systems: Vec<String>,
    pub contexts: Vec<u32>,
    pub requests: Vec<u32>,
    pub snapshots: Vec<(String, String)>,
    pub dropped: u32,
}

fn take_last(items: &mut Vec<u32>, count: u32) {
    if items.len() > count as usize {
        items.drain(..items.len() - count as usize);
    }
}

#[napi]
impl AcpTurn {
    /// File/image indexes are relative to the replay slice. Older conversations
    /// can have injected reminders *after* their newest actual request.
    #[napi]
    pub fn replay(
        &self,
        from: u32,
        dedupe: bool,
        max_bytes: u32,
        preserve_head: bool,
        screenshot_dir: String,
        media_limit: u32,
    ) -> AcpReplay {
        let messages = self.messages.get(from as usize..).unwrap_or_default();
        let (kinds, latest) = classify_all(messages);
        let mut out = Transcript::new(max_bytes as usize, preserve_head);
        let mut files = Vec::new();
        let mut images = Vec::new();
        let mut snapshots = Vec::new();
        let mut last_injected = String::new();
        let mut dropped = 0;
        let mut tail_tool = false;
        let mut checkpoint = false;
        let mut newest = "";
        for (i, (msg, kind)) in messages.iter().zip(kinds).enumerate() {
            let role = msg.entry.role.as_str();
            if role == "user" && msg.flags & FILE != 0 {
                files.push(i as u32);
            }
            if matches!(role, "user" | "tool") && msg.flags & IMAGE != 0 {
                images.push(i as u32);
            }
            if msg.entry.checkpoint.is_some() {
                checkpoint = true;
            } else if kind == Kind::Request {
                newest = msg.body();
            }
            if kind == Kind::Timestamp {
                dropped += u32::from(dedupe);
                continue;
            }
            if dedupe {
                match kind {
                    Kind::Context(Some(cat)) => {
                        if latest[cat] != i {
                            dropped += 1;
                            continue;
                        }
                        last_injected = msg.context_hash();
                        snapshots.push((CATEGORIES[cat].into(), last_injected.clone()));
                    }
                    Kind::Context(None) => {
                        if !msg.body().is_empty() {
                            let hash = msg.context_hash();
                            if hash == last_injected {
                                dropped += 1;
                                continue;
                            }
                            last_injected = hash;
                        }
                    }
                    _ => last_injected.clear(),
                }
            }
            tail_tool = role == "tool";
            msg.write(&mut out, &screenshot_dir);
        }
        take_last(&mut files, media_limit);
        take_last(&mut images, media_limit);
        let body = out.finish();
        let body = if body.is_empty() { "(empty)" } else { &body };
        let mut units = Vec::with_capacity(body.len() + 240);
        units.extend(body.encode_utf16());
        if tail_tool {
            units.extend(TOOL_FOOTER.encode_utf16());
        } else if !newest.is_empty() {
            units.extend(QUESTION.encode_utf16());
            // Preserve even a surrogate split by the original JS slice(0,120).
            units.extend(newest.encode_utf16().take(120));
            units.extend("\"]".encode_utf16());
        } else if checkpoint {
            units.extend(CHECKPOINT_FOOTER.encode_utf16());
        }
        AcpReplay {
            text: units.into(),
            files,
            images,
            snapshots,
            dropped,
        }
    }

    /// Delta context drops all duplicate envelopes within this step and
    /// suppresses unchanged snapshots previously delivered to this session.
    #[napi]
    pub fn delta(&self, from: u32, dedupe: bool, previous: Vec<String>) -> AcpDelta {
        let messages = self.messages.get(from as usize..).unwrap_or_default();
        let (kinds, latest) = classify_all(messages);
        let mut result = AcpDelta {
            systems: Vec::new(),
            contexts: Vec::new(),
            requests: Vec::new(),
            snapshots: Vec::new(),
            dropped: 0,
        };
        let mut seen = HashSet::new();
        for (i, (msg, kind)) in messages.iter().zip(kinds).enumerate() {
            match kind {
                Kind::Other => {
                    if msg.entry.role == "system" && !msg.body().is_empty() {
                        result.systems.push(format!("[system]\n{}", msg.body()));
                    }
                }
                Kind::Timestamp => {}
                Kind::Request => result.requests.push(i as u32),
                Kind::MediaContext => result.contexts.push(i as u32),
                Kind::Context(cat) => {
                    if dedupe {
                        if let Some(cat) = cat {
                            if latest[cat] != i {
                                result.dropped += 1;
                                continue;
                            }
                            let hash = msg.context_hash();
                            if previous.get(cat) == Some(&hash) {
                                result.dropped += 1;
                                continue;
                            }
                            result.snapshots.push((CATEGORIES[cat].into(), hash));
                        } else if !msg.body().is_empty() && !seen.insert(msg.context_hash()) {
                            result.dropped += 1;
                            continue;
                        }
                    }
                    result.contexts.push(i as u32);
                }
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::{CALL, TEXT, TOOL, USER};
    #[test]
    fn reminder_needs_exactly_one_timestamp() {
        assert!(timestamp(
            "<system-reminder>\nTime sampled while preparing turn ...</system-reminder>"
        ));
        assert!(!timestamp(
            "<system-reminder>Time sampled while preparing turn</system-reminder><system-reminder>keep</system-reminder>"
        ));
    }
    #[test]
    fn replay_and_delta_have_distinct_deduplication() {
        let texts = [
            "Current runtime context. old",
            "<system-reminder>check</system-reminder>",
            "request",
            "<system-reminder>check</system-reminder>",
            "Current runtime context. new",
        ];
        let turn = AcpTurn::unpack(
            &[USER | TEXT, 1, 0].repeat(texts.len()),
            texts.into_iter().map(String::from).collect(),
        )
        .unwrap();
        let replay = turn.replay(0, true, 1000, false, String::new(), 3);
        assert_eq!(replay.dropped, 1);
        assert!(
            replay
                .text
                .to_string()
                .ends_with("newest user message: \"request\"]")
        );
        let delta = turn.delta(
            0,
            true,
            vec![String::new(), String::new(), replay.snapshots[0].1.clone()],
        );
        assert_eq!(
            (delta.contexts, delta.requests, delta.dropped),
            (vec![1], vec![2], 3)
        );
    }
    #[test]
    fn an_empty_tool_result_is_meaningful() {
        let turn = AcpTurn::unpack(&[TOOL | CALL, 0, 0], vec!["42".into()]).unwrap();
        let replay = turn.replay(0, true, 1000, false, String::new(), 3);
        assert_eq!(replay.text.to_string(), format!("[tool 42]\n{TOOL_FOOTER}"));
    }
}
