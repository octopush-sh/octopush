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
/// The most of a command its label is taken from, and the label's length.
const LABEL_FROM: usize = 4096;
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
    /// The call's time is this check's own.
    #[serde(default)]
    pub alone: bool,
    /// What the rest of the command does to the files after the check.
    #[serde(default, skip_serializing_if = "Edits::none")]
    pub then_edits: Edits,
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

    /// `command` as it may be stored or shown: one line, redacted by the
    /// secret guard, and only then cut, so no cut splits a secret past the
    /// redaction.
    pub fn label(&self, command: &str, chars: usize) -> String {
        let mut end = command.len().min(LABEL_FROM);
        while !command.is_char_boundary(end) {
            end -= 1;
        }
        let head = &command[..end];
        // Cut short: the last word may be half a secret.
        let head = if end < command.len() { head.rfind(char::is_whitespace).map_or("", |i| &head[..i]) } else { head };
        let line = head.split_whitespace().collect::<Vec<_>>().join(" ");
        let shown = crate::secret_scan::redact_line(&line, &self.known);
        if shown.chars().count() <= chars && end == command.len() {
            return shown;
        }
        let cut: String = shown.chars().take(chars.saturating_sub(1)).collect();
        format!("{}…", cut.trim_end())
    }

    /// Where an absolute path is. The case and macOS's `/private` don't make
    /// another place of it.
    fn holds(&self, path: &str) -> Place {
        let Some(root) = &self.worktree else { return Place::Unsure };
        let parts = |p: &str| -> Vec<String> {
            let p = p.to_lowercase();
            let mut out: Vec<String> = Vec::new();
            for c in Path::new(p.strip_prefix("/private").filter(|r| r.starts_with('/')).unwrap_or(&p)).components() {
                match c {
                    Component::Normal(s) => out.push(s.to_string_lossy().into_owned()),
                    Component::ParentDir => {
                        out.pop();
                    }
                    _ => {}
                }
            }
            out
        };
        let (root, path) = (parts(root), parts(path));
        if path.starts_with(&root) { Place::Here((path.len() - root.len()) as i32) } else { Place::Away }
    }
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
    /// Output sent to a file (`None`: input, or another descriptor).
    Redirect(Option<Word>),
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
                return self.redirect();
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
            ('<' | '>', _) => return self.redirect(),
            _ => {
                let w = self.word()?;
                // `2>`: the digits name a descriptor.
                if !w.quoted && w.text.chars().all(|c| c.is_ascii_digit()) && matches!(self.peek(0), Some('<' | '>')) {
                    return self.redirect();
                }
                return Ok(Tok::Word(w));
            }
        };
        self.at += len;
        Ok(tok)
    }

    fn redirect(&mut self) -> Read<Tok> {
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
        Ok(Tok::Redirect((write && !descriptor).then_some(to)))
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

/// What one command is.
#[derive(Clone, Debug, Default)]
struct What {
    runs: Vec<(CheckClass, Proof)>,
    maybe: Vec<CheckClass>,
    edits: Edits,
}

impl What {
    /// It runs none of the project's code.
    fn inert() -> Self {
        Self::default()
    }
    fn check(class: CheckClass) -> Self {
        Self { runs: vec![(class, Proof::Full)], ..Self::default() }
    }
    fn edits(edits: Edits) -> Self {
        Self { edits, ..Self::default() }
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
    background: bool,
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
        while let Tok::Redirect(to) = self.peek()?.clone() {
            self.take()?;
            self.group_writes(first, to.map_or(Edits::No, |w| output(&w, self.scope)));
        }
        Ok(Node::Group(items, if until == Until::Close { Shell::Copy } else { Shell::Same }))
    }

    /// The redirection of a group is its last command's.
    fn group_writes(&mut self, first: usize, writes: Edits) {
        if let Some(last) = self.cmds[first..].last_mut() {
            last.writes = last.writes.max(writes);
        }
    }

    fn deeper(&mut self) -> Read<()> {
        self.depth += 1;
        if self.depth > MAX_DEPTH { Err(Unreadable) } else { Ok(()) }
    }

    /// A script of its own: `bash -c 'script'`, or the whole command.
    fn script(&mut self, text: &str, errexit: bool) -> Read<Vec<Item>> {
        self.deeper()?;
        let place = self.place;
        let outer = (std::mem::replace(&mut self.lex, Lexer::new(text)), self.peeked.take(), self.errexit, self.grouped);
        (self.errexit, self.grouped) = (errexit, false);
        let items = self.list(Until::End)?;
        if self.errexit && self.grouped {
            return Err(Unreadable);
        }
        (self.lex, self.peeked, self.errexit, self.grouped) = outer;
        self.place = place;
        self.depth -= 1;
        Ok(items)
    }

    fn simple(&mut self) -> Read<Node> {
        let (mut words, mut writes, mut redirected) = (Vec::new(), Edits::No, false);
        loop {
            match self.peek()?.clone() {
                Tok::Word(w) => words.push(w),
                Tok::Redirect(to) => {
                    redirected = true;
                    writes = writes.max(to.map_or(Edits::No, |w| output(&w, self.scope)));
                }
                Tok::Op(Op::Open) => return Err(Unreadable),
                _ => break,
            }
            self.take()?;
        }
        if words.is_empty() && !redirected {
            return Err(Unreadable);
        }
        if words.first().is_some_and(|w| !w.quoted && NOT_READ.contains(&w.text.as_str())) {
            return Err(Unreadable);
        }
        let mut cmd = Cmd {
            status: Status::Varies,
            what: What::inert(),
            label: String::new(),
            writes,
            relays: false,
            background: false,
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
        if SHELLS.contains(&bin.as_str()) {
            if let Some((script, pipefail, errexit, nounset)) = shell_script(rest) {
                if nounset && script.text.contains('$') {
                    return Err(Unreadable);
                }
                let first = self.cmds.len();
                let items = self.script(&script.text, errexit)?;
                self.group_writes(first, writes);
                return Ok(Node::Group(items, Shell::New { pipefail, errexit }));
            }
        }
        let place = place_of(&words, self.place, self.scope);
        match bin.as_str() {
            "cd" | "pushd" => {
                // Its failure shows in the output (`note_output`), when that isn't sent away.
                cmd.status = if redirected { Status::Varies } else { Status::Always };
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
                let (status, nounset) = options(&rest[1..])?;
                // `set -u` stops the script at an unset variable.
                if nounset && self.lex.src.contains(&'$') {
                    return Err(Unreadable);
                }
                cmd.status = status;
                self.errexit |= matches!(cmd.status, Status::Set { errexit: Some(true), .. });
            }
            _ => {
                if !redirected && (ALWAYS.contains(&bin.as_str()) || (bin == "mkdir" && rest.iter().any(|w| w.text == "-p"))) {
                    cmd.status = Status::Always;
                }
                // With a file to read, it could fail.
                let reads_pipe = || rest[1..].iter().all(|w| w.text.starts_with('-') || w.text.parse::<u32>().is_ok());
                cmd.relays = RELAYS.contains(&bin.as_str()) && (bin == "tee" || reads_pipe());
                if bin == "tee" {
                    let to = rest[1..].iter().filter(|w| !w.text.starts_with('-')).map(|w| output(w, self.scope));
                    cmd.writes = cmd.writes.max(to.max().unwrap_or_default());
                }
                cmd.what = settled(what(rest, 0), rest, place, self.scope);
                if !cmd.what.runs.is_empty() {
                    cmd.label = self.scope.label(&line(rest), LABEL_CHARS);
                }
            }
        }
        Ok(self.push(cmd))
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

/// `set`'s options: `-e`, `-o pipefail`, `-euo pipefail`, and those that
/// change no result; and whether `-u` is on. Anything else (`set -- a b`)
/// isn't read.
fn options(words: &[Word]) -> Read<(Status, bool)> {
    let (mut pipefail, mut errexit, mut nounset) = (None, None, false);
    let mut at = 0;
    while let Some(w) = words.get(at) {
        at += 1;
        let on = w.text.starts_with('-');
        if !on && !w.text.starts_with('+') {
            return Err(Unreadable);
        }
        for flag in w.text[1..].chars() {
            match flag {
                'e' => errexit = Some(on),
                'u' => nounset |= on,
                'x' | 'v' => {}
                'o' => {
                    match words.get(at).map(|w| w.text.as_str()) {
                        Some("pipefail") => pipefail = Some(on),
                        Some("errexit") => errexit = Some(on),
                        Some("nounset") => nounset |= on,
                        Some("xtrace" | "verbose") => {}
                        _ => return Err(Unreadable),
                    }
                    at += 1;
                }
                _ => return Err(Unreadable),
            }
        }
    }
    Ok((Status::Set { pipefail, errexit }, nounset))
}

/// The script of `bash -lc 'script'`, and the options it starts with.
fn shell_script(words: &[Word]) -> Option<(&Word, bool, bool, bool)> {
    let (mut pipefail, mut errexit, mut nounset, mut inline) = (false, false, false, false);
    let mut at = 1;
    while let Some(w) = words.get(at).filter(|w| w.text.starts_with('-') && w.text.len() > 1) {
        at += 1;
        if w.text.starts_with("--") {
            continue;
        }
        for flag in w.text[1..].chars() {
            match flag {
                'c' => inline = true,
                'e' => errexit = true,
                'u' => nounset = true,
                'o' => {
                    match words.get(at).map(|w| w.text.as_str()) {
                        Some("pipefail") => pipefail = true,
                        Some("errexit") => errexit = true,
                        Some("nounset") => nounset = true,
                        _ => {}
                    }
                    at += 1;
                }
                _ => {}
            }
        }
    }
    Some((words.get(at).filter(|_| inline)?, pipefail, errexit, nounset))
}

/// Whether output sent to `to` edits the worktree.
fn output(to: &Word, scope: &Scope) -> Edits {
    let out = temporary(&to.text) || to.text.ends_with(".log") || (to.text.starts_with('/') && scope.holds(&to.text) == Place::Away);
    if out { Edits::No } else { Edits::Yes }
}

/// A device or a path in a temporary folder: no file of the worktree.
pub fn temporary(path: &str) -> bool {
    const ROOTS: &[&str] = &["/dev/", "/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/", "$TMPDIR/"];
    ROOTS.iter().any(|r| path.starts_with(r))
}

/// What a build or a test run leaves behind: removing it edits no source.
fn left_over(path: &str) -> bool {
    const LEFT: &[&str] = &["dist", "build", "coverage", "target", "node_modules", ".cache", ".next", ".turbo", "tmp"];
    let last = path.trim_end_matches('/').rsplit('/').next().unwrap_or("");
    temporary(path) || LEFT.contains(&last) || last.ends_with(".log")
}

// ─── What each command is ────────────────────────────────────────────────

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
        at += if valued.contains(&w.text.as_str()) { 2 } else { 1 };
    }
    at
}

const PM: &[&str] = &["npm", "pnpm", "yarn", "bun"];
/// Package-manager flags that take the next word.
const PM_VALUED: &[&str] = &["--prefix", "-C", "--dir", "--cwd", "--filter", "-F", "--workspace", "--loglevel", "--filter-prod"];

/// The first word of a package manager's call from `at` that is no flag.
fn pm_past(words: &[Word], mut at: usize) -> usize {
    let npm = words[0].bin() == "npm";
    loop {
        let next = past_flags(words, at, PM_VALUED);
        // npm's `-w` names a workspace; pnpm's is a switch.
        if !(npm && next > at && words.get(next - 1).is_some_and(|w| w.text == "-w")) {
            return next;
        }
        at = next + 1;
    }
}

/// A package manager's subcommand: past its flags and, for yarn, past
/// `workspace <name>`.
fn pm_sub(words: &[Word]) -> usize {
    let at = pm_past(words, 1);
    if words.get(at).is_some_and(|w| w.text == "workspace") { pm_past(words, at + 2) } else { at }
}

/// How many words start another command, when `words` begins with one that
/// does.
fn wrapper(words: &[Word]) -> Option<usize> {
    let bin = words.first()?.bin();
    let sub = |at: usize| words.get(at).map_or("", |w| w.text.as_str());
    Some(match bin.as_str() {
        // `command -v npm` only looks it up.
        "command" if sub(1).starts_with('-') => return None,
        "time" | "nohup" | "command" | "builtin" | "caffeinate" | "arch" | "xcrun" => past_flags(words, 1, &[]),
        "corepack" if PM.contains(&sub(1)) => 1,
        "nice" | "ionice" => past_flags(words, 1, &["-n", "-c"]),
        "sudo" => past_flags(words, 1, &["-u", "-g"]),
        "stdbuf" => past_flags(words, 1, &["-i", "-o", "-e"]),
        "env" | "cross-env" if !matches!(sub(1), "-S" | "-C") => past_flags(words, 1, &["-u"]),
        "timeout" | "gtimeout" => past_flags(words, 1, &["-k", "-s", "--signal", "--kill-after"]) + 1,
        "npx" | "bunx" | "pnpx" if !matches!(sub(1), "-c" | "--call") => past_flags(words, 1, &["-p", "--package"]),
        "uv" | "poetry" | "pipenv" | "pdm" | "rye" if sub(1) == "run" => past_flags(words, 2, &["--with", "--python", "-p"]),
        "bundle" if sub(1) == "exec" => 2,
        b if PM.contains(&b) => {
            let at = pm_sub(words);
            match sub(at) {
                "exec" | "dlx" | "x" => past_flags(words, at + 1, &["-p", "--package"]),
                _ => return None,
            }
        }
        _ => return None,
    })
}

/// Where the command's own flags send it (`npm --prefix app test`,
/// `cargo --manifest-path app/Cargo.toml test`).
fn place_of(words: &[Word], mut place: Place, scope: &Scope) -> Place {
    const FLAGS: &[&str] = &["--prefix", "--cwd", "--dir", "--directory", "--manifest-path", "--project-dir"];
    // `-C` names a folder for these; for others it is something else.
    let mut c = false;
    for (i, w) in words.iter().enumerate() {
        c |= matches!(w.bin().as_str(), "npm" | "pnpm" | "yarn" | "bun" | "make" | "gmake" | "cargo" | "ninja");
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
    "--init", "--print-config", "--env-info", "--dry-run", "--clearcache", "--clear-cache", "--listfilesonly", "--inspect-config",
];
/// Flags that let the check exit 0 without having passed.
const PROVES_NOTHING: &[&str] =
    &["--if-present", "--passwithnotests", "--pass-with-no-tests", "--exit-zero", "--no-bail", "--fail-never", "-fn", "--watch", "--watchall"];
/// Flags that change files as the command runs.
const FIXES: &[&str] = &["--fix", "--write", "--apply", "--apply-unsafe", "--in-place", "--autocorrect", "--update", "--updatesnapshot"];
/// Programs whose `-v` asks for more output; for the others it may ask for
/// the version.
const VERBOSE: &[&str] = &["pytest", "go", "cargo", "python", "python3", "mocha", "swift", "deno", "dotnet", "phpunit", "rspec", "make"];

/// `found` once the words around it are read: a call that only prints, one
/// that can pass without running, one that runs elsewhere or on a value
/// nobody can see.
fn settled(mut found: What, words: &[Word], place: Place, scope: &Scope) -> What {
    if !found.runs.is_empty() {
        let bin = words[0].bin();
        // `--watch=false` turns the flag off.
        let has = |flags: &[&str]| {
            words[1..].iter().any(|w| {
                let (flag, value) = w.text.split_once('=').unwrap_or((&w.text, ""));
                value != "false" && flags.contains(&flag.to_ascii_lowercase().as_str())
            })
        };
        if has(NOT_A_RUN) {
            return What::inert();
        }
        if has(FIXES) || (has(&["-u"]) && !bin.starts_with("python")) {
            found.edits = Edits::Yes;
        }
        let elsewhere = |w: &Word| w.text.starts_with('/') && !matches!(scope.holds(&w.text), Place::Here(_));
        let unsure = has(PROVES_NOTHING)
            || (has(&["-v"]) && !VERBOSE.contains(&bin.as_str()))
            || place == Place::Unsure
            || words[1..].iter().any(|w| w.expands || elsewhere(w));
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

/// Commands that run none of the project's code and change none of its files.
const INERT: &[&str] = &[
    "ls", "cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "fd", "tree", "cut", "sort", "uniq", "wc", "tr", "nl", "diff",
    "cmp", "comm", "column", "echo", "printf", "true", "false", ":", "test", "[", "pwd", "mkdir", "touch", "chmod", "stat", "file", "du", "df",
    "date", "sleep", "which", "type", "command", "whereis", "whoami", "hostname", "uname", "id", "env", "printenv", "export", "unset", "gh", "curl",
    "wget", "jq", "yq", "basename", "dirname", "realpath", "readlink", "tee", "ps", "lsof", "kill", "pkill", "pgrep", "open", "clear", "wait",
    "jobs", "seq", "md5", "shasum", "sha256sum", "xxd", "od", "strings", "pbcopy", "pbpaste", "brew", "rustup", "rustc", "nvm", "umask", "ulimit",
    "shopt", "paste", "tac", "rev", "base64", "hexdump", "md5sum", "sha1sum", "cksum", "dig", "uptime", "local", "declare", "read", "pip", "pip3", "ping", "nc", "sw_vers", "xcode-select", "bat",
];

const TEST: CheckClass = CheckClass::Test;
const BUILD: CheckClass = CheckClass::Build;
const LINT: CheckClass = CheckClass::Lint;
const TYPES: CheckClass = CheckClass::Types;

/// What a command (its wrappers and assignments taken off) is. `depth`
/// counts the commands that started it.
fn what(words: &[Word], depth: usize) -> What {
    // A program named by a variable, or one started by a chain of others.
    if words[0].expands || depth > MAX_STARTED {
        return What::opaque(&line(words));
    }
    tool(words, depth).unwrap_or_else(|| {
        let asks = words.len() == 2 && matches!(words[1].text.as_str(), "--version" | "--help" | "-V" | "-v" | "-h" | "version");
        if asks { What::inert() } else { What::opaque(&line(words)) }
    })
}

fn line(words: &[Word]) -> String {
    words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")
}

/// What a known program does; `None` for any other.
fn tool(words: &[Word], depth: usize) -> Option<What> {
    let bin = words[0].bin();
    let args: Vec<&str> = words[1..].iter().map(|w| w.text.as_str()).collect();
    let has = |flag: &str| args.contains(&flag);
    let any = |flags: &[&str]| args.iter().any(|a| flags.contains(a));
    let first = args.iter().copied().find(|a| !a.starts_with('-')).unwrap_or("");
    let edits_if = |on: bool| Some(What::edits(if on { Edits::Yes } else { Edits::No }));
    Some(match bin.as_str() {
        "vitest" if matches!(first, "list" | "init" | "bench") => What::inert(),
        "playwright" | "cypress" if !matches!(first, "test" | "run") => What::inert(),
        "vitest" | "jest" | "mocha" | "ava" | "playwright" | "cypress" | "pytest" | "phpunit" | "rspec" | "gotestsum" | "bats" | "karma" => {
            What::check(TEST)
        }
        // `format`, `init`, `rule`: not a lint run.
        "biome" if !matches!(first, "check" | "lint" | "ci") => return edits_if(any(&["--write", "--fix"])),
        "ruff" if first != "check" => return edits_if(first == "format" && !any(&["--check", "--diff"])),
        "golangci-lint" if first != "run" => What::inert(),
        "eslint" | "oxlint" | "biome" | "ruff" | "flake8" | "pylint" | "stylelint" | "golangci-lint" | "rubocop" | "swiftlint" | "ktlint" => {
            let mut lint = What::check(LINT);
            if (bin == "rubocop" && any(&["-a", "-A"])) || (bin == "ktlint" && has("-F")) {
                lint.edits = Edits::Yes;
            }
            lint
        }
        "shellcheck" | "actionlint" | "hadolint" | "markdownlint" => What::inert().and_maybe(&[LINT]),
        // A formatter's check is no lint, but a hand-off may call it one.
        "prettier" => What::edits(if any(&["--write", "-w"]) { Edits::Yes } else { Edits::No }).and_maybe(&[LINT]),
        "black" | "isort" | "rustfmt" => {
            let checks = any(&["--check", "--diff", "--check-only", "-c"]);
            What::edits(if checks { Edits::No } else { Edits::Yes }).and_maybe(&[LINT])
        }
        "gofmt" | "goimports" => return edits_if(has("-w")),
        "mypy" | "pyright" | "basedpyright" | "vue-tsc" | "svelte-check" | "tsgo" => What::check(TYPES),
        // It reports type errors whether or not it writes the output, which
        // may be the project's build.
        "tsc" => {
            let types = What::check(TYPES);
            if args.iter().any(|a| a.eq_ignore_ascii_case("--noemit")) { types } else { types.and_maybe(&[BUILD]) }
        }
        "esbuild" | "rollup" | "webpack" | "swc" | "ninja" if !matches!(first, "serve" | "watch" | "configtest" | "info") => What::check(BUILD),
        "vite" | "next" | "nuxt" | "nuxi" | "astro" | "parcel" | "remix" | "ng" => match first {
            "build" => What::check(BUILD).and_maybe(&[TYPES, LINT]),
            "lint" => What::check(LINT),
            "test" => What::check(TEST),
            "typecheck" | "check" => What::check(TYPES),
            "" | "dev" | "start" | "serve" | "preview" | "info" | "telemetry" | "sync" => What::inert(),
            _ => return None,
        },
        "xcodebuild" => {
            let actions = positional(words, &["-scheme", "-project", "-workspace", "-configuration", "-destination", "-sdk", "-target", "-arch", "-derivedDataPath"]);
            let tests = actions.iter().any(|a| matches!(*a, "test" | "test-without-building"));
            match (tests, actions.contains(&"build")) {
                (true, true) => What { runs: vec![(BUILD, Proof::PassOnly), (TEST, Proof::PassOnly)], ..What::default() },
                (true, false) => What::check(TEST).and_maybe(&[BUILD]),
                _ if any(&["-list", "-version", "-showBuildSettings", "-showsdks"]) || actions[..] == ["clean"] => What::inert(),
                _ => What::check(BUILD),
            }
        }
        "cmake" => if has("--build") { What::check(BUILD) } else { What::inert() },
        "make" | "gmake" | "just" | "task" | "rake" | "mage" => {
            let make = matches!(bin.as_str(), "make" | "gmake");
            if any(&["-n", "--dry-run", "--list"]) || (make && any(&["--just-print", "--recon", "-q", "--question", "-t", "--touch"])) {
                return Some(What::inert());
            }
            let mut targets = positional(words, &["-C", "-f", "--file", "--directory", "-o", "-W", "-d"]);
            // `-j 4`: the count is no target.
            targets.retain(|t| !t.chars().all(|c| c.is_ascii_digit()));
            let mut all = What::default();
            for target in &targets {
                let one = script(target, target).at_most(if targets.len() > 1 { Proof::PassOnly } else { Proof::Full });
                all.runs.extend(one.runs);
                all.maybe.extend(one.maybe);
                all.edits = all.edits.max(one.edits);
            }
            if targets.is_empty() {
                // The default target: a build, most often.
                all = What::opaque(if make { "build" } else { "" });
            }
            if make && any(&["-i", "--ignore-errors"]) { all.at_most(Proof::Nothing) } else { all }
        }
        "gradle" | "gradlew" => {
            let tasks: Vec<&str> = positional(words, &["-p", "-x", "--tests", "--exclude-task"]).iter().map(|t| t.rsplit(':').next().unwrap_or("")).collect();
            if has("-m") || !tasks.is_empty() && tasks.iter().all(|t| matches!(*t, "tasks" | "help" | "dependencies" | "projects" | "properties" | "clean")) {
                return Some(What::inert());
            }
            match tasks.iter().copied().filter(|t| *t != "clean").collect::<Vec<_>>()[..] {
                ["test"] => What::check(TEST).and_maybe(&[BUILD]),
                ["assemble"] => What::check(BUILD),
                ["build"] => What::check(BUILD).and_maybe(&[TEST, LINT]),
                ["lint"] => What::check(LINT),
                _ => return None,
            }
        }
        "mvn" | "mvnw" => {
            let skips = args.iter().any(|a| a.starts_with("-DskipTests") || a.starts_with("-Dmaven.test"));
            match positional(words, &["-f", "-pl", "-P"]).last().copied().unwrap_or("") {
                "test" if skips => return None,
                "test" => What::check(TEST).and_maybe(&[BUILD]),
                "compile" | "test-compile" => What::check(BUILD),
                "package" | "verify" | "install" => What::check(BUILD).and_maybe(&[TEST, LINT]),
                "clean" => What::inert(),
                _ => return None,
            }
        }
        b if PM.contains(&b) => package_manager(b, words, depth),
        "cargo" => {
            const VALUED: &[&str] = &["--manifest-path", "--config", "-C", "--color", "-Z", "--target-dir", "-p", "--package"];
            let at = past_flags(words, if words.get(1).is_some_and(|w| w.text.starts_with('+')) { 2 } else { 1 }, VALUED);
            match words.get(at).map_or("", |w| w.text.as_str()) {
                "test" | "t" => if has("--no-run") { What::inert().and_maybe(&[BUILD, TYPES]) } else { What::check(TEST).and_maybe(&[BUILD, TYPES]) },
                "nextest" => if words.get(at + 1).is_some_and(|w| w.text == "run") { What::check(TEST).and_maybe(&[BUILD, TYPES]) } else { What::inert() },
                "build" | "b" => What::check(BUILD).and_maybe(&[TYPES]),
                "check" | "c" => What::check(TYPES).and_maybe(&[BUILD]),
                "clippy" => What::check(LINT).and_maybe(&[BUILD, TYPES]),
                "fmt" => What::edits(if has("--check") { Edits::No } else { Edits::Yes }).and_maybe(&[LINT]),
                "fix" | "add" | "remove" | "rm" | "update" | "generate-lockfile" => What::edits(Edits::Yes),
                "" | "tree" | "metadata" | "fetch" | "search" | "clean" | "doc" | "version" | "locate-project" | "pkgid" | "install" | "info" => What::inert(),
                _ => return None,
            }
        }
        "go" => match first {
            "test" if has("-c") || args.iter().any(|a| a.starts_with("-list")) => What::inert().and_maybe(&[BUILD]),
            // `-run '^$'` compiles the tests and runs none.
            "test" if args.iter().any(|a| a.contains("^$")) => What::inert().and_maybe(&[BUILD]),
            "test" => What::check(TEST).and_maybe(&[BUILD, TYPES]),
            "build" => What::check(BUILD).and_maybe(&[TYPES]),
            "vet" => What::check(LINT).and_maybe(&[TYPES]),
            "mod" if any(&["download", "verify", "graph", "why"]) => What::inert(),
            "fmt" | "get" | "mod" => What::edits(Edits::Yes),
            "version" | "env" | "list" | "doc" | "install" | "clean" | "" => What::inert(),
            _ => return None,
        },
        "deno" | "dotnet" | "swift" | "mix" => match first {
            "test" => What::check(TEST).and_maybe(&[BUILD, TYPES]),
            "build" | "compile" => What::check(BUILD).and_maybe(&[TYPES]),
            "lint" | "credo" => What::check(LINT),
            "check" | "dialyzer" => What::check(TYPES),
            "task" => script(positional(words, &[]).get(1).copied().unwrap_or(""), &line(words)),
            "restore" | "info" | "package" | "clean" | "" => What::inert(),
            "fmt" | "format" => {
                let checks = any(&["--check", "--check-formatted", "--verify-no-changes"]);
                What::edits(if checks { Edits::No } else { Edits::Yes }).and_maybe(&[LINT])
            }
            _ => return None,
        },
        b if b.starts_with("python") => match words.iter().position(|w| w.text == "-m").and_then(|at| words.get(at + 1..)) {
            Some([module, ..]) if module.text == "unittest" => What::check(TEST),
            Some(module) if !module.is_empty() && depth < MAX_STARTED => return tool(module, depth + 1),
            _ if first.ends_with("manage.py") && args.get(1) == Some(&"test") => What::check(TEST),
            _ => return None,
        },
        // Its own flags come before the script; the rest are the script's.
        "node" => {
            let own = &words[..past_flags(words, 1, &["--import", "--require", "-r", "--loader", "--env-file"]).min(words.len())];
            let flag = |flags: &[&str]| own.iter().any(|w| flags.contains(&w.text.as_str()));
            if flag(&["--test"]) {
                What::check(TEST)
            } else if flag(&["--check", "-c"]) {
                What::inert()
            } else {
                return None;
            }
        }
        // Left over from `unwrapped`: a form of theirs it doesn't take off.
        "env" | "rustup" | "nvm" if !matches!(first, "" | "use" | "install" | "show" | "ls" | "list" | "target" | "component" | "toolchain") => {
            return None;
        }
        "uv" | "poetry" | "pipenv" | "bundle" | "pdm" | "rye" => match first {
            "add" | "remove" | "lock" | "update" => What::edits(Edits::Yes),
            "" | "sync" | "install" | "pip" | "venv" | "check" | "show" | "list" => What::inert(),
            _ => return None,
        },
        "php" if first == "artisan" && args.get(1) == Some(&"test") => What::check(TEST),
        "rails" if first == "test" => What::check(TEST),
        "git" => What::edits(git(words)),
        "sed" | "gsed" => return edits_if(args.iter().any(|a| in_place(a))),
        "awk" | "gawk" => return edits_if(has("inplace")),
        // Their inline code can do anything; `-i` edits in place.
        "perl" | "ruby" if args.iter().any(|a| in_place(a)) => What::edits(Edits::Yes),
        "patch" => return edits_if(!has("--dry-run")),
        "rm" | "mv" | "cp" | "ln" | "rsync" | "tar" | "unzip" | "dd" | "truncate" | "install" | "rmdir" => {
            let paths: Vec<&&str> = args.iter().filter(|a| !a.starts_with('-')).collect();
            // A copy changes only where it lands.
            let touched = if matches!(bin.as_str(), "cp" | "rsync") { &paths[paths.len().saturating_sub(1)..] } else { &paths[..] };
            What::edits(if !touched.is_empty() && touched.iter().all(|p| left_over(p)) { Edits::No } else { Edits::Maybe })
        }
        "find" => match words.iter().position(|w| matches!(w.text.as_str(), "-exec" | "-execdir" | "-ok")) {
            Some(at) => started(&words[at + 1..], depth),
            None => What::edits(if has("-delete") { Edits::Maybe } else { Edits::No }),
        },
        "xargs" => started(&words[past_flags(words, 1, &["-n", "-I", "-P", "-L", "-s", "-d"]).min(words.len())..], depth),
        // What it sources is out of sight, unless it only sets the shell up.
        "source" | "." => match first.rsplit('/').next().unwrap_or("") {
            "activate" | "nvm.sh" | "env" | ".env" | ".envrc" | ".zshrc" | ".bashrc" | ".profile" | ".bash_profile" => What::inert(),
            _ => What::opaque(first),
        },
        // `./test` and `bin/test` are the project's own.
        b if INERT.contains(&b) && (!words[0].text.contains('/') || words[0].text.starts_with("/usr/") || words[0].text.starts_with("/bin/")) => What::inert(),
        _ => return None,
    })
}

/// A command another one starts for each of its inputs: it may have none, and
/// the exit status is the other's.
fn started(words: &[Word], depth: usize) -> What {
    let inner = unwrapped(words);
    if inner.is_empty() { What::inert() } else { what(inner, depth + 1).at_most(Proof::Nothing) }
}

/// `-i`, `-pi`, `-Ei`, `-i.bak`: edit the files in place (sed, perl, ruby).
fn in_place(arg: &str) -> bool {
    arg.strip_prefix('-').is_some_and(|flags| flags.trim_start_matches(|c| "pnlaEw0srzu".contains(c)).starts_with('i')) || arg.starts_with("--in-place")
}

/// The words after the program that are no flags, assignments or flag values.
fn positional<'w>(words: &'w [Word], valued: &[&str]) -> Vec<&'w str> {
    let mut out = Vec::new();
    let mut at = 1;
    while at < words.len() {
        let next = past_flags(words, at, valued);
        if let Some(w) = words.get(next).filter(|w| !w.assigns()) {
            out.push(w.text.as_str());
        }
        at = next + 1;
    }
    out
}

fn git(words: &[Word]) -> Edits {
    let at = past_flags(words, 1, &["-C", "-c", "--git-dir", "--work-tree"]);
    let rest: Vec<&str> = words[at.min(words.len())..].iter().map(|w| w.text.as_str()).collect();
    let has = |flag: &str| rest.contains(&flag);
    let edits = match rest.first().copied().unwrap_or("") {
        // A new branch where the worktree already is.
        "checkout" | "switch" if rest.len() == 3 && matches!(rest[1], "-b" | "-c") => false,
        "restore" => !has("--staged") || has("--worktree"),
        "apply" => !["--check", "--stat", "--numstat", "--cached"].iter().any(|f| has(f)),
        "clean" => !has("-n") && !has("--dry-run"),
        "stash" => !matches!(rest.get(1), Some(&("list" | "show" | "drop" | "clear"))),
        "reset" => has("--hard") || has("--merge") || has("--keep"),
        "checkout" | "switch" | "merge" | "rebase" | "pull" | "cherry-pick" | "revert" | "am" | "rm" | "mv" => true,
        "bisect" | "filter-branch" | "submodule" => return Edits::Maybe,
        _ => false,
    };
    if edits { Edits::Yes } else { Edits::No }
}

fn package_manager(bin: &str, words: &[Word], depth: usize) -> What {
    let at = pm_sub(words);
    let Some(sub) = words.get(at).map(|w| w.text.as_str()) else {
        // `yarn` alone installs; the others print their help.
        return What::inert();
    };
    match sub {
        _ if words[at].expands => What::opaque(&line(words)),
        "test" | "t" | "tst" => What::check(TEST),
        "run" | "run-script" => match words.get(pm_past(words, at + 1)) {
            Some(name) => script(&name.text, &line(words)),
            None => What::inert(),
        },
        "install" | "i" | "ci" | "add" | "remove" | "rm" | "uninstall" | "update" | "up" | "upgrade" | "dedupe" => {
            let names = words.get(pm_past(words, at + 1)).is_some();
            let edits = sub != "ci" && (names || !matches!(sub, "install" | "i"));
            What::edits(if edits { Edits::Yes } else { Edits::No })
        }
        "pkg" | "version" => What::edits(Edits::Maybe),
        "ls" | "list" | "why" | "view" | "info" | "outdated" | "audit" | "config" | "root" | "bin" | "pack" | "whoami" | "cache" | "store"
        | "help" | "explain" | "prune" | "rebuild" | "link" | "login" | "publish" | "init" | "create" => What::inert(),
        // npm runs a script only through `run`, `test` and `start`.
        "start" | "stop" | "restart" => What::inert(),
        _ if bin == "npm" => What::inert(),
        // `yarn tsc --noEmit`, `pnpm lint`: a program or a script.
        _ => {
            let program = if INERT.contains(&sub) || depth >= MAX_STARTED { None } else { tool(&words[at..], depth + 1) };
            program.unwrap_or_else(|| script(sub, &line(words)))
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
        "server", "frontend", "backend", "rust", "js", "ts", "node", "main", "core", "src", "strict", "check", "fast", "full", "quiet", "local",
        "fix", "write",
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
    let edits = if has(&["fix", "write", "update"]) || (has(&["format", "fmt"]) && !has(&["check"])) {
        Edits::Yes
    } else if has(&["generate", "gen", "codegen"]) || (formats && !has(&["check"])) {
        Edits::Maybe
    } else {
        Edits::No
    };
    match classes[..] {
        [] if formats || has(&["fix"]) => What::edits(edits).and_maybe(&[LINT]),
        [] if !parts.is_empty() && parts.iter().all(|p| matches!(*p, "dev" | "start" | "serve" | "preview" | "storybook" | "watch")) => What::inert(),
        [] => What::opaque(line),
        [class] => {
            let mut one = What::check(class).at_most(if odd { Proof::Nothing } else { Proof::Full });
            one.edits = edits;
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
        for node in nodes {
            let mut own = *sh;
            self.node(node, &mut own);
            last = own.ok;
            all &= last;
        }
        let reads_on = |n: &Node| matches!(n, Node::Cmd(i) if self.cmds[*i].relays);
        self.cut_off |= sh.pipefail && !nodes[1..].iter().all(reads_on);
        sh.ok = if sh.pipefail { all } else { last };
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
    // One command may run a class twice (`make test test-docs`): the weaker proof counts.
    let runs = |c: &Cmd, class: CheckClass| c.what.runs.iter().filter(|(k, _)| *k == class).map(|(_, p)| *p).max();
    if cmds.iter().any(|c| !c.what.runs.is_empty()) && varying as usize <= MAX_VARYING {
        for bits in 0..1u32 << varying {
            let mut world = World { cmds, bits, bit: &bit, did: vec![Did::NotRun; cmds.len()], cut_off: false };
            let mut sh = Running { ok: true, pipefail: false, errexit: false, over: false };
            world.list(items, &mut sh);
            let (good, bad) = (sh.ok, !sh.ok || world.cut_off);
            seen = (seen.0 | good, seen.1 | bad);
            for (proof, class) in proved.iter_mut().zip(CLASSES) {
                let of = || cmds.iter().zip(&world.did).filter_map(|(c, did)| runs(c, class).map(|p| (p, *did)));
                if good {
                    proof.0 &= of().all(|(p, did)| p != Proof::Nothing && did == Did::Passed);
                }
                if bad {
                    proof.1 &= of().any(|(p, did)| p == Proof::Full && did == Did::Failed);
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
        out.checks.push(Ran {
            class,
            label: cmds[last].label.clone(),
            pass: seen.0 && proof.0,
            fail: seen.1 && proof.1,
            alone: varying == 1,
            then_edits: after.map(|(_, c)| c.what.edits.max(c.writes)).max().unwrap_or_default(),
        });
    }
    out
}

/// What `command` runs and what its exit status will prove, read once, when
/// the call is journaled: the journal keeps this, not the command.
pub fn read(command: &str, scope: &Scope) -> Facts {
    if command.len() <= MAX_COMMAND {
        let mut parser = Parser {
            lex: Lexer::new(""),
            peeked: None,
            cmds: Vec::new(),
            place: Place::Here(0),
            depth: 0,
            errexit: false,
            grouped: false,
            scope,
        };
        if let Ok(items) = parser.script(command, false) {
            return prove(&items, &parser.cmds);
        }
    }
    unread(command, scope)
}

/// [`read`] for a command known only by its cut first line: the checks it
/// names ran, nothing is proved, and the rest of it may have done anything.
pub fn read_cut(first_line: &str) -> Facts {
    let mut facts = read(first_line, &Scope::default());
    for ran in &mut facts.checks {
        (ran.pass, ran.fail, ran.alone) = (false, false, false);
    }
    facts.maybe = CLASSES.to_vec();
    facts.edits = facts.edits.max(Edits::Maybe);
    facts
}

/// The facts of a command that isn't read: every check it names may have
/// gone either way, and it may have done anything else.
fn unread(command: &str, scope: &Scope) -> Facts {
    let label = scope.label(command, LABEL_CHARS);
    Facts {
        checks: mentions(command)
            .into_iter()
            .map(|class| Ran { class, label: label.clone(), pass: false, fail: false, alone: false, then_edits: Edits::No })
            .collect(),
        maybe: CLASSES.to_vec(),
        edits: Edits::Maybe,
    }
}
