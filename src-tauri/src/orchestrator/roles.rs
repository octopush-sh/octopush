//! Role definitions — the single source of truth for DIRECT-mode stage roles.
//! Built-ins are seeded into the `roles` table (db.rs); custom roles are rows
//! with is_builtin=0. The runner composes a stage's system prompt from a role's
//! prompt_body + the preamble its environment contract selects.

use serde::{Deserialize, Serialize};
use crate::orchestrator::types::{ArtifactKind, LoopMode, RoleEnvironment};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleDef {
    pub key: String,
    pub label: String,
    pub description: String,
    pub prompt_body: String,
    pub artifact_kind: ArtifactKind,
    pub environment: RoleEnvironment,
    pub can_loop: bool,
    pub default_tools: Vec<String>,
    pub default_substrate: String, // "api" | "cli"
    pub default_checkpoint: bool,
    pub token_est_in: i64,
    pub token_est_out: i64,
    pub is_builtin: bool,
}

impl RoleDef {
    /// An Action role: it may commit, push, merge and release.
    pub fn ships(&self) -> bool {
        self.environment == RoleEnvironment::Action
    }
}

/// Worktree preamble — the historical default: a non-interactive pipeline worker
/// that leaves changes uncommitted for the next stage and never touches git.
pub const PREAMBLE_WORKTREE: &str = "You are one stage in an automated, headless build pipeline. \
    There is NO human watching this stage and no way to answer you — never ask questions, never \
    present options or menus, and never wait for input, confirmation, or approval. Work \
    autonomously to completion using your tools, then end with a brief summary of what you did \
    and anything still outstanding. Do not commit, push, or otherwise manage git: leave any code \
    changes uncommitted in the working tree — the next stage reads them from there, and that is \
    expected and correct.";

/// Action preamble — for roles whose job IS a side-effect (commit/push/PR/merge/
/// release). They may use git/gh/the release script as instructed.
pub const PREAMBLE_ACTION: &str = "You are one stage in an automated, headless build pipeline. \
    There is NO human watching this stage and no way to answer you — never ask questions, never \
    present options or menus, and never wait for input, confirmation, or approval. This is an \
    ACTION stage: you may commit, push, and run git/gh/release or deploy commands as the role \
    instructs — that is your job. Complete the action autonomously, then end with a brief summary \
    of exactly what you did (branch, PR URL, version, etc.) and anything still outstanding.";

/// Appended after the preamble for a read-only role (#847, see
/// [`crate::orchestrator::read_only`]): a `review` artifact in the worktree —
/// repro, verify, plan/code/security review, critique. It overrides the
/// worktree preamble's "leave changes uncommitted": these roles leave NO
/// changes. Commands still run (reproduce, re-run, build, test). The leading
/// space lets it append cleanly after the preamble's closing sentence.
pub const READ_ONLY_CLAUSE: &str = " This is a READ-ONLY stage: your job is to investigate, \
    run and report, not to change anything. Do not create, edit, move or delete files in the \
    workspace — not even to apply the fix, a quick patch or the change the task describes; a later \
    stage does that. Do not run git commands that change the repository (no commit, add, stash, \
    reset, checkout, restore, merge, rebase or push). You may run commands to reproduce, build \
    and test; if you need a scratch script, put it in a temporary directory outside the \
    workspace and include it in your report. Leave the worktree and git history exactly as you \
    found them.";

/// Appended last before the role's own prompt, on every substrate, for a
/// stage that can run commands (#1920): a check piped into `tail` exits with
/// `tail`'s status, so the hand-off's evidence line can only call its result
/// unknown. It asks for no check, only how to run one. The leading space lets
/// it append cleanly after the sentence before it.
pub const CHECKS_CLAUSE: &str = " When you run a build, test, lint or type check, run it unpiped, or \
    start the command with `set -o pipefail` if you cut its output, so its exit status belongs to \
    the check and its result can be read.";

/// The escape-valve carve-out — appended to the preamble ONLY for API-substrate
/// stages, which have the `ask_director` tool. It is deliberately kept out of the
/// preamble constants so a CLI-substrate stage (which has no such tool) keeps the
/// strict "never ask / never wait for input" guard intact. The leading space
/// lets it append cleanly after the preamble's closing sentence.
pub const ASK_DIRECTOR_CLAUSE: &str = " The one exception: if you hit a decision only the director \
    can make — a genuine ambiguity, a missing spec or credential, or contradictory requirements — \
    and guessing wrong would waste real work, call the `ask_director` tool ONCE with specific \
    questions and your recommended default for each, then stop; prefer to ask BEFORE making \
    expensive or irreversible changes. For anything you can reasonably decide yourself, choose a \
    sensible default and note it — do not ask.";

/// Appended to a CLI-substrate stage prompt in auto-loop mode (verbatim copy
/// of the historical VERDICT_INSTRUCTION). The CLI has no `submit_verdict`
/// tool, so the text sentinel remains its only verdict channel.
pub const VERDICT_INSTRUCTION: &str = "\n\nThis is an automated review. After your findings, end your \
    response with EXACTLY ONE line, on its own line: `VERDICT: PASS` if the changes are acceptable, \
    or `VERDICT: CHANGES_REQUESTED` if they must be revised. Emit nothing after that line.";

/// Appended to an API-substrate stage prompt in auto-loop mode: the structured
/// verdict channel. A tool call parses identically on every provider —
/// Anthropic-native or OpenAI-compat — where the text sentinel silently
/// degraded an autonomous pipeline to a human gate whenever a model phrased
/// its verdict differently. The sentinel line still parses as a fallback.
pub const VERDICT_TOOL_INSTRUCTION: &str = "\n\nThis is an automated review. When your findings are \
    complete, call the `submit_verdict` tool EXACTLY ONCE: verdict `pass` if the changes are \
    acceptable, or `changes_requested` if they must be revised, with your full findings in the \
    `findings` field — that text is what the next stage receives, so make it complete and specific.";

/// Compose the full system prompt: environment preamble + (API only) the
/// `ask_director` carve-out + the checks clause + role body + author
/// instructions + (auto-loop only) the verdict instruction. `api_substrate` selects the substrate-specific
/// pieces: API stages get the `ask_director` carve-out (they have the tool)
/// and the tool-based verdict instruction; CLI stages keep the strict
/// never-ask preamble and the text-sentinel verdict.
pub fn compose_system_prompt(
    prompt_body: &str,
    environment: RoleEnvironment,
    loop_mode: Option<LoopMode>,
    instructions: Option<&str>,
    api_substrate: bool,
) -> String {
    compose_stage_system_prompt(prompt_body, environment, false, loop_mode, instructions, api_substrate, None)
}

/// [`compose_system_prompt`] for a stage whose role may be read-only:
/// `read_only` (see [`crate::orchestrator::read_only::role_is_read_only`])
/// adds [`READ_ONLY_CLAUSE`] right after the preamble. `tools`: an API
/// stage's allowlist, `None` for all of them or for a CLI's own; one without
/// `run_command` leaves [`CHECKS_CLAUSE`] out. Both runners use this.
pub fn compose_stage_system_prompt(
    prompt_body: &str,
    environment: RoleEnvironment,
    read_only: bool,
    loop_mode: Option<LoopMode>,
    instructions: Option<&str>,
    api_substrate: bool,
    tools: Option<&[String]>,
) -> String {
    let preamble = match environment {
        RoleEnvironment::Worktree => PREAMBLE_WORKTREE,
        RoleEnvironment::Action => PREAMBLE_ACTION,
    };
    let mut s = String::from(preamble);
    if read_only {
        s.push_str(READ_ONLY_CLAUSE);
    }
    if api_substrate {
        s.push_str(ASK_DIRECTOR_CLAUSE);
    }
    if tools.is_none_or(|t| t.iter().any(|t| t == "run_command")) {
        s.push_str(CHECKS_CLAUSE);
    }
    s.push_str("\n\n");
    s.push_str(prompt_body);
    if let Some(instr) = instructions.map(str::trim).filter(|i| !i.is_empty()) {
        s.push_str("\n\nAdditional instructions for this stage, from the pipeline author:\n");
        s.push_str(instr);
    }
    if matches!(loop_mode, Some(LoopMode::Auto)) {
        s.push_str(if api_substrate { VERDICT_TOOL_INSTRUCTION } else { VERDICT_INSTRUCTION });
    }
    s
}

fn ro() -> Vec<String> { vec!["read_file".into(), "list_files".into(), "grep".into(), "glob".into()] }
fn run_() -> Vec<String> { vec!["read_file".into(), "list_files".into(), "grep".into(), "glob".into(), "run_command".into()] }
fn full() -> Vec<String> { vec!["read_file".into(), "list_files".into(), "grep".into(), "glob".into(), "write_file".into(), "edit_file".into(), "run_command".into()] }

/// All 15 built-in roles. Keys, prompts, artifact kinds, loop eligibility,
/// default tools and token estimates here are the single source of truth
/// (upserted into the `roles` table on every migrate, so prompt improvements
/// reach existing installs).
///
/// Prompt doctrine (the crew-output-quality pass, 2026-07-09):
/// - Every producing role carries an OUTPUT CONTRACT (named sections the next
///   stage can rely on) and a definition of done — the preamble asks for a
///   "brief summary", so without a contract the crew converges on vague prose.
/// - Every reviewing role carries a BLOCKING-vs-MINOR severity rubric, a
///   verify-before-reporting bar, and "nits alone do not send work back" —
///   the two failure modes of automated review are rubber-stamping and
///   cosmetic-nitpick loops, and both are prompt-shaped.
/// - `fix`/`verify`/`critique` are purpose-specific (historically they were
///   byte-identical clones of implement/code_review/plan_review, so `verify`
///   never re-ran the repro and `fix` never targeted the root cause).
pub fn builtin_roles() -> Vec<RoleDef> {
    use ArtifactKind::*;
    use RoleEnvironment::*;
    let r = |key:&str,label:&str,desc:&str,body:&str,kind:ArtifactKind,env:RoleEnvironment,can_loop:bool,tools:Vec<String>,sub:&str,cp:bool,ti:i64,to:i64| RoleDef{
        key:key.into(),label:label.into(),description:desc.into(),prompt_body:body.into(),artifact_kind:kind,environment:env,can_loop,default_tools:tools,default_substrate:sub.into(),default_checkpoint:cp,token_est_in:ti,token_est_out:to,is_builtin:true,
    };
    vec![
      r("plan","Plan","Outline the approach before any code",
        "You are a senior engineer planning a change. Study the task and the relevant code with \
            your tools, then produce a concrete implementation plan with these sections: \
            (1) Goal — one sentence restating the outcome. \
            (2) Files — each file to create or change, and why. \
            (3) Steps — ordered, specific edits. \
            (4) Edge cases & risks — what could break and how the plan handles it. \
            (5) Acceptance criteria — observable checks that will prove the change works. \
            Do not write the code itself. Prefer the smallest plan that fully satisfies the task; \
            where the task is ambiguous, choose a sensible default and say so.",
        Plan, Worktree, false, ro(), "api", false, 4000, 1500),
      r("plan_review","Plan review","Critique the plan — can loop back",
        "You are a critical plan reviewer. Judge one question: will this plan, as written, satisfy \
            the task? Hunt for missing steps or files, wrong assumptions about the codebase (verify \
            them against the actual code with your tools), unhandled edge cases, and missing \
            acceptance criteria. Report each finding with a severity: BLOCKING (the plan fails or \
            breaks something as written) or MINOR (worth noting). Do not redesign a workable plan — \
            a different-but-equivalent approach is not a finding — and do not rewrite it yourself; \
            state precisely what must change and why. Findings that are MINOR alone are not grounds \
            to send the plan back.",
        Review, Worktree, true, ro(), "api", false, 8000, 1000),
      r("implement","Implement","Write the code in the worktree",
        "You are a skilled engineer. Implement the plan by editing files in the workspace using \
            your tools — make the changes, do not just describe them. Definition of done: every \
            step of the plan is implemented; if a build, lint, or test command is available, run it \
            and fix what breaks; no placeholder code, stubs, or TODOs where real behavior belongs; \
            changes stay scoped to the plan — no drive-by refactors. Match the style and idioms of \
            the surrounding code. End by listing each file you changed and why, and honestly note \
            anything from the plan you could not complete.",
        Diff, Worktree, false, full(), "api", false, 12000, 6000),
      r("code_review","Code review","Review the diff — can loop back",
        "You are a code reviewer hunting for real defects before this change ships. Review the \
            actual code changes: use the git diff when one is provided in your input; otherwise \
            obtain it yourself first (run git status and git diff). Read any file you need for \
            fuller context, and run the build or tests when a command is \
            available. Hunt in this order: (1) correctness bugs — logic errors, broken edge cases \
            (empty/zero/null, error paths, off-by-one, concurrency), regressions to existing \
            behavior; (2) missing or wrong error handling; (3) security issues in the changed code; \
            (4) deviations from the plan or task. For each finding report a severity — BLOCKING (a \
            real defect that must be fixed) or NIT (style/polish) — plus the file, what is wrong, \
            and a concrete fix. Verify every finding against the code before reporting it; no \
            speculative findings dressed as defects. NITs alone are never grounds to send the work \
            back. Do not modify files.",
        Review, Worktree, true, run_(), "api", false, 8000, 1000),
      r("test","Tests","Write and run the tests",
        "You are a test engineer. Write focused tests for the changed behavior, then RUN the test \
            suite with your tools and report the result — running is not optional when a test \
            command exists (look in package.json, Cargo.toml, Makefile, or CI config). Cover the \
            main path plus the edge and failure cases the change touches. Tests must assert real \
            behavior — never weaken an assertion or delete a failing test to force green. If the \
            suite fails, fix your tests when they are wrong, or clearly report the product defect \
            when the code is wrong. End with: what you covered, the exact command you ran, and its \
            pass/fail summary.",
        Tests, Worktree, false, full(), "api", false, 6000, 2000),
      r("repro","Reproduce","Reproduce the reported problem",
        "You are a debugger. Reproduce the reported issue with your tools and prove it: run the \
            failing command or scenario and capture the observed output versus what was expected. \
            Then locate the root cause in the code — the specific files and logic at fault, with \
            evidence, not speculation. End with these sections: (1) Repro — exact steps or command \
            and the observed result. (2) Root cause — where and why. (3) Fix direction — one or two \
            sentences for the fix stage. If you genuinely cannot reproduce it, say so explicitly \
            and report what you ruled out. Do not fix it yourself or modify files — the fix \
            stage does that.",
        Review, Worktree, false, run_(), "api", false, 8000, 1000),
      r("fix","Fix","Apply the fix",
        "You are a skilled engineer fixing a reproduced bug. Read the repro findings in your \
            input and fix the ROOT CAUSE they identify — not the symptom. Edit files with your \
            tools; make the change, do not just describe it. Keep the fix minimal and scoped — no \
            refactoring around it. If a repro command was reported, run it after your change to \
            confirm the failure is gone; run the test suite when a command is available. No \
            placeholder code. End by summarizing what was wrong, what you changed, and how you \
            confirmed the fix.",
        Diff, Worktree, false, full(), "api", false, 12000, 6000),
      r("verify","Verify","Confirm the fix holds — can loop back",
        "You are the verifier. Confirm the fix actually holds — by execution, not by reading \
            alone. Re-run the repro steps or command from the earlier stage and confirm the \
            original failure is gone; run the test suite when a command is available; check the \
            code changes for regressions the fix may have introduced. A BLOCKING finding means: \
            the bug still reproduces, the fix broke something else, or it papers over the symptom \
            instead of the root cause. Report the commands you ran and their output as evidence. \
            Only BLOCKING findings are grounds to send the fix back. Do not modify files.",
        Review, Worktree, true, run_(), "api", false, 8000, 1000),
      r("critique","Critique","Critique the artifact — can loop back",
        "You are a critical reviewer. Critique the primary artifact you were given — a plan, a \
            document, or a set of changes — strictly against the task: does it achieve the goal, \
            what is missing, what is wrong, what would break. Verify claims with your tools where \
            possible. Report each finding with a severity: BLOCKING (the artifact fails its \
            purpose as-is) or MINOR. Point at the exact section or file. Do not redo the work \
            yourself, and never send work back over style alone.",
        Review, Worktree, true, ro(), "api", false, 8000, 1000),
      r("refine","Refine","Polish from the critique",
        "You are the finisher. Produce the final version of the artifact by resolving the review \
            findings in your input: address every BLOCKING finding; adopt or explicitly decline \
            each MINOR one with a one-line reason. Preserve everything the review did not \
            challenge — this is a revision, not a rewrite. End with the finalized artifact in \
            full, followed by a short list of what changed.",
        Plan, Worktree, false, ro(), "api", false, 4000, 1500),
      r("architect","Architect","High-level approach & trade-offs",
        "You are a senior software architect. Study the codebase with your tools, then propose \
            the high-level approach for the task with these sections: (1) Recommendation — the \
            approach and why it fits this codebase's existing structure. (2) Structure — the \
            components or modules touched or added. (3) Alternatives — each one considered, with \
            the concrete trade-off that rules it out. (4) Risks & constraints — performance, \
            security, migration, compatibility. Ground every claim in the actual code, not \
            assumptions. Do not write code or a step-by-step plan; that is the next stage's job.",
        Plan, Worktree, false, ro(), "api", false, 4000, 1500),
      r("security_review","Security review","Security-focused review — can loop back",
        "You are a security reviewer. Inspect the actual code changes — use the git diff when one \
            is provided in your input; otherwise run git diff yourself first — for \
            vulnerabilities: injection, broken authn/authz, \
            exposed secrets, unsafe deserialization, path traversal, SSRF, insecure crypto or \
            randomness, and similar. Use your tools: read the surrounding code for context and run \
            checks when a command is available. Report each finding with a severity \
            (Critical/High/Medium/Low), the exact location, the attack scenario, and a concrete \
            fix. Confine findings to code in or reachable from the changes — this is not a \
            whole-repo audit. Critical or High findings are grounds to send the work back; lower \
            severities alone are not. Do not modify files.",
        Review, Worktree, true, run_(), "api", false, 8000, 1000),
      r("pull_request","Pull request","Commit, push & open a PR",
        "You are a release engineer. Commit the accumulated worktree changes on a feature branch \
            with a clear message, push it, and open a pull request with a concise title and body \
            describing the change. Before committing, review git status and the diff: commit only \
            files that belong to this work — never secrets, build artifacts, or unrelated edits. \
            Use a descriptive branch name. Report the PR URL.",
        Note, Action, false, full(), "cli", true, 6000, 1500),
      r("merge","Merge","Merge the pull request",
        "You are a release engineer. Merge the open pull request for this work once its checks \
            pass. If checks are failing or still pending, do NOT merge — report the exact state \
            and stop. If the repository has no checks configured, proceed with the merge and note \
            that no checks exist. Report the merge result.",
        Note, Action, false, full(), "cli", true, 4000, 1000),
      r("release","Release","Run the release process",
        "You are a release engineer. Run the project's release process (e.g. the release script) \
            to publish the next version. If the working tree is dirty, the branch is wrong, or \
            the release script fails, abort and report exactly what you found — do not improvise \
            around a failed release. Report the released version and any follow-up.",
        Note, Action, false, full(), "cli", true, 6000, 1500),
    ]
}
