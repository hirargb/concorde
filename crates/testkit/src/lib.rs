//! Helpers for tests: temporary folders, a small HTTP server and client, and a sandbox host that
//! needs no virtual machines.

pub mod folder;
pub mod http;
pub mod sandbox;

use std::time::{Duration, Instant};

/// Waits for something that another thread or process does.
pub fn until(what: &str, mut is_true: impl FnMut() -> bool) {
    let start = Instant::now();
    while !is_true() {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "waited 10 s for: {what}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}
