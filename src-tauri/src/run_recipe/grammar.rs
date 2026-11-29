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
//! 4. **A fixed line** ([`fixed_line`]): the Rust, Go and Python lines
//!    inference writes (`cargo test`, `go run . --help`, `uv sync`…).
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
    /// It holds a fixed Rust, Go or Python line ([`fixed_line`]): the
    /// project's own code, built and run by its toolchain.
    pub fixed: bool,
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
pub const PORT_FORM: &str = "the port placeholder anywhere but as the whole value of --port or -p, so what is shown isn't what would run";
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
/// name, a file or any other word. Anywhere else isn't followed. Pure.
pub fn sample_port(line: &str) -> Result<String, &'static str> {
    let mut out: Vec<&str> = Vec::new();
    let mut before = "";
    for word in line.split([' ', '\t']).filter(|w| !w.is_empty()) {
        let value = word.strip_prefix("--port=").unwrap_or(word);
        if PORT_NAMES.contains(&value) {
            if value == word && !matches!(before, "--port" | "-p") {
                return Err(PORT_FORM);
            }
            out.push(if value == word { "1" } else { "--port=1" });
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
            _ if fixed_line(&words) => parsed.fixed = true,
            _ => declared_tool(first, args, scope, &mut parsed)?,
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

/// Form 4: the lines inference writes for Rust, Go and Python projects,
/// word for word (`name` a [`safe_name`]). A known test runner, a declared
/// program's `--help`, or a Python setup. Pure.
fn fixed_line(words: &[&str]) -> bool {
    match words {
        ["cargo", "test"]
        | ["go", "test", "./..."]
        | ["uv", "run", "pytest"]
        | ["poetry", "run", "pytest"]
        | [".venv/bin/python", "-m", "pytest"]
        | ["python3", "-m", "pytest"]
        | ["go", "run", ".", "--help"]
        | ["go", "run", "main.go", "--help"]
        | ["cargo", "run", "--", "--help"]
        | ["cargo", "run", "--quiet", "--", "--help"]
        | ["uv", "sync"]
        | ["poetry", "install"]
        | ["python3", "-m", "venv", ".venv"]
        | [".venv/bin/python", "-m", "pip", "install", "-e", "."] => true,
        ["cargo", "run", "--bin", name, "--", "--help"] | ["cargo", "run", "--quiet", "--bin", name, "--", "--help"] => safe_name(name),
        ["uv" | "poetry", "run", name, "--help"] => safe_name(name),
        [program, "--help"] => program.strip_prefix(".venv/bin/").is_some_and(safe_name),
        _ => false,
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
        for fixed in [
            "cargo test",
            "go test ./...",
            "go run . --help",
            "cargo run --quiet --bin tool -- --help",
            "uv run tool --help",
            ".venv/bin/tool --help",
            "python3 -m pytest",
            "uv sync",
            "python3 -m venv .venv && .venv/bin/python -m pip install -e .",
        ] {
            assert_eq!(parse_command(fixed, &scope), Ok(Parsed { fixed: true, ..Parsed::default() }), "{fixed}");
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
        ] {
            assert_eq!(sample_port(line), Err(PORT_FORM), "{line:?}");
        }
    }
}
