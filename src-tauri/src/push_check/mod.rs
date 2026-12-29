//! The push check (#1914): the secret guard scans what git itself says a push
//! sends, from git's `pre-push` step. Design:
//! `docs/superpowers/specs/2026-12-23-pre-push-secret-check.md`.
//!
//! [`given`] is slice 1, the pure part: from git's lines to what is scanned.
//! Nothing calls it yet.

pub mod given;
