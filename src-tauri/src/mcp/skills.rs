//! The MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640) as
//! far as Talk lists it, and the protocol revision the handshake offers.
//!
//! The handshake offers [`LATEST_PROTOCOL`] and declares the extension; a
//! server that only speaks an older revision answers with that one, and one
//! that refuses the offer with a JSON-RPC error gets a second `initialize`
//! with [`LEGACY_PROTOCOL`] and no extension, as every server got before.
//!
//! A server that declares the extension is asked `skills/list` (every page,
//! within [`MAX_PAGES`] and [`MAX_SKILLS`]) when it starts, and again at a
//! turn's discovery once the list's `ttlMs` has passed. Only the listing is
//! read here: no skill file is ever fetched (the spec forbids reading files
//! ahead of need), and nothing a server lists reaches the model.

use serde::Serialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// The revision that carries extensions such as skills.
pub const LATEST_PROTOCOL: &str = "2026-07-28";
/// What every server was offered before, and still is when it refuses the
/// newer one.
pub const LEGACY_PROTOCOL: &str = "2024-11-05";
/// The extension's identifier, as servers declare it.
pub const SKILLS_EXTENSION: &str = "io.modelcontextprotocol/skills";

/// The most `skills/list` pages read from one server.
pub const MAX_PAGES: usize = 20;
/// The most skills kept from one server.
pub const MAX_SKILLS: usize = 500;
/// The longest skill name kept, in characters (a longer one is dropped).
const MAX_NAME: usize = 64;
/// The longest description kept, in characters (a longer one is cut).
const MAX_DESCRIPTION: usize = 300;

/// `initialize`'s params for `version`: the newer revision declares the
/// skills extension, the legacy one declares nothing, as before.
pub fn initialize_params(version: &str) -> Value {
    let capabilities = if version == LEGACY_PROTOCOL {
        json!({})
    } else {
        json!({ "extensions": { SKILLS_EXTENSION: {} } })
    };
    json!({
        "protocolVersion": version,
        "capabilities": capabilities,
        "clientInfo": { "name": "octopush", "version": env!("CARGO_PKG_VERSION") }
    })
}

/// The revision the server answered with (legacy when it named none).
pub fn negotiated_version(init: &Value) -> String {
    init.get("protocolVersion").and_then(Value::as_str).unwrap_or(LEGACY_PROTOCOL).to_string()
}

/// Whether the server's `initialize` result declares the skills extension,
/// under `capabilities.extensions` (or, tolerated, directly under
/// `capabilities`). An explicit `false` or `null` is no declaration.
pub fn declares_skills(init: &Value) -> bool {
    let caps = init.get("capabilities");
    let declared = |v: Option<&Value>| matches!(v, Some(v) if !v.is_null() && v != &Value::Bool(false));
    declared(caps.and_then(|c| c.get("extensions")).and_then(|e| e.get(SKILLS_EXTENSION)))
        || declared(caps.and_then(|c| c.get(SKILLS_EXTENSION)))
}

/// A skill a server lists, as the Companion shows it: `server:name`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpSkillInfo {
    pub server: String,
    pub name: String,
    pub description: String,
}

/// One `skills/list` page: its skills, the cursor of the next page and the
/// TTL it set, if any.
#[derive(Debug, Default, PartialEq)]
pub struct Page {
    pub skills: Vec<McpSkillInfo>,
    pub next_cursor: Option<String>,
    pub ttl: Option<Duration>,
}

/// A skill name worth showing: trimmed, non-empty, at most [`MAX_NAME`]
/// characters, no whitespace or control characters.
fn clean_name(raw: &str) -> Option<String> {
    let name = raw.trim();
    let ok = !name.is_empty()
        && name.chars().count() <= MAX_NAME
        && !name.chars().any(|c| c.is_whitespace() || c.is_control());
    ok.then(|| name.to_string())
}

/// A description on one line, cut to [`MAX_DESCRIPTION`] characters.
fn clean_description(raw: &str) -> String {
    let one_line: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() <= MAX_DESCRIPTION {
        return one_line;
    }
    let cut: String = one_line.chars().take(MAX_DESCRIPTION - 1).collect();
    format!("{}…", cut.trim_end())
}

/// Read one `skills/list` result from `server`. An entry with no usable name
/// is skipped; an empty `nextCursor` ends the listing.
pub fn parse_page(server: &str, result: &Value) -> Page {
    let skills: Vec<McpSkillInfo> = result
        .get("skills")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|s| {
                    let name = clean_name(s.get("name")?.as_str()?)?;
                    let description = s.get("description").and_then(Value::as_str).map(clean_description).unwrap_or_default();
                    Some(McpSkillInfo { server: server.to_string(), name, description })
                })
                .collect()
        })
        .unwrap_or_default();
    let next_cursor =
        result.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
    let ttl = result.get("ttlMs").and_then(Value::as_u64).map(Duration::from_millis);
    Page { skills, next_cursor, ttl }
}

/// A server's listed skills and when they must be read again.
#[derive(Debug, Clone)]
pub struct SkillList {
    pub skills: Vec<McpSkillInfo>,
    read_at: Instant,
    /// The shortest `ttlMs` its pages set; `None`: valid while the
    /// connection lives.
    ttl: Option<Duration>,
}

impl SkillList {
    /// Gather `pages` (the order the server sent them) into one list: a name
    /// listed twice keeps its first entry, and the list stops at
    /// [`MAX_SKILLS`]. Sorted by name, so the Companion's order is stable.
    pub fn from_pages(pages: Vec<Page>, read_at: Instant) -> Self {
        let mut skills: Vec<McpSkillInfo> = Vec::new();
        let mut ttl: Option<Duration> = None;
        for page in pages {
            ttl = match (ttl, page.ttl) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            for s in page.skills {
                if skills.len() < MAX_SKILLS && !skills.iter().any(|k| k.name == s.name) {
                    skills.push(s);
                }
            }
        }
        skills.sort_by(|a, b| a.name.cmp(&b.name));
        Self { skills, read_at, ttl }
    }

    /// Whether its TTL has passed at `now`.
    pub fn expired(&self, now: Instant) -> bool {
        self.ttl.is_some_and(|ttl| now.saturating_duration_since(self.read_at) >= ttl)
    }
}

/// Read every page of a server's `skills/list` through `request` (one call
/// per page, the cursor passed back), stopping at [`MAX_PAGES`] or a cursor
/// seen before. The first failed page fails the listing.
pub fn list_all<E>(server: &str, mut request: impl FnMut(Value) -> Result<Value, E>) -> Result<SkillList, E> {
    let mut pages = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..MAX_PAGES {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let page = parse_page(server, &request(params)?);
        let next = page.next_cursor.clone();
        pages.push(page);
        match next {
            Some(c) if !seen.contains(&c) => {
                seen.push(c.clone());
                cursor = Some(c);
            }
            _ => break,
        }
    }
    Ok(SkillList::from_pages(pages, Instant::now()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_newer_revision_declares_the_extension_and_the_legacy_one_nothing() {
        let new = initialize_params(LATEST_PROTOCOL);
        assert_eq!(new["protocolVersion"], LATEST_PROTOCOL);
        assert!(new["capabilities"]["extensions"].get(SKILLS_EXTENSION).is_some());
        let old = initialize_params(LEGACY_PROTOCOL);
        assert_eq!(old["protocolVersion"], "2024-11-05");
        assert_eq!(old["capabilities"], json!({}));
    }

    #[test]
    fn only_a_declared_extension_counts() {
        let init = |caps: Value| json!({ "protocolVersion": LATEST_PROTOCOL, "capabilities": caps });
        assert!(declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: {} } }))));
        assert!(declares_skills(&init(json!({ SKILLS_EXTENSION: { "listChanged": true } }))));
        assert!(!declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: false } }))));
        assert!(!declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: null } }))));
        assert!(!declares_skills(&init(json!({ "tools": {} }))));
        assert!(!declares_skills(&json!({})));
        assert_eq!(negotiated_version(&json!({})), LEGACY_PROTOCOL);
        assert_eq!(negotiated_version(&init(json!({}))), LATEST_PROTOCOL);
    }

    #[test]
    fn a_page_keeps_usable_names_and_cleans_descriptions() {
        let long = "x".repeat(400);
        let page = parse_page(
            "docs",
            &json!({
                "skills": [
                    { "name": " release-notes ", "description": "Write the\nrelease  notes" },
                    { "name": "has space" },
                    { "name": "" },
                    { "description": "no name" },
                    { "name": "n".repeat(65) },
                    { "name": "long", "description": long },
                ],
                "nextCursor": "p2",
                "ttlMs": 60000
            }),
        );
        let names: Vec<&str> = page.skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["release-notes", "long"]);
        assert_eq!(page.skills[0].description, "Write the release notes");
        assert_eq!(page.skills[0].server, "docs");
        assert_eq!(page.skills[1].description.chars().count(), MAX_DESCRIPTION);
        assert!(page.skills[1].description.ends_with('…'));
        assert_eq!(page.next_cursor.as_deref(), Some("p2"));
        assert_eq!(page.ttl, Some(Duration::from_secs(60)));
        assert_eq!(parse_page("docs", &json!({ "nextCursor": "" })), Page::default());
    }

    #[test]
    fn every_page_is_read_and_a_repeated_cursor_stops_the_listing() {
        let mut asked: Vec<Value> = Vec::new();
        let list = list_all::<String>("docs", |params| {
            asked.push(params.clone());
            Ok(match params.get("cursor").and_then(Value::as_str) {
                None => json!({ "skills": [{ "name": "zeta" }, { "name": "alpha" }], "nextCursor": "b", "ttlMs": 90000 }),
                Some("b") => json!({ "skills": [{ "name": "alpha", "description": "later copy" }, { "name": "mid" }], "nextCursor": "c", "ttlMs": 30000 }),
                // Points back at a page already read: the listing ends.
                _ => json!({ "skills": [{ "name": "omega" }], "nextCursor": "b" }),
            })
        })
        .unwrap();
        assert_eq!(asked, vec![json!({}), json!({ "cursor": "b" }), json!({ "cursor": "c" })]);
        let names: Vec<&str> = list.skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["alpha", "mid", "omega", "zeta"]);
        assert_eq!(list.skills[0].description, "", "the first listing of a name is kept");
        // The shortest TTL of its pages.
        assert!(!list.expired(list.read_at + Duration::from_secs(29)));
        assert!(list.expired(list.read_at + Duration::from_secs(30)));
    }

    #[test]
    fn a_listing_without_a_ttl_never_expires_and_pages_are_capped() {
        let mut calls = 0;
        let list = list_all::<String>("docs", |_| {
            calls += 1;
            Ok(json!({ "skills": [{ "name": format!("s{calls}") }], "nextCursor": format!("c{calls}") }))
        })
        .unwrap();
        assert_eq!(calls, MAX_PAGES);
        assert_eq!(list.skills.len(), MAX_PAGES);
        assert!(!list.expired(list.read_at + Duration::from_secs(86_400)));
        let failed = list_all::<String>("docs", |_| Err("boom".to_string()));
        assert_eq!(failed.unwrap_err(), "boom");
    }

    #[test]
    fn one_server_keeps_at_most_max_skills() {
        let skills = (0..MAX_SKILLS + 10)
            .map(|i| McpSkillInfo { server: "docs".into(), name: format!("s{i:04}"), description: String::new() })
            .collect();
        let list = SkillList::from_pages(vec![Page { skills, ..Default::default() }], Instant::now());
        assert_eq!(list.skills.len(), MAX_SKILLS);
    }
}
