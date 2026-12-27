//! What a shell command can prove about the checks it runs (#1483).
//!
//! One rule: a result is stated only when the command's exit status proves
//! it. Quoted text and comments run nothing. What this reader can't follow
//! (a here-document, `$(…)`, `eval`, a loop, an unclosed quote) is unknown
//! for every check it mentions, never a pass. It is not a shell: it knows
//! the few constructs agents chain checks with, and gives up on the rest.

use super::{CheckClass, CLASSES};
use crate::secret_scan::KnownSecret;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};
use std::sync::Arc;

/// The longest command read. A longer one is unknown.
pub const MAX_COMMAND: usize = 16 * 1024;
/// How deep `( … )`, `{ … }` and `bash -c '…'` may nest.
const MAX_DEPTH: usize = 6;
/// The most commands read in one call.
const MAX_COMMANDS: usize = 200;
/// The most commands whose own result can go either way: every outcome of
/// theirs is tried, so this bounds the work.
const MAX_VARYING: usize = 10;
/// How many commands may start another (`xargs xargs …`).
const MAX_STARTED: usize = 4;
/// The most of a command the journal's hint is taken from, its length, and
/// the length of a label.
const HINT_FROM: usize = 4096;
const HINT_CHARS: usize = 120;
const LABEL_CHARS: usize = 80;

/// Whether a command changes the worktree's files.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Edits {
    #[default]
    No,
    /// It can't be told: a script, a move, a removal.
    Maybe,
    Yes,
}

impl Edits {
    fn none(&self) -> bool {
        *self == Edits::No
    }
}

/// One class of check a command ran, and what its exit status proves.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Ran {
    pub class: CheckClass,
    /// The command that runs the check, redacted and short, for the tooltip.
    #[serde(default)]
    pub label: String,
    /// Exit 0 proves every command of the class passed.
    #[serde(default)]
    pub pass: bool,
    /// Any other exit proves one of them failed.
    #[serde(default)]
    pub fail: bool,
    /// Except 1: a file may not have opened, with the errors sent away.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unopened: bool,
    /// The call's time is this check's own.
    #[serde(default)]
    pub alone: bool,
    /// What the rest of the command does to the files after the check.
    #[serde(default, skip_serializing_if = "Edits::none")]
    pub then_edits: Edits,
    /// Why the exit status proves neither, when it is one of [`Hidden`]'s.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<Hidden>,
}

/// Why a check's result can't be read (#1920): the hand-off's tooltip says it.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Hidden {
    /// It is in a pipe without `pipefail`: the command's exit status isn't
    /// the check's own.
    Piped,
    /// It ran in the background, so its result never came back.
    Background,
    /// The command, or what came back from it, couldn't be read.
    Unread,
}

/// What the journal keeps of a shell call, in place of the command.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Facts {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<Ran>,
    /// Classes it may have run out of sight (a script, a compile step).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub maybe: Vec<CheckClass>,
    #[serde(skip_serializing_if = "Edits::none")]
    pub edits: Edits,
}

/// What a command is read against: the stage's worktree, and the credentials
/// its label must not show.
#[derive(Clone, Debug, Default)]
pub struct Scope {
    worktree: Option<String>,
    known: Arc<Vec<KnownSecret>>,
}

impl Scope {
    pub fn new(worktree: &Path, known: Vec<KnownSecret>) -> Self {
        Self { worktree: Some(worktree.to_string_lossy().into_owned()), known: Arc::new(known) }
    }

    /// A command's first line, for the journal. The source is redacted by the
    /// secret guard as it was written, quotes and all, and only then cut.
    pub fn hint(&self, command: &str) -> String {
        let command = command.trim();
        let mut end = command.len().min(HINT_FROM);
        while !command.is_char_boundary(end) {
            end -= 1;
        }
        // Cut short, the last word may be half a secret.
        let cut = if end < command.len() { command[..end].rfind(char::is_whitespace).unwrap_or(0) } else { end };
        let shown = crate::secret_scan::redact_line(&command[..cut], &self.known);
        shortened(shown.lines().next().unwrap_or(""), HINT_CHARS)
    }

    /// The label of a check: its command's words, up to one that names a
    /// credential. The quotes the secret guard knows a value by are gone here.
    fn label<'w>(&self, words: impl Iterator<Item = &'w str>) -> String {
        let mut shown: Vec<&str> = Vec::new();
        for word in words {
            let stops = crate::secret_scan::names_credential(word);
            shown.push(if stops { "…" } else { word });
            if stops {
                break;
            }
        }
        shortened(&crate::secret_scan::redact_line(&shown.join(" "), &self.known), LABEL_CHARS)
    }

    /// An absolute path outside the worktree, or a temporary one: nothing
    /// there is the stage's code.
    pub fn outside(&self, path: &str) -> bool {
        match if path.starts_with('/') { self.holds(path) } else { Place::Unsure } {
            Place::Here(_) => false,
            Place::Away => true,
            Place::Unsure => temporary(path),
        }
    }

    /// Those of `paths` in the worktree, by their paths from its root, with
    /// links followed, so one file has one name. `None` with no worktree.
    pub fn files(&self, paths: &[&str]) -> Option<Vec<String>> {
        let root = real(self.worktree.as_deref()?);
        let above = Path::new(&root).components().count();
        let file = |path: &&str| {
            let whole = real(&Path::new(&root).join(path).to_string_lossy());
            let mut below = std::path::PathBuf::new();
            for c in Path::new(&whole).components().skip(above) {
                // Left only where the folder before it doesn't exist yet.
                if c == Component::ParentDir { below.pop(); } else { below.push(c); }
            }
            (parts(&whole).starts_with(&parts(&root)) && below.file_name().is_some()).then(|| below.to_string_lossy().into_owned())
        };
        Some(paths.iter().filter_map(file).collect())
    }

    /// Where an absolute path is. The case, macOS's `/private` and a link on
    /// the way don't make another place of it.
    fn holds(&self, path: &str) -> Place {
        let Some(root) = &self.worktree else { return Place::Unsure };
        let below = |root: Vec<String>, path: Vec<String>| path.starts_with(&root).then(|| Place::Here((path.len() - root.len()) as i32));
        below(parts(root), parts(path)).or_else(|| below(parts(&real(root)), parts(&real(path)))).unwrap_or(Place::Away)
    }
}

/// `text` on one line, at most `chars` long.
fn shortened(text: &str, chars: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= chars {
        return line;
    }
    let cut: String = line.chars().take(chars - 1).collect();
    format!("{}…", cut.trim_end())
}

/// A device or a path in a temporary folder: no file of the worktree.
fn temporary(path: &str) -> bool {
    const ROOTS: &[&str] = &["/dev/", "/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/", "$TMPDIR/"];
    ROOTS.iter().any(|r| path.starts_with(r))
}

/// The folders and the file of an absolute path, in lower case.
fn parts(path: &str) -> Vec<String> {
    let path = path.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    for c in Path::new(path.strip_prefix("/private").filter(|r| r.starts_with('/')).unwrap_or(&path)).components() {
        match c {
            Component::Normal(s) => out.push(s.to_string_lossy().into_owned()),
            Component::ParentDir => {
                out.pop();
            }
            _ => {}
        }
    }
    out
}

/// `path` with its links followed, as far as it exists.
fn real(path: &str) -> String {
    let whole = Path::new(path);
    let found = whole.ancestors().find_map(|a| Some(a.canonicalize().ok()?.join(whole.strip_prefix(a).ok()?)));
    found.map_or_else(|| path.to_string(), |p| p.to_string_lossy().into_owned())
}

/// Where a command runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Place {
    /// In the worktree, this many folders below where the call started.
    Here(i32),
    /// Outside the worktree: its checks aren't the stage's.
    Away,
    Unsure,
}

impl Place {
    fn join(self, to: &Word, scope: &Scope) -> Place {
        if to.expands || to.text.is_empty() || to.text == "-" || to.text.starts_with('~') {
            return Place::Unsure;
        }
        if to.text.starts_with('/') {
            return scope.holds(&to.text);
        }
        let up = Path::new(&to.text).components().any(|c| c == Component::ParentDir);
        let mut level = match self {
            Place::Here(n) => n,
            Place::Away if !up => return Place::Away,
            _ => return Place::Unsure,
        };
        for c in Path::new(&to.text).components() {
            match c {
                Component::ParentDir => level -= 1,
                Component::Normal(_) => level += 1,
                _ => {}
            }
            // Above where the call started, which may be the worktree's root.
            if level < 0 {
                return Place::Unsure;
            }
        }
        Place::Here(level)
    }
}

// ─── Words and operators ─────────────────────────────────────────────────

/// Something this reader doesn't follow.
struct Unreadable;
type Read<T> = Result<T, Unreadable>;

#[derive(Clone, Debug, Default)]
struct Word {
    text: String,
    quoted: bool,
    /// Holds a `$` the shell replaces: its value is unknown.
    expands: bool,
}

impl Word {
    /// An unquoted word the shell itself reads.
    fn is(&self, s: &str) -> bool {
        !self.quoted && self.text == s
    }
    /// `NAME=value` before a command.
    fn assigns(&self) -> bool {
        self.text.split_once('=').is_some_and(|(name, _)| {
            !name.is_empty() && !name.starts_with(|c: char| c.is_ascii_digit()) && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
    }
    /// The program a command word names: no folder, no `@version`.
    fn bin(&self) -> String {
        let name = self.text.rsplit('/').next().unwrap_or("");
        let end = name.char_indices().skip(1).find(|(_, c)| *c == '@').map_or(name.len(), |(i, _)| i);
        name[..end].to_ascii_lowercase()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    And,
    Or,
    Then,
    Background,
    Pipe,
    Open,
    Close,
}

#[derive(Clone, Debug)]
enum Tok {
    Word(Word),
    Op(Op),
    Newline,
    /// Output sent to a file (`to`; `None`: input, or another descriptor),
    /// and whether the errors no longer show (`2>/dev/null`).
    Redirect { to: Option<Word>, mutes: bool },
    End,
}

struct Lexer {
    src: Vec<char>,
    at: usize,
}

impl Lexer {
    fn new(src: &str) -> Self {
        Self { src: src.chars().collect(), at: 0 }
    }
    fn peek(&self, ahead: usize) -> Option<char> {
        self.src.get(self.at + ahead).copied()
    }
    fn bump(&mut self) -> Option<char> {
        let c = self.peek(0);
        self.at += 1;
        c
    }

    fn next(&mut self) -> Read<Tok> {
        loop {
            match self.peek(0) {
                Some(' ' | '\t' | '\r') => self.at += 1,
                Some('\\') if self.peek(1) == Some('\n') => self.at += 2,
                Some('#') => {
                    while self.peek(0).is_some_and(|c| c != '\n') {
                        self.at += 1;
                    }
                }
                _ => break,
            }
        }
        let Some(c) = self.peek(0) else { return Ok(Tok::End) };
        let (tok, len) = match (c, self.peek(1)) {
            ('\n', _) => (Tok::Newline, 1),
            (';', Some(';' | '&' | '|')) => return Err(Unreadable),
            (';', _) => (Tok::Op(Op::Then), 1),
            ('&', Some('&')) => (Tok::Op(Op::And), 2),
            ('&', Some('>')) => {
                self.at += 1;
                return self.redirect(true);
            }
            ('&', Some('|' | '!')) => return Err(Unreadable),
            ('&', _) => (Tok::Op(Op::Background), 1),
            ('|', Some('|')) => (Tok::Op(Op::Or), 2),
            ('|', Some('&')) => (Tok::Op(Op::Pipe), 2),
            ('|', _) => (Tok::Op(Op::Pipe), 1),
            // `((…))` is arithmetic.
            ('(', Some('(')) => return Err(Unreadable),
            ('(', _) => (Tok::Op(Op::Open), 1),
            (')', _) => (Tok::Op(Op::Close), 1),
            ('<' | '>', _) => return self.redirect(false),
            _ => {
                let w = self.word()?;
                // `2>`: the digits name a descriptor.
                if !w.quoted && w.text.chars().all(|c| c.is_ascii_digit()) && matches!(self.peek(0), Some('<' | '>')) {
                    return self.redirect(w.text == "2");
                }
                return Ok(Tok::Word(w));
            }
        };
        self.at += len;
        Ok(tok)
    }

    /// `errors`: it is the errors' own descriptor, or both (`&>`).
    fn redirect(&mut self, errors: bool) -> Read<Tok> {
        let write = self.bump() == Some('>');
        let mut duplicates = false;
        match self.peek(0) {
            // A here-document or a here-string.
            Some('<') => return Err(Unreadable),
            Some('>' | '|') => self.at += 1,
            Some('&') => {
                self.at += 1;
                duplicates = true;
            }
            _ => {}
        }
        while matches!(self.peek(0), Some(' ' | '\t')) {
            self.at += 1;
        }
        // Not a word: a process substitution, or a syntax error.
        let to = self.word()?;
        let descriptor = duplicates && to.text.chars().all(|c| c.is_ascii_digit() || c == '-');
        // `2>&1` shows them where the output goes; `2>&-` closes them.
        let mutes = write && if descriptor { errors && to.text == "-" } else { errors || duplicates };
        Ok(Tok::Redirect { to: (write && !descriptor).then_some(to), mutes })
    }

    fn word(&mut self) -> Read<Word> {
        let mut w = Word::default();
        let start = self.at;
        while let Some(c) = self.peek(0) {
            match c {
                ' ' | '\t' | '\r' | '\n' | ';' | '&' | '|' | '(' | ')' | '<' | '>' => break,
                '`' => return Err(Unreadable),
                '$' => self.dollar(&mut w, false)?,
                '\\' => {
                    self.at += 1;
                    match self.bump() {
                        Some('\n') => {}
                        Some(c) => {
                            w.quoted = true;
                            w.text.push(c);
                        }
                        None => return Err(Unreadable),
                    }
                }
                '\'' => {
                    self.at += 1;
                    w.quoted = true;
                    loop {
                        match self.bump() {
                            Some('\'') => break,
                            Some(c) => w.text.push(c),
                            None => return Err(Unreadable),
                        }
                    }
                }
                '"' => self.double_quoted(&mut w)?,
                _ => {
                    self.at += 1;
                    w.text.push(c);
                }
            }
        }
        // Nothing here, or `name(`: a function or an array.
        if self.at == start || self.peek(0) == Some('(') {
            return Err(Unreadable);
        }
        Ok(w)
    }

    fn double_quoted(&mut self, w: &mut Word) -> Read<()> {
        self.at += 1;
        w.quoted = true;
        loop {
            match self.peek(0) {
                Some('"') => {
                    self.at += 1;
                    return Ok(());
                }
                Some('$') => self.dollar(w, true)?,
                Some('\\') => {
                    self.at += 1;
                    match self.bump() {
                        Some('\n') => {}
                        Some(c @ ('$' | '`' | '"' | '\\')) => w.text.push(c),
                        Some(c) => w.text.extend(['\\', c]),
                        None => return Err(Unreadable),
                    }
                }
                Some('`') | None => return Err(Unreadable),
                Some(c) => {
                    self.at += 1;
                    w.text.push(c);
                }
            }
        }
    }

    /// `$NAME` and `${NAME}` have an unknown value; `$(…)` and `$'…'` aren't read.
    fn dollar(&mut self, w: &mut Word, in_quotes: bool) -> Read<()> {
        self.at += 1;
        w.expands = true;
        w.text.push('$');
        match self.peek(0) {
            Some('(') => Err(Unreadable),
            Some('\'' | '"') if !in_quotes => Err(Unreadable),
            Some('{') => loop {
                match self.bump() {
                    Some('}') => return Ok(()),
                    Some('`') | None => return Err(Unreadable),
                    Some('$') if self.peek(0) == Some('(') => return Err(Unreadable),
                    Some(_) => {}
                }
            },
            _ => Ok(()),
        }
    }
}

// ─── Commands ────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    /// Taken to succeed (`cd app`, `echo done`).
    Always,
    /// It can go either way.
    Varies,
    /// `exit`, with its code when it has one.
    Exit(Option<bool>),
    Set { pipefail: Option<bool>, errexit: Option<bool> },
}

/// What a check command's own exit status says about its class, the
/// strongest first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Proof {
    Full,
    /// Exit 0 proves it; another exit may be something else's.
    PassOnly,
    Nothing,
}

/// What one command is; by default, one that runs none of the project's code.
#[derive(Clone, Debug, Default)]
struct What {
    runs: Vec<(CheckClass, Proof)>,
    maybe: Vec<CheckClass>,
    edits: Edits,
}

impl What {
    fn check(class: CheckClass) -> Self {
        Self { runs: vec![(class, Proof::Full)], ..Self::default() }
    }
    /// It runs something out of sight: any check, any edit.
    fn opaque(text: &str) -> Self {
        Self {
            runs: mentions(text).into_iter().map(|c| (c, Proof::Nothing)).collect(),
            maybe: CLASSES.to_vec(),
            edits: Edits::Maybe,
        }
    }
    fn and_maybe(mut self, classes: &[CheckClass]) -> Self {
        self.maybe.extend_from_slice(classes);
        self
    }
    fn at_most(mut self, most: Proof) -> Self {
        for (_, proof) in &mut self.runs {
            *proof = (*proof).max(most);
        }
        self
    }
}

#[derive(Clone, Debug)]
struct Cmd {
    status: Status,
    what: What,
    label: String,
    /// Where its output goes: a file of the worktree, or not.
    writes: Edits,
    /// It only passes its input on (`tail`), so in a pipe it succeeds.
    relays: bool,
    /// One of [`QUIET`].
    quiet: bool,
    background: bool,
    /// `wait`: what ran in the background before it did come back.
    waits: bool,
    /// It writes a file that may fail to open ([`may_not_open`]).
    opens: bool,
    /// So it does, with the errors sent away.
    unseen: bool,
    /// Its output can't show that no test ran ([`hides_skips`]).
    uncounted: bool,
}

/// The redirections of a command or a group, in the order the shell opens them.
#[derive(Default)]
struct Sent {
    any: bool,
    writes: Edits,
    /// It writes a file that may fail to open.
    opens: bool,
    /// So it does, with the errors already sent away: nothing would say so.
    unseen: bool,
    muted: bool,
}

impl Sent {
    fn add(&mut self, to: Option<&Word>, mutes: bool, scope: &Scope) {
        self.any = true;
        if let Some(to) = to {
            self.writes = self.writes.max(output(to, scope));
            self.unseen |= self.muted && may_not_open(to);
            self.opens |= may_not_open(to);
        }
        self.muted |= mutes;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Link {
    First,
    And,
    Or,
}

type Pipeline = Vec<Node>;

#[derive(Debug)]
struct Item {
    parts: Vec<(Link, Pipeline)>,
    background: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shell {
    /// `{ … }`: the same shell.
    Same,
    /// `( … )`: a copy of it.
    Copy,
    /// `bash -c '…'`: a new one.
    New { pipefail: bool, errexit: bool },
}

#[derive(Debug)]
enum Node {
    Cmd(usize),
    Group(Vec<Item>, Shell),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Until {
    End,
    Close,
    Brace,
}

/// Words the shell reads as syntax, and commands that change what the rest
/// of the line means.
const NOT_READ: &[&str] = &[
    "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "coproc", "[[", "!", "}",
    "eval", "exec", "trap", "alias", "unalias", "return", "break", "continue",
];

const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh"];

struct Parser<'a> {
    lex: Lexer,
    peeked: Option<Tok>,
    cmds: Vec<Cmd>,
    place: Place,
    depth: usize,
    /// Whether `set -e` works here: Claude Code runs a command in an `eval …
    /// && …`, where the shell ignores it.
    stops: bool,
    /// `set -e` and a group in the same script: where a failure stops it
    /// depends on more than this reader follows.
    errexit: bool,
    grouped: bool,
    scope: &'a Scope,
}

impl Parser<'_> {
    fn peek(&mut self) -> Read<&Tok> {
        if self.peeked.is_none() {
            self.peeked = Some(self.lex.next()?);
        }
        self.peeked.as_ref().ok_or(Unreadable)
    }
    fn take(&mut self) -> Read<Tok> {
        match self.peeked.take() {
            Some(t) => Ok(t),
            None => self.lex.next(),
        }
    }
    fn skip_newlines(&mut self) -> Read<()> {
        while matches!(self.peek()?, Tok::Newline) {
            self.take()?;
        }
        Ok(())
    }

    fn list(&mut self, until: Until) -> Read<Vec<Item>> {
        let mut items = Vec::new();
        loop {
            self.skip_newlines()?;
            let ends = match (self.peek()?, until) {
                (Tok::End, Until::End) | (Tok::Op(Op::Close), Until::Close) => true,
                (Tok::End, _) => return Err(Unreadable),
                (Tok::Word(w), Until::Brace) => w.is("}"),
                _ => false,
            };
            if ends {
                self.take()?;
                return Ok(items);
            }
            let (first, place) = (self.cmds.len(), self.place);
            let mut parts = vec![(Link::First, self.pipeline()?)];
            loop {
                let link = match self.peek()? {
                    Tok::Op(Op::And) => Link::And,
                    Tok::Op(Op::Or) => Link::Or,
                    _ => break,
                };
                self.take()?;
                self.skip_newlines()?;
                parts.push((link, self.pipeline()?));
            }
            let background = match self.peek()? {
                Tok::Op(Op::Background) => {
                    self.take()?;
                    true
                }
                Tok::Op(Op::Then) | Tok::Newline => {
                    self.take()?;
                    false
                }
                Tok::End | Tok::Op(Op::Close) => false,
                _ => return Err(Unreadable),
            };
            if background {
                self.runs_apart(first, place)?;
                for cmd in &mut self.cmds[first..] {
                    cmd.background = true;
                }
            }
            items.push(Item { parts, background });
        }
    }

    fn pipeline(&mut self) -> Read<Pipeline> {
        let (first, place) = (self.cmds.len(), self.place);
        let mut nodes = vec![self.node()?];
        while matches!(self.peek()?, Tok::Op(Op::Pipe)) {
            self.take()?;
            self.skip_newlines()?;
            // Each part of a pipe is a shell of its own.
            self.place = place;
            nodes.push(self.node()?);
        }
        if nodes.len() > 1 {
            self.runs_apart(first, place)?;
            for node in &nodes[1..] {
                if let Node::Cmd(i) = node {
                    if self.cmds[*i].relays {
                        self.cmds[*i].status = Status::Always;
                    }
                }
            }
        }
        // A file that takes a check's own output (`npm test | tee out.txt`)
        // is no edit.
        if let Some(check) = self.cmds[first..].iter().position(|c| !c.what.runs.is_empty()) {
            for cmd in &mut self.cmds[first + check..] {
                cmd.writes = Edits::No;
            }
        }
        Ok(nodes)
    }

    /// Bash runs a pipe's parts and a background list in shells of their own;
    /// zsh runs a pipe's last part, and all but the last of a background
    /// list, in this one. An `exit` or a `set` there isn't followed, and a
    /// `cd` leaves the place to the shallower of the two, or unknown.
    fn runs_apart(&mut self, first: usize, before: Place) -> Read<()> {
        if self.cmds[first..].iter().any(|c| matches!(c.status, Status::Exit(_) | Status::Set { .. })) {
            return Err(Unreadable);
        }
        self.place = match (self.place, before) {
            (Place::Here(a), Place::Here(b)) => Place::Here(a.min(b)),
            (a, b) if a == b => a,
            _ => Place::Unsure,
        };
        Ok(())
    }

    fn node(&mut self) -> Read<Node> {
        if self.cmds.len() >= MAX_COMMANDS {
            return Err(Unreadable);
        }
        let until = match self.peek()? {
            Tok::Op(Op::Open) => Until::Close,
            Tok::Word(w) if w.is("{") => Until::Brace,
            _ => return self.simple(),
        };
        self.take()?;
        self.deeper()?;
        self.grouped = true;
        let (first, place) = (self.cmds.len(), self.place);
        let items = self.list(until)?;
        self.depth -= 1;
        if until == Until::Close {
            self.place = place;
        }
        let mut sent = Sent::default();
        while let Tok::Redirect { to, mutes } = self.peek()?.clone() {
            self.take()?;
            sent.add(to.as_ref(), mutes, self.scope);
        }
        self.group_sent(first, &sent);
        Ok(Node::Group(items, if until == Until::Close { Shell::Copy } else { Shell::Same }))
    }

    /// What a group's redirections do to its commands, from `first` on: the
    /// file is its last command's.
    fn group_sent(&mut self, first: usize, sent: &Sent) {
        if let Some(last) = self.cmds[first..].last_mut() {
            last.writes = last.writes.max(sent.writes);
        }
        self.may_not_run(first, sent);
    }

    /// A file that can't be opened (#1921) fails the command before it runs,
    /// and `tee` after. The error shows in the output (`note_output`), unless
    /// that was sent away ([`doubted`]).
    fn may_not_run(&mut self, first: usize, sent: &Sent) {
        for cmd in &mut self.cmds[first..] {
            cmd.unseen |= sent.unseen || (sent.muted && cmd.opens);
            cmd.opens |= sent.opens;
        }
    }

    fn deeper(&mut self) -> Read<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH { Err(Unreadable) } else { Ok(()) }
    }

    /// The script of `bash -c 'script'`, in the shell it starts.
    fn child(&mut self, script: &Word, options: &Options) -> Read<Node> {
        if options.nounset && script.text.contains('$') {
            return Err(Unreadable);
        }
        self.deeper()?;
        let errexit = options.errexit == Some(true);
        let mut child = Parser { lex: Lexer::new(&script.text), peeked: None, cmds: std::mem::take(&mut self.cmds), stops: true, errexit, grouped: false, ..*self };
        let items = child.script()?;
        self.cmds = child.cmds;
        self.depth -= 1;
        Ok(Node::Group(items, Shell::New { pipefail: options.pipefail == Some(true), errexit }))
    }

    /// Everything up to the end.
    fn script(&mut self) -> Read<Vec<Item>> {
        let items = self.list(Until::End)?;
        if self.errexit && self.grouped { Err(Unreadable) } else { Ok(items) }
    }

    fn simple(&mut self) -> Read<Node> {
        let (mut words, mut sent) = (Vec::new(), Sent::default());
        loop {
            match self.peek()?.clone() {
                Tok::Word(w) => words.push(w),
                Tok::Redirect { to, mutes } => sent.add(to.as_ref(), mutes, self.scope),
                Tok::Op(Op::Open) => return Err(Unreadable),
                _ => break,
            }
            self.take()?;
        }
        if words.is_empty() && !sent.any {
            return Err(Unreadable);
        }
        if words.first().is_some_and(|w| !w.quoted && NOT_READ.contains(&w.text.as_str())) {
            return Err(Unreadable);
        }
        let mut cmd = Cmd {
            status: Status::Varies,
            what: What::default(),
            label: String::new(),
            writes: sent.writes,
            relays: false,
            quiet: false,
            background: false,
            waits: false,
            opens: false,
            unseen: false,
            uncounted: false,
        };
        let rest = unwrapped(&words);
        let Some(first) = rest.first() else {
            // Assignments or a redirection alone.
            cmd.status = Status::Always;
            return Ok(self.push(cmd));
        };
        if !first.quoted && NOT_READ.contains(&first.text.as_str()) {
            return Err(Unreadable);
        }
        let bin = first.bin();
        cmd.quiet = QUIET.contains(&bin.as_str()) || (bin == "git" && rest[1..].iter().any(|w| matches!(w.text.as_str(), "diff" | "grep")));
        cmd.waits = bin == "wait";
        if SHELLS.contains(&bin.as_str()) {
            let options = options(rest)?;
            if let Some(script) = rest.get(options.next).filter(|_| options.inline) {
                let first = self.cmds.len();
                let node = self.child(script, &options)?;
                self.group_sent(first, &sent);
                return Ok(node);
            }
        }
        let place = place_of(&words, self.place, self.scope);
        match bin.as_str() {
            "cd" | "pushd" => {
                // Its failure shows in the output (`note_output`), when that isn't sent away.
                cmd.status = if sent.any { Status::Varies } else { Status::Always };
                let to = rest[1..].iter().find(|w| !w.text.starts_with('-') || w.text == "-");
                self.place = to.map_or(Place::Unsure, |w| self.place.join(w, self.scope));
            }
            "popd" => self.place = Place::Unsure,
            "exit" => {
                cmd.status = Status::Exit(match rest.get(1) {
                    None => None,
                    Some(w) => Some(w.text.parse::<i32>().map_err(|_| Unreadable)? == 0),
                })
            }
            "set" => {
                let options = options(rest)?;
                // `set -u` stops the script at an unset variable; `set a b`
                // sets its arguments.
                if options.next < rest.len() || (options.nounset && self.lex.src.contains(&'$')) {
                    return Err(Unreadable);
                }
                self.errexit |= options.errexit == Some(true);
                cmd.status = Status::Set { pipefail: options.pipefail, errexit: options.errexit.filter(|_| self.stops) };
            }
            _ => {
                if !sent.any && (ALWAYS.contains(&bin.as_str()) || (bin == "mkdir" && rest.iter().any(|w| w.text == "-p"))) {
                    cmd.status = Status::Always;
                }
                // With a file to read, it could fail.
                let reads_pipe = || rest[1..].iter().all(|w| w.text.starts_with('-') || w.text.parse::<u32>().is_ok());
                cmd.relays = RELAYS.contains(&bin.as_str()) && (bin == "tee" || reads_pipe());
                if bin == "tee" {
                    let to = || rest[1..].iter().filter(|w| !w.text.starts_with('-'));
                    cmd.writes = cmd.writes.max(to().map(|w| output(w, self.scope)).max().unwrap_or_default());
                    cmd.opens = to().any(may_not_open);
                }
                cmd.what = settled(what(rest, 0), rest, place, self.scope);
                if !cmd.what.runs.is_empty() {
                    cmd.label = self.scope.label(rest.iter().map(|w| w.text.as_str()));
                    cmd.uncounted = hides_skips(rest);
                }
            }
        }
        let node = self.push(cmd);
        self.may_not_run(self.cmds.len() - 1, &sent);
        Ok(node)
    }

    fn push(&mut self, cmd: Cmd) -> Node {
        self.cmds.push(cmd);
        Node::Cmd(self.cmds.len() - 1)
    }
}

/// Commands that succeed whatever the project holds.
const ALWAYS: &[&str] = &["echo", "printf", "export", "unset", "true", ":", "pwd", "sleep", "date", "clear"];
/// Commands that pass a pipe's input on.
const RELAYS: &[&str] = &["tail", "tee", "cat", "sort", "wc", "uniq", "nl"];
/// Commands (`git diff` and `git grep` too) whose exit 1 Claude Code's Bash
/// tool doesn't report as an error when they come last.
const QUIET: &[&str] = &["grep", "egrep", "fgrep", "rg", "find", "diff", "test", "["];

/// The options of `set`, or of a shell that starts.
#[derive(Default)]
struct Options {
    pipefail: Option<bool>,
    errexit: Option<bool>,
    nounset: bool,
    /// `-c`: the script is the next word.
    inline: bool,
    /// The first word after them.
    next: usize,
}

/// Reads `-e`, `-o pipefail`, `-euo pipefail`, `-lc` and those that change no
/// result. Any other isn't read (`-n` runs nothing).
fn options(words: &[Word]) -> Read<Options> {
    let mut out = Options { next: 1, ..Options::default() };
    while let Some(w) = words.get(out.next).filter(|w| w.text.len() > 1 && w.text.starts_with(['-', '+'])) {
        out.next += 1;
        let on = w.text.starts_with('-');
        if matches!(w.text.as_str(), "--login" | "--norc" | "--noprofile") {
            continue;
        }
        for flag in w.text[1..].chars() {
            let mut name = flag;
            if flag == 'o' {
                name = match words.get(out.next).map(|w| w.text.as_str()) {
                    Some("pipefail") => 'p',
                    Some("errexit") => 'e',
                    Some("nounset") => 'u',
                    Some("xtrace") => 'x',
                    _ => return Err(Unreadable),
                };
                out.next += 1;
            } else if flag == 'p' {
                return Err(Unreadable);
            }
            match name {
                'p' => out.pipefail = Some(on),
                'e' => out.errexit = Some(on),
                'u' => out.nounset |= on,
                'c' => out.inline = true,
                'x' | 'v' | 'l' | 'i' => {}
                _ => return Err(Unreadable),
            }
        }
    }
    Ok(out)
}

/// Whether output sent to `to` edits the worktree.
fn output(to: &Word, scope: &Scope) -> Edits {
    if scope.outside(&to.text) || to.text.ends_with(".log") { Edits::No } else { Edits::Yes }
}

/// A file the shell may fail to open (#1921): one in a folder that may not
/// exist (`reports/test.log`), or named by a variable.
fn may_not_open(to: &Word) -> bool {
    let dir = to.text.rsplit_once('/').map_or("", |(dir, _)| dir);
    to.expands || !(matches!(dir, "" | "." | "/tmp" | "/private/tmp" | "/dev") || dir.starts_with("/dev/"))
}

/// The flags among `args`, each with its value when it takes one: `short`
/// holds the one-letter flags that do, `long` the long ones. A cluster
/// (`-sSLo out`) is read up to its flag that takes a value, whose value is
/// the rest of the word or the next one; `--name=value` has its value.
/// Also the words that are no flag nor value.
fn flags<'w>(args: &'w [Word], short: &str, long: &[&str]) -> (Vec<(String, Option<Word>)>, Vec<&'w Word>) {
    let (mut out, mut plain) = (Vec::new(), Vec::new());
    let mut at = 0;
    while let Some(w) = args.get(at) {
        at += 1;
        let text = w.text.as_str();
        let value = |v: &str| Word { text: v.to_string(), ..w.clone() };
        if text == "--" {
            plain.extend(&args[at..]);
            break;
        } else if let Some(name) = text.strip_prefix("--") {
            match name.split_once('=') {
                Some((name, v)) => out.push((format!("--{name}"), Some(value(v)))),
                None if long.contains(&text) => {
                    out.push((text.to_string(), args.get(at).cloned()));
                    at += 1;
                }
                None => out.push((text.to_string(), None)),
            }
        } else if text.len() > 1 && text.starts_with('-') {
            for (i, c) in text.char_indices().skip(1) {
                if !short.contains(c) {
                    out.push((format!("-{c}"), None));
                    continue;
                }
                let rest = &text[i + c.len_utf8()..];
                let given = if rest.is_empty() {
                    at += 1;
                    args.get(at - 1).cloned()
                } else {
                    Some(value(rest))
                };
                out.push((format!("-{c}"), given));
                break;
            }
        } else {
            plain.push(w);
        }
    }
    (out, plain)
}

/// What a program that checks nothing writes into the worktree as it runs,
/// past what its redirections say (#1921): a download, a file edited in
/// place, a pull request checked out.
fn writes_files(words: &[Word], scope: &Scope) -> Edits {
    let args = &words[1..];
    // `-` is the output itself.
    let into = |to: &Option<Word>| to.as_ref().map_or(Edits::Maybe, |w| if w.text == "-" { Edits::No } else { output(w, scope) });
    match words[0].bin().as_str() {
        "curl" => {
            let (given, _) = flags(args, "AbcCdDeEFHKmoPQrtTuUwxXyYz", &["--output", "--output-dir", "--header", "--data", "--user", "--request", "--url"]);
            let to = given.iter().map(|(flag, value)| match flag.as_str() {
                "-O" | "--remote-name" | "--remote-name-all" => Edits::Yes,
                "-o" | "--output" => into(value),
                _ => Edits::No,
            });
            let folder = given.iter().rev().find(|(flag, _)| flag == "--output-dir").map_or(Edits::Yes, |(_, dir)| into(dir));
            to.max().unwrap_or_default().min(folder)
        }
        "wget" => {
            let (given, urls) = flags(args, "OoaiePTtwUlARDXIBQ", &["--output-document", "--directory-prefix", "--output-file", "--input-file"]);
            let last = |names: &[&str]| given.iter().rev().find(|(flag, _)| names.contains(&flag.as_str())).map(|(_, value)| value);
            if urls.is_empty() || last(&["--spider"]).is_some() {
                Edits::No
            } else if let Some(to) = last(&["-O", "--output-document"]) {
                into(to)
            } else {
                // Into the folder it runs in, or the one it is given.
                last(&["-P", "--directory-prefix"]).map_or(Edits::Yes, into)
            }
        }
        "gh" => {
            let at = past_flags(words, 1, &["-R", "--repo"]);
            let sub = |n: usize| words.get(at + n).map_or("", |w| w.text.as_str());
            match (sub(0), sub(1)) {
                ("pr", "checkout") | ("co", _) | ("repo", "sync") => Edits::Yes,
                // Into the folder it runs in, unless it is given one or a file.
                ("run" | "release", "download") => {
                    let (given, _) = flags(args, "ADnOpR", &["--archive", "--dir", "--name", "--output", "--pattern", "--repo"]);
                    let to = given.iter().filter(|(flag, _)| matches!(flag.as_str(), "-D" | "--dir" | "-O" | "--output"));
                    to.map(|(_, to)| into(to)).max().unwrap_or(Edits::Yes)
                }
                _ => Edits::No,
            }
        }
        // `-i`, `-iP`.
        "yq" if flags(args, "Iops", &[]).0.iter().any(|(flag, _)| matches!(flag.as_str(), "-i" | "--inplace" | "--in-place")) => Edits::Yes,
        _ => Edits::No,
    }
}

/// A command that removes or moves only what a build or a test run leaves
/// behind, or what is outside the worktree: it edits no source.
fn left_over(words: &[Word], scope: &Scope) -> bool {
    const LEFT: &[&str] = &["dist", "build", "coverage", "target", "node_modules", ".cache", ".next", ".turbo", "tmp"];
    let left = |w: &Word| {
        let last = w.text.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        scope.outside(&w.text) || LEFT.contains(&last) || last.ends_with(".log")
    };
    let mut paths = words[1..].iter().filter(|w| !w.text.starts_with('-')).peekable();
    matches!(words[0].bin().as_str(), "rm" | "mv" | "cp" | "rsync") && paths.peek().is_some() && paths.all(left)
}

// ─── What each command is ────────────────────────────────────────────────

const PM: &[&str] = &["npm", "pnpm", "yarn", "bun"];
/// Flags that come before a subcommand and take the next word.
const VALUED: &[&str] = &[
    "--prefix", "-C", "--dir", "--cwd", "--filter", "-F", "--workspace", "--loglevel", "--manifest-path", "--config", "--color", "--target-dir", "-p",
    "--package", "-f",
];

/// The first word from `at` that is no flag, and no value of a flag in
/// `valued`.
fn past_flags(words: &[Word], mut at: usize, valued: &[&str]) -> usize {
    while let Some(w) = words.get(at) {
        if w.text == "--" {
            return at + 1;
        }
        if !w.text.starts_with('-') || w.text == "-" {
            break;
        }
        // npm's `-w` names a workspace; pnpm's is a switch.
        let takes = valued.contains(&w.text.as_str()) || (w.text == "-w" && words[0].text == "npm");
        at += if takes { 2 } else { 1 };
    }
    at
}

/// Where a program's subcommand is: past its flags and, for yarn, past
/// `workspace <name>`.
fn sub_at(words: &[Word]) -> usize {
    // `cargo +nightly test`.
    let at = past_flags(words, if words.get(1).is_some_and(|w| w.text.starts_with('+')) { 2 } else { 1 }, VALUED);
    if words[0].text == "yarn" && words.get(at).is_some_and(|w| w.text == "workspace") { past_flags(words, at + 2, VALUED) } else { at }
}

/// `words` without its assignments and the commands that only start another
/// (`CI=1`, `timeout 300`, `npx`, `pnpm exec`).
fn unwrapped(words: &[Word]) -> &[Word] {
    let mut rest = words;
    loop {
        while rest.first().is_some_and(Word::assigns) {
            rest = &rest[1..];
        }
        match wrapper(rest) {
            Some(n) if n < rest.len() => rest = &rest[n..],
            _ => return rest,
        }
    }
}

/// How many words start another command, when `words` begins with one that
/// does.
fn wrapper(words: &[Word]) -> Option<usize> {
    let bin = words.first()?.bin();
    let sub = |at: usize| words.get(at).map_or("", |w| w.text.as_str());
    Some(match bin.as_str() {
        // `command -v npm` only looks it up; `command -- npm test` runs it.
        "command" if sub(1).starts_with('-') && sub(1) != "--" => return None,
        "time" | "nohup" | "command" | "caffeinate" => past_flags(words, 1, &[]),
        "nice" => past_flags(words, 1, &["-n"]),
        "sudo" => past_flags(words, 1, &["-u"]),
        "env" | "cross-env" if !sub(1).starts_with('-') => 1,
        "timeout" | "gtimeout" => past_flags(words, 1, &["-k", "-s"]) + 1,
        "npx" | "bunx" | "pnpx" if !matches!(sub(1), "-c" | "--call") => past_flags(words, 1, &["-p", "--package"]),
        "uv" | "poetry" | "pipenv" if sub(1) == "run" => past_flags(words, 2, &["--with", "--python"]),
        "bundle" if sub(1) == "exec" => 2,
        b if PM.contains(&b) => {
            let at = sub_at(words);
            if !matches!(sub(at), "exec" | "dlx" | "x") {
                return None;
            }
            past_flags(words, at + 1, &["-p", "--package"])
        }
        _ => return None,
    })
}

/// Where the command's own flags send it (`npm --prefix app test`,
/// `cargo --manifest-path app/Cargo.toml test`).
fn place_of(words: &[Word], mut place: Place, scope: &Scope) -> Place {
    const FLAGS: &[&str] = &["--prefix", "--cwd", "--dir", "--directory", "--manifest-path"];
    // `-C` names a folder for these; for others it is something else.
    let mut c = false;
    for (i, w) in words.iter().enumerate() {
        c |= PM.contains(&w.text.as_str()) || matches!(w.text.as_str(), "make" | "cargo");
        let to = match w.text.split_once('=') {
            Some((flag, value)) if FLAGS.contains(&flag) => Word { text: value.to_string(), ..w.clone() },
            _ if FLAGS.contains(&w.text.as_str()) || (c && w.text == "-C") => match words.get(i + 1) {
                Some(next) => next.clone(),
                None => continue,
            },
            _ => continue,
        };
        place = place.join(&to, scope);
    }
    place
}

/// Flags that print something instead of running the check.
const NOT_A_RUN: &[&str] = &[
    "--no-run", "--version", "--help", "-h", "--list", "--list-tests", "--listtests", "--collect-only", "--co", "--showconfig", "--show-config",
    "--init", "--print-config", "--dry-run",
];
/// Flags that let the check exit 0 without having passed, or may print
/// instead of running.
const PROVES_NOTHING: &[&str] = &[
    "--if-present", "--passwithnotests", "--pass-with-no-tests", "--exit-zero", "--issues-exit-code", "--no-bail", "--watch", "--watchall",
    "--ignore-errors", "--just-print", "--recon", "--question", "--touch", "--show", "--summary", "--evaluate", "--markers", "--fixtures",
    "--clean", "--dry", "--clearcache", "--listfilesonly", "--show-files", "--show-settings",
];
/// The same as short flags, alone or in a cluster (`make -Bn`).
const SHORT_PROVES_NOTHING: &[(&str, &str)] = &[("make", "nqtipvh"), ("just", "nlseh"), ("ruff", "eh"), ("pytest", "hV")];
/// Flags that change files as the command runs, and that keep it from it.
const FIXES: &[&str] = &["--fix", "--write", "--apply", "--in-place", "--autocorrect", "--update", "--updatesnapshot"];
const CHECKS_ONLY: &[&str] = &["--check", "--diff", "--check-only", "--verify-no-changes", "--stat"];
/// Programs whose `-v` asks for more output; for the others it may ask for
/// the version.
const VERBOSE: &[&str] = &["pytest", "go", "cargo", "mocha", "swift", "dotnet", "rspec"];

/// `found` once the words around it are read: a call that only prints, one
/// that can pass without running, one that runs elsewhere or on a value
/// nobody can see.
fn settled(mut found: What, words: &[Word], place: Place, scope: &Scope) -> What {
    let bin = words[0].bin();
    // `--watch=false` turns the flag off.
    let has = |flags: &[&str]| {
        words[1..].iter().any(|w| {
            let (flag, value) = w.text.split_once('=').unwrap_or((&w.text, ""));
            value != "false" && flags.contains(&flag.to_ascii_lowercase().as_str())
        })
    };
    found.edits = found.edits.max(writes_files(words, scope));
    if left_over(words, scope) {
        found.edits = Edits::No;
    }
    if found.maybe.len() < CLASSES.len() {
        if has(CHECKS_ONLY) {
            found.edits = Edits::No;
        }
        if has(FIXES) || (has(&["-w"]) && matches!(bin.as_str(), "prettier" | "gofmt")) || (has(&["-u"]) && !found.runs.is_empty()) {
            found.edits = Edits::Yes;
        }
    }
    if !found.runs.is_empty() {
        if has(NOT_A_RUN) || (has(&["-n"]) && matches!(bin.as_str(), "make" | "just")) {
            return What { runs: Vec::new(), edits: Edits::No, ..found };
        }
        let elsewhere = |w: &Word| w.text.starts_with('/') && !matches!(scope.holds(&w.text), Place::Here(_));
        let short = SHORT_PROVES_NOTHING.iter().find(|(b, _)| *b == bin).map_or("", |(_, flags)| flags);
        let clustered = |w: &Word| w.text.starts_with('-') && !w.text.starts_with("--") && w.text.chars().any(|c| short.contains(c));
        // Go's compile-only and print-only runs, and a pattern no test matches.
        let compiles = |w: &Word| bin == "go" && (matches!(w.text.as_str(), "-c" | "-n") || w.text.starts_with("-list") || w.text.contains("^$"));
        let unsure = has(PROVES_NOTHING)
            || (has(&["-v"]) && !VERBOSE.contains(&bin.as_str()))
            || place == Place::Unsure
            || words[1..].iter().any(|w| w.expands || elsewhere(w) || clustered(w) || compiles(w));
        if unsure {
            found = found.at_most(Proof::Nothing);
        }
    }
    if place == Place::Away {
        // Another folder's checks aren't this worktree's. That it is another
        // folder is read from the path alone, so a claim stays unknown.
        let any = !found.runs.is_empty() || !found.maybe.is_empty();
        return What { runs: Vec::new(), maybe: if any { CLASSES.to_vec() } else { Vec::new() }, edits: found.edits.min(Edits::Maybe) };
    }
    found
}

/// Whether the flags of a test run keep its output from showing that nothing
/// ran (#1921), so its exit 0 proves nothing. node's runner counts a file
/// whose tests a name pattern left out as one that passed; and only these
/// reporters are known to print how many ran or were skipped (Vitest's and
/// Jest's, Mocha's, Playwright's; node's `dot` doesn't).
fn hides_skips(words: &[Word]) -> bool {
    const PATTERNS: &[&str] = &["--test-name-pattern", "--test-skip-pattern", "--test-only"];
    const COUNTS: &[&str] = &["default", "verbose", "basic", "spec", "dot", "list", "line"];
    let (mut given, mut counted) = (false, false);
    for (i, w) in words.iter().enumerate().skip(1) {
        let (flag, value) = match w.text.split_once('=') {
            Some((flag, value)) => (flag, value),
            None => (w.text.as_str(), words.get(i + 1).map_or("", |next| next.text.as_str())),
        };
        match flag {
            f if PATTERNS.contains(&f) => return true,
            "--test-reporter" if !matches!(value, "spec" | "tap") => return true,
            // One that counts is enough (`--reporter=default --reporter=junit`).
            "--reporter" | "--reporters" => {
                given = true;
                counted |= value.split(',').any(|v| COUNTS.contains(&v));
            }
            _ => {}
        }
    }
    given && !counted
}

const TEST: CheckClass = CheckClass::Test;
const BUILD: CheckClass = CheckClass::Build;
const LINT: CheckClass = CheckClass::Lint;
const TYPES: CheckClass = CheckClass::Types;

/// Commands that run none of the project's code and change none of its files.
const INERT: &[&str] = &[
    "ls", "cat", "head", "tail", "less", "grep", "egrep", "fgrep", "rg", "fd", "tree", "cut", "sort", "uniq", "wc", "tr", "nl", "diff", "cmp", "comm",
    "echo", "printf", "true", "false", ":", "test", "[", "pwd", "mkdir", "touch", "chmod", "stat", "file", "du", "df", "date", "sleep", "which", "type",
    "command", "whoami", "uname", "id", "printenv", "export", "unset", "gh", "curl", "wget", "jq", "yq", "basename", "dirname", "realpath", "readlink",
    "tee", "ps", "lsof", "kill", "pkill", "open", "clear", "wait", "seq", "shasum", "base64", "brew", "rustc", "umask", "ulimit", "read", "pip", "pip3",
];

/// Known programs: their names, the subcommands a row is about (none listed:
/// any; "": none given), the class they check, what else they may check out
/// of sight, and whether they change files. The first row that fits counts;
/// a program or a subcommand with no row may do anything.
type Row = (&'static [&'static str], &'static [&'static str], Option<CheckClass>, &'static [CheckClass], Edits);
const PROGRAMS: &[Row] = &[
    (&["vitest"], &["list", "init", "bench"], None, &[], Edits::No),
    (&["vitest", "jest", "mocha", "ava", "pytest", "rspec"], &[], Some(TEST), &[], Edits::No),
    (&["playwright", "cypress", "ng"], &["test", "run"], Some(TEST), &[], Edits::No),
    (&["playwright", "cypress"], &[], None, &[], Edits::No),
    (&["biome", "ruff", "golangci-lint"], &["check", "lint", "ci", "run"], Some(LINT), &[], Edits::No),
    (&["eslint", "oxlint", "flake8", "pylint", "stylelint"], &[], Some(LINT), &[], Edits::No),
    // A formatter's check is no lint, but a hand-off may call it one.
    (&["ruff"], &["format"], None, &[LINT], Edits::Yes),
    (&["black", "isort", "rustfmt"], &[], None, &[LINT], Edits::Yes),
    (&["prettier", "gofmt", "shellcheck", "biome", "ruff", "golangci-lint"], &[], None, &[LINT], Edits::No),
    (&["mypy", "pyright", "vue-tsc", "svelte-check"], &[], Some(TYPES), &[], Edits::No),
    // It reports type errors whether or not it writes its output, which may
    // be the project's build.
    (&["tsc"], &[], Some(TYPES), &[BUILD], Edits::No),
    (&["webpack", "rollup", "esbuild"], &[], Some(BUILD), &[], Edits::No),
    (&["vite", "next", "astro", "nuxt", "ng"], &["build"], Some(BUILD), &[TYPES, LINT], Edits::No),
    (&["next", "ng", "deno"], &["lint"], Some(LINT), &[], Edits::No),
    (&["astro"], &["check"], Some(TYPES), &[], Edits::No),
    (&["vite", "next", "astro", "nuxt", "ng"], &["", "dev", "start", "serve", "preview"], None, &[], Edits::No),
    (&["cargo", "go", "deno", "dotnet", "swift"], &["test", "t"], Some(TEST), &[BUILD, TYPES], Edits::No),
    (&["cargo", "go", "deno", "dotnet", "swift"], &["build", "b"], Some(BUILD), &[TYPES], Edits::No),
    (&["cargo", "deno"], &["check", "c"], Some(TYPES), &[BUILD], Edits::No),
    (&["cargo", "go"], &["clippy", "vet"], Some(LINT), &[BUILD, TYPES], Edits::No),
    (&["cargo", "go", "deno", "dotnet"], &["fmt", "format"], None, &[LINT], Edits::Yes),
    (&["cargo", "go"], &["add", "remove", "update", "fix", "get", "mod"], None, &[], Edits::Maybe),
    (&["cargo", "go", "dotnet", "swift"], &["", "fetch", "tree", "metadata", "clean", "doc", "version", "env", "list", "restore"], None, &[], Edits::No),
    (&["nvm", "rustup"], &["", "use", "install", "show", "ls", "target", "component", "toolchain"], None, &[], Edits::No),
    (&["env"], &[""], None, &[], Edits::No),
];

/// What a command (its wrappers and assignments taken off) is. `depth`
/// counts the commands that started it.
fn what(words: &[Word], depth: usize) -> What {
    // A program named by a variable, or one started by a chain of others.
    if words[0].expands || depth > MAX_STARTED {
        return What::opaque(&line(words));
    }
    tool(words, depth).unwrap_or_else(|| {
        let asks = words.len() == 2 && matches!(words[1].text.as_str(), "--version" | "--help" | "-V" | "-v" | "-h" | "version");
        if asks { What::default() } else { What::opaque(&line(words)) }
    })
}

fn line(words: &[Word]) -> String {
    words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")
}

/// What a known program does; `None` for any other.
fn tool(words: &[Word], depth: usize) -> Option<What> {
    let bin = words[0].bin();
    let args: Vec<&str> = words[1..].iter().map(|w| w.text.as_str()).collect();
    let sub = words.get(sub_at(words)).map_or("", |w| w.text.as_str());
    let edits = |edits: Edits| What { edits, ..What::default() };
    Some(match bin.as_str() {
        b if PM.contains(&b) => package_manager(words, depth),
        "make" | "just" => {
            // `-j 4`: the count is no target.
            let targets: Vec<&str> = positional(words).into_iter().filter(|t| !t.chars().all(|c| c.is_ascii_digit())).collect();
            // The default target: a build, most often.
            let mut all = if targets.is_empty() { What::opaque("build") } else { What::default() };
            for target in &targets {
                let one = script(target, target).at_most(if targets.len() > 1 { Proof::PassOnly } else { Proof::Full });
                all.runs.extend(one.runs);
                all.maybe.extend(one.maybe);
                all.edits = all.edits.max(one.edits);
            }
            all
        }
        b if b.starts_with("python") => match words.iter().position(|w| w.text == "-m").and_then(|at| words.get(at + 1..)) {
            Some([module, ..]) if module.text == "unittest" => What::check(TEST),
            Some(module) if !module.is_empty() && depth < MAX_STARTED => return tool(module, depth + 1),
            _ => return None,
        },
        // Its own flags come before the script; the rest are the script's.
        "node" if words[..past_flags(words, 1, &["--import", "--require", "-r"]).min(words.len())].iter().any(|w| w.text == "--test") => {
            What::check(TEST)
        }
        "cargo" if sub == "nextest" => if args.contains(&"run") { What::check(TEST).and_maybe(&[BUILD, TYPES]) } else { What::default() },
        "git" => git(words),
        // `-i`, `-pi`, `-Ei`, `-i.bak`: in place.
        "sed" | "perl" if args.iter().any(|a| a.strip_prefix('-').is_some_and(|f| f.trim_start_matches(|c| "pnlaE0rsz".contains(c)).starts_with('i'))) => {
            edits(Edits::Yes)
        }
        "sed" => What::default(),
        "patch" => edits(Edits::Yes),
        "rm" | "mv" | "cp" | "ln" | "rsync" | "tar" | "unzip" => edits(Edits::Maybe),
        "find" => match args.iter().position(|a| matches!(*a, "-exec" | "-execdir")) {
            Some(at) => started(&words[at + 2..], depth),
            None => edits(if args.contains(&"-delete") { Edits::Maybe } else { Edits::No }),
        },
        "xargs" => started(&words[past_flags(words, 1, &["-n", "-I", "-P", "-L"]).min(words.len())..], depth),
        // What it sources is out of sight, unless it only sets the shell up.
        "source" | "." => match args.first().and_then(|a| a.rsplit('/').next()).unwrap_or("") {
            "activate" | "nvm.sh" | "env" | ".env" | ".envrc" | ".zshrc" | ".bashrc" | ".profile" => What::default(),
            _ => What::opaque(args.first().unwrap_or(&"")),
        },
        // `./test` and `bin/test` are the project's own.
        b if INERT.contains(&b) && (!words[0].text.contains('/') || words[0].text.starts_with("/usr/") || words[0].text.starts_with("/bin/")) => {
            What::default()
        }
        b => {
            let (_, _, class, maybe, edits) = PROGRAMS.iter().find(|(names, subs, ..)| names.contains(&b) && (subs.is_empty() || subs.contains(&sub)))?;
            What { runs: class.iter().map(|c| (*c, Proof::Full)).collect(), maybe: maybe.to_vec(), edits: *edits }
        }
    })
}

/// Whether a check's label runs pytest, as itself or as Python's module.
pub fn names_pytest(label: &str) -> bool {
    label.split_whitespace().any(|w| matches!(w.rsplit('/').next(), Some("pytest" | "py.test")))
}

/// A command another one starts for each of its inputs: it may have none, and
/// the exit status is the other's.
fn started(words: &[Word], depth: usize) -> What {
    let inner = unwrapped(words);
    if inner.is_empty() { What::default() } else { what(inner, depth + 1).at_most(Proof::Nothing) }
}

/// The words after the program that are no flags, assignments or flag values.
fn positional(words: &[Word]) -> Vec<&str> {
    let mut out = Vec::new();
    let mut at = 1;
    while at < words.len() {
        let next = past_flags(words, at, VALUED);
        out.extend(words.get(next).filter(|w| !w.assigns()).map(|w| w.text.as_str()));
        at = next + 1;
    }
    out
}

fn git(words: &[Word]) -> What {
    let at = past_flags(words, 1, &["-C", "-c", "--git-dir", "--work-tree"]);
    let rest: Vec<&str> = words[at.min(words.len())..].iter().map(|w| w.text.as_str()).collect();
    let has = |flag: &str| rest.contains(&flag);
    let sub = rest.first().copied().unwrap_or("");
    let edits = match sub {
        // A new branch where the worktree already is.
        "checkout" | "switch" if rest.len() == 3 && matches!(rest[1], "-b" | "-c") => Edits::No,
        "restore" if has("--staged") && !has("--worktree") => Edits::No,
        "stash" if matches!(rest.get(1), Some(&("list" | "show" | "drop"))) => Edits::No,
        "reset" if !has("--hard") => Edits::No,
        "checkout" | "switch" | "restore" | "stash" | "reset" | "apply" | "merge" | "rebase" | "pull" | "cherry-pick" | "revert" | "am" | "clean" | "rm"
        | "mv" => Edits::Yes,
        "bisect" | "submodule" => Edits::Maybe,
        // It writes the files it fetches, or the ones it leaves out.
        "sparse-checkout" if !matches!(rest.get(1), Some(&"list")) => Edits::Yes,
        "lfs" if matches!(rest.get(1), Some(&("pull" | "checkout"))) => Edits::Yes,
        _ => Edits::No,
    };
    // Their hooks may run any check.
    let hooks = matches!(sub, "commit" | "push" | "merge" | "rebase" | "pull" | "am" | "bisect") && !has("--no-verify");
    What { runs: Vec::new(), maybe: if hooks { CLASSES.to_vec() } else { Vec::new() }, edits }
}

/// npm's subcommands that run no script of the project and change none of
/// its files, besides those [`package_manager`] names itself.
const NPM_RUNS_NONE: &[&str] = &[
    "access", "adduser", "login", "logout", "whoami", "bugs", "docs", "home", "repo", "cache", "completion", "deprecate", "diff", "dist-tag", "doctor",
    "explain", "find-dupes", "fund", "help-search", "hook", "org", "owner", "ping", "prefix", "profile", "prune", "query", "search", "sbom", "star",
    "stars", "unstar", "team", "token", "unpublish", "get", "set", "show", "ll", "la",
];

fn package_manager(words: &[Word], depth: usize) -> What {
    let at = sub_at(words);
    // `yarn` alone installs; the others print their help.
    let Some(sub) = words.get(at) else { return What::default() };
    let next = words.get(past_flags(words, at + 1, VALUED));
    let edits = |edits: Edits| What { edits, ..What::default() };
    match sub.text.as_str() {
        _ if sub.expands => What::opaque(&line(words)),
        "test" | "t" => What::check(TEST),
        "run" | "run-script" => next.map_or_else(What::default, |name| script(&name.text, &line(words))),
        "install" | "i" if next.is_none() => What::default(),
        "install" | "i" | "add" | "remove" | "rm" | "uninstall" | "update" | "up" | "upgrade" | "dedupe" => edits(Edits::Yes),
        "pkg" | "version" | "audit" => edits(Edits::Maybe),
        "ci" | "ls" | "list" | "why" | "view" | "info" | "outdated" | "config" | "root" | "bin" | "help" | "start" => What::default(),
        // npm runs a script only through `run`, `test` and `start`, its
        // aliases and the subcommands that run lifecycle scripts; one this
        // doesn't know (`npm tst`, `npm cit`) may be any of them.
        _ if words[0].text == "npm" => if NPM_RUNS_NONE.contains(&sub.text.as_str()) { What::default() } else { What::opaque(&line(words)) },
        // `yarn tsc --noEmit`, `pnpm lint`: a program or a script.
        name => {
            let program = if INERT.contains(&name) || depth >= MAX_STARTED { None } else { tool(&words[at..], depth + 1) };
            program.unwrap_or_else(|| script(name, &line(words)))
        }
    }
}

/// What a script or a make target runs, from its name (`line` is the whole
/// command, for a name that says nothing). A name of two classes
/// (`test:types`), or one narrowed by a word this doesn't know, runs a check
/// it doesn't prove.
fn script(name: &str, line: &str) -> What {
    const KNOWN: &[&str] = &[
        "all", "ci", "run", "once", "unit", "integration", "coverage", "cov", "dev", "prod", "production", "release", "app", "web", "api", "client",
        "server", "frontend", "backend", "rust", "js", "ts", "node", "main", "core", "src", "strict", "check", "fast", "full", "fix", "write",
    ];
    let lower = joined_types(name);
    let parts: Vec<&str> = lower.split([':', '-', '_', '.', '/']).filter(|p| !p.is_empty()).collect();
    let has = |words: &[&str]| parts.iter().any(|p| words.contains(p));
    let mut classes: Vec<CheckClass> = Vec::new();
    let mut odd = false;
    for part in &parts {
        match word_class(part).or((*part == "types").then_some(TYPES)) {
            Some(c) if classes.contains(&c) => {}
            Some(c) => classes.push(c),
            None => odd |= !KNOWN.contains(part),
        }
    }
    let formats = has(&["format", "fmt", "prettier"]);
    let edits = if has(&["fix", "write", "update"]) || (formats && !has(&["check"])) {
        Edits::Yes
    } else if has(&["generate", "gen", "codegen"]) {
        Edits::Maybe
    } else {
        Edits::No
    };
    match classes[..] {
        [] if formats || has(&["fix"]) => What { edits, ..What::default() }.and_maybe(&[LINT]),
        [] if !parts.is_empty() && parts.iter().all(|p| matches!(*p, "dev" | "start" | "serve" | "preview" | "storybook" | "watch")) => What::default(),
        [] => What::opaque(line),
        [class] => {
            let one = What { edits, ..What::check(class) }.at_most(if odd { Proof::Nothing } else { Proof::Full });
            // `tsc && vite build` is the common build script.
            if class == BUILD { one.and_maybe(&[TYPES]) } else { one }
        }
        _ => What { runs: classes.iter().map(|c| (*c, Proof::Nothing)).collect(), maybe: Vec::new(), edits },
    }
}

/// `text` with the ways to write "typecheck" made one word.
fn joined_types(text: &str) -> String {
    let mut lower = text.to_ascii_lowercase();
    for both in ["type-check", "type_check", "type:check", "type check", "check-types", "check:types", "check_types", "types:check", "types-check"] {
        if lower.contains(both) {
            lower = lower.replace(both, "typecheck");
        }
    }
    lower
}

/// The class a word names.
fn word_class(word: &str) -> Option<CheckClass> {
    Some(match word {
        "test" | "tests" | "spec" | "specs" | "e2e" | "vitest" | "jest" | "mocha" | "pytest" | "playwright" | "cypress" | "rspec" | "phpunit"
        | "unittest" | "nextest" => TEST,
        "build" | "compile" | "bundle" => BUILD,
        "lint" | "eslint" | "clippy" | "oxlint" | "biome" | "ruff" | "flake8" | "pylint" | "stylelint" => LINT,
        "typecheck" | "typechecks" | "tsc" | "mypy" | "pyright" => TYPES,
        _ => return None,
    })
}

/// The classes a text names, each once. One pass over the text, however long.
fn mentions(text: &str) -> Vec<CheckClass> {
    let lower = joined_types(text);
    let named: Vec<CheckClass> = lower.split(|c: char| !c.is_ascii_alphanumeric()).filter_map(word_class).collect();
    CLASSES.into_iter().filter(|c| named.contains(c)).collect()
}

// ─── What the exit status proves ─────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum Did {
    NotRun,
    Passed,
    Failed,
}

/// One way a command could have gone: each command that varies passed or
/// failed, as its bit says.
struct World<'a> {
    cmds: &'a [Cmd],
    bits: u32,
    /// The bit of each command that varies.
    bit: &'a [Option<u32>],
    did: Vec<Did>,
    /// Under `pipefail`, a part of a pipe may have been cut off by a later
    /// one that didn't read to the end: this way may have ended badly too.
    cut_off: bool,
    /// The commands whose exit status a later part of a pipe hid, with no
    /// `pipefail` to keep it.
    piped: Vec<bool>,
}

#[derive(Clone, Copy)]
struct Running {
    ok: bool,
    pipefail: bool,
    errexit: bool,
    /// The shell has ended.
    over: bool,
}

impl World<'_> {
    fn list(&mut self, items: &[Item], sh: &mut Running) {
        for item in items {
            // What runs in the background says nothing here.
            if item.background {
                sh.ok = true;
                continue;
            }
            let mut ran_last = false;
            for (i, (link, pipeline)) in item.parts.iter().enumerate() {
                let goes = match link {
                    Link::First => true,
                    Link::And => sh.ok,
                    Link::Or => !sh.ok,
                };
                if !goes {
                    continue;
                }
                self.pipeline(pipeline, sh);
                if sh.over {
                    return;
                }
                ran_last = i + 1 == item.parts.len();
            }
            // `set -e` stops at a failure no `&&` or `||` looked at.
            if sh.errexit && !sh.ok && ran_last {
                sh.over = true;
                return;
            }
        }
    }

    fn pipeline(&mut self, nodes: &[Node], sh: &mut Running) {
        if let [one] = nodes {
            return self.node(one, sh);
        }
        let (mut all, mut last) = (true, true);
        for (i, node) in nodes.iter().enumerate() {
            let mut own = *sh;
            self.node(node, &mut own);
            last = own.ok;
            all &= last;
            if !sh.pipefail && i + 1 < nodes.len() {
                self.hide(node);
            }
        }
        let reads_on = |n: &Node| matches!(n, Node::Cmd(i) if self.cmds[*i].relays);
        self.cut_off |= sh.pipefail && !nodes[1..].iter().all(reads_on);
        sh.ok = if sh.pipefail { all } else { last };
    }

    /// Marks every command of `node` as [`Hidden::Piped`].
    fn hide(&mut self, node: &Node) {
        match node {
            Node::Cmd(i) => self.piped[*i] = true,
            Node::Group(items, _) => {
                for (_, pipeline) in items.iter().flat_map(|item| &item.parts) {
                    pipeline.iter().for_each(|n| self.hide(n));
                }
            }
        }
    }

    fn node(&mut self, node: &Node, sh: &mut Running) {
        match node {
            Node::Cmd(i) => match self.cmds[*i].status {
                Status::Always => sh.ok = true,
                Status::Varies => {
                    sh.ok = self.bit[*i].is_none_or(|b| (self.bits >> b) & 1 == 0);
                    self.did[*i] = if sh.ok { Did::Passed } else { Did::Failed };
                }
                Status::Exit(code) => {
                    sh.ok = code.unwrap_or(sh.ok);
                    sh.over = true;
                }
                Status::Set { pipefail, errexit } => {
                    sh.pipefail = pipefail.unwrap_or(sh.pipefail);
                    sh.errexit = errexit.unwrap_or(sh.errexit);
                    sh.ok = true;
                }
            },
            Node::Group(items, Shell::Same) => self.list(items, sh),
            Node::Group(items, shell) => {
                let mut own = *sh;
                if let Shell::New { pipefail, errexit } = *shell {
                    own = Running { ok: true, pipefail, errexit, over: false };
                }
                self.list(items, &mut own);
                sh.ok = own.ok;
            }
        }
    }
}

/// The facts of a parsed command: a class passed (or failed) only if it did
/// in every way the command could have ended so.
fn prove(items: &[Item], cmds: &[Cmd]) -> Facts {
    let mut varying = 0u32;
    let bit: Vec<Option<u32>> = cmds
        .iter()
        .map(|c| {
            (c.status == Status::Varies).then(|| {
                varying += 1;
                varying - 1
            })
        })
        .collect();
    let mut out = Facts { edits: cmds.iter().map(|c| c.what.edits.max(c.writes)).max().unwrap_or_default(), ..Facts::default() };
    // Per class, whether 0 and another exit were seen, and still prove it.
    let mut seen = (false, false);
    let mut proved = [(true, true); CLASSES.len()];
    let mut piped = vec![false; cmds.len()];
    // One command may run a class twice (`make test test-docs`): the weaker proof counts.
    let runs = |c: &Cmd, class: CheckClass| c.what.runs.iter().filter(|(k, _)| *k == class).map(|(_, p)| *p).max();
    if cmds.iter().any(|c| !c.what.runs.is_empty()) && varying as usize <= MAX_VARYING {
        for bits in 0..1u32 << varying {
            let mut world = World { cmds, bits, bit: &bit, did: vec![Did::NotRun; cmds.len()], cut_off: false, piped: vec![false; cmds.len()] };
            let mut sh = Running { ok: true, pipefail: false, errexit: false, over: false };
            world.list(items, &mut sh);
            piped.iter_mut().zip(&world.piped).for_each(|(all, this)| *all |= this);
            let (good, bad) = (sh.ok, !sh.ok || world.cut_off);
            seen = (seen.0 | good, seen.1 | bad);
            for (proof, class) in proved.iter_mut().zip(CLASSES) {
                let of = || cmds.iter().zip(&world.did).filter_map(|(c, did)| runs(c, class).map(|p| (c, p, *did)));
                if good {
                    let shows = |c: &Cmd| class != TEST || !c.uncounted;
                    proof.0 &= of().all(|(c, p, did)| p != Proof::Nothing && did == Did::Passed && shows(c));
                }
                if bad {
                    proof.1 &= of().any(|(_, p, did)| p == Proof::Full && did == Did::Failed);
                }
            }
        }
    }
    for (proof, class) in proved.into_iter().zip(CLASSES) {
        if cmds.iter().any(|c| c.what.maybe.contains(&class)) {
            out.maybe.push(class);
        }
        let Some(last) = cmds.iter().rposition(|c| runs(c, class).is_some()) else { continue };
        // What runs in the background may still be at it after the check.
        let after = cmds.iter().enumerate().filter(|(i, c)| *i > last || c.background);
        let (pass, fail) = (seen.0 && proof.0, seen.1 && proof.1);
        // Why neither is proved, when it is that the command the label names
        // ran apart.
        let hidden = if pass || fail {
            None
        } else if cmds[last].background && !cmds[last..].iter().any(|c| c.waits) {
            Some(Hidden::Background)
        } else if piped[last] {
            Some(Hidden::Piped)
        } else if varying as usize > MAX_VARYING {
            Some(Hidden::Unread)
        } else {
            None
        };
        out.checks.push(Ran {
            class,
            label: cmds[last].label.clone(),
            pass,
            fail,
            unopened: false,
            alone: varying == 1,
            then_edits: after.map(|(_, c)| c.what.edits.max(c.writes)).max().unwrap_or_default(),
            hidden,
        });
    }
    out
}

/// `facts`, when a file one of the commands writes may not open and nothing
/// would say so: the shell exits 1 for it, as `tee` does, so 0 and 1 prove
/// only what they would if it hadn't.
fn doubted(mut facts: Facts, items: &[Item], mut cmds: Vec<Cmd>) -> Facts {
    for cmd in cmds.iter_mut().filter(|c| c.unseen) {
        cmd.what = std::mem::take(&mut cmd.what).at_most(Proof::PassOnly);
        if cmd.relays {
            (cmd.relays, cmd.status) = (false, Status::Varies);
        }
    }
    for (ran, doubt) in facts.checks.iter_mut().zip(prove(items, &cmds).checks) {
        ran.pass &= doubt.pass;
        ran.unopened = ran.fail && !doubt.fail;
    }
    facts
}

/// Whether what a script ends with is one of [`QUIET`].
fn ends_quiet(items: &[Item], cmds: &[Cmd]) -> bool {
    match items.last().and_then(|item| item.parts.last()).and_then(|(_, pipeline)| pipeline.last()) {
        Some(Node::Cmd(i)) => cmds[*i].quiet,
        Some(Node::Group(items, _)) => ends_quiet(items, cmds),
        None => false,
    }
}

/// What `command` runs and what its exit status will prove, read once, when
/// the call is journaled: the journal keeps this, not the command. `claude`:
/// it is Claude Code's Bash tool, which runs it in an `eval` and reports an
/// exit 1 of a last `grep` or `git diff` as no error.
pub fn read(command: &str, claude: bool, scope: &Scope) -> Facts {
    let mut parser = Parser {
        lex: Lexer::new(if command.len() <= MAX_COMMAND { command } else { "" }),
        peeked: None,
        cmds: Vec::new(),
        place: Place::Here(0),
        depth: 0,
        stops: !claude,
        errexit: false,
        grouped: false,
        scope,
    };
    match parser.script() {
        Ok(items) if command.len() <= MAX_COMMAND => {
            let mut facts = prove(&items, &parser.cmds);
            if claude && ends_quiet(&items, &parser.cmds) {
                facts.checks.iter_mut().for_each(|c| c.pass = false);
            }
            if parser.cmds.iter().any(|c| c.unseen) {
                facts = doubted(facts, &items, parser.cmds);
            }
            facts
        }
        _ => unread(command, scope),
    }
}

/// [`read`] for a command known only by its cut first line: the checks it
/// names ran, nothing is proved, and the rest of it may have done anything.
pub fn read_cut(first_line: &str) -> Facts {
    let mut facts = read(first_line, true, &Scope::default());
    for ran in &mut facts.checks {
        (ran.pass, ran.fail, ran.alone, ran.hidden) = (false, false, false, Some(Hidden::Unread));
    }
    facts.maybe = CLASSES.to_vec();
    facts.edits = facts.edits.max(Edits::Maybe);
    facts
}

/// The facts of a command that isn't read: every check it names may have
/// gone either way, and it may have done anything else.
fn unread(command: &str, scope: &Scope) -> Facts {
    let label = scope.label(command.trim().lines().next().unwrap_or("").split_whitespace());
    Facts {
        checks: mentions(command)
            .into_iter()
            .map(|class| Ran { class, label: label.clone(), pass: false, fail: false, unopened: false, alone: false, then_edits: Edits::No, hidden: Some(Hidden::Unread) })
            .collect(),
        maybe: CLASSES.to_vec(),
        edits: Edits::Maybe,
    }
}
