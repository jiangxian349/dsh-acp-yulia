//! Byte budgets are UTF-8. JS indexes and footer lengths are UTF-16. Avoid
//! encoding whole multi-megabyte prompts when only two short ranges survive.
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

const GAP: &str = "\n\n[... middle conversation omitted to fit compaction budget; beginning and most recent turns preserved ...]\n\n";

fn fitting_units<const BACKWARD: bool>(units: &[u16], mut bytes: usize) -> usize {
    let mut used = 0;
    while used < units.len() && bytes != 0 {
        let at = if BACKWARD {
            units.len() - 1 - used
        } else {
            used
        };
        let c = units[at];
        let (width, len) = match c {
            0..=0x7f => (1, 1),
            0x80..=0x7ff => (2, 1),
            0xd800..=0xdbff if !BACKWARD && matches!(units.get(at + 1), Some(0xdc00..=0xdfff)) => {
                (4, 2)
            }
            0xdc00..=0xdfff if BACKWARD && at > 0 && matches!(units[at - 1], 0xd800..=0xdbff) => {
                (4, 2)
            }
            _ => (3, 1), // an unpaired surrogate becomes U+FFFD, as in Buffer.from
        };
        if width > bytes {
            break;
        }
        bytes -= width;
        used += len;
    }
    used
}

#[napi]
pub fn acp_system_bounds(
    head: Utf16String,
    tail: Utf16String,
    head_bytes: u32,
    tail_bytes: u32,
) -> [u32; 2] {
    [
        fitting_units::<false>(&head, head_bytes as usize) as u32,
        fitting_units::<true>(&tail, tail_bytes as usize) as u32,
    ]
}

fn tail_slice(text: &str, budget: usize) -> &str {
    &text[text.ceil_char_boundary(text.len().saturating_sub(budget))..]
}

/// Keep at most two windows between trims. This avoids both a giant joined
/// transcript and repeatedly memmoving the tail for each tiny role header.
pub(super) struct Transcript {
    budget: usize,
    head_budget: usize,
    tail_budget: usize,
    total: usize,
    head: String,
    tail: String,
}

impl Transcript {
    pub(super) fn new(budget: usize, preserve_head: bool) -> Self {
        let (head_budget, tail_budget) = if preserve_head && budget > GAP.len() + 200 {
            let room = budget - GAP.len();
            let head = (room / 4).max(100);
            (head, (room - head).max(100))
        } else {
            (0, budget)
        };
        Self {
            budget,
            head_budget,
            tail_budget,
            total: 0,
            head: String::new(),
            tail: String::new(),
        }
    }

    pub(super) fn begin_line(&mut self) {
        if self.total > 0 {
            self.push("\n\n");
        }
    }

    pub(super) fn push(&mut self, text: &str) {
        if self.total < self.head_budget {
            let room = self.head_budget - self.total;
            self.head.push_str(&text[..text.floor_char_boundary(room)]);
        }
        self.total = self.total.saturating_add(text.len());
        if text.len() >= self.budget {
            self.tail.clear();
            self.tail.push_str(tail_slice(text, self.budget));
        } else {
            if self.tail.len().saturating_add(text.len()) > self.budget.saturating_mul(2) {
                let keep = tail_slice(&self.tail, self.budget - text.len()).len();
                self.tail.drain(..self.tail.len() - keep);
            }
            self.tail.push_str(text);
        }
    }

    pub(super) fn finish(self) -> String {
        if self.total <= self.budget {
            return self.tail;
        }
        let suffix = tail_slice(&self.tail, self.tail_budget);
        if self.head_budget == 0 {
            return suffix.to_owned();
        }
        let mut result = self.head;
        result.push_str(GAP);
        result.push_str(suffix);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn system_windows_account_for_multibyte_edges() {
        let head = String::from("a🙂x").into();
        let tail = String::from("y界z").into();
        assert_eq!(acp_system_bounds(head, tail, 4, 4), [1, 2]);
    }
    #[test]
    fn budgets_match_complete_utf8_input_at_every_cut() {
        let text = "xé中😀\n".repeat(240);
        let units = text.encode_utf16().collect::<Vec<_>>();
        for budget in 0..600 {
            let head = &text[..text.floor_char_boundary(budget)];
            let tail = tail_slice(&text, budget);
            assert_eq!(
                fitting_units::<false>(&units, budget),
                head.encode_utf16().count()
            );
            assert_eq!(
                fitting_units::<true>(&units, budget),
                tail.encode_utf16().count()
            );
            for preserve in [true, false] {
                let mut out = Transcript::new(budget, preserve);
                for part in text.split_inclusive('\n') {
                    out.push(part);
                }
                let expected = if preserve && budget > GAP.len() + 200 {
                    let a = ((budget - GAP.len()) / 4).max(100);
                    format!(
                        "{}{}{}",
                        &text[..text.floor_char_boundary(a)],
                        GAP,
                        tail_slice(&text, budget - GAP.len() - a)
                    )
                } else {
                    tail.into()
                };
                assert_eq!(out.finish(), expected);
            }
        }
    }
    #[test]
    fn large_single_segment_does_not_expand_tail() {
        let mut out = Transcript::new(160_000, true);
        out.push(&"界".repeat(1_000_000));
        assert!(out.tail.len() <= 160_000);
        assert!(out.finish().len() <= 160_000);
    }
}
