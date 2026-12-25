//! ACP sends a session ID, but an update may outlive the turn which owns it.
//! Remember only a bounded history of message identifiers, never user text.
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;

const KEEP: usize = 512;
type Id = Arc<[u16]>;

#[derive(Default)]
struct Recent {
    order: VecDeque<Id>,
    keys: HashSet<Id>,
}

impl Recent {
    fn insert(&mut self, key: Id) {
        if !self.keys.insert(key.clone()) {
            return;
        }
        self.order.push_back(key);
        if self.order.len() > KEEP
            && let Some(oldest) = self.order.pop_front()
        {
            self.keys.remove(&oldest);
        }
    }
}

#[napi]
#[derive(Default)]
pub struct AcpFence {
    live: Recent,
    retired: Recent,
}

#[napi]
impl AcpFence {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn accept(&mut self, key: Utf16String, active: bool) -> bool {
        let id = &key[..];
        if id.len() > 4097 || self.retired.keys.contains(id) {
            return false;
        }
        if active && !self.live.keys.contains(id) {
            self.live.insert(Arc::from(id));
        }
        true
    }

    #[napi]
    pub fn retire(&mut self) {
        for key in self.live.order.drain(..) {
            self.retired.insert(key);
        }
        self.live.keys.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_admit_cancelled_output_or_cross_session_ids() {
        let mut fence = AcpFence::new();
        let id = || Utf16String::from(vec![0x73, 0xd800, 1]);
        assert!(fence.accept(id(), true));
        assert!(fence.accept(id(), true));
        fence.retire();
        fence.retire();
        assert!(!fence.accept(id(), true));
        assert!(!fence.accept(id(), false));
        assert!(fence.accept(vec![0x73, 0xd801, 1].into(), true));
        assert!(AcpFence::new().accept(id(), true));
    }
    #[test]
    fn retired_and_active_sets_are_bounded_even_without_terminal_updates() {
        let mut f = AcpFence::new();
        for i in 0..5000 {
            assert!(f.accept(vec![i].into(), true));
        }
        assert_eq!(f.live.keys.len(), KEEP);
        f.retire();
        assert!(f.live.keys.is_empty());
        assert_eq!(f.retired.order.len(), KEEP);
        assert!(f.accept(vec![1].into(), true));
        assert!(!f.accept(vec![4999].into(), true));
        assert!(!f.accept(vec![42; 4098].into(), true));
        assert!(f.accept(vec![7000].into(), false));
        f.retire();
        assert!(f.accept(vec![7000].into(), true));
    }
}
