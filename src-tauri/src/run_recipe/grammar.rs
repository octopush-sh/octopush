//! The one grammar for a run recipe's line and for every package script it
//! reaches ([`parse_command`]). It is an allowlist: a command is followed
//! only when every `&&` part of it is one of the few forms below, word for
//! word. Anything else is "not followed": shown whole, confirmed every time,
//! never offered on its own nor kept as chosen. Nothing in this file names
//! what to refuse; a program is refused because it isn't one of the forms.
//!
//! The forms, each starting with a first word that is exactly the name (no
//! path, no version, no other spelling):
//!
//! 1. **A package manager**, `npm`, `pnpm` or `yarn` ([`package_manager`]):
//!    `run <script>`, `test` or `start`, naming a script the folder's
//!    `package.json` declares, or a bare install.
//! 2. **A declared tool** ([`TOOLS`]): a known program of a package the
//!    folder's `package.json` declares as a dependency from the registry.
//!    It runs the project's own code, and the recipe says so.
//! 3. **An interpreter on one project file**: `node <file>`, or
//!    `tsx [watch] <file>` when `tsx` is declared. The file is hashed.
//! 4. **A fixed line** ([`fixed_line`]): the lines inference writes for a
//!    toolchain, word for word (`cargo test`, `go run . --help`, `uv sync`,
//!    `./mvnw spring-boot:run`, `dotnet test`, `docker compose up`…).
//!
//! Std only, pure: it reads no file and runs nothing.

/// What the folder's `package.json` declares, as far as the grammar needs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scope {
    /// Its scripts with a body, by name.
    pub scripts: Vec<String>,
    /// Its dependencies and dev dependencies that come from the registry by
    /// a plain version (no path, link, alias, URL or workspace), by name;
    /// none when the package overrides what its dependencies resolve to.
    pub deps: Vec<String>,
    /// An install would take a package from somewhere other than the
    /// registry (a dependency, or an override, given as a path, a link, an
    /// archive, an alias or a URL): that package's own install scripts run
    /// too, and nothing shows them.
    pub local_install: bool,
}

/// One package script a command starts, with the words it hands it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Call {
    pub script: String,
    /// The words the package manager appends to the script's body.
    pub args: Vec<String>,
}

/// What a command asks for, as [`parse_command`] accepted it. The only
/// source of all four: nothing reads a line a second way.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Parsed {
    /// The package scripts it starts (`run <name>`, `test`, `start`).
    pub calls: Vec<Call>,
    /// It installs: every script of the package counts as reached.
    pub install: bool,
    /// The project files an interpreter is given, relative to the folder.
    pub files: Vec<String>,
    /// The declared tools it starts. They run the project's own code.
    pub tools: Vec<String>,
    /// It holds a toolchain's fixed line ([`fixed_line`]): the project's
    /// own code, built and run by its toolchain.
    pub fixed: bool,
    /// The folders a fixed line serves from (`php -S … -t public`), relative
    /// to the folder: none may be reached through a link.
    pub dirs: Vec<String>,
    /// What its fixed lines may fetch from the network before or while
    /// they run, in words ([`MAVEN`], [`DOCKER`]…). Such a recipe is never
    /// run without its confirm step.
    pub downloads: Vec<&'static str>,
    /// It holds `docker compose up`: the compose files decide what runs and
    /// which ports it publishes, and they are read and checked apart.
    pub compose: bool,
}

/// The only characters a followed command may hold besides ASCII letters
/// and digits, and `&&` between its parts.
const SAFE_PUNCT: &str = " \t._-/:=,";

/// Why a command with any other character isn't followed.
pub const SHELL_CHARS: &str =
    "a character Octopush doesn't read in a command (a quote, a parenthesis, a brace, a redirect, a pipe, a semicolon, a lone &, a newline, @ ! # % ~ + or a non-ASCII letter)";
/// Why a part whose first word is none of the forms isn't followed.
pub const NOT_FOLLOWED: &str =
    "a program Octopush doesn't follow (it follows npm, pnpm or yarn running a declared script or installing, a known tool the package declares, and node or tsx on one project file)";
/// Why a call to Bun isn't followed. Wording only: Bun is no form.
pub const BUN_WHY: &str = "bun, which preloads what bunfig.toml names and loads .env files on its own";
/// Why a package-manager command outside the forms isn't followed.
pub const PM_OTHER: &str = "a package manager command Octopush doesn't follow (it follows only run <script>, test, start, install and ci)";
/// Why a package manager's own flag isn't followed.
pub const PM_FLAG: &str = "a package manager flag (--prefix, -C, --dir, --cwd, --filter, --workspace…), which can run another package's scripts";
/// Why `--` (or yarn's `--into`) after a pnpm or yarn script isn't followed.
pub const PM_SEPARATOR: &str = "a -- or --into after a pnpm or yarn script, which their versions read in different ways";
/// Why a call to a script the package doesn't declare isn't followed.
pub const UNDECLARED: &str = "a call to a script its package.json doesn't declare (yarn would run a program of that name, npm start a server.js)";
/// Why an install that would take a package from outside the registry
/// isn't followed.
pub const INSTALL_LOCAL: &str =
    "an install in a package with a dependency that isn't a plain registry version (a path, a link, an archive, an alias or a URL), whose own install scripts aren't shown";
/// Why a line with the port placeholder out of place isn't followed.
pub const PORT_FORM: &str =
    "the port placeholder anywhere but as the whole value of --port or -p, the word after runserver, or the port of -S 127.0.0.1:, so what is shown isn't what would run";

/// The version of this grammar. It is part of every recipe's fingerprint,
/// so a confirmation kept under another version asks again once: a line
/// confirmed while it wasn't followed never becomes kept, and one click,
/// just because a newer grammar follows it. **Raise it whenever a form is
/// added, removed or changed.**
pub const GRAMMAR_VERSION: u32 = 2;

/// What a fixed line may fetch, as the confirm step words it.
pub const MAVEN: &str = "Maven plugins and the project's dependencies (and Maven itself through mvnw); your own ~/.m2 settings apply";
pub const GRADLE: &str = "Gradle plugins and the project's dependencies (and Gradle itself through gradlew); your own ~/.gradle settings apply";
pub const NUGET: &str = "NuGet packages (dotnet restores before it builds); your own NuGet settings apply";
pub const UV: &str = "Python packages (uv syncs the project's environment before it runs)";
pub const POETRY: &str = "Python packages (poetry install)";
pub const PIP: &str = "Python packages (pip install), whose own setup code runs as they install";
pub const GEMS: &str = "Ruby gems (bundle install evaluates the Gemfile, which is project code)";
pub const COMPOSER: &str = "PHP packages (composer install), with composer.json's install scripts and plugins";
pub const DOCKER: &str = "Docker images, and whatever a service's build fetches; your own Docker settings apply";

/// The number that stands for the workspace's port while a line is judged
/// ([`sample_port`]). A fixed line's port is this and nothing else, so it
/// only ever carries the placeholder.
const SAMPLE: &str = "1";
/// Why an install with anything after it isn't followed.
pub const INSTALL_ARGS: &str = "an install with arguments";
/// Why a declared tool's command isn't followed.
pub const TOOL_FORM: &str =
    "a declared tool's command Octopush doesn't follow (one that can add or fetch packages, or one that names a path outside the folder)";
/// Why an interpreter's command isn't followed.
pub const FILE_FORM: &str =
    "node or tsx on anything but one project file (a flag first, a folder, a name without an extension, a path outside the folder)";

/// A name a recipe may carry into a command or a URL unquoted: letters,
/// digits, `.`, `_` and `-`, not starting with `.` or `-`. Pure.
pub(super) fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with('.')
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// A relative path made of [`safe_name`]s, `/`-separated. Pure.
pub(super) fn safe_relative(path: &str) -> bool {
    !path.is_empty() && path.split('/').all(safe_name)
}

/// Whether `text` has a quote inside a word (`se''rve`, `--name="x"`) or
/// one left open. Wording only: any quote fails [`SAFE_PUNCT`]. Pure.
fn quote_inside_word(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let edge = |c: Option<&char>| c.is_none_or(|c| c.is_whitespace() || "&|;()<>".contains(*c));
    let mut open: Option<char> = None;
    for (i, c) in chars.iter().enumerate() {
        match open {
            None if *c == '"' || *c == '\'' => {
                if !edge(i.checked_sub(1).and_then(|j| chars.get(j))) {
                    return true;
                }
                open = Some(*c);
            }
            Some(q) if *c == q => {
                if !edge(chars.get(i + 1)) {
                    return true;
                }
                open = None;
            }
            _ => {}
        }
    }
    open.is_some()
}

/// The workspace's port, as a recipe's line names it.
const PORT_NAMES: [&str; 2] = ["$OCTOPUSH_PORT", "${OCTOPUSH_PORT}"];

/// A recipe's own line as it is judged: the port placeholder, which
/// becomes the real port when it runs, replaced by a sample number. It
/// may stand only as the whole value of a port flag (`--port $OCTOPUSH_PORT`,
/// `--port=$OCTOPUSH_PORT`, `-p $OCTOPUSH_PORT`), so the line judged and
/// the line run differ in that number and nothing else: never in a script's
/// name, a file or any other word. Two tools take their port in no flag of
/// that name, and their documented port argument counts as one, under the
/// same rule: Django's `runserver <port>` (the whole word after `runserver`)
/// and PHP's `-S 127.0.0.1:<port>` (the whole word after `-S`, the loopback
/// address fixed). Anywhere else isn't followed. Pure.
pub fn sample_port(line: &str) -> Result<String, &'static str> {
    const LOOPBACK: &str = "127.0.0.1:";
    let mut out: Vec<&str> = Vec::new();
    let mut before = "";
    for word in line.split([' ', '\t']).filter(|w| !w.is_empty()) {
        let (lead, value) = match word.strip_prefix("--port=") {
            Some(value) => ("--port=", value),
            None => word.strip_prefix(LOOPBACK).map_or(("", word), |value| (LOOPBACK, value)),
        };
        if PORT_NAMES.contains(&value) {
            let placed = match lead {
                "" => matches!(before, "--port" | "-p" | "runserver"),
                LOOPBACK => before == "-S",
                _ => true,
            };
            if !placed {
                return Err(PORT_FORM);
            }
            out.push(match lead {
                "" => SAMPLE,
                LOOPBACK => "127.0.0.1:1",
                _ => "--port=1",
            });
        } else if PORT_NAMES.iter().any(|name| {
            // A longer name that starts the same (`$OCTOPUSH_PORT_COUNT`) is another variable.
            word.match_indices(name).any(|(at, _)| !word[at + name.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') || name.starts_with("${"))
        }) {
            return Err(PORT_FORM);
        } else {
            out.push(word);
        }
        before = word;
    }
    Ok(out.join(" "))
}

/// The one parser for a recipe's line and every script body it reaches:
/// what it starts, or why Octopush doesn't follow it. A command is followed
/// when it holds only ASCII letters, digits and [`SAFE_PUNCT`], with `&&`
/// between its parts, and every part is one of the module's forms. An empty
/// command asks for nothing. The first five refusals only word the reason
/// (`$`, a backslash, a quote and a glob all fail the character rule). Pure.
pub fn parse_command(body: &str, scope: &Scope) -> Result<Parsed, &'static str> {
    if body.trim().is_empty() {
        return Ok(Parsed::default());
    }
    if body.contains("$(") || body.contains('`') {
        return Err("a command substitution");
    }
    if body.contains('$') {
        return Err("a shell expansion ($)");
    }
    if body.contains('\\') {
        return Err("a backslash escape");
    }
    if quote_inside_word(body) {
        return Err("a quote inside a word");
    }
    if body.contains(['*', '?', '[']) {
        return Err("a glob");
    }
    let safe = body.chars().all(|c| c.is_ascii_alphanumeric() || SAFE_PUNCT.contains(c) || c == '&');
    if !safe || body.replace("&&", " ").contains('&') {
        return Err(SHELL_CHARS);
    }
    let mut parsed = Parsed::default();
    for part in body.split("&&") {
        let words: Vec<&str> = part.split([' ', '\t']).filter(|w| !w.is_empty()).collect();
        let Some((first, args)) = words.split_first() else { return Err(SHELL_CHARS) };
        match *first {
            "npm" | "pnpm" | "yarn" => package_manager(first, args, scope, &mut parsed)?,
            "node" => interpreter(args, &mut parsed)?,
            "tsx" if declares(scope, "tsx") => interpreter(args.strip_prefix(&["watch"]).unwrap_or(args), &mut parsed)?,
            _ => match fixed_line(&words) {
                Some(fixed) => {
                    parsed.fixed = true;
                    parsed.compose |= fixed.compose;
                    if let Some(file) = fixed.file.filter(|file| !parsed.files.contains(file)) {
                        parsed.files.push(file);
                    }
                    if let Some(dir) = fixed.dir.filter(|dir| !parsed.dirs.contains(dir)) {
                        parsed.dirs.push(dir);
                    }
                    if let Some(what) = fixed.downloads.filter(|what| !parsed.downloads.contains(what)) {
                        parsed.downloads.push(what);
                    }
                }
                None => declared_tool(first, args, scope, &mut parsed)?,
            },
        }
    }
    Ok(parsed)
}

/// Whether the package declares `name` as a dependency ([`Scope::deps`]).
fn declares(scope: &Scope, name: &str) -> bool {
    scope.deps.iter().any(|d| d == name)
}

/// A package script's name as a package manager takes it literally:
/// letters, digits, `.`, `_`, `:` and `-`, not starting with `-` (pnpm
/// reads `/x/` as a pattern over every script). Pure.
fn script_name(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('-') && name.chars().all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c))
}

/// Form 1, a package-manager call (`args` follow `npm`, `pnpm` or `yarn`),
/// added to `parsed`, or why it isn't followed. Exactly:
///
/// - a bare install: `npm install`, `npm ci`, `pnpm install`,
///   `yarn install`, `yarn`, in a package whose dependencies all come
///   from the registry ([`Scope::local_install`]);
/// - `run <script>`, `test` or `start`, where the script is declared
///   ([`Scope::scripts`], else npm starts a `server.js` and yarn a program
///   of that name) and what follows is only what the manager documents as
///   handed to the script:
///   - npm reads every flag before `--` as its own, so before `--` only
///     plain words may follow; it drops that first `--` and appends the
///     rest to the script;
///   - pnpm and yarn append everything after `run <script>` as it comes.
///     A `--` there is read differently by their versions (yarn 1 takes
///     the flags before it as its own), and yarn 1 reads `--into` itself:
///     neither is followed;
///   - after pnpm's or yarn's `test` and `start`, only plain words: pnpm
///     up to 9 reads flags there as its own (`--dir`, `-C`).
///
/// No flag ever comes before the command. Everything else isn't followed:
/// another command, an alias (`npm t`, `npm i`, `npm run-script`), a script
/// by its bare name, an install with arguments. Pure.
fn package_manager(pm: &str, args: &[&str], scope: &Scope, parsed: &mut Parsed) -> Result<(), &'static str> {
    let (name, rest, run) = match args {
        [] if pm == "yarn" => return install(scope, parsed),
        ["install"] => return install(scope, parsed),
        ["ci"] if pm == "npm" => return install(scope, parsed),
        ["install", ..] => return Err(INSTALL_ARGS),
        ["ci", ..] if pm == "npm" => return Err(INSTALL_ARGS),
        ["run", name, rest @ ..] => (*name, rest, true),
        [name @ ("test" | "start"), rest @ ..] => (*name, rest, false),
        [flag, ..] if flag.starts_with('-') => return Err(PM_FLAG),
        _ => return Err(PM_OTHER),
    };
    if name.starts_with('-') {
        return Err(PM_FLAG);
    }
    let flag = |words: &[&str]| words.iter().any(|w| w.starts_with('-'));
    let passed: Vec<&str> = match (pm, run) {
        ("npm", _) => {
            let (before, after) = match rest.iter().position(|w| *w == "--") {
                Some(at) => (&rest[..at], &rest[at + 1..]),
                None => (rest, &rest[rest.len()..]),
            };
            if flag(before) {
                return Err(PM_FLAG);
            }
            before.iter().chain(after).copied().collect()
        }
        (_, true) if rest.iter().any(|w| *w == "--" || *w == "--into") => return Err(PM_SEPARATOR),
        (_, false) if flag(rest) => return Err(PM_FLAG),
        _ => rest.to_vec(),
    };
    if !script_name(name) || !scope.scripts.iter().any(|s| s == name) {
        return Err(UNDECLARED);
    }
    let call = Call { script: name.to_string(), args: passed.iter().map(|w| w.to_string()).collect() };
    if !parsed.calls.contains(&call) {
        parsed.calls.push(call);
    }
    Ok(())
}

/// A bare install: every script of the package counts as reached. Not
/// followed when it would take a package from outside the registry
/// ([`Scope::local_install`]). Pure.
fn install(scope: &Scope, parsed: &mut Parsed) -> Result<(), &'static str> {
    if scope.local_install {
        return Err(INSTALL_LOCAL);
    }
    parsed.install = true;
    Ok(())
}

/// Extensions of a file `node` or `tsx` runs as it is named (no folder, no
/// name it would complete on its own).
const CODE_EXTS: &[&str] = &[".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];

/// Form 3, `args` after `node` or `tsx [watch]`: first one project file, a
/// relative path of plain names inside the folder with a code extension
/// (`./` aside), then words for the program. No flag before the file, so
/// no inline program, no preload and no other entry point. Pure.
fn interpreter(args: &[&str], parsed: &mut Parsed) -> Result<(), &'static str> {
    let Some(first) = args.first() else { return Err(FILE_FORM) };
    let path = first.strip_prefix("./").unwrap_or(first);
    if !safe_relative(path) || !CODE_EXTS.iter().any(|e| path.ends_with(e)) {
        return Err(FILE_FORM);
    }
    if !parsed.files.iter().any(|f| f == path) {
        parsed.files.push(path.to_string());
    }
    Ok(())
}

/// The tools form 2 knows: the package that ships the program, the
/// program, and the commands of it that are followed (none listed: any
/// arguments). A tool whose other commands add or fetch packages lists the
/// ones that build, serve or test. No tool here takes a command to run as
/// an argument.
const TOOLS: &[(&str, &str, &[&str])] = &[
    ("vite", "vite", &[]),
    ("vitest", "vitest", &[]),
    ("next", "next", &[]),
    ("nuxt", "nuxt", &["dev", "build", "generate", "preview", "prepare", "typecheck"]),
    ("nuxt", "nuxi", &["dev", "build", "generate", "preview", "prepare", "typecheck"]),
    ("astro", "astro", &["dev", "build", "preview", "check", "sync"]),
    ("@sveltejs/kit", "svelte-kit", &["sync"]),
    ("@remix-run/dev", "remix", &["dev", "build", "watch", "vite:dev", "vite:build"]),
    ("vitepress", "vitepress", &["dev", "build", "preview", "serve"]),
    ("@docusaurus/core", "docusaurus", &["start", "build", "serve"]),
    ("gatsby", "gatsby", &["develop", "build", "serve"]),
    ("@angular/cli", "ng", &["serve", "build", "test"]),
    ("@vue/cli-service", "vue-cli-service", &["serve", "build"]),
    ("react-scripts", "react-scripts", &["start", "build", "test"]),
    ("parcel", "parcel", &[]),
    ("webpack", "webpack", &[]),
    ("webpack-cli", "webpack-cli", &[]),
    ("webpack-dev-server", "webpack-dev-server", &[]),
    ("@11ty/eleventy", "eleventy", &[]),
    ("typescript", "tsc", &[]),
    ("eslint", "eslint", &[]),
    ("prettier", "prettier", &[]),
    ("jest", "jest", &[]),
    ("mocha", "mocha", &[]),
    ("ava", "ava", &[]),
    ("@playwright/test", "playwright", &["test"]),
    ("rollup", "rollup", &[]),
    ("esbuild", "esbuild", &[]),
    ("tailwindcss", "tailwindcss", &[]),
    ("@tailwindcss/cli", "tailwindcss", &[]),
    ("serve", "serve", &[]),
    ("http-server", "http-server", &[]),
];

/// Form 2, a declared tool: `first` is exactly a program of [`TOOLS`]
/// whose package the folder declares ([`Scope::deps`]); when the tool
/// lists commands, the next word is one of them; and no argument names a
/// path outside the folder (absolute, or through `..`). Its arguments are
/// otherwise its own: it runs the project's code, and the recipe says so.
/// Anything else fails closed, an unknown first word included. Pure.
fn declared_tool(first: &str, args: &[&str], scope: &Scope, parsed: &mut Parsed) -> Result<(), &'static str> {
    let mut declared = TOOLS.iter().filter(|(package, bin, _)| *bin == first && declares(scope, package)).peekable();
    if declared.peek().is_none() {
        return Err(if first == "bun" { BUN_WHY } else { NOT_FOLLOWED });
    }
    let command = |commands: &[&str]| commands.is_empty() || args.first().is_some_and(|a| commands.contains(a));
    let outside =
        |arg: &&str| arg.starts_with('/') || arg.contains("=/") || arg.contains(":/") || arg.split(['/', '=', ',', ':']).any(|s| s == "..");
    if !declared.any(|(_, _, commands)| command(commands)) || args.iter().any(outside) {
        return Err(TOOL_FORM);
    }
    if !parsed.tools.iter().any(|t| t == first) {
        parsed.tools.push(first.to_string());
    }
    Ok(())
}

/// What a fixed line is, besides followed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Fixed {
    /// The project file it runs or builds from: the repo's own script
    /// (`mvnw`, `gradlew`, `bin/rails`, `manage.py`) or the project a
    /// `--project` names. Hashed whole like a file `node` is given, and
    /// never reached through a link.
    file: Option<String>,
    /// The folder it serves from (`-t <dir>`): never reached through a link.
    dir: Option<String>,
    /// What it may fetch from the network.
    downloads: Option<&'static str>,
    /// It is `docker compose up`.
    compose: bool,
}

impl Fixed {
    const PLAIN: Fixed = Fixed { file: None, dir: None, downloads: None, compose: false };

    fn fetches(what: &'static str) -> Fixed {
        Fixed { downloads: Some(what), ..Fixed::PLAIN }
    }

    fn runs(self, file: &str) -> Fixed {
        Fixed { file: Some(file.to_string()), ..self }
    }
}

/// A Python module path as a command carries it: dotted identifiers. Pure.
fn module_path(path: &str) -> bool {
    path.len() <= 100
        && path.split('.').all(|part| {
            !part.is_empty() && !part.starts_with(|c: char| c.is_ascii_digit()) && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// A Python web server's line, after its runner (`uv run`, `poetry run`,
/// or straight from `.venv/bin/`): Django's `manage.py runserver`, Flask's
/// CLI or uvicorn, on loopback, on the workspace's port only. Pure.
fn python_web(words: &[&str]) -> Option<Fixed> {
    match words {
        ["python", "manage.py", "runserver", SAMPLE] => Some(Fixed::PLAIN.runs("manage.py")),
        ["flask", "--app", module, "run", "--host", "127.0.0.1", "--port", SAMPLE] if module_path(module) => Some(Fixed::PLAIN),
        ["uvicorn", app, "--host", "127.0.0.1", "--port", SAMPLE] => {
            let (module, attr) = app.split_once(':')?;
            (module_path(module) && module_path(attr) && !attr.contains('.')).then_some(Fixed::PLAIN)
        }
        _ => None,
    }
}

/// Form 4: the lines inference writes for a toolchain, word for word
/// (`name` a [`safe_name`]): a known test runner, a declared program's
/// `--help`, a dev server on the workspace's port ([`SAMPLE`]: the
/// placeholder, never another number), or a setup. Each says what it may
/// fetch and which of the repo's own scripts it runs. Nothing else of
/// these programs is followed: no other flag, goal, task, path or wrapper.
/// Pure.
fn fixed_line(words: &[&str]) -> Option<Fixed> {
    let plain = |ok: bool| ok.then_some(Fixed::PLAIN);
    match words {
        // Rust and Go.
        ["cargo", "test"]
        | ["go", "test", "./..."]
        | ["go", "run", ".", "--help"]
        | ["go", "run", "main.go", "--help"]
        | ["cargo", "run", "--", "--help"]
        | ["cargo", "run", "--quiet", "--", "--help"] => Some(Fixed::PLAIN),
        ["cargo", "run", "--bin", name, "--", "--help"] | ["cargo", "run", "--quiet", "--bin", name, "--", "--help"] => plain(safe_name(name)),
        // Python: tests, a declared program's usage, setups.
        ["poetry", "run", "pytest"] | [".venv/bin/python", "-m", "pytest"] | ["python3", "-m", "pytest"] | ["python3", "-m", "venv", ".venv"] => {
            Some(Fixed::PLAIN)
        }
        ["uv", "run", "pytest"] | ["uv", "sync"] => Some(Fixed::fetches(UV)),
        ["poetry", "install"] => Some(Fixed::fetches(POETRY)),
        [".venv/bin/python", "-m", "pip", "install", "-e", "."] | [".venv/bin/python", "-m", "pip", "install", "-r", "requirements.txt"] => {
            Some(Fixed::fetches(PIP))
        }
        ["uv", "run", name, "--help"] => safe_name(name).then_some(Fixed::fetches(UV)),
        ["poetry", "run", name, "--help"] => plain(safe_name(name)),
        [program, "--help"] => plain(program.strip_prefix(".venv/bin/").is_some_and(safe_name)),
        // Python web servers, through the project's runner.
        ["uv", "run", rest @ ..] => python_web(rest).map(|fixed| Fixed { downloads: Some(UV), ..fixed }),
        ["poetry", "run", rest @ ..] => python_web(rest),
        [program, rest @ ..] if program.starts_with(".venv/bin/") => {
            let program = program.strip_prefix(".venv/bin/")?;
            python_web(&[&[program][..], rest].concat())
        }
        // The JVM. The wrappers are the repo's own scripts.
        ["./mvnw", "spring-boot:run" | "test"] => Some(Fixed::fetches(MAVEN).runs("mvnw")),
        ["mvn", "spring-boot:run" | "test"] => Some(Fixed::fetches(MAVEN)),
        ["./gradlew", "--no-daemon", "bootRun" | "test"] => Some(Fixed::fetches(GRADLE).runs("gradlew")),
        ["gradle", "--no-daemon", "bootRun" | "test"] => Some(Fixed::fetches(GRADLE)),
        // .NET, never through a launch profile (it adds arguments and
        // variables the line doesn't show).
        ["dotnet", "test"] | ["dotnet", "run", "--no-launch-profile"] | ["dotnet", "run", "--no-launch-profile", "--", "--help"] => {
            Some(Fixed::fetches(NUGET))
        }
        ["dotnet", "run", "--no-launch-profile", "--project", project] => {
            let named = [".csproj", ".fsproj"].iter().any(|end| project.ends_with(end));
            (named && safe_relative(project)).then(|| Fixed::fetches(NUGET).runs(project))
        }
        // Rails, PHP's built-in server, and their installs.
        ["bin/rails", "server", "-b", "127.0.0.1", "-p", SAMPLE] => Some(Fixed::PLAIN.runs("bin/rails")),
        ["bundle", "install"] => Some(Fixed::fetches(GEMS)),
        ["php", "-S", "127.0.0.1:1"] => Some(Fixed::PLAIN),
        ["php", "-S", "127.0.0.1:1", "-t", docroot] => safe_relative(docroot).then(|| Fixed { dir: Some(docroot.to_string()), ..Fixed::PLAIN }),
        ["composer", "install"] => Some(Fixed::fetches(COMPOSER)),
        // Docker Compose: its files are read and checked apart.
        ["docker", "compose", "up"] => Some(Fixed { compose: true, ..Fixed::fetches(DOCKER) }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> Scope {
        let list = |names: &[&str]| names.iter().map(|n| n.to_string()).collect();
        Scope {
            scripts: list(&["dev", "gen", "test", "start", "serve", "build:css"]),
            deps: list(&["vite", "vitest", "next", "typescript", "astro", "@angular/cli", "tsx"]),
            local_install: false,
        }
    }

    fn call(script: &str, args: &[&str]) -> Call {
        Call { script: script.to_string(), args: args.iter().map(|a| a.to_string()).collect() }
    }

    #[test]
    fn every_part_is_one_of_the_forms_or_the_command_is_not_followed() {
        let scope = scope();
        // Followed, with what each starts.
        let calls = |body: &str| parse_command(body, &scope).map(|p| p.calls);
        assert_eq!(calls("npm run dev"), Ok(vec![call("dev", &[])]));
        assert_eq!(calls("npm run dev -- --port 40020"), Ok(vec![call("dev", &["--port", "40020"])]));
        assert_eq!(calls("npm run dev extra -- -x -- y"), Ok(vec![call("dev", &["extra", "-x", "--", "y"])]));
        assert_eq!(calls("pnpm run dev --port 40020"), Ok(vec![call("dev", &["--port", "40020"])]));
        assert_eq!(calls("yarn run dev --port 40020"), Ok(vec![call("dev", &["--port", "40020"])]));
        assert_eq!(calls("npm run build:css"), Ok(vec![call("build:css", &[])]));
        assert_eq!(calls("npm test -- --watch"), Ok(vec![call("test", &["--watch"])]));
        assert_eq!(calls("pnpm test unit"), Ok(vec![call("test", &["unit"])]));
        assert_eq!(calls("yarn start"), Ok(vec![call("start", &[])]));
        assert_eq!(calls("pnpm run gen && pnpm test"), Ok(vec![call("gen", &[]), call("test", &[])]));
        let installs = parse_command("npm ci && npm run gen -- --x && yarn test", &scope).unwrap();
        assert!(installs.install);
        assert_eq!(installs.calls, [call("gen", &["--x"]), call("test", &[])]);
        for install in ["npm install", "npm ci", "pnpm install", "yarn install", "yarn"] {
            assert_eq!(parse_command(install, &scope), Ok(Parsed { install: true, ..Parsed::default() }), "{install}");
        }
        for (tool, name) in [
            ("vite", "vite"),
            ("vite --port 1", "vite"),
            ("vite build", "vite"),
            ("next dev", "next"),
            ("vitest run", "vitest"),
            ("tsc -b", "tsc"),
            ("astro dev --port 1", "astro"),
            ("ng serve", "ng"),
        ] {
            assert_eq!(parse_command(tool, &scope), Ok(Parsed { tools: vec![name.to_string()], ..Parsed::default() }), "{tool}");
        }
        for (line, file) in [
            ("node server.js", "server.js"),
            ("node ./bin/cli.js --help", "bin/cli.js"),
            ("node server.js -p 3000", "server.js"),
            ("tsx src/index.ts", "src/index.ts"),
            ("tsx watch src/index.ts", "src/index.ts"),
        ] {
            assert_eq!(parse_command(line, &scope), Ok(Parsed { files: vec![file.to_string()], ..Parsed::default() }), "{line}");
        }
        for fixed in ["cargo test", "go test ./...", "go run . --help", "cargo run --quiet --bin tool -- --help", ".venv/bin/tool --help", "python3 -m pytest", "poetry run tool --help"] {
            assert_eq!(parse_command(fixed, &scope), Ok(Parsed { fixed: true, ..Parsed::default() }), "{fixed}");
        }
        // Every fixed line, with the repo script it runs and what it may fetch.
        for (fixed, file, downloads) in [
            ("uv run tool --help", None, Some(UV)),
            ("uv run pytest", None, Some(UV)),
            ("uv sync", None, Some(UV)),
            ("poetry install", None, Some(POETRY)),
            ("python3 -m venv .venv && .venv/bin/python -m pip install -e .", None, Some(PIP)),
            ("python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt", None, Some(PIP)),
            ("./mvnw spring-boot:run", Some("mvnw"), Some(MAVEN)),
            ("./mvnw test", Some("mvnw"), Some(MAVEN)),
            ("mvn spring-boot:run", None, Some(MAVEN)),
            ("mvn test", None, Some(MAVEN)),
            ("./gradlew --no-daemon bootRun", Some("gradlew"), Some(GRADLE)),
            ("./gradlew --no-daemon test", Some("gradlew"), Some(GRADLE)),
            ("gradle --no-daemon bootRun", None, Some(GRADLE)),
            ("gradle --no-daemon test", None, Some(GRADLE)),
            ("dotnet run --no-launch-profile", None, Some(NUGET)),
            ("dotnet run --no-launch-profile -- --help", None, Some(NUGET)),
            ("dotnet run --no-launch-profile --project src/Api/Api.csproj", Some("src/Api/Api.csproj"), Some(NUGET)),
            ("dotnet test", None, Some(NUGET)),
            (".venv/bin/python manage.py runserver 1", Some("manage.py"), None),
            ("poetry run python manage.py runserver 1", Some("manage.py"), None),
            ("uv run python manage.py runserver 1", Some("manage.py"), Some(UV)),
            (".venv/bin/flask --app app run --host 127.0.0.1 --port 1", None, None),
            ("uv run flask --app pkg.web run --host 127.0.0.1 --port 1", None, Some(UV)),
            (".venv/bin/uvicorn main:app --host 127.0.0.1 --port 1", None, None),
            ("poetry run uvicorn app.main:api --host 127.0.0.1 --port 1", None, None),
            ("bin/rails server -b 127.0.0.1 -p 1", Some("bin/rails"), None),
            ("bundle install", None, Some(GEMS)),
            ("php -S 127.0.0.1:1", None, None),
            ("php -S 127.0.0.1:1 -t public", None, None),
            ("composer install", None, Some(COMPOSER)),
            ("docker compose up", None, Some(DOCKER)),
        ] {
            let expected = Parsed {
                fixed: true,
                files: file.iter().map(|f| f.to_string()).collect(),
                downloads: downloads.into_iter().collect(),
                compose: fixed == "docker compose up",
                // The folder a line serves from is carried, to be checked for links.
                dirs: fixed.strip_prefix("php -S 127.0.0.1:1 -t ").map(|dir| dir.to_string()).into_iter().collect(),
                ..Parsed::default()
            };
            assert_eq!(parse_command(fixed, &scope), Ok(expected), "{fixed}");
        }
        assert_eq!(parse_command("", &scope), Ok(Parsed::default()));
        let mixed = parse_command("tsc -b && node tools/gen.js && npm run dev", &scope).unwrap();
        assert_eq!((mixed.tools, mixed.files, mixed.calls), (vec!["tsc".to_string()], vec!["tools/gen.js".to_string()], vec![call("dev", &[])]));

        // Not followed, each for its reason.
        for (body, why) in [
            // A package manager's own flags, wherever its versions read them.
            ("pnpm test --dir tools", PM_FLAG),
            ("pnpm test -C tools", PM_FLAG),
            ("pnpm start --prefix tools", PM_FLAG),
            ("yarn test --cwd tools", PM_FLAG),
            ("pnpm test -- --dir tools", PM_FLAG),
            ("npm test --silent", PM_FLAG),
            ("npm run dev --workspace=web", PM_FLAG),
            ("npm run dev --prefix web -- x", PM_FLAG),
            ("npm run --if-present dev", PM_FLAG),
            ("npm --prefix web run dev", PM_FLAG),
            ("npm -w web run dev", PM_FLAG),
            ("pnpm -F web dev", PM_FLAG),
            ("pnpm --filter web dev", PM_FLAG),
            ("pnpm -C web run dev", PM_FLAG),
            ("yarn --cwd web run dev", PM_FLAG),
            ("pnpm run dev -- --port 1", PM_SEPARATOR),
            ("yarn run dev --cwd web -- x", PM_SEPARATOR),
            ("yarn run dev --into web", PM_SEPARATOR),
            // Another command, an alias, a bare name, an undeclared script.
            ("npm pack", PM_OTHER),
            ("npm it", PM_OTHER),
            ("npm isntall", PM_OTHER),
            ("npm i", PM_OTHER),
            ("npm t", PM_OTHER),
            ("npm run-script dev", PM_OTHER),
            ("npm version patch", PM_OTHER),
            ("npm rebuild", PM_OTHER),
            ("npm restart", PM_OTHER),
            ("npm exec vite", PM_OTHER),
            ("pnpm pack", PM_OTHER),
            ("pnpm dlx vite", PM_OTHER),
            ("pnpm ci", PM_OTHER),
            ("pnpm gen", PM_OTHER),
            ("yarn dev", PM_OTHER),
            ("yarn workspace web dev", PM_OTHER),
            ("yarn workspaces foreach run dev", PM_OTHER),
            ("npm", PM_OTHER),
            ("pnpm", PM_OTHER),
            ("npm run", PM_OTHER),
            ("npm install left-pad", INSTALL_ARGS),
            ("npm ci --ignore-scripts", INSTALL_ARGS),
            ("yarn install --frozen-lockfile", INSTALL_ARGS),
            ("npm run missing", UNDECLARED),
            ("yarn run vite", UNDECLARED),
            ("pnpm run /dev/", UNDECLARED),
            // A program that is no form: another spelling of a package
            // manager, a version, a path, a wrapper, a runner, a shell.
            ("corepack npm start", NOT_FOLLOWED),
            ("corepack yarn --cwd sub run dev", NOT_FOLLOWED),
            ("yarnpkg --cwd sub run dev", NOT_FOLLOWED),
            ("yarnpkg run dev", NOT_FOLLOWED),
            ("NPM run dev", NOT_FOLLOWED),
            ("./node_modules/.bin/vite", NOT_FOLLOWED),
            ("/usr/local/bin/npm run dev", NOT_FOLLOWED),
            ("npx vite", NOT_FOLLOWED),
            ("pnpx vite", NOT_FOLLOWED),
            ("time npm start", NOT_FOLLOWED),
            ("time npm ci", NOT_FOLLOWED),
            ("nice npm run gen", NOT_FOLLOWED),
            ("nohup npm run dev", NOT_FOLLOWED),
            ("exec vite", NOT_FOLLOWED),
            ("env npm run gen", NOT_FOLLOWED),
            ("env NODE_ENV=dev npm run serve", NOT_FOLLOWED),
            ("X=1 npm run gen", NOT_FOLLOWED),
            ("npm_config_workspace=web npm run serve", NOT_FOLLOWED),
            ("cross-env NODE_ENV=dev npm run serve", NOT_FOLLOWED),
            ("dotenv -- npm run serve", NOT_FOLLOWED),
            ("concurrently npm:gen", NOT_FOLLOWED),
            ("run-s gen", NOT_FOLLOWED),
            ("my-runner npm run gen", NOT_FOLLOWED),
            ("cd web && npm run gen", NOT_FOLLOWED),
            ("turbo run dev", NOT_FOLLOWED),
            ("nx run web:dev", NOT_FOLLOWED),
            ("lerna run dev", NOT_FOLLOWED),
            ("eval vite", NOT_FOLLOWED),
            ("sh -c vite", NOT_FOLLOWED),
            ("sh ./build.sh", NOT_FOLLOWED),
            ("make", NOT_FOLLOWED),
            (". ./env.sh", NOT_FOLLOWED),
            ("nodemon server.js", NOT_FOLLOWED),
            ("echo done", NOT_FOLLOWED),
            ("vite && time npm start", NOT_FOLLOWED),
            ("tsc -b && exec vite", NOT_FOLLOWED),
            ("bun run gen", BUN_WHY),
            ("bun test", BUN_WHY),
            // A known tool the package doesn't declare, or its other commands.
            ("eslint .", NOT_FOLLOWED),
            ("webpack serve", NOT_FOLLOWED),
            ("astro add tailwind", TOOL_FORM),
            ("astro", TOOL_FORM),
            ("ng add some-package", TOOL_FORM),
            ("ng", TOOL_FORM),
            ("vite --config ../other/vite.config.js", TOOL_FORM),
            ("vite --config=/tmp/vite.config.js", TOOL_FORM),
            ("vite /tmp", TOOL_FORM),
            // An interpreter on anything but one project file.
            ("node", FILE_FORM),
            ("node .", FILE_FORM),
            ("node server", FILE_FORM),
            ("node -e 1", FILE_FORM),
            ("node --inspect server.js", FILE_FORM),
            ("node -r ./hook.js server.js", FILE_FORM),
            ("node --run dev", FILE_FORM),
            ("node ../x.js", FILE_FORM),
            ("node /tmp/x.js", FILE_FORM),
            ("node .hidden/x.js", FILE_FORM),
            ("tsx watch src/", FILE_FORM),
            ("tsx --import ./hook.ts src/index.ts", FILE_FORM),
            // A fixed line with anything changed.
            ("cargo run --release -- --help", NOT_FOLLOWED),
            ("cargo run", NOT_FOLLOWED),
            ("cargo test -- --nocapture", NOT_FOLLOWED),
            ("go run ./cmd/x --help", NOT_FOLLOWED),
            ("pytest", NOT_FOLLOWED),
            ("python3 -m pip install -e .", NOT_FOLLOWED),
            // The new toolchains' lines: an extra flag, goal or task, another
            // wrapper or path, a port that isn't the placeholder, another host.
            ("mvnw spring-boot:run", NOT_FOLLOWED),
            ("sh mvnw spring-boot:run", NOT_FOLLOWED),
            ("sh ./mvnw test", NOT_FOLLOWED),
            ("../mvnw test", NOT_FOLLOWED),
            ("tools/mvnw test", NOT_FOLLOWED),
            ("/usr/local/bin/mvn test", NOT_FOLLOWED),
            ("./mvnw", NOT_FOLLOWED),
            ("./mvnw -q test", NOT_FOLLOWED),
            ("./mvnw test -DskipTests", NOT_FOLLOWED),
            ("./mvnw -f other/pom.xml test", NOT_FOLLOWED),
            ("./mvnw -s settings.xml spring-boot:run", NOT_FOLLOWED),
            ("./mvnw spring-boot:run -Dspring-boot.run.arguments=--server.port=1", NOT_FOLLOWED),
            ("./mvnw clean test", NOT_FOLLOWED),
            ("./mvnw exec:exec", NOT_FOLLOWED),
            ("mvn deploy", NOT_FOLLOWED),
            ("mvn install", NOT_FOLLOWED),
            ("mvn -q test", NOT_FOLLOWED),
            ("mvnd test", NOT_FOLLOWED),
            ("./gradlew bootRun", NOT_FOLLOWED),
            ("./gradlew test", NOT_FOLLOWED),
            ("gradle test", NOT_FOLLOWED),
            ("./gradlew --no-daemon run", NOT_FOLLOWED),
            ("./gradlew --no-daemon bootRun --args=--x", NOT_FOLLOWED),
            ("./gradlew --no-daemon -p other test", NOT_FOLLOWED),
            ("./gradlew --no-daemon -I init.gradle test", NOT_FOLLOWED),
            ("./gradlew --no-daemon --offline test", NOT_FOLLOWED),
            ("./gradlew --daemon test", NOT_FOLLOWED),
            ("./gradlew --no-daemon publish", NOT_FOLLOWED),
            ("gradlew --no-daemon test", NOT_FOLLOWED),
            ("bash gradlew --no-daemon test", NOT_FOLLOWED),
            ("dotnet run", NOT_FOLLOWED),
            ("dotnet run --project src/Api/Api.csproj", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile --project ../Api/Api.csproj", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile --project /tmp/Api.csproj", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile --project src/Api", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile --launch-profile x", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile -- --urls http://0.0.0.0:1", NOT_FOLLOWED),
            ("dotnet run --no-launch-profile -c Release", NOT_FOLLOWED),
            ("dotnet test --filter x", NOT_FOLLOWED),
            ("dotnet build", NOT_FOLLOWED),
            ("dotnet publish", NOT_FOLLOWED),
            ("dotnet tool run x", NOT_FOLLOWED),
            ("dotnet nuget push x.nupkg", NOT_FOLLOWED),
            ("dotnet app.dll", NOT_FOLLOWED),
            ("python manage.py runserver 1", NOT_FOLLOWED),
            ("python3 manage.py runserver 1", NOT_FOLLOWED),
            (".venv/bin/python manage.py runserver", NOT_FOLLOWED),
            (".venv/bin/python manage.py runserver 8000", NOT_FOLLOWED),
            (".venv/bin/python manage.py runserver 0.0.0.0:1", NOT_FOLLOWED),
            (".venv/bin/python manage.py runserver 1 --insecure", NOT_FOLLOWED),
            (".venv/bin/python manage.py migrate", NOT_FOLLOWED),
            (".venv/bin/python manage.py shell", NOT_FOLLOWED),
            (".venv/bin/python other.py runserver 1", NOT_FOLLOWED),
            (".venv/bin/python -m django runserver 1", NOT_FOLLOWED),
            ("venv/bin/python manage.py runserver 1", NOT_FOLLOWED),
            ("../.venv/bin/python manage.py runserver 1", NOT_FOLLOWED),
            ("uv run --with x python manage.py runserver 1", NOT_FOLLOWED),
            ("uv run python manage.py runserver 1 --noreload", NOT_FOLLOWED),
            ("uvx uvicorn main:app --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            ("flask run --port 1", NOT_FOLLOWED),
            (".venv/bin/flask run --port 1", NOT_FOLLOWED),
            (".venv/bin/flask --app app run --port 1", NOT_FOLLOWED),
            (".venv/bin/flask --app app run --host 0.0.0.0 --port 1", NOT_FOLLOWED),
            (".venv/bin/flask --app app run --host 127.0.0.1 --port 5000", NOT_FOLLOWED),
            (".venv/bin/flask --app app run --host 127.0.0.1 --port 1 --debug", NOT_FOLLOWED),
            (".venv/bin/flask --app ../app run --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/flask --app app:make run --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/flask --app app shell", NOT_FOLLOWED),
            ("uvicorn main:app --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn main:app --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn main:app --host 0.0.0.0 --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000", NOT_FOLLOWED),
            (".venv/bin/uvicorn main:app --host 127.0.0.1 --port 1 --reload", NOT_FOLLOWED),
            (".venv/bin/uvicorn main --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn ../main:app --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn main:app.x --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/uvicorn --app-dir /tmp main:app --host 127.0.0.1 --port 1", NOT_FOLLOWED),
            (".venv/bin/gunicorn main:app", NOT_FOLLOWED),
            (".venv/bin/python -m pip install -r other.txt", NOT_FOLLOWED),
            (".venv/bin/python -m pip install -r requirements.txt --index-url http://x", NOT_FOLLOWED),
            (".venv/bin/python -m pip install requests", NOT_FOLLOWED),
            ("pip install -r requirements.txt", NOT_FOLLOWED),
            ("rails server -p 1", NOT_FOLLOWED),
            ("./bin/rails server -b 127.0.0.1 -p 1", NOT_FOLLOWED),
            ("bin/rails server -p 1", NOT_FOLLOWED),
            ("bin/rails server -b 0.0.0.0 -p 1", NOT_FOLLOWED),
            ("bin/rails server -b 127.0.0.1 -p 3000", NOT_FOLLOWED),
            ("bin/rails server -b 127.0.0.1 -p 1 -e production", NOT_FOLLOWED),
            ("bin/rails db:migrate", NOT_FOLLOWED),
            ("bin/rails runner x.rb", NOT_FOLLOWED),
            ("bin/rails console", NOT_FOLLOWED),
            ("bin/dev", NOT_FOLLOWED),
            ("ruby bin/rails server -b 127.0.0.1 -p 1", NOT_FOLLOWED),
            ("bundle exec rails server -b 127.0.0.1 -p 1", NOT_FOLLOWED),
            ("bundle install --gemfile=other/Gemfile", NOT_FOLLOWED),
            ("bundle exec rake", NOT_FOLLOWED),
            ("bundle", NOT_FOLLOWED),
            ("php -S 0.0.0.0:1", NOT_FOLLOWED),
            ("php -S localhost:1", NOT_FOLLOWED),
            ("php -S 127.0.0.1:8000", NOT_FOLLOWED),
            ("php -S 127.0.0.1:1 router.php", NOT_FOLLOWED),
            ("php -S 127.0.0.1:1 -t ../public", NOT_FOLLOWED),
            ("php -S 127.0.0.1:1 -t /var/www", NOT_FOLLOWED),
            ("php -S 127.0.0.1:1 -t public -c php.ini", NOT_FOLLOWED),
            ("php -d auto_prepend_file=x.php -S 127.0.0.1:1", NOT_FOLLOWED),
            ("php artisan serve --port 1", NOT_FOLLOWED),
            ("php index.php", NOT_FOLLOWED),
            ("php -r 1", NOT_FOLLOWED),
            ("composer install --no-scripts", NOT_FOLLOWED),
            ("composer update", NOT_FOLLOWED),
            ("composer require x/y", NOT_FOLLOWED),
            ("composer run-script post-install-cmd", NOT_FOLLOWED),
            ("php composer.phar install", NOT_FOLLOWED),
            ("docker compose up -d", NOT_FOLLOWED),
            ("docker compose up --build", NOT_FOLLOWED),
            ("docker compose -f other.yaml up", NOT_FOLLOWED),
            ("docker compose --env-file other.env up", NOT_FOLLOWED),
            ("docker compose -p x up", NOT_FOLLOWED),
            ("docker compose --profile debug up", NOT_FOLLOWED),
            ("docker compose up web", NOT_FOLLOWED),
            ("docker compose run web sh", NOT_FOLLOWED),
            ("docker compose exec web sh", NOT_FOLLOWED),
            ("docker compose down", NOT_FOLLOWED),
            ("docker compose", NOT_FOLLOWED),
            ("docker-compose up", NOT_FOLLOWED),
            ("docker run -p 1:80 nginx", NOT_FOLLOWED),
            ("docker --context remote compose up", NOT_FOLLOWED),
            ("docker -H tcp://x:2375 compose up", NOT_FOLLOWED),
            ("podman compose up", NOT_FOLLOWED),
            ("sudo docker compose up", NOT_FOLLOWED),
            // Characters outside the safe set.
            ("corepack npm@10.9.2 start", SHELL_CHARS),
            ("corepack yarn@1.22.22 --cwd sub run dev", SHELL_CHARS),
            ("npm@10 run dev", SHELL_CHARS),
            ("\"npm\" start", SHELL_CHARS),
            ("vite\nnpm start", SHELL_CHARS),
            ("vite\r\nnpm pack", SHELL_CHARS),
            ("(npm pack)", SHELL_CHARS),
            ("(bun x)", SHELL_CHARS),
            ("(cd web)", SHELL_CHARS),
            ("(node x.js)", SHELL_CHARS),
            ("{ npm pack; }", SHELL_CHARS),
            ("vite > out.log", SHELL_CHARS),
            ("vite < in", SHELL_CHARS),
            ("vite | cat", SHELL_CHARS),
            ("npm run gen | cat", SHELL_CHARS),
            ("vite; npm pack", SHELL_CHARS),
            ("vite & npm pack", SHELL_CHARS),
            ("tsc -w & vite", SHELL_CHARS),
            ("! vite", SHELL_CHARS),
            ("vite #x", SHELL_CHARS),
            ("vite ~/x", SHELL_CHARS),
            ("vite &&", SHELL_CHARS),
            ("&& vite", SHELL_CHARS),
            ("sh -c 'vite'", SHELL_CHARS),
            ("concurrently \"npm:serve\" 'npm:watch'", SHELL_CHARS),
            ("vite --port $(cat .port)", "a command substitution"),
            ("vite --host `hostname`", "a command substitution"),
            ("vite --port $PORT", "a shell expansion ($)"),
            ("npm run ${X:-serve}", "a shell expansion ($)"),
            ("npm run s\\erve", "a backslash escape"),
            ("npm run se''rve", "a quote inside a word"),
            ("vite src/*.ts", "a glob"),
        ] {
            assert_eq!(parse_command(body, &scope), Err(why), "{body:?}");
        }
        // An install that would take a package from outside the registry.
        let local = Scope { local_install: true, ..scope.clone() };
        for body in ["npm install", "npm ci", "pnpm install", "yarn install", "yarn", "vite && npm ci"] {
            assert_eq!(parse_command(body, &local), Err(INSTALL_LOCAL), "{body}");
        }
        assert!(parse_command("npm run dev", &local).is_ok());
        // Nothing is followed without what the package declares.
        let bare = Scope::default();
        for body in ["vite", "npm run dev", "npm start", "tsx src/index.ts"] {
            assert!(parse_command(body, &bare).is_err(), "{body}");
        }
    }

    #[test]
    fn the_port_placeholder_is_only_ever_the_value_of_a_port_flag() {
        for (line, judged) in [
            ("npm run dev -- --port $OCTOPUSH_PORT", "npm run dev -- --port 1"),
            ("pnpm run dev --port ${OCTOPUSH_PORT}", "pnpm run dev --port 1"),
            ("vite --port=$OCTOPUSH_PORT", "vite --port=1"),
            ("vite --port=${OCTOPUSH_PORT}", "vite --port=1"),
            ("serve -p $OCTOPUSH_PORT", "serve -p 1"),
            ("npm  run\tdev", "npm run dev"),
            ("echo $OCTOPUSH_PORT_COUNT", "echo $OCTOPUSH_PORT_COUNT"),
            ("bin/rails server -b 127.0.0.1 -p $OCTOPUSH_PORT", "bin/rails server -b 127.0.0.1 -p 1"),
            (".venv/bin/python manage.py runserver $OCTOPUSH_PORT", ".venv/bin/python manage.py runserver 1"),
            ("php -S 127.0.0.1:$OCTOPUSH_PORT -t public", "php -S 127.0.0.1:1 -t public"),
            ("php -S 127.0.0.1:${OCTOPUSH_PORT}", "php -S 127.0.0.1:1"),
            ("php -S 127.0.0.1:8000", "php -S 127.0.0.1:8000"),
        ] {
            assert_eq!(sample_port(line).as_deref(), Ok(judged), "{line}");
        }
        for line in [
            "npm run s$OCTOPUSH_PORT",
            "npm run $OCTOPUSH_PORT",
            "npm run s${OCTOPUSH_PORT}",
            "node srv$OCTOPUSH_PORT.js",
            "node $OCTOPUSH_PORT.js",
            "node tools/$OCTOPUSH_PORT/x.js",
            "vite --config $OCTOPUSH_PORT",
            "vite --config=$OCTOPUSH_PORT",
            "vite --port=x$OCTOPUSH_PORT",
            "vite --port $OCTOPUSH_PORT.js",
            "vite --port $OCTOPUSH_PORT$OCTOPUSH_PORT",
            "$OCTOPUSH_PORT",
            "cargo run --bin $OCTOPUSH_PORT -- --help",
            "vite&&$OCTOPUSH_PORT",
            "vite --port\n$OCTOPUSH_PORT",
            // Django's and PHP's port arguments, anywhere but their one place.
            ".venv/bin/python manage.py runserver 127.0.0.1:$OCTOPUSH_PORT",
            ".venv/bin/python manage.py runserver 0.0.0.0:$OCTOPUSH_PORT",
            ".venv/bin/python manage.py $OCTOPUSH_PORT",
            ".venv/bin/python manage.py runserver --settings $OCTOPUSH_PORT",
            "php -S 0.0.0.0:$OCTOPUSH_PORT",
            "php -S localhost:$OCTOPUSH_PORT",
            "php -S $OCTOPUSH_PORT",
            "php -S x127.0.0.1:$OCTOPUSH_PORT",
            "php -t 127.0.0.1:$OCTOPUSH_PORT",
            "php 127.0.0.1:$OCTOPUSH_PORT",
            "vite --host 127.0.0.1:$OCTOPUSH_PORT",
            "docker compose up $OCTOPUSH_PORT",
            "dotnet run --no-launch-profile --urls http://127.0.0.1:$OCTOPUSH_PORT",
            "./mvnw spring-boot:run -Dserver.port=$OCTOPUSH_PORT",
        ] {
            assert_eq!(sample_port(line), Err(PORT_FORM), "{line:?}");
        }
    }
}
