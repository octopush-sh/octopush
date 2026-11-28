//! The MCP Skills extension (`io.modelcontextprotocol/skills`) as far as Talk
//! lists it: the handshake's offer, and the skills a server lists.
//!
//! Checked against SEP-2640 (Final,
//! <https://modelcontextprotocol.io/seps/2640-skills-extension>), the
//! extension's page (<https://modelcontextprotocol.io/extensions/skills/overview>),
//! SEP-2133 on extension negotiation
//! (<https://modelcontextprotocol.io/seps/2133-extensions>) and the
//! `2026-07-28` changelog and versioning pages.
//!
//! **Handshake.** Every server is still offered `2024-11-05`
//! ([`PROTOCOL_VERSION`]). The offer now also carries
//! `capabilities.extensions["io.modelcontextprotocol/skills"]: {}`, the way
//! SEP-2133 has a client advertise an extension in `initialize`. A server
//! that answers it with a JSON-RPC error is asked again on the same
//! connection with `capabilities: {}`, the exact request every server got
//! before. No newer revision is offered: `2026-07-28` has no `initialize` at
//! all (each request carries its version in `_meta`, and servers answer
//! `server/discover`), and the revisions in between add duties this client
//! doesn't meet yet. SEP-2640 needs nothing beyond the base Resources
//! primitive, so the listing works on `2024-11-05`.
//!
//! **Listing.** A server whose `initialize` result declares the extension
//! (an object under `capabilities.extensions`) is sent `skills/list` once it
//! has started, on a background thread, never during its start or a turn's
//! discovery: every page, the `nextCursor` passed back as `cursor`, within
//! [`MAX_PAGES`], each page bounded by the registry's page timeout
//! ([`PAGE_TIMEOUT`] in the app) and the whole listing by [`LIST_TIMEOUT`]. A
//! page that doesn't answer in time is cancelled (`notifications/cancelled`)
//! and fails the listing. A listing that carries `ttlMs` (the spec defines
//! it from `2026-07-28` on; a server may send it on an older revision too) is
//! read again, in the background, at the first discovery after the shortest
//! `ttlMs` of its pages has passed; without one, it holds for the
//! connection's life.
//!
//! Only the listing is read here. No skill file is ever fetched (the spec
//! forbids reading files ahead of need), nothing a server lists reaches the
//! model, and skills never become tools.

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The revision every server is offered, as before this extension.
pub const PROTOCOL_VERSION: &str = "2024-11-05";
/// The extension's identifier, as servers and clients declare it.
pub const SKILLS_EXTENSION: &str = "io.modelcontextprotocol/skills";

/// The most `skills/list` pages read from one server.
pub const MAX_PAGES: usize = 20;
/// The most skills kept from one server, in the order it lists them.
pub const MAX_SKILLS: usize = 500;
/// How long one `skills/list` page may take in the app. It holds the
/// connection meanwhile, so a call that arrives waits at most this long.
pub const PAGE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a whole listing may take, every page together, from its first.
pub const LIST_TIMEOUT: Duration = Duration::from_secs(20);
/// The longest skill name kept, in characters (a longer one is dropped).
const MAX_NAME: usize = 64;
/// The longest skill path kept, in characters (a longer one is dropped).
const MAX_PATH: usize = 256;
/// The longest description kept, in characters (a longer one is cut).
const MAX_DESCRIPTION: usize = 300;

/// `initialize`'s params: [`PROTOCOL_VERSION`], with the skills extension
/// declared when `declare_skills`, or the empty capabilities every server
/// was sent before.
pub fn initialize_params(declare_skills: bool) -> Value {
    let capabilities = if declare_skills { json!({ "extensions": { SKILLS_EXTENSION: {} } }) } else { json!({}) };
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": capabilities,
        "clientInfo": { "name": "octopush", "version": env!("CARGO_PKG_VERSION") }
    })
}

/// Whether the server's `initialize` result declares the skills extension:
/// a settings object (empty or not) under `capabilities.extensions`, as
/// SEP-2133 and SEP-2640 have servers declare it. Anything else is no
/// declaration.
pub fn declares_skills(init: &Value) -> bool {
    init.get("capabilities")
        .and_then(|c| c.get("extensions"))
        .and_then(|e| e.get(SKILLS_EXTENSION))
        .is_some_and(Value::is_object)
}

/// A skill a server lists, as the Companion shows it: `server:label`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpSkillInfo {
    pub server: String,
    /// Its `frontmatter.name`.
    pub name: String,
    /// What follows `server:` in the Companion: its name, or its skill path
    /// (`acme/billing/refunds`) when another skill of this server has the
    /// same name. The spec requires colliding names to be told apart, not
    /// dropped.
    pub label: String,
    /// Its `SKILL.md` URI: with the server, the skill's identity.
    pub uri: String,
    /// Its `frontmatter.description`, on one line, cut to 300 characters.
    pub description: String,
}

/// One usable entry of a `skills/list` page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub name: String,
    /// The URI between its scheme and `/SKILL.md`; its last segment is the name.
    pub path: String,
    pub uri: String,
    pub description: String,
}

/// One `skills/list` page: its usable entries, the cursor of the next page
/// and the TTL it set, if any.
#[derive(Debug, Default, PartialEq)]
pub struct Page {
    pub skills: Vec<Listed>,
    pub next_cursor: Option<String>,
    pub ttl: Option<Duration>,
}

/// Not empty, and no whitespace or control character, so a name or path
/// shows as one token.
fn one_token(s: &str) -> bool {
    !s.is_empty() && !s.chars().any(|c| c.is_whitespace() || c.is_control())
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

/// The skill path of `uri` (`skill://acme/billing/refunds/SKILL.md` →
/// `acme/billing/refunds`) when its last segment is `name`, as the spec
/// requires of every entry.
fn skill_path(uri: &str, name: &str) -> Option<String> {
    let (_, rest) = uri.split_once("://")?;
    let path = rest.strip_suffix("/SKILL.md")?;
    let ok = one_token(path) && path.chars().count() <= MAX_PATH && path.rsplit('/').next() == Some(name);
    ok.then(|| path.to_string())
}

/// One entry, when it is valid: a `uri`, a `frontmatter` with a usable
/// `name` that ends that URI's skill path, and `resources` as the spec
/// allows them (a manifest array or `"dynamic"`). The spec says an entry
/// without valid `resources` must never be loaded, so it isn't listed.
fn parse_entry(entry: &Value) -> Option<Listed> {
    let uri = entry.get("uri")?.as_str()?;
    let frontmatter = entry.get("frontmatter")?;
    let name = frontmatter.get("name")?.as_str()?;
    if !one_token(name) || name.chars().count() > MAX_NAME {
        return None;
    }
    let resources_ok = match entry.get("resources") {
        Some(Value::Array(_)) => true,
        Some(Value::String(s)) => s == "dynamic",
        _ => false,
    };
    if !resources_ok {
        return None;
    }
    let path = skill_path(uri, name)?;
    let description = frontmatter.get("description").and_then(Value::as_str).map(clean_description).unwrap_or_default();
    Some(Listed { name: name.to_string(), path, uri: uri.to_string(), description })
}

/// Read one `skills/list` result. An invalid entry is skipped; an empty
/// `nextCursor` ends the listing.
pub fn parse_page(result: &Value) -> Page {
    let skills = result
        .get("skills")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(parse_entry).collect())
        .unwrap_or_default();
    let next_cursor =
        result.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);
    let ttl = result.get("ttlMs").and_then(Value::as_u64).map(Duration::from_millis);
    Page { skills, next_cursor, ttl }
}

/// A server's listed skills and when they are read again.
#[derive(Debug, Clone)]
pub struct SkillList {
    pub skills: Vec<McpSkillInfo>,
    read_at: Instant,
    /// The shortest `ttlMs` its pages set; `None`: holds while the
    /// connection lives.
    ttl: Option<Duration>,
}

impl SkillList {
    /// Gather `server`'s `pages` (in the order it sent them) into one list:
    /// a URI listed twice keeps its first entry, the list stops at
    /// [`MAX_SKILLS`], and skills that share a name are labelled by their
    /// path (by their URI when even that is shared). Sorted by label, so the
    /// Companion's order is stable.
    pub fn from_pages(server: &str, pages: Vec<Page>, read_at: Instant) -> Self {
        let mut listed: Vec<Listed> = Vec::new();
        let mut uris: HashSet<String> = HashSet::new();
        let mut ttl: Option<Duration> = None;
        for page in pages {
            ttl = match (ttl, page.ttl) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            for s in page.skills {
                if listed.len() < MAX_SKILLS && uris.insert(s.uri.clone()) {
                    listed.push(s);
                }
            }
        }
        let mut names: HashMap<&str, usize> = HashMap::new();
        let mut paths: HashMap<&str, usize> = HashMap::new();
        for s in &listed {
            *names.entry(s.name.as_str()).or_default() += 1;
            *paths.entry(s.path.as_str()).or_default() += 1;
        }
        let label = |s: &Listed| {
            if names[s.name.as_str()] == 1 {
                s.name.clone()
            } else if paths[s.path.as_str()] == 1 {
                s.path.clone()
            } else {
                s.uri.strip_suffix("/SKILL.md").unwrap_or(&s.uri).to_string()
            }
        };
        let mut skills: Vec<McpSkillInfo> = listed
            .iter()
            .map(|s| McpSkillInfo {
                server: server.to_string(),
                name: s.name.clone(),
                label: label(s),
                uri: s.uri.clone(),
                description: s.description.clone(),
            })
            .collect();
        skills.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.uri.cmp(&b.uri)));
        Self { skills, read_at, ttl }
    }

    /// What a failed listing leaves: no skills, read again on the cadence of
    /// the list it replaces (`prev`), or never while the connection lives
    /// when there was none or it had no TTL.
    pub fn failed(prev: Option<&SkillList>, now: Instant) -> Self {
        Self { skills: Vec::new(), read_at: now, ttl: prev.and_then(|p| p.ttl) }
    }

    /// Whether its TTL has passed at `now`.
    pub fn expired(&self, now: Instant) -> bool {
        self.ttl.is_some_and(|ttl| now.saturating_duration_since(self.read_at) >= ttl)
    }
}

/// Read every page of `server`'s `skills/list` through `request` (one call
/// per page, the cursor passed back), stopping at [`MAX_PAGES`] or a cursor
/// seen before. The first failed page fails the listing.
pub fn list_all<E>(server: &str, mut request: impl FnMut(Value) -> Result<Value, E>) -> Result<SkillList, E> {
    let mut pages = Vec::new();
    let mut cursor: Option<String> = None;
    let mut seen: HashSet<String> = HashSet::new();
    for _ in 0..MAX_PAGES {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let page = parse_page(&request(params)?);
        let next = page.next_cursor.clone();
        pages.push(page);
        match next {
            Some(c) if seen.insert(c.clone()) => cursor = Some(c),
            _ => break,
        }
    }
    Ok(SkillList::from_pages(server, pages, Instant::now()))
}

/// A connection's skill list, shared with its registry entry, and whether a
/// listing is running. Its own lock, held only to read or replace the list,
/// so the status read never waits on the connection.
#[derive(Default)]
pub struct SkillSlot {
    list: Mutex<Option<SkillList>>,
    listing: AtomicBool,
}

impl SkillSlot {
    /// The skills listed last (none before the first listing ends).
    pub fn skills(&self) -> Vec<McpSkillInfo> {
        self.list.lock().as_ref().map(|l| l.skills.clone()).unwrap_or_default()
    }

    /// Whether its list's TTL has passed and no listing is running. Before
    /// the first listing ends there is nothing to refresh.
    pub fn due(&self, now: Instant) -> bool {
        !self.listing.load(Ordering::Acquire) && self.list.lock().as_ref().is_some_and(|l| l.expired(now))
    }

    /// Claim the slot for one listing: false while another runs.
    pub fn begin(&self) -> bool {
        self.listing.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }

    /// End the listing [`Self::begin`] claimed with its `outcome`. A failure
    /// leaves no skills ([`SkillList::failed`]). Returns whether the skills
    /// shown changed.
    pub fn finish<E: std::fmt::Display>(&self, server: &str, outcome: Result<SkillList, E>) -> bool {
        let mut list = self.list.lock();
        let before = list.as_ref().map(|l| l.skills.clone()).unwrap_or_default();
        let next = match outcome {
            Ok(fresh) => fresh,
            Err(e) => {
                tracing::warn!(server = %server, error = %e, "MCP skills/list failed");
                SkillList::failed(list.as_ref(), Instant::now())
            }
        };
        let changed = next.skills != before;
        *list = Some(next);
        drop(list);
        self.listing.store(false, Ordering::Release);
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A valid entry for `uri`, named after its last path segment.
    fn entry(uri: &str, description: &str) -> Value {
        let name = uri.trim_end_matches("/SKILL.md").rsplit('/').next().unwrap();
        json!({
            "uri": uri,
            "frontmatter": { "name": name, "description": description },
            "resources": [{ "uri": uri, "digest": format!("sha256:{}", "0".repeat(64)), "size": 10 }]
        })
    }

    fn labels(list: &SkillList) -> Vec<&str> {
        list.skills.iter().map(|s| s.label.as_str()).collect()
    }

    #[test]
    fn the_offer_is_2024_11_05_with_or_without_the_extension() {
        let with = initialize_params(true);
        assert_eq!(with["protocolVersion"], "2024-11-05");
        assert_eq!(with["capabilities"], json!({ "extensions": { "io.modelcontextprotocol/skills": {} } }));
        let without = initialize_params(false);
        assert_eq!(without["protocolVersion"], "2024-11-05");
        assert_eq!(without["capabilities"], json!({}));
    }

    #[test]
    fn only_an_object_under_capabilities_extensions_declares_skills() {
        let init = |caps: Value| json!({ "protocolVersion": "2024-11-05", "capabilities": caps });
        assert!(declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: {} } }))));
        assert!(declares_skills(&init(
            json!({ "resources": {}, "extensions": { SKILLS_EXTENSION: { "directoryRead": true } } })
        )));
        // Not where the spec puts it, or not a settings object.
        assert!(!declares_skills(&init(json!({ SKILLS_EXTENSION: {} }))));
        assert!(!declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: true } }))));
        assert!(!declares_skills(&init(json!({ "extensions": { SKILLS_EXTENSION: null } }))));
        assert!(!declares_skills(&init(json!({ "tools": {} }))));
        assert!(!declares_skills(&json!({})));
    }

    #[test]
    fn a_page_reads_the_specs_entry_shape_and_skips_invalid_entries() {
        let long = "x".repeat(400);
        let too_long_name = format!("skill://{}/SKILL.md", "n".repeat(65));
        let page = parse_page(&json!({
            "resultType": "complete",
            "skills": [
                entry("skill://git-workflow/SKILL.md", "Follow the\nteam's  conventions"),
                // A generated skill: listed, it just can't be content-bound.
                { "uri": "skill://acme/billing/refunds/SKILL.md", "frontmatter": { "name": "refunds" }, "resources": "dynamic" },
                // Not valid: no resources, another string, a name that isn't
                // the path's last segment, no frontmatter, a name with a
                // space, no SKILL.md, no uri, a name over 64 characters.
                { "uri": "skill://a/SKILL.md", "frontmatter": { "name": "a" } },
                { "uri": "skill://b/SKILL.md", "frontmatter": { "name": "b" }, "resources": "later" },
                { "uri": "skill://c/SKILL.md", "frontmatter": { "name": "other" }, "resources": [] },
                { "uri": "skill://d/SKILL.md", "name": "d", "resources": [] },
                { "uri": "skill://has space/SKILL.md", "frontmatter": { "name": "has space" }, "resources": [] },
                { "uri": "skill://e/README.md", "frontmatter": { "name": "e" }, "resources": [] },
                { "frontmatter": { "name": "f" }, "resources": [] },
                entry(&too_long_name, ""),
                entry("github://owner/repo/skills/long/SKILL.md", &long),
            ],
            "nextCursor": "p2",
            "ttlMs": 60000
        }));
        let got: Vec<(&str, &str)> = page.skills.iter().map(|s| (s.name.as_str(), s.path.as_str())).collect();
        assert_eq!(
            got,
            [("git-workflow", "git-workflow"), ("refunds", "acme/billing/refunds"), ("long", "owner/repo/skills/long")]
        );
        assert_eq!(page.skills[0].description, "Follow the team's conventions");
        assert_eq!(page.skills[0].uri, "skill://git-workflow/SKILL.md");
        assert_eq!(page.skills[1].description, "");
        assert_eq!(page.skills[2].description.chars().count(), MAX_DESCRIPTION);
        assert!(page.skills[2].description.ends_with('…'));
        assert_eq!(page.next_cursor.as_deref(), Some("p2"));
        assert_eq!(page.ttl, Some(Duration::from_secs(60)));
        assert_eq!(parse_page(&json!({ "nextCursor": "" })), Page::default());
    }

    #[test]
    fn skills_that_share_a_name_are_told_apart_by_their_path() {
        let page = parse_page(&json!({ "skills": [
            entry("skill://acme/support/refunds/SKILL.md", "Support's"),
            entry("skill://acme/billing/refunds/SKILL.md", "Billing's"),
            entry("skill://triage/SKILL.md", ""),
            // The same path under two schemes: only the URI tells them apart.
            entry("skill://ops/deploy/SKILL.md", ""),
            entry("github://ops/deploy/SKILL.md", ""),
            // The same URI again is the same skill: its first entry stays.
            entry("skill://triage/SKILL.md", "a later copy"),
        ] }));
        let list = SkillList::from_pages("vendor", vec![page], Instant::now());
        assert_eq!(
            labels(&list),
            ["acme/billing/refunds", "acme/support/refunds", "github://ops/deploy", "skill://ops/deploy", "triage"]
        );
        assert!(list.skills.iter().all(|s| s.server == "vendor"));
        let refunds: Vec<&str> =
            list.skills.iter().filter(|s| s.name == "refunds").map(|s| s.description.as_str()).collect();
        assert_eq!(refunds, ["Billing's", "Support's"], "neither hides the other");
        assert_eq!(list.skills.iter().find(|s| s.name == "triage").unwrap().description, "");
    }

    #[test]
    fn every_page_is_read_and_a_repeated_cursor_stops_the_listing() {
        let mut asked: Vec<Value> = Vec::new();
        let list = list_all::<String>("docs", |params| {
            asked.push(params.clone());
            Ok(match params.get("cursor").and_then(Value::as_str) {
                None => json!({
                    "skills": [entry("skill://zeta/SKILL.md", ""), entry("skill://alpha/SKILL.md", "")],
                    "nextCursor": "b",
                    "ttlMs": 90000
                }),
                Some("b") => json!({ "skills": [entry("skill://mid/SKILL.md", "")], "nextCursor": "c", "ttlMs": 30000 }),
                // Points back at a page already read: the listing ends.
                _ => json!({ "skills": [entry("skill://omega/SKILL.md", "")], "nextCursor": "b" }),
            })
        })
        .unwrap();
        assert_eq!(asked, vec![json!({}), json!({ "cursor": "b" }), json!({ "cursor": "c" })]);
        assert_eq!(labels(&list), ["alpha", "mid", "omega", "zeta"]);
        // The shortest TTL of its pages.
        assert!(!list.expired(list.read_at + Duration::from_secs(29)));
        assert!(list.expired(list.read_at + Duration::from_secs(30)));
    }

    #[test]
    fn a_listing_without_a_ttl_never_expires_and_pages_are_capped() {
        let mut calls = 0;
        let list = list_all::<String>("docs", |_| {
            calls += 1;
            Ok(json!({ "skills": [entry(&format!("skill://s{calls}/SKILL.md"), "")], "nextCursor": format!("c{calls}") }))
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
            .map(|i| Listed {
                name: format!("s{i:04}"),
                path: format!("s{i:04}"),
                uri: format!("skill://s{i:04}/SKILL.md"),
                description: String::new(),
            })
            .collect();
        let list = SkillList::from_pages("docs", vec![Page { skills, ..Default::default() }], Instant::now());
        assert_eq!(list.skills.len(), MAX_SKILLS);
        assert_eq!(list.skills.last().unwrap().name, format!("s{:04}", MAX_SKILLS - 1), "the first ones listed");
    }

    #[test]
    fn a_slot_runs_one_listing_at_a_time_and_a_failure_keeps_the_cadence() {
        let slot = SkillSlot::default();
        let now = Instant::now();
        assert!(!slot.due(now), "nothing to refresh before the first listing");
        assert!(slot.begin());
        assert!(!slot.begin(), "one listing at a time");
        let page = parse_page(&json!({ "skills": [entry("skill://a/SKILL.md", "")], "ttlMs": 0 }));
        assert!(slot.finish::<String>("docs", Ok(SkillList::from_pages("docs", vec![page], now))));
        assert_eq!(slot.skills().len(), 1);
        assert!(slot.due(Instant::now()), "a TTL of 0 has passed");
        assert!(slot.begin());
        assert!(!slot.due(Instant::now()), "not while a listing runs");
        // A failed refresh shows nothing and keeps the TTL it replaced.
        assert!(slot.finish("docs", Err::<SkillList, _>("timed out")));
        assert!(slot.skills().is_empty());
        assert!(slot.due(Instant::now()));

        // A first listing that fails is not tried again.
        let slot = SkillSlot::default();
        assert!(slot.begin());
        assert!(!slot.finish("docs", Err::<SkillList, _>("timed out")), "nothing shown changed");
        assert!(!slot.due(Instant::now() + Duration::from_secs(86_400)));
    }
}
