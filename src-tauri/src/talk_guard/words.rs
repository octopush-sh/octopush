//! What a program takes its words for (#1991): the pattern `grep` looks for,
//! `sed`'s script and a path inside a container name no file of this Mac,
//! while the files a script opens itself, the folder a container mounts and
//! the one a tool is told to work in do. Pure. A word it can't tell about
//! stays a path like any other.

use super::{argument, attached_code, decoded, escaped, long_option, short_flag, unescape, unknown_word, unwrapped, EXEC_WORDS, SYSTEM_READS};
use crate::chat_engine::{CommandWord, WordRole, PWD_MARK};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::sync::OnceLock;

/// What the commands of a line take their words for, by the index of each.
#[derive(Default)]
pub(super) struct Taken {
    /// The words that are text to their command.
    pub text: HashSet<usize>,
    /// The words that are a message, which it only stores or sends, and the
    /// segments whose command reads one from its input (`git commit -F -`).
    pub messages: HashSet<usize>,
    pub given: HashSet<usize>,
    /// The files a script opens itself.
    pub files: HashMap<usize, Vec<CommandWord>>,
    /// This Mac's side of a folder a container mounts.
    pub mounts: HashMap<usize, CommandWord>,
    /// The commands a script runs, by segment.
    pub runs: Vec<(usize, String)>,
    /// Where what runs in a container starts among the arguments of a segment.
    pub inside: HashMap<usize, usize>,
    /// The folders a segment's command is told to work in: one after another,
    /// each from the one before, or one of several; and the words that do.
    pub into: HashMap<usize, Vec<Vec<CommandWord>>>,
    pub folders: HashSet<usize>,
}

/// A word and its index in the line.
type Word<'a> = (usize, &'a CommandWord);

/// What a script does with the file or the command it names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Does {
    Read,
    Write,
    Run,
}

/// The files and commands a script uses, and whether it was read to its end.
type Uses = (Vec<(Does, String)>, bool);

/// Flags, short and long.
type Flags = (&'static str, &'static [&'static str]);
const NONE: Flags = ("", &[]);

/// How a program that takes a pattern, a script or a separator reads its words.
struct Program {
    /// With the subcommand, for one that has them.
    names: &'static [&'static str],
    /// How many of its first operands are that text, unless a flag gives it.
    operands: usize,
    /// The flags whose value is that text, those whose value is a file that
    /// holds it, and those that need none.
    gives: Flags,
    from: Flags,
    bare: Flags,
    /// The flags whose value is another text, a word like any other, or a
    /// number, and those that take one only written onto them.
    text: Flags,
    word: Flags,
    number: Flags,
    onto: &'static str,
    /// The flags whose value is a message.
    says: Flags,
    uses: fn(&str) -> Uses,
}

const PLAIN: Program = Program { names: &[], operands: 1, gives: NONE, from: NONE, bare: NONE, text: NONE, word: NONE, number: NONE, onto: "", says: NONE, uses: |_| (Vec::new(), true) };
const CONTEXT: &[&str] = &["--after-context", "--before-context", "--context", "--max-count", "--max-columns", "--max-depth", "--threads"];

const PROGRAMS: &[Program] = &[
    Program {
        names: &["grep", "egrep", "fgrep", "zgrep", "ggrep", "git grep"],
        gives: ("e", &["--regexp"]),
        from: ("f", &["--file"]),
        word: ("dD", &["--include", "--exclude", "--include-dir", "--exclude-dir", "--exclude-from", "--label", "--binary-files", "--devices", "--directories"]),
        number: ("ABCm", CONTEXT),
        // `rg`'s, when it stands in for `grep`: no operand is a pattern.
        bare: ("gtjM", &["--files", "--type-list", "--type", "--type-not", "--glob", "--iglob", "--pre", "--ignore-file", "--replace", "--engine", "--sort"]),
        ..PLAIN
    },
    Program {
        names: &["rg"],
        gives: ("e", &["--regexp"]),
        from: ("f", &["--file"]),
        bare: ("", &["--files", "--type-list"]),
        text: ("r", &["--replace"]),
        word: ("gtTE", &["--glob", "--iglob", "--type", "--type-not", "--type-add", "--encoding", "--engine", "--color", "--colors", "--sort", "--sortr", "--ignore-file", "--pre", "--pre-glob", "--max-filesize"]),
        number: ("ABCmMjd", CONTEXT),
        ..PLAIN
    },
    Program { names: &["ag"], gives: ("g", &[]), word: ("Gp", &["--ignore", "--ignore-dir", "--file-search-regex", "--path-to-ignore"]), number: ("ABCm", CONTEXT), ..PLAIN },
    Program { names: &["ack"], gives: ("", &["--match"]), bare: ("f", &[]), word: ("", &["--type", "--ignore-dir", "--ignore-file", "--files-from", "--ackrc", "--output"]), number: ("ABCm", CONTEXT), ..PLAIN },
    Program { names: &["git log", "git show", "git diff", "git shortlog", "git rev-list"], operands: 0, text: ("SG", &["--grep", "--author", "--committer"]), ..PLAIN },
    Program { names: &["sed", "gsed"], gives: ("e", &["--expression"]), from: ("f", &["--file"]), number: ("l", &["--line-length"]), onto: "iI", uses: sed_uses, ..PLAIN },
    Program {
        names: &["awk", "gawk", "mawk", "nawk"],
        gives: ("e", &["--source"]),
        from: ("fE", &["--file", "--exec"]),
        text: ("F", &["--field-separator"]),
        word: ("vil", &["--assign", "--include", "--load"]),
        uses: awk_uses,
        ..PLAIN
    },
    Program { names: &["perl", "ruby"], operands: 0, gives: ("eE", &[]), onto: "iIrMmxFCDKVW", uses: code_uses, ..PLAIN },
    Program { names: &["tr"], operands: 2, ..PLAIN },
    Program { names: &["cut"], operands: 0, text: ("d", &["--delimiter", "--output-delimiter"]), ..PLAIN },
    Program { names: &["sort"], operands: 0, text: ("t", &["--field-separator"]), ..PLAIN },
    Program {
        names: &[API],
        word: ("HXqtp", &["--header", "--method", "--jq", "--template", "--input", "--preview", "--hostname", "--cache"]),
        says: ("fF", &["--raw-field", "--field"]),
        ..PLAIN
    },
    // The other words of these name no file, but for a release's (#1994).
    Program {
        names: &["git commit", "git tag", "git merge", "git notes", "git stash"],
        operands: 0,
        from: ("Ft", &["--file", "--template"]),
        word: ("Cc", &[]),
        onto: "Su",
        says: ("m", &["--message"]),
        ..PLAIN
    },
    Program { names: &["gh pr", "gh issue"], operands: 0, from: ("F", &["--body-file"]), word: ("R", &["--repo"]), says: ("tb", &["--title", "--body", "--subject"]), ..PLAIN },
    Program {
        names: &["gh release"],
        operands: 0,
        from: ("F", &["--notes-file"]),
        word: ("R", &["--repo", "--target", "--discussion-category", "--notes-start-tag", "--tag"]),
        says: ("tn", &["--title", "--notes"]),
        ..PLAIN
    },
];
/// `gh api`'s fields are `name=value`, and a value that starts with `@` is a
/// file it reads.
const API: &str = "gh api";

/// The flags that tell a program which folder to work in.
const FOLDERS: &[(&[&str], Flags)] = &[
    (&["env"], ("C", &["--chdir"])),
    (&["sudo"], ("D", &["--chdir"])),
    (&["git", "cargo", "go", "ninja", "meson"], ("C", &[])),
    (&["tar", "bsdtar", "gtar"], ("C", &["--directory", "--cd"])),
    (&["make", "gmake", "gnumake", "poetry"], ("C", &["--directory"])),
    (&["npm", "npx"], ("C", &["--prefix"])),
    (&["pnpm", "pnpx"], ("C", &["--dir"])),
    (&["yarn", "bun"], ("", &["--cwd"])),
    (&["uv", "uvx"], ("", &["--directory"])),
    (&["just", "composer"], ("d", &["--working-directory", "--working-dir"])),
    (&["parallel"], ("", &["--wd", "--workdir"])),
];

/// `git`'s, `kubectl`'s and `docker`'s own flags that take a value.
const GIT_VALUED: &[&str] = &["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path", "--super-prefix"];
const KUBE_VALUED: &[&str] = &["-n", "--namespace", "--context", "--cluster", "--kubeconfig"];
const DOCKER_VALUED: &[&str] =
    &["-f", "-p", "-H", "-c", "-l", "--file", "--profile", "--env-file", "--project-directory", "--project-name", "--context", "--host", "--config", "--log-level"];

/// The flags of `docker run` and `docker exec` that take no value.
const DOCKER_BARE: &[&str] = &[
    "--rm", "--interactive", "--tty", "--detach", "--init", "--privileged", "--read-only", "--publish-all", "--quiet", "--quiet-pull", "--no-TTY", "--no-tty", "--no-deps", "--service-ports",
    "--use-aliases", "--build", "--remove-orphans", "--no-healthcheck", "--oom-kill-disable",
];

/// The programs that run something in a container.
const CONTAINERS: &[&str] = &["docker", "podman", "nerdctl", "docker-compose", "podman-compose"];

/// Whether how the program `name` takes its words is known here.
pub(super) fn reads(name: &str) -> bool {
    CONTAINERS.contains(&name) || matches!(name, "kubectl" | "oc" | "find") || PROGRAMS.iter().any(|p| p.names.iter().any(|n| n.split(' ').next() == Some(name)))
}

/// Whether the program `to`, run in place of `name`, has its words judged at
/// least as strictly as its own would be.
pub(super) fn stands_in(name: &str, to: &str) -> bool {
    let both = |names: &[&str]| names.contains(&name) && names.contains(&to);
    matches!((name, to), ("grep", "rg") | ("find", "fd" | "fdfind") | ("cat", "bat" | "batcat")) || both(CONTAINERS) || PROGRAMS.iter().any(|p| both(p.names))
}

/// What each command of the line `words` takes its words for.
pub(super) fn taken(words: &[CommandWord]) -> Taken {
    let mut out = Taken::default();
    let line: Vec<Word> = words.iter().enumerate().filter(|(_, w)| argument(w)).collect();
    for argv in line.chunk_by(|a, b| a.1.segment == b.1.segment) {
        let plain: Vec<&CommandWord> = argv.iter().map(|w| w.1).collect();
        let base = |k: usize| unescape(&plain[k].pattern).rsplit('/').next().unwrap_or_default().to_string();
        let first = plain.iter().position(|w| w.role == WordRole::Program);
        let Some((first, run)) = first.and_then(|p| Some((p, unwrapped(&plain, p)?))) else { continue };
        let segment = plain[run].segment;
        // Each program told to work in a folder starts from the last one's.
        let chain: Vec<_> = (first..=run).flat_map(|k| told(&base(k), &argv[k + 1..if k < run { run } else { argv.len() }])).collect();
        let mut into = if chain.is_empty() { Vec::new() } else { vec![chain] };
        let mut starts = vec![run];
        if matches!(base(run).as_str(), "find" | "gfind" | "fd" | "fdfind") {
            into.extend(found_in(&argv[run + 1..]));
            starts.extend((run + 1..argv.len()).filter(|&k| EXEC_WORDS.contains(&plain[k].word.as_str())).filter_map(|k| unwrapped(&plain, k + 1)));
        }
        if !into.is_empty() {
            out.folders.extend(into.iter().flatten().map(|w| w.0));
            out.into.insert(segment, into.into_iter().map(|chain| chain.into_iter().map(|w| w.1).collect()).collect());
        }
        for (n, &k) in starts.iter().enumerate() {
            // A program of that name in a folder of its own may be another.
            let path = unescape(&plain[k].pattern);
            if path.contains('/') && !SYSTEM_READS.iter().any(|d| Path::new(&path).starts_with(d)) {
                continue;
            }
            let args = &argv[k + 1..starts.get(n + 1).map_or(argv.len(), |next| (*next).max(k + 1))];
            if let Some(inside) = contained(&base(k), args, &mut out) {
                out.inside.insert(segment, k + 1 + inside);
            }
            scripts(&base(k), args, &mut out);
        }
    }
    out
}

/// The first of `args` from `k` on that is no flag, nor the value of one of
/// `valued`.
fn operand(args: &[Word], mut k: usize, valued: &[&str]) -> Option<usize> {
    while let Some(t) = args.get(k).map(|a| a.1.word.as_str()) {
        if !t.starts_with('-') {
            return Some(k);
        }
        k += 1 + usize::from(valued.contains(&t));
    }
    None
}

/// Note in `out` the words of `args` that are text to the program `name`, and
/// the files and commands a script among them uses.
fn scripts(name: &str, args: &[Word], out: &mut Taken) {
    let sub = match name {
        "git" => operand(args, 0, GIT_VALUED),
        "gh" => Some(0),
        _ => None,
    };
    let full = sub.and_then(|k| Some(format!("{name} {}", args.get(k)?.1.word)));
    let Some(program) = PROGRAMS.iter().find(|p| p.names.contains(&full.as_deref().unwrap_or(name))) else { return };
    let args = &args[sub.map_or(0, |k| k + 1)..];
    let Texts { texts, held, said, given } = texts(program, args);
    for (k, n) in held {
        out.files.entry(args[k].0).or_default().push(after(args[k].1, n));
    }
    out.messages.extend(said.into_iter().filter_map(|k| args.get(k)).filter(|a| a.1.text.is_some()).map(|a| a.0));
    out.given.extend(args.first().filter(|_| given).map(|a| a.1.segment));
    // What the shell expands may be another word, or several.
    for (k, script) in texts.into_iter().filter(|(k, _)| args.get(*k).is_some_and(|a| !unknown_word(a.1))) {
        let (i, w) = args[k];
        let (uses, whole) = script.map_or((Vec::new(), true), |s| (program.uses)(&s));
        out.text.extend(whole.then_some(i));
        for (does, what) in uses {
            let pattern = escaped(Path::new(&what));
            match does {
                Does::Run => out.runs.push((w.segment, what)),
                _ => out.files.entry(i).or_default().push(CommandWord { writes: does == Does::Write, spliced: pattern.clone(), pattern, word: what, ..w.clone() }),
            }
        }
    }
}

/// What the words of a command are, each by its place.
struct Texts {
    /// Text, a pattern or a script with it.
    texts: Vec<(usize, Option<String>)>,
    /// Those with a file written onto a flag (`-f../x`), and where it starts.
    held: Vec<(usize, usize)>,
    /// Messages, and whether it reads one from its input.
    said: Vec<usize>,
    given: bool,
}

/// The words of `args` that are text or a message to `p`, or hold a file.
fn texts(p: &Program, args: &[Word]) -> Texts {
    let word = |k: usize| args.get(k).map(|a| a.1.word.as_str());
    let (mut out, mut files, mut said, mut operands, mut given, mut k) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), false, 0);
    let mut input = false;
    // A field that is a file to `gh api`: a here-document's text may start
    // with the `@` too.
    let file = |v: &str| {
        let value = v.split_once('=').map_or(v, |(_, value)| value);
        p.names[0] == API && (value.starts_with('@') || (value.starts_with("$(") && value.split_once('\n').is_some_and(|(_, text)| text.trim_start().starts_with('@'))))
    };
    // A typed field of it that the shell writes may turn out to be one.
    let may_be = |flag: &str, v: &str, at: usize| {
        let typed = p.names[0] == API && matches!(flag, "F" | "--field");
        let known = v.split_once('=').is_some_and(|(name, value)| !name.contains(['$', '`']) && !value.starts_with(['$', '`']));
        typed && !known && args.get(at).is_some_and(|a| a.1.text != Some(false))
    };
    while let Some(t) = word(k) {
        k += 1;
        if t == "--" {
            operands.extend(k..args.len());
            break;
        } else if t.len() < 2 || !t.starts_with('-') {
            operands.push(k - 1);
            continue;
        }
        // The flag, the first of a bundle that may take a value, and what of
        // that value is written onto it.
        let (flag, held) = if t.starts_with("--") {
            t.split_once('=').map_or((t, None), |(f, v)| (f, Some(v)))
        } else {
            let known = |c: char| p.onto.contains(c) || [p.gives, p.from, p.bare, p.text, p.word, p.number, p.says].iter().any(|f| f.0.contains(c));
            let Some((n, c)) = t.char_indices().skip(1).find(|(_, c)| known(*c)) else { continue };
            let end = n + c.len_utf8();
            (&t[n..end], Some(&t[end..]).filter(|v| !v.is_empty()))
        };
        let is = |f: Flags| f.0.contains(flag) || f.1.contains(&flag);
        // Abbreviated, a flag may still say that no operand is the pattern.
        let may = |f: Flags| is(f) || f.1.iter().any(|l| long_option(flag, l, &[]).is_some());
        given |= may(p.gives) || may(p.from) || is(p.bare);
        let reads = !p.says.1.is_empty() && (is(p.from) || flag == "--input");
        input |= reads && held.or(word(k)) == Some("-");
        files.extend(held.filter(|_| is(p.from) && flag.len() == 1).map(|v| (k - 1, t.len() - v.len())));
        if is(p.gives) || is(p.text) {
            let at = if held.is_some() { k - 1 } else { k };
            out.extend(held.or(word(k)).map(|v| (at, is(p.gives).then(|| v.to_string()))));
        }
        if is(p.says) {
            // One that looks like a flag may be one, after another's value.
            let flags = |v: &str| v.len() > 1 && v.starts_with('-') && !v[1..].starts_with(char::is_whitespace);
            let at = if held.is_some() { k - 1 } else { k };
            match held.or(word(k).filter(|v| !flags(v))) {
                Some(v) if may_be(flag, v, at) => {}
                Some(v) if file(v) && v.ends_with("=@-") => input = true,
                // `body=@FILE`, whatever the name is.
                Some(v) if file(v) => files.extend(v.split_once("=@").map(|(_, path)| (at, word(at).map_or(0, |w| w.len() - path.len())))),
                v => said.extend(v.map(|_| at)),
            }
        }
        let takes = |next: &str| match () {
            _ if is(p.number) => next.bytes().all(|b| b.is_ascii_digit()),
            // `sed -i ''` and `sed -i .bak`, as macOS has it.
            _ if p.onto.contains(flag) => p.names[0] == "sed" && (next.is_empty() || (next.starts_with('.') && !next.contains('/'))),
            _ => is(p.gives) || is(p.from) || is(p.text) || is(p.word) || is(p.says),
        };
        k += usize::from(held.is_none() && word(k).is_some_and(takes));
    }
    if !given {
        out.extend(operands.into_iter().take(p.operands).map(|k| (k, word(k).map(str::to_string))));
    }
    Texts { texts: out, held: files, said, given: input }
}

/// The files a `sed` script opens and the commands it runs. In a regex, BSD's
/// takes a `/` in `[…]` as text and GNU's doesn't: what either finds counts.
/// It opens them as it reads the script, before a mistake further on.
fn sed_uses(script: &str) -> Uses {
    let (mut out, mut seen) = (Vec::new(), HashSet::new());
    let whole = [true, false].map(|brackets| sed_read(script, brackets, &mut out).is_some());
    out.retain(|(does, what)| !what.is_empty() && seen.insert((*does, what.clone())));
    (out, whole != [false; 2])
}

/// [`sed_uses`], into `out`; `None` when it can't be read to its end.
fn sed_read(script: &str, brackets: bool, out: &mut Vec<(Does, String)>) -> Option<()> {
    let s: Vec<char> = script.chars().collect();
    // Past the text from `i` up to an `end` without a `\` before it.
    let past = |mut i: usize, end: char, regex: bool| -> Option<usize> {
        loop {
            let c = *s.get(i)?;
            i += 1 + usize::from(c == '\\');
            if c == end {
                return Some(i);
            } else if c == '[' && regex && brackets {
                i += usize::from(s.get(i) == Some(&'^'));
                i += usize::from(s.get(i) == Some(&']'));
                while *s.get(i)? != ']' {
                    // A class in it: `[[:alpha:]_]`.
                    let class = s[i] == '[' && matches!(s.get(i + 1), Some(':' | '.' | '='));
                    i += if class { 3 + s[i + 2..].iter().position(|c| *c == ']')? } else { 1 };
                }
                i += 1;
            }
        }
    };
    let line = |i: usize| s[i..].iter().position(|c| *c == '\n').map_or(s.len(), |n| i + n);
    let text = |a: usize, b: usize| s[a..b].iter().collect::<String>().trim().to_string();
    let named = |i: usize| decoded(&text(i, line(i))).replace('\\', "");
    let mut i = 0;
    while let Some(&c) = s.get(i) {
        i += 1;
        match c {
            '/' => i = past(i, '/', true)?,
            '\\' => i = past(i + 1, *s.get(i)?, true)?,
            's' | 'y' => {
                let end = *s.get(i)?;
                let from = past(i + 1, end, c == 's')?;
                i = past(from, end, false)?;
                let with = text(from, i - 1).replace(&format!("\\{end}"), &end.to_string());
                while let Some(&f) = s.get(i).filter(|f| c == 's' && (f.is_ascii_digit() || "gpiImMew".contains(**f))) {
                    i += 1;
                    if f == 'e' {
                        out.push((Does::Run, with.clone()));
                    } else if f == 'w' {
                        out.push((Does::Write, named(i)));
                        i = line(i);
                    }
                }
            }
            'r' | 'R' | 'w' | 'W' | 'e' => {
                out.push(match c {
                    'e' => (Does::Run, text(i, line(i))),
                    'r' | 'R' => (Does::Read, named(i)),
                    _ => (Does::Write, named(i)),
                });
                i = line(i);
            }
            // Text, to the first line that doesn't end in a `\`.
            'a' | 'i' | 'c' => i = past(i, '\n', false).unwrap_or(s.len()),
            '#' => i = line(i),
            ':' | 'b' | 't' | 'T' => i += s[i..].iter().take_while(|c| !matches!(c, '\n' | ';' | '}')).count(),
            // Between commands, line numbers, and the commands that take none.
            c if c.is_whitespace() || c.is_ascii_digit() || ";{},$!~+IMdDpPnNhHgGxlLqQzF=".contains(c) => {}
            _ => return None,
        }
    }
    Some(())
}

/// The files an `awk` program opens and the commands it runs, as far as it
/// writes their names out, a variable's by the string it is given.
fn awk_uses(program: &str) -> Uses {
    static RULES: OnceLock<[Regex; 5]> = OnceLock::new();
    let [set, op, to, from, part] = RULES.get_or_init(|| {
        let string = r#""(?:[^"\\]|\\(?s:.))*""#;
        let name = format!(r"((?:{string}|[^\x22<>|;{{}}()?&=,!~/\n])+)");
        [
            format!(r"\b([A-Za-z_]\w*)\s*=\s*({string})"),
            r">|<|\|&?|@include|@load|\bsystem\s*\(|\bARGV\s*\[[^\]]*\]\s*=".to_string(),
            format!(r"^[\s\\(]*{name}"),
            format!(r"{name}[\s)]*\|&?\s*getline"),
            format!(r"{string}|\w+|[^\s\w]"),
        ]
        .map(|r| Regex::new(&r).unwrap())
    });
    let string = |t: &str| decoded(&t[1..t.len() - 1].replace("\\/", "/")).replace('\\', "");
    let mut given: HashMap<&str, String> = HashMap::new();
    for c in set.captures_iter(program) {
        let (name, value) = (c.get(1).map_or("", |m| m.as_str()), string(&c[2]));
        if value.starts_with(['/', '~']) || value.contains("..") || !given.contains_key(name) {
            given.insert(name, value);
        }
    }
    let mut out = Vec::new();
    let mut note = |does: Does, name: &str| {
        let mut known = false;
        let what: String = part
            .find_iter(name)
            .map(|p| {
                let value = if p.as_str().starts_with('"') { Some(string(p.as_str())) } else { given.get(p.as_str()).cloned() };
                known |= value.is_some();
                value.unwrap_or_else(|| p.as_str().to_string())
            })
            .collect();
        // Between two strings, a `|` in the first one leaves the code there.
        if known && !(what.trim().is_empty() || (does == Does::Run && what.trim_start().starts_with(['$', ',']))) {
            out.push((does, what));
        }
    };
    let ops: Vec<_> = op.find_iter(program).take(MAX_OPS + 1).collect();
    for m in &ops {
        let does = match m.as_str().as_bytes()[0] {
            b'|' | b's' => Does::Run,
            b'>' => Does::Write,
            _ => Does::Read,
        };
        to.captures(&program[m.end()..]).into_iter().for_each(|c| note(does, &c[1]));
    }
    from.captures_iter(program).for_each(|c| note(Does::Run, &c[1]));
    (out, ops.len() <= MAX_OPS)
}

/// How many redirections, pipes and the like of an `awk` program are read.
const MAX_OPS: usize = 1024;

/// `perl` and `ruby` open files in more ways than are followed here: code
/// with a string that may name one stays a path.
fn code_uses(code: &str) -> Uses {
    static OPENS: OnceLock<Regex> = OnceLock::new();
    let opens = OPENS.get_or_init(|| Regex::new(r#"\.\.|~/|["'`](?:[^"'`]*[\s<>])?/"#).unwrap());
    (Vec::new(), !opens.is_match(code))
}

/// Note in `out` the words of `args` that name a place in the container the
/// program `name` runs something in, and the folders of this Mac it mounts:
/// where what it runs there starts.
fn contained(name: &str, args: &[Word], out: &mut Taken) -> Option<usize> {
    let word = |k: usize| args.get(k).map(|a| a.1.word.as_str());
    let mut k = 0;
    if matches!(name, "kubectl" | "oc") {
        k = operand(args, 0, KUBE_VALUED).filter(|&k| word(k) == Some("exec"))?;
        k += args[k..].iter().position(|a| a.1.word == "--")?;
    } else if CONTAINERS.contains(&name) {
        loop {
            k = operand(args, k, DOCKER_VALUED)? + 1;
            match word(k - 1)? {
                "compose" | "container" => {}
                "run" | "exec" | "create" => break,
                _ => return None,
            }
        }
        while let Some(t) = word(k).filter(|t| t.len() > 1 && t.starts_with('-')) {
            k += 1;
            // The flag that takes a value, and where that starts in its word.
            let (flag, onto) = if t.starts_with("--") {
                t.split_once('=').map_or((t, t.len()), |(f, _)| (f, f.len() + 1))
            } else {
                let Some((n, c)) = t.char_indices().skip(1).find(|(_, c)| !"itdPqT".contains(*c)) else { continue };
                let end = n + c.len_utf8();
                (&t[n..end], end + usize::from(t[end..].starts_with('=')))
            };
            let held = onto < t.len();
            if DOCKER_BARE.contains(&flag) || (!held && word(k).is_none_or(|next| next.starts_with('-'))) {
                continue;
            }
            k += usize::from(!held);
            let &(i, w) = args.get(k - 1)?;
            let text = match flag {
                "v" | "--volume" | "--mount" => match host_side(&after(w, if held { onto } else { 0 }), &w.word, flag == "--mount") {
                    Side::Host(host) => {
                        out.mounts.insert(i, *host);
                        false
                    }
                    side => matches!(side, Side::Inside),
                },
                "w" | "e" | "l" | "h" | "u" | "p" | "--workdir" | "--env" | "--label" | "--entrypoint" | "--tmpfs" | "--name" | "--hostname" | "--user" => true,
                _ => false,
            };
            if text && !unknown_word(w) {
                out.text.insert(i);
            }
        }
    } else {
        return None;
    }
    // `k` is the image, the container or the `--`.
    out.text.extend(args.iter().skip(k + 1).filter(|a| !unknown_word(a.1)).map(|a| a.0));
    (k < args.len()).then_some(k + 1)
}

/// `w` from its byte `n` on, past a flag its value is written onto. The
/// pattern has no `--flag=` or `NAME=` already.
fn after(w: &CommandWord, n: usize) -> CommandWord {
    let word = w.word.get(n..).unwrap_or_default().to_string();
    let n = n.saturating_sub(w.word.len() - unescape(&w.pattern).len());
    let rest = |form: &str| form.get(n..).unwrap_or_default().to_string();
    CommandWord { pattern: rest(&w.pattern), spliced: rest(&w.spliced), here: w.here.as_deref().map(rest), word, ..w.clone() }
}

/// What a container's mount names on this Mac.
enum Side {
    Host(Box<CommandWord>),
    /// Nothing: a volume, or a place in the container only.
    Inside,
    Unknown,
}

/// This Mac's side of the mount `w` gives: what is before its first `:`, or,
/// `listed`, the `src` or `source` of `type=bind,src=…,dst=…`. `typed`: the
/// word as written.
fn host_side(w: &CommandWord, typed: &str, listed: bool) -> Side {
    if w.unmodeled && w.here.is_none() {
        return Side::Unknown;
    }
    let form = w.here.as_deref().unwrap_or(&w.pattern);
    let host = if listed {
        let (list, keys) = (unescape(form), ["src=", "source="]);
        let first = keys.iter().any(|k| typed.trim_start_matches("--mount=").starts_with(k));
        let value = keys.iter().find_map(|k| list.rsplit_once(&format!(",{k}")).map(|(_, v)| v)).or(first.then_some(&list));
        value.map(|v| v.trim_start_matches(keys[0]).trim_start_matches(keys[1]).split(',').next().map(|v| escaped(Path::new(v))).unwrap_or_default())
    } else {
        form.split_once(':').map(|(host, _)| host.to_string())
    };
    match host.filter(|h| h.contains(['/', PWD_MARK]) || h.starts_with(['.', '~', '\\'])) {
        Some(host) if w.here.is_some() => Side::Host(Box::new(CommandWord { here: Some(host), ..w.clone() })),
        Some(host) => Side::Host(Box::new(CommandWord { word: unescape(&host), spliced: host.clone(), pattern: host, ..w.clone() })),
        None => Side::Inside,
    }
}

/// The folders the program `name` is told to work in by its `args`, one after
/// another.
fn told(name: &str, args: &[Word]) -> Vec<(usize, CommandWord)> {
    let Some((_, (short, long))) = FOLDERS.iter().find(|(names, _)| names.contains(&name)) else { return Vec::new() };
    // `git log -C` finds copies.
    let args = if name == "git" { &args[..operand(args, 0, GIT_VALUED).unwrap_or(args.len())] } else { args };
    let mut out = Vec::new();
    for (k, &(i, w)) in args.iter().enumerate() {
        let t = w.word.as_str();
        let flag = long.iter().any(|l| long_option(t, l, &[]).is_some());
        if let Some(n) = attached_code(t, short) {
            out.push((i, after(w, n)));
        } else if flag && t.contains('=') {
            out.push((i, w.clone()));
        } else if flag || short_flag(t, short) {
            out.extend(args.get(k + 1).map(|a| (a.0, a.1.clone())));
        }
    }
    out
}

/// The folders `find … -execdir` runs its command in: each it starts from, or
/// the one around it.
fn found_in(args: &[Word]) -> Vec<Vec<(usize, CommandWord)>> {
    let mut out = Vec::new();
    if args.iter().any(|a| matches!(a.1.word.as_str(), "-execdir" | "-okdir")) {
        let from = args.iter().skip_while(|a| matches!(a.1.word.as_str(), "-H" | "-L" | "-P"));
        for &(i, w) in from.take_while(|a| !a.1.word.starts_with(['-', '(', '!'])) {
            out.push(vec![(i, w.clone())]);
            if let Some(Component::Normal(_)) = Path::new(&w.word).components().next_back() {
                out.push(vec![(i, CommandWord { pattern: format!("{}/..", w.pattern), here: w.here.as_ref().map(|h| format!("{h}/..")), ..w.clone() })]);
            }
        }
    }
    out
}
