//! What `docker compose up` would start in a folder, read without running
//! anything (#1314): its services, and every host port they publish.
//!
//! Like [`grammar`](super::grammar), this is an allowlist and it fails
//! closed. A compose file is read by a small reader for the plain subset of
//! YAML ([`parse_yaml`]): block mappings and sequences, one-line flow
//! sequences of scalars, plain and quoted scalars, comments, and block
//! scalars (skipped). An anchor, an alias, a tag, a merge key, a flow
//! mapping, a multi-line scalar, a second document or a tab in the
//! indentation is refused, since Octopush would not read it as Docker does.
//! On the tree, only the keys below are accepted ([`SERVICE_KEYS`],
//! [`plan_of`]); any other key (`privileged`, `network_mode`, `pid`,
//! `extends`, `include`, `secrets`, `devices`, `cap_add`…) refuses the
//! recipe, because it isn't one of the keys, not because it is on a list.
//!
//! A container isn't confined by the app's sandbox, so a recipe is offered
//! only when what it mounts stays inside its folder (relative bind mounts
//! and build contexts, no link on the way) and every port it publishes is a
//! number, a range, or the workspace's own port (`${OCTOPUSH_PORT}`).

use std::path::Path;

/// A value of the YAML subset.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Node {
    Null,
    Scalar(String),
    /// A block scalar (`|`, `>`): its text isn't read.
    Block,
    Seq(Vec<Node>),
    Map(Vec<(String, Node)>),
}

impl Node {
    fn get(&self, key: &str) -> Option<&Node> {
        match self {
            Node::Map(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    fn scalar(&self) -> Option<&str> {
        match self {
            Node::Scalar(text) => Some(text),
            _ => None,
        }
    }
}

type Lines = Vec<(usize, String)>;

/// `text` without a trailing comment (` #…`), for text that isn't quoted. Pure.
fn uncommented(text: &str) -> &str {
    if text.starts_with('#') {
        return "";
    }
    match text.find(" #").into_iter().chain(text.find("\t#")).min() {
        Some(at) => text[..at].trim_end(),
        None => text.trim_end(),
    }
}

/// A quoted scalar at the start of `text` and what follows it. Only the
/// escapes `\\` and `\"` are read in double quotes, and `''` in single. Pure.
fn quoted(text: &str) -> Result<(String, &str), String> {
    let quote = text.chars().next().unwrap_or('"');
    let mut out = String::new();
    let mut chars = text.char_indices().skip(1).peekable();
    while let Some((at, c)) = chars.next() {
        if c == quote {
            if quote == '\'' && chars.peek().is_some_and(|(_, next)| *next == '\'') {
                chars.next();
                out.push('\'');
                continue;
            }
            return Ok((out, &text[at + 1..]));
        }
        if c == '\\' && quote == '"' {
            match chars.next() {
                Some((_, escaped @ ('\\' | '"'))) => out.push(escaped),
                _ => return Err("an escape in a quoted text".to_string()),
            }
            continue;
        }
        out.push(c);
    }
    Err("a quoted text that doesn't end on its line".to_string())
}

/// One scalar: quoted, or plain. `rest` must be nothing but a comment. Pure.
fn scalar(text: &str) -> Result<Node, String> {
    let text = text.trim();
    if text.starts_with(['"', '\'']) {
        let (value, rest) = quoted(text)?;
        if !uncommented(rest.trim_start()).is_empty() && !rest.trim_start().starts_with('#') {
            return Err("text after a closing quote".to_string());
        }
        return Ok(Node::Scalar(value));
    }
    let plain = uncommented(text);
    if plain.starts_with(['&', '*', '!', '|', '>', '%', '@', '`', '{', '[', '?']) {
        return Err(format!("a YAML form Octopush doesn't read ({})", plain.chars().take(12).collect::<String>()));
    }
    if plain.contains(": ") || plain.ends_with(':') {
        return Err("a value Octopush can't read as one text".to_string());
    }
    Ok(match plain {
        "" | "~" | "null" | "Null" | "NULL" => Node::Null,
        _ => Node::Scalar(plain.to_string()),
    })
}

/// A value on one line: a flow sequence of scalars, an empty flow mapping,
/// or a scalar. Pure.
fn value(text: &str) -> Result<Node, String> {
    let text = text.trim();
    if let Some(inner) = text.strip_prefix('[') {
        let mut items = Vec::new();
        let mut rest = inner.trim_start();
        loop {
            if let Some(after) = rest.strip_prefix(']') {
                if !uncommented(after.trim_start()).is_empty() {
                    return Err("text after a closing bracket".to_string());
                }
                return Ok(Node::Seq(items));
            }
            let (item, after) = if rest.starts_with(['"', '\'']) {
                let (text, after) = quoted(rest)?;
                (Node::Scalar(text), after)
            } else {
                let end = rest.find([',', ']']).ok_or_else(|| "a list that doesn't end on its line".to_string())?;
                let word = rest[..end].trim();
                if word.is_empty() || word.contains(['[', '{', '}', '#', '&', '*', '!']) || word.contains(": ") {
                    return Err("a list item Octopush doesn't read".to_string());
                }
                (Node::Scalar(word.to_string()), &rest[end..])
            };
            items.push(item);
            let after = after.trim_start();
            rest = match after.strip_prefix(',') {
                Some(next) => next.trim_start(),
                None if after.starts_with(']') => after,
                None => return Err("a list that doesn't end on its line".to_string()),
            };
        }
    }
    if text.starts_with('{') {
        return if uncommented(text) == "{}" { Ok(Node::Map(Vec::new())) } else { Err("a flow mapping ({…})".to_string()) };
    }
    scalar(text)
}

/// A mapping line split into its key and the text after the colon, or
/// `None` when the line is no `key: value`. Pure.
fn key_of(line: &str) -> Result<Option<(String, &str)>, String> {
    if line.starts_with(['"', '\'']) {
        let (key, rest) = quoted(line)?;
        return Ok(rest.strip_prefix(':').filter(|after| after.is_empty() || after.starts_with([' ', '\t'])).map(|after| (key, after)));
    }
    if let Some(at) = line.find(": ") {
        return Ok(Some((line[..at].to_string(), &line[at + 1..])));
    }
    let bare = uncommented(line);
    Ok(bare.strip_suffix(':').map(|key| (key.to_string(), "")))
}

/// The block that starts at `lines[*at]`, whose lines sit at `indent`.
fn block(lines: &mut [(usize, String)], at: &mut usize, indent: usize, depth: usize) -> Result<Node, String> {
    if depth > 24 {
        return Err("nesting deeper than Octopush reads".to_string());
    }
    let is_item = |text: &str| text == "-" || text.starts_with("- ");
    if is_item(&lines[*at].1) {
        let mut items = Vec::new();
        while *at < lines.len() && lines[*at].0 == indent && is_item(&lines[*at].1) {
            let rest = lines[*at].1[1..].to_string();
            let inner = rest.trim_start();
            if uncommented(inner).is_empty() {
                *at += 1;
                if *at < lines.len() && lines[*at].0 > indent {
                    let deeper = lines[*at].0;
                    items.push(block(lines, at, deeper, depth + 1)?);
                } else {
                    items.push(Node::Null);
                }
            } else if !inner.starts_with(['[', '{']) && key_of(inner)?.is_some() {
                // `- key: value`: a mapping that starts on the item's line.
                let column = indent + 1 + (rest.len() - inner.len());
                lines[*at] = (column, inner.to_string());
                items.push(block(lines, at, column, depth + 1)?);
            } else {
                items.push(value(inner)?);
                *at += 1;
            }
            if *at < lines.len() && lines[*at].0 > indent {
                return Err("a text continued on the next line".to_string());
            }
        }
        return Ok(Node::Seq(items));
    }
    let mut entries: Vec<(String, Node)> = Vec::new();
    while *at < lines.len() && lines[*at].0 == indent {
        let line = lines[*at].1.clone();
        if is_item(&line) {
            break;
        }
        let Some((key, rest)) = key_of(&line)? else { return Err("a line that is no key: value".to_string()) };
        let key = key.trim().to_string();
        if key.is_empty() || key == "<<" || key.starts_with(['&', '*', '!', '?', '[', '{', '-']) || key.contains(['"', '\'', '#']) {
            return Err(format!("a key Octopush doesn't read ({})", key.chars().take(20).collect::<String>()));
        }
        if entries.iter().any(|(k, _)| *k == key) {
            return Err(format!("the key {key} twice"));
        }
        let rest = rest.trim();
        *at += 1;
        let node = if uncommented(rest).is_empty() && !rest.starts_with(['"', '\'']) {
            match lines.get(*at) {
                Some((next, _)) if *next > indent => {
                    let deeper = *next;
                    block(lines, at, deeper, depth + 1)?
                }
                // A sequence may sit at its key's own indentation.
                Some((next, text)) if *next == indent && is_item(text) => block(lines, at, indent, depth + 1)?,
                _ => Node::Null,
            }
        } else if rest.starts_with(['|', '>']) {
            let header = uncommented(rest);
            if !header[1..].chars().all(|c| "+-123456789".contains(c)) {
                return Err("a block text Octopush doesn't read".to_string());
            }
            while *at < lines.len() && lines[*at].0 > indent {
                *at += 1;
            }
            Node::Block
        } else {
            let node = value(rest)?;
            if lines.get(*at).is_some_and(|(next, _)| *next > indent) {
                return Err("a text continued on the next line".to_string());
            }
            node
        };
        entries.push((key, node));
    }
    Ok(Node::Map(entries))
}

/// `text` as a tree, or why Octopush doesn't read it. The subset is the
/// module's; anything outside it is an error, never a guess. Pure.
pub fn parse_yaml(text: &str) -> Result<Node, String> {
    if text.starts_with('\u{feff}') {
        return Err("a byte-order mark".to_string());
    }
    let mut lines: Lines = Vec::new();
    for (number, raw) in text.lines().enumerate() {
        let body = raw.trim_start_matches(' ');
        if body.starts_with('\t') {
            return Err(format!("a tab in the indentation (line {})", number + 1));
        }
        let trimmed = body.trim_end();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed == "---" && lines.is_empty() {
            continue;
        }
        if trimmed.starts_with("---") || trimmed.starts_with("...") || trimmed.starts_with('%') {
            return Err(format!("a document marker or a directive (line {})", number + 1));
        }
        lines.push((raw.len() - body.len(), trimmed.to_string()));
    }
    if lines.is_empty() {
        return Ok(Node::Null);
    }
    let mut at = 0;
    let indent = lines[0].0;
    let node = block(&mut lines, &mut at, indent, 0)?;
    if at != lines.len() {
        return Err("indentation Octopush can't follow".to_string());
    }
    Ok(node)
}

// ─── The compose model ──────────────────────────────────────────────

/// A host port a service publishes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostPort {
    /// A number, or a range of them (first, last).
    Fixed(u16, u16),
    /// `${OCTOPUSH_PORT}`: the workspace's own port.
    Workspace,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Published {
    pub host: HostPort,
    /// The container's port, as written.
    pub container: String,
    /// The address it binds on the host: empty means every interface.
    pub address: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Service {
    pub name: String,
    /// `image nginx:1.27`, `builds ./api`.
    pub source: String,
    pub ports: Vec<Published>,
}

/// What `docker compose up` would start, as far as a recipe shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Plan {
    pub services: Vec<Service>,
    /// The `env_file`s its services read, relative to the folder. Hashed,
    /// never shown.
    pub env_files: Vec<String>,
    /// Folders and files it mounts or builds from, relative to the folder:
    /// none may be reached through a link.
    pub paths: Vec<String>,
    /// The compose files read.
    pub files: Vec<String>,
}

/// The compose files `docker compose up` reads in a folder: the first of
/// these that exists, with its override. All that exist are read and
/// checked, which can only refuse more.
pub const FILES: &[&str] = &[
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
    "compose.override.yaml",
    "compose.override.yml",
    "docker-compose.override.yaml",
    "docker-compose.override.yml",
];

/// The top-level keys read. `x-…` extension fields are inert without an
/// anchor, and anchors aren't read.
/// Not `name`: it names the compose project, and another project's name
/// would retarget that project's containers and volumes.
const TOP_KEYS: &[&str] = &["services", "version", "volumes", "networks"];

/// The service keys read. Every other key refuses the recipe. Not
/// `restart`: a container that Docker restarts outlives the recipe's Stop
/// and the app.
const SERVICE_KEYS: &[&str] = &[
    "image",
    "build",
    "command",
    "entrypoint",
    "environment",
    "env_file",
    "ports",
    "expose",
    "depends_on",
    "healthcheck",
    "volumes",
    "working_dir",
    "container_name",
    "labels",
    "networks",
    "profiles",
    "stdin_open",
    "tty",
    "init",
    "stop_signal",
    "stop_grace_period",
    "user",
    "hostname",
    "platform",
    "pull_policy",
    "shm_size",
    "mem_limit",
    "cpus",
];

/// A name compose and the dialog carry as it is: letters, digits, `._-`. Pure.
fn plain_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 100 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// A path inside the folder, as a mount or a build names it (`.`, `./api`,
/// `api/Dockerfile`): relative, no `..`, plain names (a leading dot
/// allowed). The path without its `./`, or `None`. Pure.
fn inside(path: &str) -> Option<String> {
    let path = path.trim_end_matches('/');
    let path = if path == "." { "" } else { path.strip_prefix("./").unwrap_or(path) };
    let plain = |part: &str| !part.is_empty() && part != "." && part != ".." && part.len() <= 100 && part.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    (path.is_empty() || path.split('/').all(plain)).then(|| path.to_string())
}

/// Only the keys of `allowed` (and `x-…`), or which key isn't read. Pure.
fn only_keys(node: &Node, allowed: &[&str], place: &str) -> Result<(), String> {
    let Node::Map(entries) = node else { return Ok(()) };
    match entries.iter().find(|(key, _)| !allowed.contains(&key.as_str()) && !key.starts_with("x-")) {
        Some((key, _)) => Err(format!("{place} has a key Octopush doesn't read ({})", key.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(40).collect::<String>())),
        None => Ok(()),
    }
}

const WORKSPACE_NAMES: [&str; 2] = ["${OCTOPUSH_PORT}", "$OCTOPUSH_PORT"];

/// A host port as written: a number, a range, or the workspace's port. Pure.
fn host_port(text: &str) -> Option<HostPort> {
    if WORKSPACE_NAMES.contains(&text) {
        return Some(HostPort::Workspace);
    }
    let number = |t: &str| (!t.is_empty() && t.len() <= 5 && t.chars().all(|c| c.is_ascii_digit())).then(|| t.parse::<u16>().ok()).flatten().filter(|p| *p > 0);
    match text.split_once('-') {
        Some((first, last)) => Some(HostPort::Fixed(number(first)?, number(last)?)).filter(|p| matches!(p, HostPort::Fixed(a, b) if a <= b)),
        None => number(text).map(|p| HostPort::Fixed(p, p)),
    }
}

/// A host address as written (`127.0.0.1`, `::1`), or `None`. Pure.
fn address(text: &str) -> Option<String> {
    (!text.is_empty() && text.len() <= 45 && text.chars().all(|c| c.is_ascii_hexdigit() || ".:".contains(c))).then(|| text.to_string())
}

/// One `ports` entry, short or long. A port Docker would pick, or one
/// Octopush can't tell, is an error. Pure.
fn published(entry: &Node, service: &str) -> Result<Published, String> {
    let digits = |t: &str| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit() || c == '-');
    let unreadable = |what: &str| format!("service {service} publishes a port Octopush can't tell ({})", what.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(40).collect::<String>());
    match entry {
        Node::Scalar(text) => {
            let spec = text.split_once('/').map_or(text.as_str(), |(spec, _)| spec);
            if text.split_once('/').is_some_and(|(_, protocol)| !matches!(protocol, "tcp" | "udp" | "sctp")) {
                return Err(unreadable(text));
            }
            // The workspace's port holds no colon once it is set aside.
            let marked = WORKSPACE_NAMES.iter().fold(spec.to_string(), |s, name| s.replace(name, "W"));
            if marked.contains('$') {
                return Err(format!("{}: only ${{OCTOPUSH_PORT}} is read there", unreadable(text)));
            }
            let (ip, rest) = match marked.strip_prefix('[').and_then(|r| r.split_once("]:")) {
                Some((ip, rest)) => (Some(ip.to_string()), rest.to_string()),
                None => (None, marked.clone()),
            };
            let parts: Vec<&str> = rest.split(':').collect();
            let (ip, host, container) = match (ip, parts.as_slice()) {
                (None, [container]) if digits(container) => {
                    return Err(format!("service {service} publishes container port {container} on a host port Docker picks"));
                }
                (None, [host, container]) => (None, *host, *container),
                (None, [ip, host, container]) => (Some(ip.to_string()), *host, *container),
                (Some(ip), [host, container]) => (Some(ip), *host, *container),
                _ => return Err(unreadable(text)),
            };
            let host = if host == "W" { Some(HostPort::Workspace) } else { host_port(host) };
            let ip = match ip {
                Some(ip) => Some(address(&ip).ok_or_else(|| unreadable(text))?),
                None => None,
            };
            match host {
                Some(host) if digits(container) => Ok(Published { host, container: container.to_string(), address: ip.unwrap_or_default() }),
                _ => Err(unreadable(text)),
            }
        }
        Node::Map(_) => {
            only_keys(entry, &["target", "published", "host_ip", "protocol", "mode", "name", "app_protocol"], &format!("a port of service {service}"))?;
            let text = |key: &str| entry.get(key).and_then(Node::scalar);
            let container = text("target").filter(|t| digits(t)).ok_or_else(|| unreadable("its target"))?;
            let Some(host) = text("published") else {
                return Err(format!("service {service} publishes container port {container} on a host port Docker picks"));
            };
            let host = host_port(host).ok_or_else(|| unreadable(host))?;
            let ip = match entry.get("host_ip") {
                None | Some(Node::Null) => String::new(),
                Some(node) => node.scalar().and_then(address).ok_or_else(|| unreadable("its host_ip"))?,
            };
            if text("mode").is_some_and(|m| !matches!(m, "host" | "ingress")) || text("protocol").is_some_and(|p| !matches!(p, "tcp" | "udp" | "sctp")) {
                return Err(unreadable("its mode or protocol"));
            }
            Ok(Published { host, container: container.to_string(), address: ip })
        }
        _ => Err(unreadable("an entry that is no text")),
    }
}

/// One `volumes` entry of a service: a named volume, an anonymous one, or
/// a bind mount of a path inside the folder (added to `paths`). Pure.
fn mount(entry: &Node, service: &str, paths: &mut Vec<String>) -> Result<(), String> {
    let outside = |what: &str| format!("service {service} mounts something outside the folder, or that Octopush can't tell ({})", what.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(60).collect::<String>());
    let mut bind = |source: &str| -> Result<(), String> {
        let path = inside(source).ok_or_else(|| outside(source))?;
        if !paths.contains(&path) {
            paths.push(path);
        }
        Ok(())
    };
    match entry {
        Node::Scalar(text) => {
            let parts: Vec<&str> = text.split(':').collect();
            match parts.as_slice() {
                [target] if target.starts_with('/') && !target.contains('$') => Ok(()),
                [source, target] | [source, target, _] if target.starts_with('/') && !text.contains('$') => {
                    if source.starts_with('.') {
                        bind(source)
                    } else if plain_name(source) {
                        Ok(())
                    } else {
                        Err(outside(text))
                    }
                }
                _ => Err(outside(text)),
            }
        }
        Node::Map(_) => {
            only_keys(entry, &["type", "source", "target", "read_only", "consistency"], &format!("a volume of service {service}"))?;
            let source = entry.get("source").and_then(Node::scalar).unwrap_or("");
            match entry.get("type").and_then(Node::scalar) {
                Some("tmpfs") => Ok(()),
                Some("volume") if source.is_empty() || plain_name(source) => Ok(()),
                Some("bind") if source.starts_with('.') => bind(source),
                _ => Err(outside(source)),
            }
        }
        _ => Err(outside("an entry that is no text")),
    }
}

/// A service's `build`, as `builds <context>`, its context and Dockerfile
/// added to `paths`. Pure.
fn build(node: &Node, service: &str, paths: &mut Vec<String>) -> Result<String, String> {
    let outside = |what: &str| format!("service {service} builds from outside the folder, or from something Octopush can't tell ({})", what.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(60).collect::<String>());
    let (context, dockerfile) = match node {
        Node::Scalar(context) => (context.as_str(), None),
        Node::Map(_) => {
            only_keys(node, &["context", "dockerfile", "args", "target", "labels"], &format!("the build of service {service}"))?;
            (node.get("context").and_then(Node::scalar).unwrap_or("."), node.get("dockerfile").and_then(Node::scalar))
        }
        _ => return Err(outside("a build that is no text")),
    };
    let context_path = inside(context).ok_or_else(|| outside(context))?;
    let mut add = |path: String| {
        if !paths.contains(&path) {
            paths.push(path);
        }
    };
    if let Some(file) = dockerfile {
        let file = inside(file).filter(|f| !f.is_empty()).ok_or_else(|| outside(file))?;
        add(if context_path.is_empty() { file } else { format!("{context_path}/{file}") });
    }
    add(context_path.clone());
    Ok(format!("builds {}", if context_path.is_empty() { ".".to_string() } else { format!("./{context_path}") }))
}

/// One compose file's part of the plan, merged into `plan`, or why it
/// isn't read. `file` names it in a refusal. Pure.
pub fn plan_of(file: &str, text: &str, plan: &mut Plan) -> Result<(), String> {
    if crate::workspace_setup::hides_characters(text) {
        return Err(format!("{file} holds a character that can hide what it says"));
    }
    let root = parse_yaml(text).map_err(|why| format!("{file} holds {why}, which Octopush doesn't read in a compose file"))?;
    let refuse = |why: String| format!("{file}: {why}");
    if !matches!(root, Node::Map(_)) {
        return Err(refuse("it is no mapping".to_string()));
    }
    only_keys(&root, TOP_KEYS, "the file").map_err(refuse)?;
    // A top-level volume or network may only be a plain one of the
    // project's own: a driver or an external one can reach the host.
    for (key, allowed) in [("volumes", &["labels"][..]), ("networks", &["internal", "attachable", "labels"][..])] {
        match root.get(key) {
            None | Some(Node::Null) => {}
            Some(Node::Map(entries)) => {
                for (name, entry) in entries {
                    if !plain_name(name) || !matches!(entry, Node::Null | Node::Map(_)) {
                        return Err(refuse(format!("a {key} entry Octopush doesn't read")));
                    }
                    only_keys(entry, allowed, &format!("its {key} entry {name}")).map_err(refuse)?;
                }
            }
            Some(_) => return Err(refuse(format!("{key} that is no mapping"))),
        }
    }
    let services = match root.get("services") {
        Some(Node::Map(services)) => services,
        None | Some(Node::Null) => return Ok(()),
        Some(_) => return Err(refuse("services that is no mapping".to_string())),
    };
    for (name, service) in services {
        if !plain_name(name) {
            return Err(refuse("a service name Octopush doesn't read".to_string()));
        }
        if !matches!(service, Node::Map(_)) {
            return Err(refuse(format!("service {name} is no mapping")));
        }
        only_keys(service, SERVICE_KEYS, &format!("service {name}")).map_err(refuse)?;
        let mut source = Vec::new();
        match service.get("image") {
            None | Some(Node::Null) => {}
            Some(Node::Scalar(image)) => source.push(format!("image {}", image.chars().filter(|c| c.is_ascii_graphic() || *c == ' ').take(80).collect::<String>())),
            Some(_) => return Err(refuse(format!("service {name} has an image that is no text"))),
        }
        if let Some(node) = service.get("build").filter(|n| **n != Node::Null) {
            source.push(build(node, name, &mut plan.paths).map_err(refuse)?);
        }
        let mut ports = Vec::new();
        match service.get("ports") {
            None | Some(Node::Null) => {}
            Some(Node::Seq(entries)) => {
                for entry in entries {
                    ports.push(published(entry, name).map_err(refuse)?);
                }
            }
            Some(_) => return Err(refuse(format!("service {name} has ports that are no list"))),
        }
        match service.get("volumes") {
            None | Some(Node::Null) => {}
            Some(Node::Seq(entries)) => {
                for entry in entries {
                    mount(entry, name, &mut plan.paths).map_err(refuse)?;
                }
            }
            Some(_) => return Err(refuse(format!("service {name} has volumes that are no list"))),
        }
        let env_files: Vec<&Node> = match service.get("env_file") {
            None | Some(Node::Null) => Vec::new(),
            Some(Node::Seq(entries)) => entries.iter().collect(),
            Some(one) => vec![one],
        };
        for entry in env_files {
            let path = match entry {
                Node::Scalar(path) => Some(path.as_str()),
                Node::Map(_) => {
                    only_keys(entry, &["path", "required"], &format!("an env_file of service {name}")).map_err(refuse)?;
                    entry.get("path").and_then(Node::scalar)
                }
                _ => None,
            };
            let path = path.and_then(inside).filter(|p| !p.is_empty()).ok_or_else(|| refuse(format!("service {name} reads an env_file outside the folder, or that Octopush can't tell")))?;
            if !plan.env_files.contains(&path) {
                plan.env_files.push(path);
            }
        }
        let source = if source.is_empty() { "no image named".to_string() } else { source.join(", ") };
        match plan.services.iter_mut().find(|s| s.name == *name) {
            // An override adds to the service of the same name.
            Some(known) => {
                known.source = format!("{}; {source}", known.source);
                known.ports.extend(ports);
            }
            None => plan.services.push(Service { name: name.clone(), source, ports }),
        }
    }
    Ok(())
}

/// Why a compose `.env` stops the recipe, or `None`: `COMPOSE_` or
/// `DOCKER_` appears in it, anywhere, in any case. Such a variable changes
/// which files, project or daemon compose uses, and Octopush doesn't parse
/// the file to tell a setting from a comment or a value (an `export` and a
/// tab, a quoted name, a continued line): it fails closed. Nothing of the
/// file is shown. Pure.
pub fn env_refusal(text: &str) -> Option<String> {
    let upper = text.to_ascii_uppercase();
    (upper.contains("COMPOSE_") || upper.contains("DOCKER_"))
        .then(|| ".env mentions COMPOSE_ or DOCKER_, and such a variable changes what docker compose reads or where it runs".to_string())
}

/// Whether `dir` holds a compose file `docker compose up` would read.
pub fn present(dir: &Path) -> bool {
    FILES[..4].iter().any(|name| std::fs::symlink_metadata(dir.join(name)).is_ok())
}

/// What `docker compose up` would start in `dir`, or why Octopush doesn't
/// offer or run it: a compose file that is a link, too large, or outside
/// what this module reads; a `.env` that redirects compose; a mount or a
/// build context reached through a link. Reads files, runs nothing.
pub fn read(dir: &Path) -> Result<Plan, String> {
    let mut plan = Plan::default();
    for name in FILES {
        let path = dir.join(name);
        if std::fs::symlink_metadata(&path).is_err() {
            continue;
        }
        let text = super::read_small(&path).ok_or_else(|| format!("{name} is a link, too large or not text, so Octopush can't read what compose would start"))?;
        plan_of(name, &text, &mut plan)?;
        plan.files.push(name.to_string());
    }
    if plan.services.is_empty() {
        return Err("its compose file names no service Octopush can read".to_string());
    }
    let env = dir.join(".env");
    if std::fs::symlink_metadata(&env).is_ok() {
        let text = super::read_small(&env).ok_or_else(|| ".env is a link, too large or not text, and compose reads it".to_string())?;
        if let Some(why) = env_refusal(&text) {
            return Err(why);
        }
    }
    // Docker follows a link when it mounts or builds: none on the way.
    for path in plan.paths.iter().chain(&plan.env_files).filter(|p| !p.is_empty()) {
        let mut at = dir.to_path_buf();
        for part in path.split('/') {
            at.push(part);
            if std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!("{path} is reached through a link, and a container would follow it out of the folder"));
            }
        }
    }
    Ok(plan)
}

/// One line per service for the confirm step: what it runs from and every
/// port it publishes. Pure.
pub fn shown(plan: &Plan) -> Vec<String> {
    plan.services
        .iter()
        .map(|service| {
            let ports: Vec<String> = service
                .ports
                .iter()
                .map(|p| {
                    let host = match p.host {
                        HostPort::Workspace => "the workspace's port".to_string(),
                        HostPort::Fixed(a, b) if a == b => format!("port {a}"),
                        HostPort::Fixed(a, b) => format!("ports {a}-{b}"),
                    };
                    let on = if p.address.is_empty() || p.address == "0.0.0.0" || p.address == "::" { "every interface".to_string() } else { p.address.clone() };
                    format!("{host} on {on} (container {})", p.container)
                })
                .collect();
            let publishes = if ports.is_empty() { "publishes no port".to_string() } else { format!("publishes {}", ports.join(", ")) };
            format!("compose service {}: {}; {publishes}", service.name, service.source)
        })
        .collect()
}

/// Why the ports `plan` publishes keep it from running in a workspace
/// whose block is `first..=last`, or `None`: every published port must be
/// one of the block's. Pure.
pub fn outside_block(plan: &Plan, block: Option<(u16, u16)>) -> Option<String> {
    for service in &plan.services {
        for port in &service.ports {
            let Some((first, last)) = block else {
                return Some(format!("service {} publishes a port, and this workspace has no ports to check it against", service.name));
            };
            if let HostPort::Fixed(a, b) = port.host {
                if a < first || b > last {
                    let named = if a == b { format!("port {a}") } else { format!("ports {a}-{b}") };
                    return Some(format!(
                        "service {} publishes {named}, outside this workspace's ports ({first}\u{2013}{last}). Publish it on the workspace's port (\"${{OCTOPUSH_PORT}}:{}\") or on one of those",
                        service.name, port.container
                    ));
                }
            }
        }
    }
    None
}

/// The port a compose recipe is opened on: the workspace's when a service
/// publishes it (or none publishes any), else the first number. Pure.
pub fn first_port(plan: &Plan) -> Option<u16> {
    let mut ports = plan.services.iter().flat_map(|s| &s.ports);
    if plan.services.iter().flat_map(|s| &s.ports).any(|p| p.host == HostPort::Workspace) {
        return None;
    }
    ports.find_map(|p| match p.host {
        HostPort::Fixed(a, _) => Some(a),
        HostPort::Workspace => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(text: &str) -> Result<Plan, String> {
        let mut plan = Plan::default();
        plan_of("compose.yaml", text, &mut plan).map(|()| plan)
    }

    const WEB: &str = "services:\n  web:\n    build: .\n    ports:\n      - \"${OCTOPUSH_PORT}:3000\"\n    volumes:\n      - ./src:/app/src\n      - data:/var/lib/data\n    env_file: .env.web\n  db:\n    image: postgres:16 # the database\n    environment:\n      POSTGRES_PASSWORD: example\n    ports: [\"127.0.0.1:40021:5432\"]\nvolumes:\n  data:\n";

    #[test]
    fn a_plain_compose_file_names_its_services_and_every_published_port() {
        let plan = plan(WEB).unwrap();
        assert_eq!(plan.services.len(), 2);
        assert_eq!(plan.services[0], Service {
            name: "web".into(),
            source: "builds .".into(),
            ports: vec![Published { host: HostPort::Workspace, container: "3000".into(), address: String::new() }],
        });
        assert_eq!(plan.services[1].ports, [Published { host: HostPort::Fixed(40021, 40021), container: "5432".into(), address: "127.0.0.1".into() }]);
        assert_eq!(plan.env_files, [".env.web"]);
        assert_eq!(plan.paths, ["", "src"]);
        let shown = shown(&plan);
        assert_eq!(shown[0], "compose service web: builds .; publishes the workspace's port on every interface (container 3000)");
        assert_eq!(shown[1], "compose service db: image postgres:16; publishes port 40021 on 127.0.0.1 (container 5432)");
        assert_eq!(first_port(&plan), None);
        // Inside the block it runs; outside it, or without one, it doesn't.
        assert_eq!(outside_block(&plan, Some((40020, 40029))), None);
        let why = outside_block(&plan, Some((40030, 40039))).unwrap();
        assert!(why.contains("service db publishes port 40021, outside this workspace's ports (40030\u{2013}40039)"), "{why}");
        assert!(outside_block(&plan, None).unwrap().contains("no ports to check it against"));
    }

    #[test]
    fn every_way_to_write_a_port_is_read_or_refused() {
        let one = |entry: &str| plan(&format!("services:\n  web:\n    image: nginx\n    ports:\n{entry}\n")).map(|p| p.services[0].ports.clone());
        let fixed = |a, b, container: &str, address: &str| Published { host: HostPort::Fixed(a, b), container: container.into(), address: address.into() };
        assert_eq!(one("      - \"8080:80\""), Ok(vec![fixed(8080, 8080, "80", "")]));
        assert_eq!(one("      - 8080:80"), Ok(vec![fixed(8080, 8080, "80", "")]));
        assert_eq!(one("      - '8080-8081:80-81/tcp'"), Ok(vec![fixed(8080, 8081, "80-81", "")]));
        assert_eq!(one("      - 127.0.0.1:8080:80/udp"), Ok(vec![fixed(8080, 8080, "80", "127.0.0.1")]));
        assert_eq!(one("      - \"[::1]:8080:80\""), Ok(vec![fixed(8080, 8080, "80", "::1")]));
        assert_eq!(one("      - \"$OCTOPUSH_PORT:80\"").unwrap()[0].host, HostPort::Workspace);
        assert_eq!(one("      - target: 80\n        published: \"8080\"\n        host_ip: 127.0.0.1"), Ok(vec![fixed(8080, 8080, "80", "127.0.0.1")]));
        assert_eq!(one("      - target: 80\n        published: 8080-8082"), Ok(vec![fixed(8080, 8082, "80", "")]));
        for (entry, why) in [
            ("      - \"80\"", "a host port Docker picks"),
            ("      - 80", "a host port Docker picks"),
            ("      - target: 80", "a host port Docker picks"),
            ("      - \"${WEB_PORT}:80\"", "only ${OCTOPUSH_PORT} is read there"),
            ("      - \"${OCTOPUSH_PORT:-3000}:80\"", "can't tell"),
            ("      - \"${OCTOPUSH_PORT}0:80\"", "can't tell"),
            ("      - \"8080:80/weird\"", "can't tell"),
            ("      - \"0:80\"", "can't tell"),
            ("      - \"99999:80\"", "can't tell"),
            ("      - \"8081-8080:80\"", "can't tell"),
            ("      - \"host:8080:80\"", "can't tell"),
            ("      - \"1:2:3:4\"", "can't tell"),
            ("      - target: 80\n        published: 8080\n        mode: weird", "can't tell"),
            ("      - target: 80\n        published: 8080\n        extra: 1", "a key Octopush doesn't read (extra)"),
            ("      - [8080, 80]", "can't tell"),
        ] {
            let refused = one(entry).unwrap_err();
            assert!(refused.contains(why), "{entry}: {refused}");
        }
        assert!(plan("services:\n  web:\n    ports: 8080:80\n").unwrap_err().contains("no list"));
    }

    #[test]
    fn a_key_or_a_mount_outside_what_is_read_refuses_the_file() {
        let service = |body: &str| plan(&format!("services:\n  web:\n    image: nginx\n{body}\n")).map(|_| ());
        for ok in [
            "    command: [\"nginx\", \"-g\", \"daemon off;\"]",
            "    command: |\n      echo \"a: b\" && *x &y\n      nginx",
            "    healthcheck:\n      test: [\"CMD\", \"true\"]\n      interval: 5s",
            "    volumes:\n      - ./site:/usr/share/nginx/html:ro\n      - cache:/cache\n      - /tmp/anonymous\n      - type: bind\n        source: ./conf\n        target: /etc/conf",
            "    depends_on:\n    - db\n    stop_signal: SIGINT",
            "    x-note: anything",
            "    environment:\n      - A=b\n      - C=${D}",
            "    build:\n      context: ./api\n      dockerfile: Dockerfile.dev\n      args:\n        A: b",
        ] {
            assert_eq!(service(ok), Ok(()), "{ok}");
        }
        for (body, why) in [
            ("    privileged: true", "a key Octopush doesn't read (privileged)"),
            ("    restart: always", "(restart)"),
            ("    restart: unless-stopped", "(restart)"),
            ("    network_mode: host", "(network_mode)"),
            ("    pid: host", "(pid)"),
            ("    ipc: host", "(ipc)"),
            ("    cap_add: [SYS_ADMIN]", "(cap_add)"),
            ("    devices: [\"/dev/sda:/dev/sda\"]", "(devices)"),
            ("    security_opt: [seccomp=unconfined]", "(security_opt)"),
            ("    extends:\n      file: other.yaml\n      service: web", "(extends)"),
            ("    volumes_from: [other]", "(volumes_from)"),
            ("    secrets: [key]", "(secrets)"),
            ("    userns_mode: host", "(userns_mode)"),
            ("    volumes:\n      - /:/host", "mounts something outside the folder"),
            ("    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock", "mounts something outside the folder"),
            ("    volumes:\n      - ../:/up", "mounts something outside the folder"),
            ("    volumes:\n      - ./a/../../b:/up", "mounts something outside the folder"),
            ("    volumes:\n      - ~/.ssh:/ssh", "mounts something outside the folder"),
            ("    volumes:\n      - ${HOME}:/home", "mounts something outside the folder"),
            ("    volumes:\n      - $PWD/x:/x", "mounts something outside the folder"),
            ("    volumes:\n      - type: bind\n        source: /etc\n        target: /etc", "mounts something outside the folder"),
            ("    volumes:\n      - type: bind\n        source: ./x\n        target: /x\n        bind:\n          propagation: shared", "(bind)"),
            ("    build: ..", "builds from outside the folder"),
            ("    build: https://example.com/repo.git", "builds from outside the folder"),
            ("    build:\n      context: .\n      dockerfile: ../Dockerfile", "builds from outside the folder"),
            ("    build:\n      context: .\n      ssh: [default]", "(ssh)"),
            ("    build:\n      context: .\n      network: host", "(network)"),
            ("    env_file: ../secrets.env", "env_file outside the folder"),
            ("    env_file: [/etc/environment]", "env_file outside the folder"),
        ] {
            let refused = service(body).unwrap_err();
            assert!(refused.contains(why), "{body}: {refused}");
        }
        for (text, why) in [
            ("include:\n  - other.yaml\nservices:\n  web:\n    image: nginx\n", "(include)"),
            // A project name would retarget another project's containers and volumes.
            ("name: someone-elses-project\nservices:\n  web:\n    image: nginx\n", "the file has a key Octopush doesn't read (name)"),
            ("secrets:\n  key:\n    file: /etc/key\nservices: {}\n", "(secrets)"),
            ("services:\n  web:\n    image: nginx\nnetworks:\n  default:\n    name: host\n    external: true\n", "(name)"),
            ("services:\n  web:\n    image: nginx\nnetworks:\n  lan:\n    driver: macvlan\n", "(driver)"),
            ("services:\n  web:\n    image: nginx\nvolumes:\n  root:\n    driver_opts:\n      device: /\n", "(driver_opts)"),
            ("services:\n  web:\n    image: nginx\nvolumes:\n  old:\n    external: true\n", "(external)"),
            ("services:\n  \"we b\":\n    image: nginx\n", "a service name"),
            ("- a\n- b\n", "no mapping"),
        ] {
            let refused = plan(text).unwrap_err();
            assert!(refused.contains(why), "{text}: {refused}");
        }
    }

    #[test]
    fn yaml_outside_the_plain_subset_is_never_guessed_at() {
        for (text, why) in [
            ("x-base: &base\n  image: nginx\nservices:\n  web: *base\n", "a YAML form"),
            ("services:\n  web:\n    <<: {image: nginx}\n", "a key Octopush doesn't read (<<)"),
            ("services:\n  web:\n    image: !!str nginx\n", "a YAML form"),
            ("services:\n  web: {image: nginx, privileged: true}\n", "a flow mapping"),
            ("services:\n  web:\n    image: nginx\n    ports: [\"8080:80\",\n      \"9090:90\"]\n", "doesn't end on its line"),
            ("services:\n  web:\n    image: nginx\n    command: run\n      this\n", "continued on the next line"),
            ("services:\n  web:\n    image: nginx\n    image: other\n", "the key image twice"),
            ("services:\n  web:\n    image: \"ngi\\u006ex\"\n", "an escape"),
            ("services:\n  web:\n    image: \"nginx\n", "doesn't end on its line"),
            ("services:\n  web:\n\timage: nginx\n", "a tab in the indentation"),
            ("services:\n  web:\n    image: nginx\n---\nservices:\n  web:\n    privileged: true\n", "a document marker"),
            ("%YAML 1.2\nservices: {}\n", "a document marker or a directive"),
            ("services:\n  web:\n    image: nginx\n   ports: [\"1:1\"]\n", "indentation Octopush can't follow"),
            ("services:\n  web:\n    ? complex\n    : value\n", "no key: value"),
            ("services:\n  web:\n    image: nginx\n    ports:\n      - \"8080:80\" extra\n", "text after a closing quote"),
        ] {
            let refused = plan(text).unwrap_err();
            assert!(refused.contains(why), "{text:?}: {refused}");
        }
        assert_eq!(parse_yaml("\u{feff}services: {}\n"), Err("a byte-order mark".to_string()));
        assert!(plan("\u{feff}services: {}\n").is_err());
        // A character that can hide what the file says.
        assert!(plan("services:\n  web:\n    image: nginx\u{202e}\n").unwrap_err().contains("can hide what it says"));
        // What is read, is read as written.
        let tree = parse_yaml("---\na: 'it''s' # c\nb:\n- \"x # y\"\n- k: v\n  l: [1, \"2,3\", three]\nc: >-\n  folded: text\n\n  more\nd:\n").unwrap();
        let text = |s: &str| Node::Scalar(s.to_string());
        assert_eq!(tree, Node::Map(vec![
            ("a".into(), text("it's")),
            ("b".into(), Node::Seq(vec![text("x # y"), Node::Map(vec![("k".into(), text("v")), ("l".into(), Node::Seq(vec![text("1"), text("2,3"), text("three")]))])])),
            ("c".into(), Node::Block),
            ("d".into(), Node::Null),
        ]));
    }

    #[test]
    fn an_override_adds_its_ports_and_a_redirecting_env_or_a_link_stops_it() {
        let ws = tempfile::TempDir::new().unwrap();
        let write = |name: &str, text: &str| std::fs::write(ws.path().join(name), text).unwrap();
        assert!(!present(ws.path()));
        write("docker-compose.yml", "services:\n  web:\n    image: nginx\n    ports:\n      - \"${OCTOPUSH_PORT}:80\"\n    volumes:\n      - ./site:/site\n");
        assert!(present(ws.path()));
        assert_eq!(read(ws.path()).unwrap().services[0].ports.len(), 1);
        // The override compose merges is checked with it.
        write("docker-compose.override.yml", "services:\n  web:\n    ports:\n      - \"5432:5432\"\n");
        let plan = read(ws.path()).unwrap();
        assert_eq!((plan.services.len(), plan.services[0].ports.len(), plan.files.len()), (1, 2, 2));
        assert!(outside_block(&plan, Some((40020, 40029))).unwrap().contains("port 5432"));
        assert_eq!(first_port(&plan), None);
        write("docker-compose.override.yml", "services:\n  web:\n    privileged: true\n");
        assert!(read(ws.path()).unwrap_err().contains("docker-compose.override.yml: service web has a key Octopush doesn't read (privileged)"));
        std::fs::remove_file(ws.path().join("docker-compose.override.yml")).unwrap();
        // A .env that redirects compose: named by its variable, never shown.
        write(".env", "TOKEN=s3cret\nexport COMPOSE_FILE=other.yaml\n");
        let why = read(ws.path()).unwrap_err();
        assert!(why.contains(".env mentions COMPOSE_ or DOCKER_") && !why.contains("s3cret") && !why.contains("other.yaml"), "{why}");
        write(".env", "TOKEN=s3cret\n");
        assert!(read(ws.path()).is_ok());
        // However it is written: a tab after export, quotes, a comment, another case.
        for text in ["export\tCOMPOSE_FILE=other.yaml\n", "  DOCKER_HOST=tcp://x\n", "export  'COMPOSE_PROFILES'=x\n", "A=b \\\nCOMPOSE_FILE=x\n", "# COMPOSE_FILE=x\n", "compose_file=x\n", "A=${DOCKER_HOST}\n"] {
            assert!(env_refusal(text).is_some(), "{text:?}");
        }
        assert_eq!(env_refusal("TOKEN=abc\nPORT=3000\n"), None);
        // A mount reached through a link would leave the folder.
        let outside = tempfile::TempDir::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), ws.path().join("site")).unwrap();
        assert!(read(ws.path()).unwrap_err().contains("site is reached through a link"));
        std::fs::remove_file(ws.path().join("site")).unwrap();
        // A compose file that is a link isn't read.
        std::fs::remove_file(ws.path().join("docker-compose.yml")).unwrap();
        std::fs::write(outside.path().join("c.yml"), "services:\n  web:\n    image: nginx\n").unwrap();
        std::os::unix::fs::symlink(outside.path().join("c.yml"), ws.path().join("compose.yaml")).unwrap();
        assert!(read(ws.path()).unwrap_err().contains("compose.yaml is a link"));
    }
}
