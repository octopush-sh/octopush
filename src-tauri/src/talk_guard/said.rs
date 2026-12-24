//! What a line only says (#1994, #2004): the messages its commands store or
//! send, a variable kept for one, and a here-document that is one; the strings
//! `git` and `gh` run themselves; and whether a command leaves the check able
//! to tell which words are text. Pure. What it can't tell about is judged like
//! any other word.

use super::{argument, script, short_flag, unknown_word, unwrapped, words, SHELLS};
use crate::chat_engine::{CommandWord, Lexer, Message, Messages, Run, WordRole};
use regex::Regex;
use std::collections::{BTreeSet, HashSet};
use std::sync::OnceLock;

/// How many variables of a line may keep a message, and how many `$(…)` deep
/// their uses are read.
const MAX_KEPT: usize = 8;
const MAX_DEPTH: usize = 4;

fn matches(re: &'static OnceLock<Regex>, pattern: &str, text: &str) -> bool {
    re.get_or_init(|| Regex::new(pattern).unwrap()).is_match(text)
}

/// The program a command runs, past its wrappers, by its place in `argv`.
fn runs(argv: &[&CommandWord]) -> Option<usize> {
    argv.iter().position(|w| w.role == WordRole::Program).and_then(|p| unwrapped(argv, p))
}

/// The messages that the commands of `line` only store or send (#1994): the
/// words that are one ([`words::Taken::messages`]); the value of a variable
/// that only holds one (`own`: no other shell line sees it); and a
/// here-document whose delimiter is quoted, when all it does is give one to
/// such a command (`git commit -F -`), itself or through a `cat`, or to such a
/// variable (`read -r -d '' MSG`). What a message says names no file.
pub(crate) fn messages(line: &Lexer, own: bool) -> Messages {
    if !line.s.windows(2).any(|w| matches!(w, ['g', 'i' | 'h'])) {
        return Messages::default();
    }
    let taken = words::taken(&line.out);
    let mut said: BTreeSet<usize> = taken.messages.iter().copied().collect();
    let mut given = taken.given;
    let (mut from, mut kept) = (0, 0);
    let mut before: Option<(usize, bool)> = None;
    for command in line.out.chunk_by(|a, b| a.segment == b.segment) {
        let segment = command[0].segment;
        let words: Vec<(usize, &CommandWord)> = command.iter().enumerate().filter(|(_, w)| w.role != WordRole::Data).map(|(k, w)| (from + k, w)).collect();
        from += command.len();
        let plain = words.iter().all(|(_, w)| !w.redirect);
        // `cat <<'E' | git commit -F -`
        if line.starts.get(segment) == Some(&'|') && given.contains(&segment) {
            given.extend(before.filter(|(s, cat)| *cat && s + 1 == segment).map(|b| b.0));
        }
        if !words.is_empty() {
            let mut texts = words.iter().map(|(_, w)| w.word.as_str());
            before = Some((segment, plain && texts.next() == Some("cat") && texts.all(|t| t == "-")));
        }
        if !own || kept >= MAX_KEPT || !plain {
            continue;
        }
        let sets = words.iter().all(|(_, w)| w.role == WordRole::Argument);
        let reads = words.iter().position(|(_, w)| w.role == WordRole::Program && w.word == "read").map(|p| &words[p + 1..]);
        if sets {
            for &(i, w) in &words {
                let Some((name, _)) = w.word.split_once('=').filter(|(name, value)| holds_message(name) && !value.is_empty()) else { continue };
                kept += 1;
                if kept <= MAX_KEPT && literal(line, w, name) && only_said(line, name, i, &taken.messages) {
                    said.insert(i);
                }
            }
        } else if let Some([flags @ .., (i, w)]) = reads.filter(|r| r.iter().all(|(_, w)| w.text == Some(false))) {
            let flags = flags.iter().all(|(_, w)| matches!(w.word.as_str(), "-r" | "-d" | "-rd" | ""));
            kept += 1;
            if flags && holds_message(&w.word) && only_said(line, &w.word, *i, &taken.messages) {
                given.insert(segment);
            }
        }
    }
    let word = |i: usize| {
        let w = &line.out[i];
        // Of a variable, its value.
        let name = if taken.messages.contains(&i) { 0 } else { w.word.find('=').map_or(0, |n| n + 1) };
        Message { at: (w.at.0 + name, w.at.1), runs: w.text != Some(false) }
    };
    let docs = line.docs.iter().enumerate().filter(|(_, (_, body))| body.quoted && given.contains(&body.segment)).map(|(k, _)| k).collect();
    Messages { words: said.into_iter().map(word).collect(), docs }
}

/// Whether the variable `name` says it holds a message. No program reads one
/// of these from its environment.
fn holds_message(name: &str) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    matches(&NAME, r"(?i)^[a-z_]*(?:msg|message|title|subject|body|notes|description|summary|comment)[0-9]*$", name)
}

/// Whether `w` starts with `NAME=` as the line writes it.
fn literal(line: &Lexer, w: &CommandWord, name: &str) -> bool {
    line.s[w.at.0..w.at.1].iter().copied().take(name.len() + 1).eq(name.chars().chain(['=']))
}

/// Commands that may use any variable of the shell without naming it as
/// `$NAME`, or run text that does.
const SEES_ALL: &[&str] = &["eval", "source", ".", "let", "[[", "trap", "alias", "bind", "compgen", "complete", "mapfile", "readarray", "fc", "history", "printenv"];
/// Those that do unless all they are given is `NAME=value`.
const DECLARES: &[&str] = &["export", "declare", "typeset", "local", "readonly"];

/// Whether `line` uses the variable `name`, set by its word `own`, for nothing
/// but messages (`said`): any other word that names it, a second value and
/// a function that changes it included, or a command that may use it unnamed,
/// says no.
fn only_said(line: &Lexer, name: &str, own: usize, said: &HashSet<usize>) -> bool {
    line_only_says(line, name, Some(own), said, 0)
}

fn line_only_says(line: &Lexer, name: &str, own: Option<usize>, said: &HashSet<usize>, depth: usize) -> bool {
    static PLAIN: OnceLock<Regex> = OnceLock::new();
    // Arithmetic takes a bare name, and an array holds words, not variables.
    let syntax = line.bare.contains("((") || line.bare.contains("=(");
    if depth > MAX_DEPTH || syntax || line.docs.iter().any(|(_, body)| !body.quoted && body.text.contains(['$', '`'])) {
        return false;
    }
    let names = |text: &str| {
        let part = |c: Option<char>| c.is_some_and(|c| c == '_' || c.is_ascii_alphanumeric());
        text.match_indices(name).any(|(at, _)| !part(text[..at].chars().next_back()) && !part(text[at + name.len()..].chars().next()))
    };
    let used = format!("${name}");
    // Data words of a here-document's body hold no place in the line.
    let placed: Vec<(usize, &CommandWord)> = line.out.iter().enumerate().filter(|(_, w)| w.role != WordRole::Data || w.inline).collect();
    for command in placed.chunk_by(|a, b| a.1.segment == b.1.segment) {
        let argv: Vec<&CommandWord> = command.iter().map(|w| w.1).filter(|w| argument(w)).collect();
        let first = argv.iter().position(|w| w.role == WordRole::Program);
        let mut tool = false;
        let base = |w: &CommandWord| w.word.rsplit('/').next().unwrap_or_default().to_string();
        let run = runs(&argv);
        // `env` alone writes the variables out.
        if run.is_none() && argv.iter().any(|w| base(w) == "env") {
            return false;
        }
        if let Some((first, run)) = first.zip(run) {
            let rest = &argv[run + 1..];
            let program = argv[run].word.as_str();
            let sets = |w: &&CommandWord| w.word.split_once('=').is_some_and(|(n, _)| !n.contains(['$', '`']));
            let shows = |w: &&CommandWord| !w.word.starts_with(['-', '+']) && !matches!(w.word.as_str(), "errexit" | "pipefail" | "nounset" | "noglob" | "xtrace" | "errtrace");
            let all = argv[first..=run].iter().any(|w| SEES_ALL.contains(&base(w).as_str()))
                || (DECLARES.contains(&program) && !(rest.iter().all(sets) && !rest.is_empty()))
                || (program == "set" && (rest.is_empty() || rest.iter().any(|w| shows(w) || short_flag(&w.word.replace('+', "-"), "ak"))));
            if all || unknown_word(argv[run]) {
                return false;
            }
            tool = matches!(program, "git" | "gh");
        }
        for (i, w) in command.iter().filter(|(i, _)| Some(*i) != own) {
            let text = without_spans(line, w);
            if !text.contains(['\'', '"', '\\', '$']) && !text.contains(name) {
                continue;
            }
            // As the shell joins it: `M"S"G`, or a name split by a `\` at a line's end.
            let joined = text.replace("\\\n", "").replace(['\'', '"', '\\'], "");
            let pieces = joined.matches(name).count() > text.matches(name).count();
            if joined.contains("$[") {
                return false;
            }
            // Another variable for a message, whatever it says.
            let another = first.is_none() && w.text == Some(false) && w.word.split_once('=').is_some_and(|(n, _)| n != name && holds_message(n));
            let word = tool && (said.contains(i) || !(pieces || joined.contains(&used)));
            if (pieces || names(&text)) && !another && !word {
                return false;
            }
        }
    }
    line.spans.iter().all(|&(from, to, kind)| {
        let text: String = line.s[from..to].iter().collect();
        match kind {
            // `"${MSG}"`
            '{' if text == name => {
                let at = placed.partition_point(|(_, w)| w.at.0 <= from).checked_sub(1).map(|k| placed[k]);
                at.is_some_and(|(i, w)| from < w.at.1 && said.contains(&i))
            }
            '{' => matches(&PLAIN, r"^#?\w+(?:$|:?[-+=?]|[#%/^,])", &text) && !text.replace("\\\n", "").replace(['\'', '"', '\\'], "").contains(name),
            // `$((…))`
            _ if text.starts_with('(') => false,
            _ => {
                let inner = line.inner((from, to, kind));
                let said = words::taken(&inner.out).messages;
                line_only_says(&inner, name, None, &said, depth + 1)
            }
        }
    })
}

/// `w` as `line` writes it, a space in place of what each of its spans holds.
fn without_spans(line: &Lexer, w: &CommandWord) -> String {
    let (mut at, mut out) = (w.at.0, String::new());
    for &(from, to, _) in &line.spans[line.spans.partition_point(|span| span.0 < w.at.0)..] {
        if from >= w.at.1 {
            break;
        }
        out.extend(&line.s[at..from]);
        out.push(' ');
        at = to;
    }
    out.extend(&line.s[at.min(w.at.1)..w.at.1]);
    out
}

/// The settings of `git`, and the variables, that name a command it or `gh`
/// runs. A variable of the last kind names a setting's value, whichever it is.
const SETTING: &str = r"(?i)^(?:core\.(?:editor|pager|sshcommand|fsmonitor|askpass|gitproxy)|sequence\.editor|pager\..+|[\w.-]+\.(?:textconv|driver|clean|smudge|process|command|cmd|program|external|helper|difffilter)|alias\..+)$";
const VARIABLE: &str = r"^(?:(?:GIT_|GH_|GIT_SEQUENCE_)?EDITOR|VISUAL|(?:GIT_|GH_|MAN)?PAGER|(?:GH_)?BROWSER|(?:GIT_|SSH_)ASKPASS|GIT_SSH_COMMAND|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|GIT_CONFIG_VALUE_\d+)$";
/// Editors and pagers that run nothing of the text they get.
const SHOWS: &[&str] = &["true", "false", ":", "cat", "less", "more", "delta", "bat", "diff-so-fancy", "vi", "vim", "nvim", "nano", "emacs", "code"];

/// The strings `git` and `gh` run as commands in a line, by segment, and
/// whether one may get a message, and run it: an editor or a pager named in a
/// setting (`-c core.editor=…`, `git config`) or a variable (`GIT_EDITOR=…`),
/// an alias, `rebase --exec`, `submodule foreach` and the like.
pub(crate) fn tools_run(words: &[CommandWord]) -> Vec<(usize, String, bool)> {
    static KEY: OnceLock<Regex> = OnceLock::new();
    static NAME: OnceLock<Regex> = OnceLock::new();
    let mut out = Vec::new();
    for command in words.chunk_by(|a, b| a.segment == b.segment) {
        let argv: Vec<&CommandWord> = command.iter().filter(|w| argument(w)).collect();
        let segment = command[0].segment;
        // `key` (`alias.x`) names what to run, `gh`'s or `git`'s own unless
        // it starts with a `!`.
        let mut add = |key: &str, value: &str, own: &str| {
            let key = key.to_lowercase();
            let named = key.starts_with("alias.");
            let text = match value.strip_prefix('!') {
                Some(command) => command.to_string(),
                None if named => format!("{own} {value}"),
                None => value.to_string(),
            };
            let program = value.split_whitespace().next().unwrap_or_default().trim_matches(['\'', '"']);
            let gets = !named && !["ssh", "askpass", "helper"].iter().any(|k| key.contains(k)) && !SHOWS.contains(&program.rsplit('/').next().unwrap_or_default());
            if !text.trim().is_empty() {
                out.push((segment, text, gets));
            }
        };
        for (name, value) in argv.iter().filter_map(|w| w.word.split_once('=')) {
            if matches(&NAME, VARIABLE, name) {
                add(name, value, "");
            }
        }
        let Some(run) = runs(&argv) else { continue };
        let rest: Vec<&str> = argv[run + 1..].iter().map(|w| w.word.as_str()).collect();
        match argv[run].word.rsplit('/').next() {
            Some("git") => {
                rest.iter().filter_map(|w| w.split_once('=')).filter(|(key, _)| matches(&KEY, SETTING, key)).for_each(|(key, value)| add(key, value, "git"));
                if rest.contains(&"config") {
                    rest.windows(2).filter(|w| matches(&KEY, SETTING, w[0])).for_each(|w| add(w[0], w[1], "git"));
                }
                let given = |word: &str| rest.iter().position(|w| *w == word).map(|k| rest[k + 1..].join(" ")).unwrap_or_default();
                match rest.iter().find(|w| ["rebase", "submodule", "filter-branch", "difftool"].contains(w)) {
                    Some(&"submodule") => add("submodule", given("foreach").trim_start_matches("--recursive "), ""),
                    Some(&sub) => {
                        for (k, w) in rest.iter().enumerate() {
                            let next = || rest.get(k + 1).copied().unwrap_or_default();
                            match (w.split_once('='), *w) {
                                (Some(("--exec" | "--extcmd", v)), _) => add(sub, v, ""),
                                (_, "-x" | "--exec" | "--extcmd") => add(sub, next(), ""),
                                (_, w) if sub == "filter-branch" && w.starts_with("--") && w.ends_with("-filter") => add(sub, next(), ""),
                                _ => {}
                            }
                        }
                    }
                    None => {}
                }
            }
            Some("gh") => match rest[..] {
                ["alias", "set", ref words @ ..] => {
                    let shell = words.iter().any(|w| matches!(*w, "-s" | "--shell"));
                    let value = words.iter().filter(|w| !w.starts_with("--") && **w != "-s").nth(1).copied().unwrap_or_default();
                    add("alias.", &if shell { format!("!{value}") } else { value.to_string() }, "gh");
                }
                ["config", "set", key @ ("editor" | "pager" | "browser"), value, ..] => add(key, value, ""),
                _ => {}
            },
            _ => {}
        }
    }
    out
}

/// Whether the commands of `run` leave in doubt which words are text (#2004):
/// any of them, since a program of a name the check knows may be another (the
/// command puts a folder that isn't `safe` in the PATH, or gives a child a
/// function) or the shell gives them back (`$_`); and messages, since what a
/// command says may be run, by an editor or a pager ([`tools_run`]) or by a
/// shell that gets what another command writes or a file it is in.
pub(super) fn doubts(run: &Run, safe: &dyn Fn(&str) -> bool) -> (bool, bool) {
    static PATH: OnceLock<Regex> = OnceLock::new();
    static RECORD: OnceLock<Regex> = OnceLock::new();
    // An empty entry is the folder the command stands in.
    let entries = |path: &str| PATH.get_or_init(|| Regex::new(r"\$(?:PATH\b|\{PATH(?:\W[^}]*)?\})").unwrap()).replace_all(path, "/").split(':').all(safe);
    let Run { line, nested, .. } = run;
    let words = &line.words;
    let any = |w: &CommandWord| {
        let path = if w.word.starts_with("PATH=") { Some(w.pattern.as_str()) } else { w.pattern.strip_prefix("PATH+=") };
        !path.is_none_or(entries) || w.word.starts_with("BASH_FUNC_") || (w.unmodeled && matches(&RECORD, r"\$(?:_\b|\{_\b|\{?BASH_(?:COMMAND|EXECUTION_STRING))", &w.word))
    };
    let base = |w: &CommandWord| w.word.rsplit('/').next().unwrap_or_default().to_string();
    let wrote: HashSet<String> = words.iter().filter(|w| w.writes && w.role != WordRole::Data).map(base).collect();
    let pipes = line.starts.contains(&'|');
    let message = |command: &[CommandWord]| {
        let argv: Vec<&CommandWord> = command.iter().filter(|w| argument(w)).collect();
        let Some(run) = runs(&argv) else { return false };
        let (program, rest) = (argv[run].word.rsplit('/').next().unwrap_or_default(), &argv[run + 1..]);
        let shell = SHELLS.contains(&program);
        // A file the line writes, or one Git keeps a message in.
        let made = |w: &CommandWord| w.word.ends_with("MSG") || wrote.contains(&base(w));
        // A pipe into a group that holds it, or a `<(…)`.
        let near = || pipes || nested.iter().any(|(segment, ..)| *segment == command[0].segment);
        let reads = || if shell { !rest.iter().any(|w| short_flag(&w.word, "c")) && script(rest).is_none() } else { rest.is_empty() };
        let input = argv[run].stdin || (!argv[run].inline && reads() && near());
        let own = argv[run].word.contains('/');
        let runs = |w: &&CommandWord| w.unmodeled || made(w);
        let named = if own { made(argv[run]) } else { argv[run].unmodeled };
        named || ((shell || matches!(program, "eval" | "source" | ".")) && (input || rest.iter().any(runs)))
    };
    let own = words.iter().filter(|w| w.role != WordRole::Data).any(any);
    let said = words.chunk_by(|a, b| a.segment == b.segment).any(message) || tools_run(words).iter().any(|(.., gets)| *gets);
    nested.iter().flat_map(|(.., inner)| inner).map(|run| doubts(run, safe)).fold((own, said), |all, one| (all.0 || one.0, all.1 || one.1))
}
