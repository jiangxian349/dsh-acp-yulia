//! In-process DSH kernel. No child process, environment or global session state.
#![deny(unsafe_code)]

mod acp;
mod fence;
mod proxy;
mod rpc;

use napi_derive::napi;

#[napi]
pub fn engine_id() -> &'static str {
    "dsh-acp-core/1"
}
