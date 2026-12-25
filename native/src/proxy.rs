//! Shared Mihomo transforms. The host owns all file access, sockets, timers and
//! process lifetime. No credentials or controller responses are retained.
mod state;
mod yaml;
