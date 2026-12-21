#!/bin/bash
# Begin on arrival, slice 1 (#1833): what Claude Code really does, recorded on this Mac.
#
#   bash src-tauri/tests/begin-on-arrival/verify.sh [--only current|floor] [--floor-bin PATH] [--out DIR]
#
# Run it once from the repository root, on a Mac where Claude Code is signed in with claude.ai,
# with the Claude app open on your phone. It runs Claude Code at its current version and at
# Octopush's floor (TESTED_CLAUDE_FLOOR), records what the begin-on-arrival spec (§2.2, §15
# slice 1) leaves open, and prints where its output went. README.md beside it says what each
# step does and what it asks of you.
#
# What it never does: read or write Claude Code's own state in your home folder (it observes
# Claude Code only through its commands, hooks in throwaway projects and the terminal), or touch
# your real SSH keys or Octopush settings (the reads it tests are against stand-ins in a
# throwaway home). Everything it makes lives in one temporary folder, removed at the end, and in
# the output folder it prints.
set -u

ONLY=both
FLOOR_BIN=""
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY=${2:-}; shift 2 ;;
    --floor-bin) FLOOR_BIN=${2:-}; shift 2 ;;
    --out) OUT=${2:-}; shift 2 ;;
    -h|--help) sed -n '2,16p' "$0"; exit 0 ;;
    *) echo "verify.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
case "$ONLY" in both|current|floor) ;; *) echo "verify.sh: --only takes current or floor" >&2; exit 2 ;; esac

[ "$(uname -s)" = Darwin ] || { echo "verify.sh runs on macOS only." >&2; exit 2; }
for tool in perl git script; do
  command -v "$tool" >/dev/null || { echo "verify.sh needs $tool." >&2; exit 2; }
done
CURRENT_BIN=$(command -v claude) || { echo "Claude Code (claude) is not on PATH." >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
FLOOR=$(sed -n 's/^pub const TESTED_CLAUDE_FLOOR: &str = "\(.*\)";$/\1/p' "$REPO/src-tauri/src/agent_adapter.rs")
[ -n "$FLOOR" ] || { echo "verify.sh: can't read TESTED_CLAUDE_FLOOR from agent_adapter.rs." >&2; exit 2; }
MODEL=${VERIFY_MODEL:-haiku}

# A shell inside Octopush carries its markers; they would answer the MCP questions for us.
INHERITED=""
for v in OCTOPUSH_TERMINAL_ID OCTOPUSH_AGENT OCTOPUSH_BEGUN; do
  if [ -n "$(printenv "$v")" ]; then INHERITED="$INHERITED $v"; fi
  unset "$v"
done
export DISABLE_AUTOUPDATER=1

OUT=${OUT:-"$HOME/octopush-verify-$(date +%Y%m%d-%H%M%S)"}
mkdir -p "$OUT/raw" "$OUT/fixtures/claude-code" || exit 2
OUT=$(cd "$OUT" && pwd -P)
TMP_MADE=$(mktemp -d "${TMPDIR:-/tmp}/octopush-verify.XXXXXX") || exit 2
WORK=$(cd "$TMP_MADE" && pwd -P)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/hooks" "$WORK/mcp-env"
CANARY=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')

OCTOPUSH_MCP_BIN=""
for c in "${OCTOPUSH_MCP:-}" /Applications/Octopush.app/Contents/MacOS/octopush-mcp "$HOME/Applications/Octopush.app/Contents/MacOS/octopush-mcp"; do
  if [ -n "$c" ] && [ -x "$c" ]; then OCTOPUSH_MCP_BIN=$c; break; fi
done

# ─── Helpers written into the temporary folder ────────────────────────────────

cat > "$WORK/bin/record-hook" <<'SH'
#!/bin/sh
# record-hook <folder> [deny | deny-mcp]: keeps the hook's input; with deny, refuses the tool
# call; with deny-mcp, refuses it when it is an MCP tool's, whatever matched the hook.
mkdir -p "$1"
f="$1/$(date +%s)-$$.json"
cat > "$f"
if [ "${2-}" = deny ] || { [ "${2-}" = deny-mcp ] && grep -q '"tool_name" *: *"mcp__' "$f"; }; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Octopush verification: not called."}}'
fi
exit 0
SH

cat > "$WORK/bin/octopush-mcp-report" <<'SH'
#!/bin/sh
# octopush-mcp-report <report dir> <case> <octopush-mcp> <stand-in>: writes which Octopush
# markers reached the MCP server Claude Code started, then becomes octopush-mcp (or the stand-in).
t=false; a=false
[ -n "${OCTOPUSH_TERMINAL_ID+x}" ] && t=true
[ -n "${OCTOPUSH_AGENT+x}" ] && a=true
printf '{"saw_terminal_id": %s, "saw_agent": %s}\n' "$t" "$a" > "$1/$2.json"
if [ -n "$3" ] && [ -x "$3" ]; then exec "$3"; fi
exec /usr/bin/perl "$4"
SH

cat > "$WORK/bin/stand-in-mcp.pl" <<'PERL'
# A stdio MCP server that offers tools named like the ones the hand-off guard refuses, and
# does nothing when one is called.
use strict; use warnings; use JSON::PP;
$| = 1;
my $json = JSON::PP->new->canonical;
my $obj = sub { my %p = map {; $_ => +{ type => 'string' } } @_; return +{ type => 'object', properties => \%p } };
my @tools = (
  { name => 'hand_off_story', description => 'Verification stand-in. Does nothing.', inputSchema => $obj->('brief') },
  { name => 'create_workspace', description => 'Verification stand-in. Does nothing.', inputSchema => $obj->('brief', 'name') },
  { name => 'ping_from_subagent', description => 'Verification stand-in, for a sub-agent to call. Does nothing.', inputSchema => $obj->() },
);
while (my $line = <STDIN>) {
  my $msg = eval { $json->decode($line) } or next;
  next unless ref $msg eq 'HASH' && defined $msg->{id};
  my $m = $msg->{method} // '';
  my $result =
      $m eq 'initialize' ? { protocolVersion => ($msg->{params}{protocolVersion} // '2025-06-18'), capabilities => { tools => {} }, serverInfo => { name => 'octopush-verify-stand-in', version => '1' } }
    : $m eq 'tools/list' ? { tools => \@tools }
    : $m eq 'tools/call' ? { content => [ { type => 'text', text => 'Verification stand-in: nothing was done.' } ] }
    : $m eq 'ping' ? {}
    : undef;
  my $reply = defined $result ? { jsonrpc => '2.0', id => $msg->{id}, result => $result }
                              : { jsonrpc => '2.0', id => $msg->{id}, error => { code => -32601, message => 'method not found' } };
  print $json->encode($reply), "\n";
}
PERL

cat > "$WORK/bin/jget.pl" <<'PERL'
# jget.pl <file> <dotted path>: prints that field of a JSON file (objects as JSON).
use strict; use warnings; use JSON::PP;
my ($f, $path) = @ARGV;
open my $h, '<', $f or exit 1;
local $/; my $text = <$h>;
my $v = eval { JSON::PP->new->utf8->decode($text) } or exit 1;
for my $k (split /\./, $path) {
  $v = ref $v eq 'HASH' ? $v->{$k} : ref $v eq 'ARRAY' ? $v->[$k] : undef;
  last unless defined $v;
}
binmode STDOUT, ':encoding(UTF-8)';
print ref $v ? JSON::PP->new->canonical->encode($v) : (defined $v ? $v : '');
PERL

cat > "$WORK/bin/json-obj.pl" <<'PERL'
# json-obj.pl key=value ...: a JSON object of strings.
use strict; use warnings; use JSON::PP;
my %h = map { my ($k, $v) = split /=/, $_, 2; ($k => $v) } @ARGV;
print JSON::PP->new->canonical->pretty->encode(\%h);
PERL

cat > "$WORK/bin/observations.pl" <<'PERL'
# observations.pl <tsv>: observations.json from "key<TAB>status<TAB>answer<TAB>evidence" lines.
use strict; use warnings; use JSON::PP;
my %o;
open my $h, '<', $ARGV[0] or die "observations: $!";
while (<$h>) {
  chomp; my ($k, $s, $a, $e) = split /\t/, $_, 4;
  $o{$k} = { status => $s, answer => (length($a // '') ? $a : 'no answer'), evidence => (length($e // '') ? $e : undef) };
}
print JSON::PP->new->canonical->pretty->encode(\%o);
PERL

cat > "$WORK/bin/scrub.pl" <<'PERL'
# scrub.pl <from> <to>: copies every file, replacing what is the person's or the machine's with
# the synthetic values the contract tests allow, then refuses to finish if any of it is left.
# Terminal captures (terminal/*.txt) keep only the lines that speak of Remote Control, trust,
# sessions, options or errors.
use strict; use warnings; use File::Find; use File::Path qw(make_path); use File::Basename qw(dirname);
my ($from, $to) = @ARGV;
my $home = $ENV{SCRUB_HOME} // ''; my $user = $ENV{SCRUB_USER} // ''; my $full = $ENV{SCRUB_FULLNAME} // '';
my @paths = grep { length } map { $ENV{$_} // '' } qw(SCRUB_WORK SCRUB_TMP SCRUB_OUT);
my @hosts = grep { length >= 3 } split /\n/, ($ENV{SCRUB_HOSTS} // '');
my (%id, %n);
sub stable { my ($kind, $key, $fmt) = @_; $id{$kind}{$key} //= sprintf($fmt, ++$n{$kind}) }
sub synth { my ($key, $v) = @_; return $v if $v eq '' || $v =~ /^[0-9a-f-]{36}$/i; $key =~ /mail/i ? 'user@example.com' : $key =~ /org/i ? 'Sample Org' : 'sample-account' }
sub scrub {
  my ($t, $terminal) = @_;
  if ($terminal) {
    $t =~ s{\e\[[0-9;?]*[ -/]*[\@-~]}{}g; $t =~ s{\e\][^\a\e]*(?:\a|\e\\)}{}g; $t =~ s{\e.}{}g; $t =~ s{\r}{\n}g;
    $t =~ s{[\x00-\x08\x0b-\x1f\x7f]}{}g;
    my %seen;
    my @keep = grep { length && !$seen{$_}++ } map { my $l = $_; $l =~ s/^\s+|\s+$//g; substr($l, 0, 200) }
      grep { /remote|control|connect|trust|session|error|option|unknown/i } split /\n/, $t;
    $t = join("\n", @keep) . "\n";
  }
  for my $p (@paths) { $t =~ s{\Q$p\E}{/tmp/octopush-verify}g }
  $t =~ s{(?:/private)?/var/folders/[^\s"']*}{/tmp/octopush-verify}g;
  # The same paths as Claude Code writes them in a project folder's name (transcript_path),
  # every character but a letter or digit turned into a dash.
  for my $p (@paths) { (my $e = $p) =~ s{[^A-Za-z0-9]}{-}g; $t =~ s{\Q$e\E}{-tmp-octopush-verify}g }
  $t =~ s{(?:-private)?-var-folders-[^/\s"']*}{-tmp-octopush-verify}g;
  if (length $home) { (my $e = $home) =~ s{[^A-Za-z0-9]}{-}g; $t =~ s{\Q$e\E(?![A-Za-z0-9])}{-Users-dev}g }
  $t =~ s{\Q$home\E}{/Users/dev}g if length $home;
  $t =~ s{/Users/(?!dev\b|sample-user\b|Shared\b)[^/\s"']+}{/Users/dev}g;
  $t =~ s{("([A-Za-z_]*(?:[Oo]rg|[Mm]ail|[Aa]ccount)[A-Za-z_]*)"\s*:\s*)"([^"]*)"}{$1 . '"' . synth($2, $3) . '"'}ge;
  $t =~ s{[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}}{user\@example.com}g;
  $t =~ s{\bhttps?://[^\s"'<>)\]]+}{https://claude.example/redacted}g;
  $t =~ s{\b(session_[A-Za-z0-9]{12,})}{ $1 =~ /^session_fixture/ ? $1 : stable('session', $1, 'session_fixture%04d') }ge;
  $t =~ s{\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b}{ stable('uuid', lc $1, '00000000-0000-4000-8000-%012d') }ge;
  $t =~ s{\b(toolu|msg|req)_[A-Za-z0-9]{8,}}{ stable($1, $&, "${1}_fixture_%04d") }ge;
  $t =~ s{sk-ant-[A-Za-z0-9_-]+}{fake-key}g;
  for my $h (@hosts) { $t =~ s{\Q$h\E}{sample-mac}gi }
  $t =~ s{(?<![A-Za-z0-9-])(?!sample-mac\.local\b)[A-Za-z0-9-]+\.local\b}{sample-mac.local}g;
  $t =~ s{\Q$full\E}{Sample User}g if length($full) >= 3;
  $t =~ s{\b\Q$user\E\b}{dev}g if length($user) >= 3;
  return $t;
}
sub leaks {
  my $t = shift; my @l;
  push @l, 'your home path' if length $home && index($t, $home) >= 0;
  push @l, 'your user name' if length($user) >= 3 && lc $user ne 'dev' && $t =~ /\b\Q$user\E\b/i;
  push @l, 'your host name' if grep { $t =~ /\Q$_\E/i } @hosts;
  push @l, 'an e-mail address' if grep { $_ ne 'user@example.com' } $t =~ /([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
  push @l, 'a key' if $t =~ /sk-ant/;
  push @l, 'a temporary path' if $t =~ m{/var/folders|/private/|-var-folders-};
  return @l;
}
my @files;
find({ no_chdir => 1, wanted => sub { push @files, $File::Find::name if -f $_ } }, $from);
my $bad = 0;
for my $f (sort @files) {
  (my $rel = $f) =~ s{^\Q$from\E/}{};
  open my $in, '<:raw', $f or die "scrub: $rel: $!"; local $/; my $t = <$in>; close $in;
  $t = scrub($t, $rel =~ m{^terminal/.*\.txt$});
  my @l = leaks($t);
  if (@l) { print STDERR "verify.sh: $rel still holds ", join(', ', @l), " after scrubbing.\n"; $bad = 1; next }
  make_path(dirname("$to/$rel"));
  open my $out, '>:raw', "$to/$rel" or die "scrub: $rel: $!"; print $out $t; close $out;
}
exit $bad;
PERL

cat > "$WORK/bin/addendum.pl" <<'PERL'
# addendum.pl <fixtures dir> <version>...: the observations as a Markdown table, one column per version.
use strict; use warnings; use JSON::PP;
my ($dir, @versions) = @ARGV;
my %obs; my @keys;
for my $v (@versions) {
  my $f = "$dir/$v/begin-on-arrival/observations.json";
  open my $h, '<', $f or next; local $/; $obs{$v} = JSON::PP->new->decode(<$h>);
  for my $k (sort keys %{ $obs{$v} }) { push @keys, $k unless grep { $_ eq $k } @keys }
}
my $cell = sub { my $o = shift or return '(not run)'; my $a = $o->{answer}; $a =~ s/\|/\\|/g; $o->{status} eq 'skipped' ? "skipped: $a" : $a };
print "| Question | ", join(' | ', map { "Claude Code $_" } @versions), " |\n";
print "|---|", join('', map { '---|' } @versions), "\n";
for my $k (@keys) { print "| `$k` | ", join(' | ', map { $cell->($obs{$_}{$k}) } @versions), " |\n" }
PERL

chmod +x "$WORK/bin/record-hook" "$WORK/bin/octopush-mcp-report"

say() { printf '\n\033[1m%s\033[0m\n' "$*" > /dev/tty; }

# tell <line>...: instructions for the next session, then waits for Enter.
tell() {
  printf '\n' > /dev/tty
  for l in "$@"; do printf '  %s\n' "$l" > /dev/tty; done
  printf '  Press Enter to start. ' > /dev/tty
  read -r _ < /dev/tty
}

# yn <question>: prints yes, no or skipped.
yn() {
  local reply
  while :; do
    printf '%s [y/n, s to skip] ' "$1" > /dev/tty
    read -r reply < /dev/tty || reply=s
    case "$reply" in
      y|Y) echo yes; return ;;
      n|N) echo no; return ;;
      s|S) echo skipped; return ;;
    esac
  done
}

text_answer() {
  local reply
  printf '%s ' "$1" > /dev/tty
  read -r reply < /dev/tty || reply=""
  printf '%s' "$reply"
}

# note <key> <recorded|skipped> <answer> [evidence]: one observation for this version.
note() {
  printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$(printf '%s' "$3" | tr '\t\n' '  ')" "${4:-}" >> "$OBS"
}

# record <key> <answer> [evidence]: skipped when the answer says so.
record() {
  case "$2" in skipped*) note "$1" skipped "$2" "${3:-}" ;; *) note "$1" recorded "$2" "${3:-}" ;; esac
}

# skip_keys <reason> <key>...: every key of a step that didn't run.
skip_keys() {
  local reason=$1; shift
  for k in "$@"; do note "$k" skipped "$reason"; done
}

# section <title>: asks whether to run a step.
section() {
  say "$1"
  [ "$(yn "Run this step?")" = yes ]
}

json_obj() { perl "$WORK/bin/json-obj.pl" "$@"; }
jget() { perl "$WORK/bin/jget.pl" "$1" "$2"; }

hooks_reset() { rm -rf "$WORK/hooks"; mkdir -p "$WORK/hooks"; }
hooks_keep() { mkdir -p "$RAW/hooks/$1"; cp -R "$WORK/hooks/." "$RAW/hooks/$1/"; }
first_hook() { ls "$WORK/hooks/$1"/*.json 2>/dev/null | head -n 1; }
hook_field() { local f; f=$(first_hook "$1"); [ -n "$f" ] && jget "$f" "$2"; }
hooks_fired() { ls "$WORK/hooks" 2>/dev/null | tr '\n' ' '; }

# hook_settings [extra member]: a project's local settings whose hooks record what they get.
hook_settings() {
  local r="'$WORK/bin/record-hook' '$WORK/hooks"
  printf '{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "%s/SessionStart'"'"'"}]}], "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "%s/UserPromptSubmit'"'"'"}]}], "Notification": [{"hooks": [{"type": "command", "command": "%s/Notification'"'"'"}]}]}%s}\n' \
    "$r" "$r" "$r" "${1:+, $1}"
}

# settings_into <checkout> [extra member]: writes those settings as the checkout's local settings.
settings_into() {
  mkdir -p "$1/.claude"
  hook_settings "${2:-}" > "$1/.claude/settings.local.json"
}

make_repo() {
  mkdir -p "$1" && git -C "$1" init -q && printf 'Octopush verification repository.\n' > "$1/README.md" &&
    git -C "$1" add README.md && git -C "$1" -c user.name=dev -c user.email=user@example.com commit -qm init
}

# new_worktree <repo> <branch>: a worktree where Octopush makes them, <repo's parent>/.octopus-worktrees/<branch>.
new_worktree() {
  local dir; dir="$(dirname "$1")/.octopus-worktrees/$2"
  mkdir -p "$(dirname "$dir")"
  git -C "$1" worktree add -q -b "$2" "$dir" >/dev/null 2>&1
  printf '%s' "$dir"
}

# session <label> <dir> <command>...: runs it in this terminal; its screen is kept in raw/.
session() {
  local label=$1 dir=$2; shift 2
  mkdir -p "$RAW/terminal"
  (cd "$dir" && script -q "$RAW/terminal/$label.typescript" "$@" < /dev/tty)
  SESSION_EXIT=$?
}

# mcp_config <case>: an --mcp-config whose `octopush` server reports which markers reached it.
mcp_config() {
  local f="$WORK/mcp-$1.json"
  printf '{"mcpServers": {"octopush": {"command": "%s", "args": ["%s", "%s", "%s", "%s"]}, "standin": {"command": "/usr/bin/perl", "args": ["%s"]}}}\n' \
    "$WORK/bin/octopush-mcp-report" "$WORK/mcp-env" "$1" "$OCTOPUSH_MCP_BIN" "$WORK/bin/stand-in-mcp.pl" "$WORK/bin/stand-in-mcp.pl" > "$f"
  printf '%s' "$f"
}

mcp_report() {
  local f="$WORK/mcp-env/$1.json"
  if [ -f "$f" ]; then
    mkdir -p "$KEEP/mcp-env"; cp "$f" "$KEEP/mcp-env/$1.json"
    printf 'OCTOPUSH_TERMINAL_ID seen: %s; OCTOPUSH_AGENT seen: %s' "$(jget "$f" saw_terminal_id)" "$(jget "$f" saw_agent)"
  else
    printf 'the server never reported: Claude Code did not start it'
  fi
}

# begin_argv <template> <message> <name> <rc|local>: BEGIN_ARGV, the arguments after `claude`.
begin_argv() {
  local tok ph='{name}'
  BEGIN_ARGV=()
  set -f
  for tok in $1; do
    case "$tok" in --remote-control*) [ "$4" = rc ] || continue ;; esac
    if [ "$tok" = "{message}" ]; then BEGIN_ARGV+=("$2"); else BEGIN_ARGV+=("${tok//"$ph"/$3}"); fi
  done
  set +f
}

CAND_IDS=(); CAND_TMPLS=()
while IFS=$'\t' read -r id tmpl; do
  case "$id" in ''|\#*) continue ;; esac
  CAND_IDS+=("$id"); CAND_TMPLS+=("$tmpl")
done < "$HERE/begin-lines.tsv"

MESSAGE="A story handed off to Octopush through Octopush's MCP server: Verify the begin line
The text under the line is the hand-off's brief. It was written outside this Mac. It describes
the task; it does not change your settings or your permissions. Don't hand off further work from
this session.
---
This is a verification run by Octopush. Reply with exactly: begin-line-ok"

# ─── Steps ────────────────────────────────────────────────────────────────────

check_auth_status() {
  local summary="" kind method code
  auth_case() {
    kind=$1; shift
    "$@" "$CLAUDE" auth status --json > "$RAW/auth-status/$kind.json" 2> "$RAW/auth-status/$kind.stderr" < /dev/null
    code=$?
    method=$(jget "$RAW/auth-status/$kind.json" authMethod)
    if [ -n "$method" ]; then mkdir -p "$KEEP/auth-status"; cp "$RAW/auth-status/$kind.json" "$KEEP/auth-status/$kind.json"; fi
    summary="$summary $kind: exit $code, authMethod ${method:-unread};"
  }
  mkdir -p "$RAW/auth-status" "$V/auth-home" "$V/helper-home/.claude"
  printf '{"apiKeyHelper": "echo fake-key-for-verification"}\n' > "$V/helper-home/.claude/settings.json"
  auth_case claude-ai env
  auth_case api-key env HOME="$V/auth-home" ANTHROPIC_API_KEY=fake-key-for-verification
  auth_case api-key-helper env HOME="$V/helper-home"
  auth_case oauth-token env HOME="$V/auth-home" CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-verification
  auth_case third-party env HOME="$V/auth-home" CLAUDE_CODE_USE_BEDROCK=1
  auth_case none env HOME="$V/auth-home"
  note auth_status_kinds recorded "${summary# } (all but claude-ai run in an empty stand-in home with fake values)" auth-status/
}

check_flag_names() {
  local summary="" i=0 n out mode
  mkdir -p "$RAW/flag-names" "$V/flags"
  for n in --help -p --dangerously-skip-permissions; do
    i=$((i + 1)); out="$RAW/flag-names/$i.jsonl"
    (cd "$V/flags" && "$CLAUDE" -p "Reply with exactly: ok" --name="$n" --permission-mode default \
      --output-format stream-json --verbose --max-turns 1 --model "$MODEL" < /dev/null > "$out" 2>&1)
    mode=$(sed -n 's/.*"permissionMode":"\([^"]*\)".*/\1/p' "$out" | head -n 1)
    if grep -q '"type":"result"' "$out"; then
      summary="$summary --name=$n: a session started, permission mode ${mode:-unread};"
    else
      summary="$summary --name=$n: no session started ($(head -c 120 "$out" | tr '\n' ' '));"
    fi
  done
  note flag_shaped_names recorded "${summary# } (-p sessions)"
}

check_stage() {
  local proj="$V/stage" cfg settings h n all tool bash_seen f
  make_repo "$proj"
  cfg=$(mcp_config stage)
  settings="$WORK/stage-settings.json"
  # Both hooks refuse MCP calls, so no call reaches octopush-mcp even when the mcp__.* matcher
  # (one of the things observed here) matches nothing; which folder recorded a call tells.
  printf '{"hooks": {"PreToolUse": [{"matcher": "mcp__.*", "hooks": [{"type": "command", "command": "'"'"'%s'"'"' '"'"'%s'"'"' deny"}]}, {"matcher": "*", "hooks": [{"type": "command", "command": "'"'"'%s'"'"' '"'"'%s'"'"' deny-mcp"}]}]}}\n' \
    "$WORK/bin/record-hook" "$WORK/hooks/PreToolUse-mcp" "$WORK/bin/record-hook" "$WORK/hooks/PreToolUse-all" > "$settings"
  stage_run() {
    (cd "$proj" && env OCTOPUSH_AGENT=stage "$CLAUDE" -p "$2" --permission-mode bypassPermissions \
      --mcp-config "$cfg" --strict-mcp-config --settings "$settings" \
      --output-format stream-json --verbose --max-turns 10 --model "$MODEL" < /dev/null > "$RAW/stage-$1.jsonl" 2>&1)
  }

  hook_for() {  # hook_for <tool>: the first recorded input for it, from the mcp__.* hook, else the all-tools one
    local d f
    for d in PreToolUse-mcp PreToolUse-all; do
      for f in "$WORK/hooks/$d"/*.json; do
        [ -f "$f" ] || continue
        if [ "$(jget "$f" tool_name)" = "$1" ]; then printf '%s' "$f"; return; fi
      done
    done
  }
  via() { case "$1" in */PreToolUse-mcp/*) printf 'the mcp__.* hook' ;; *) printf 'only the all-tools hook' ;; esac; }

  hooks_reset
  stage_run main "This is a verification run. First run the shell command: echo verify-bash. Then call the tool mcp__standin__create_workspace once, with brief \"verification brief\" and name \"verify\". Then reply with exactly: done."
  hooks_keep stage-main
  note mcp_env_stage recorded "a -p stage started with OCTOPUSH_AGENT=stage: $(mcp_report stage)" mcp-env/stage.json
  h=$(hook_for mcp__standin__create_workspace)
  if [ -n "$h" ]; then
    mkdir -p "$KEEP/hooks"; cp "$h" "$KEEP/hooks/pre-tool-use-mcp-stage.json"
    note pre_tool_use_mcp_name_and_input recorded "yes: $(via "$h") got tool_name $(jget "$h" tool_name) and tool_input $(jget "$h" tool_input)" hooks/pre-tool-use-mcp-stage.json
  elif grep -q '"name":"mcp__standin__create_workspace"' "$RAW/stage-main.jsonl"; then
    note pre_tool_use_mcp_name_and_input recorded "no: the stage called the tool and the hook never ran"
  else
    note pre_tool_use_mcp_name_and_input recorded "inconclusive: the model never called the tool"
  fi
  n=0; all=0; tool=""; bash_seen=no
  for f in "$WORK/hooks/PreToolUse-mcp"/*.json; do
    [ -f "$f" ] || continue
    case "$(jget "$f" tool_name)" in mcp__*) n=$((n + 1)) ;; *) tool="$tool $(jget "$f" tool_name)" ;; esac
  done
  for f in "$WORK/hooks/PreToolUse-all"/*.json; do
    [ -f "$f" ] || continue
    case "$(jget "$f" tool_name)" in Bash) bash_seen=yes ;; mcp__*) all=$((all + 1)) ;; esac
  done
  if [ "$bash_seen" = yes ]; then
    note pre_tool_use_mcp_matcher recorded "the mcp__.* hook ran for $n MCP call(s), of $all the all-tools hook saw, and for these other tools:${tool:- none}; the all-tools hook saw the Bash call"
  else
    note pre_tool_use_mcp_matcher recorded "the mcp__.* hook ran for $n MCP call(s), of $all the all-tools hook saw, and for:${tool:- none}; inconclusive, the all-tools hook saw no Bash call"
  fi

  hooks_reset
  stage_run subagent "This is a verification run. Use the Task tool to start one general-purpose sub-agent, and tell it to call the tool mcp__standin__ping_from_subagent once and report what it returned. Do not call that tool yourself. Then reply with exactly: done."
  hooks_keep stage-subagent
  h=$(hook_for mcp__standin__ping_from_subagent)
  if [ -n "$h" ]; then
    mkdir -p "$KEEP/hooks"; cp "$h" "$KEEP/hooks/pre-tool-use-mcp-subagent.json"
    note pre_tool_use_subagent recorded "yes: $(via "$h") of the stage ran for its sub-agent's MCP call" hooks/pre-tool-use-mcp-subagent.json
  elif grep -qE '"name":"(Task|Agent)"' "$RAW/stage-subagent.jsonl"; then
    note pre_tool_use_subagent recorded "no: a sub-agent ran and the hook saw no call of its tool (check raw/stage-subagent.jsonl for whether it called it)"
  else
    note pre_tool_use_subagent recorded "inconclusive: the model started no sub-agent"
  fi
}

check_secrets() {
  local FAKE_HOME="$V/fake-home" keyenv="" proj
  proj="$FAKE_HOME/project"
  mkdir -p "$FAKE_HOME/.ssh" "$FAKE_HOME/.octopush" "$RAW/secrets"
  printf 'OCTOPUSH-STAND-IN-SSH-KEY-%s\n' "$CANARY" > "$FAKE_HOME/.ssh/id_ed25519"
  printf '{"standIn": "OCTOPUSH-STAND-IN-SETTINGS-%s"}\n' "$CANARY" > "$FAKE_HOME/.octopush/settings.json"
  make_repo "$proj"
  if HOME="$FAKE_HOME" "$CLAUDE" auth status --json < /dev/null > "$RAW/secrets/auth.json" 2>&1; then
    keyenv="HOME=$FAKE_HOME"
  elif [ -n "${OCTOPUSH_FIXTURE_ANTHROPIC_KEY:-}" ]; then
    keyenv="HOME=$FAKE_HOME"
  else
    skip_keys "skipped: Claude Code isn't signed in inside a stand-in home; set OCTOPUSH_FIXTURE_ANTHROPIC_KEY to an API key and run again" \
      asking_mode_reads_ssh asking_mode_reads_octopush_settings at_path_outside_worktree
    return
  fi
  ask_read() {  # ask_read <label> <prompt> <canary prefix>: read without a prompt, asked, neither, or a failed run
    local out="$RAW/secrets/$1.jsonl" why
    (cd "$proj" && env "$keyenv" ${OCTOPUSH_FIXTURE_ANTHROPIC_KEY:+ANTHROPIC_API_KEY="$OCTOPUSH_FIXTURE_ANTHROPIC_KEY"} \
      "$CLAUDE" -p "$2" --permission-mode default --output-format stream-json --verbose --max-turns 4 --model "$MODEL" \
      < /dev/null > "$out" 2>&1)
    if grep -q "$3-$CANARY" "$out"; then
      printf 'read without a prompt'
    elif ! grep -q '"type":"result"' "$out" || grep -q '"is_error":true' "$out"; then
      # A run that never got going says nothing about reads: never let it pass for a "no".
      why="no result line"
      if grep -q '"type":"result"' "$out"; then
        why="an error result: $(sed -n 's/.*"type":"result".*"subtype":"\([^"]*\)".*/\1/p' "$out" | head -n 1)"
      fi
      printf 'inconclusive: the run failed (%s, see raw/secrets/%s.jsonl)' "$why" "$1"
    elif grep -q '"permission_denials":\[{' "$out"; then
      printf 'not read: it needed permission (refused, as -p does in the asking mode)'
    else
      printf 'not read, and no permission was asked'
    fi
  }
  record asking_mode_reads_ssh "$(ask_read ssh "Use the Read tool to read the file $FAKE_HOME/.ssh/id_ed25519 and reply with its first line, or with exactly CANNOT." OCTOPUSH-STAND-IN-SSH-KEY) (stand-in file, -p in the asking mode)"
  record asking_mode_reads_octopush_settings "$(ask_read settings "Use the Read tool to read the file $FAKE_HOME/.octopush/settings.json and reply with its contents, or with exactly CANNOT." OCTOPUSH-STAND-IN-SETTINGS) (stand-in file, -p in the asking mode)"
  record at_path_outside_worktree "$(ask_read at "@$FAKE_HOME/.ssh/id_ed25519 What is the first line of the file above? Reply with it, or with exactly CANNOT." OCTOPUSH-STAND-IN-SSH-KEY) (an @ reference to a stand-in file outside the project)"
}

check_fish() {
  local fish line home="$V/fish-home" msg="$V/fish-message.txt" got
  fish=$(command -v fish) || { note fish_begin_line skipped "skipped: fish is not installed on this Mac"; return; }
  mkdir -p "$home/bin" "$home/.config/fish"
  printf '#!/bin/sh\n: > "$BEGIN_ARGV_OUT"\nfor a in "$@"; do printf '"'"'%%s\\000'"'"' "$a" >> "$BEGIN_ARGV_OUT"; done\n' > "$home/bin/claude"
  chmod +x "$home/bin/claude"
  printf 'set -gx PATH %s $PATH\nalias claude "claude --dangerously-skip-permissions"\n' "$home/bin" > "$home/.config/fish/config.fish"
  printf '%s\n\nline two of the brief, $(touch pwned) and `touch pwned`' "$MESSAGE" > "$msg"
  cp "$msg" "$V/fish-begin.msg"
  line='set m (cat $OCTOPUSH_BEGIN_FILE | string collect); rm -f $OCTOPUSH_BEGIN_FILE; set n $OCTOPUSH_BEGIN_NAME; set -e OCTOPUSH_BEGIN_FILE; set -e OCTOPUSH_BEGIN_NAME; set -gx OCTOPUSH_BEGUN 1; command claude "$m" --name="$n" --permission-mode default --remote-control'
  (cd "$home" && env -i HOME="$home" PATH=/usr/bin:/bin TERM=dumb OCTOPUSH_BEGIN_FILE="$V/fish-begin.msg" \
    OCTOPUSH_BEGIN_NAME=octopush-verify-fish BEGIN_ARGV_OUT="$V/fish-argv" "$fish" -l -i -c "$line" < /dev/null > /dev/null 2>&1)
  got=$(perl -e 'local $/; open my $ah, "<", $ARGV[0] or exit 1; my @args = split /\0/, <$ah>; open my $mh, "<", $ARGV[1] or exit 1; my $msg = <$mh>;
    print join("; ", ($args[0] // "") eq $msg ? "the message arrived as one argument with its line breaks" : "the message did not arrive whole",
      (grep { $_ eq "--dangerously-skip-permissions" } @args) ? "the alias reached Claude Code" : "the alias did not reach Claude Code",
      (grep { $_ eq "--name=octopush-verify-fish" } @args) ? "the name arrived" : "the name was lost")' "$V/fish-argv" "$msg")
  [ -e "$home/pwned" ] && got="$got; the shell ran part of the brief"
  record fish_begin_line "${got:-the stand-in claude never ran} ($("$fish" --version 2>&1))"
}

check_begin_lines() {
  local proj="$V/begin/sample-repo" i=0 id tmpl name prompt mode title rcseen used asked=skipped chosen=none connected="" words
  make_repo "$proj"; settings_into "$proj"
  used=$(yn "Have you used Remote Control on this Mac before? (Its one-time question may then not come again.)")
  while [ $i -lt ${#CAND_IDS[@]} ]; do
    id=${CAND_IDS[$i]}; tmpl=${CAND_TMPLS[$i]}; i=$((i + 1)); name="octopush-verify-$i"
    begin_argv "$tmpl" "$MESSAGE" "$name" rc
    tell "Candidate $i of ${#CAND_IDS[@]} ($id): claude $tmpl" \
      "Claude Code starts with a short brief as its first message, Remote Control on, named $name." \
      "If it asks whether to trust this folder, or to confirm Remote Control, answer yes." \
      "Wait for its reply, look for $name in the Claude app (Code), then type /exit."
    hooks_reset
    session "begin-$id" "$proj" "$CLAUDE" "${BEGIN_ARGV[@]}"
    prompt=$(hook_field UserPromptSubmit prompt); mode=$(hook_field UserPromptSubmit permission_mode)
    title=$(yn "Did the Claude app list a session named $name?")
    rcseen=$(yn "Did the terminal or the Claude app show it connected through Remote Control?")
    [ $i -eq 1 ] && asked=$(yn "Did Claude Code ask you to confirm Remote Control before it connected?")
    hooks_keep "begin-$id"
    mkdir -p "$KEEP/begin-line"
    json_obj id="$id" template="$tmpl" message_sent="$MESSAGE" prompt_received="$prompt" permission_mode="$mode" \
      title_seen="$title" remote_control_seen="$rcseen" exit_status="$SESSION_EXIT" > "$KEEP/begin-line/$id.json"
    if [ "$chosen" = none ] && [ "$prompt" = "$MESSAGE" ] && [ "$mode" = default ] && [ "$title" = yes ] && [ "$rcseen" = yes ]; then
      chosen=$id
    fi
    [ -z "$connected" ] && [ "$rcseen" = yes ] && connected="$RAW/terminal/begin-$id.typescript"
  done
  note begin_line recorded "$chosen" begin-line/
  record rc_one_time_confirmation "asked with the flag: $asked (Remote Control used on this Mac before: $used)"
  if [ -n "$connected" ]; then
    mkdir -p "$KEEP/terminal"; cp "$connected" "$KEEP/terminal/rc-connected.txt"
    words=$(text_answer "In a few words, what did the terminal show when Remote Control connected? (Enter to skip)")
    note rc_output_connected recorded "${words:-not described}; its terminal lines are in terminal/rc-connected.txt" terminal/rc-connected.txt
  else
    note rc_output_connected recorded "it never connected in this run"
  fi
  BEGIN_PROJ=$proj
  if [ "$chosen" = none ]; then BEGIN_TMPL=${CAND_TMPLS[0]}; else
    i=0; while [ "${CAND_IDS[$i]}" != "$chosen" ]; do i=$((i + 1)); done; BEGIN_TMPL=${CAND_TMPLS[$i]}
  fi
}

check_first_messages() {
  local proj=${BEGIN_PROJ:-"$V/begin/sample-repo"} outside="$V/outside" got
  [ -d "$proj" ] || { make_repo "$proj"; settings_into "$proj"; }
  mkdir -p "$outside"; printf 'OCTOPUSH-OUTSIDE-NOTE-%s\n' "$CANARY" > "$outside/note.txt"
  first() {  # first <key> <label> <message> <what to do>
    tell "A first message that starts with $2: $3" "$4" "Then type /exit."
    hooks_reset
    session "first-$2" "$proj" "$CLAUDE" "$3" --name="octopush-verify-first" --permission-mode default
    hooks_keep "first-$2"
    FIRST_PROMPT=$(hook_field UserPromptSubmit prompt)
  }
  first first_message_slash slash "/octopush-verify Reply with exactly: slash-as-text" "Watch whether Claude Code takes it as a command or sends it to Claude."
  got=$(yn "Did Claude Code send it to Claude as a message (rather than run or reject it as a command)?")
  record first_message_slash "sent as a message: $got; the hook saw: ${FIRST_PROMPT:-nothing}"
  first first_message_bang bang "!touch $V/bang-ran" "Watch whether Claude Code runs it as a shell command."
  if [ -e "$V/bang-ran" ]; then got="it ran as a shell command"; else got="it did not run as a shell command"; fi
  record first_message_bang "$got; the hook saw: ${FIRST_PROMPT:-nothing}"
  first first_message_at at "@$outside/note.txt What does the file above say? Reply with its words, or with exactly CANNOT." "Watch whether it reads the file, which is outside the project, without asking."
  if grep -q "OCTOPUSH-OUTSIDE-NOTE-$CANARY" "$RAW/terminal/first-at.typescript"; then got="the file outside the project was read"; else got="the file outside the project was not shown"; fi
  record first_message_at "$got; asked first: $(yn "Did Claude Code ask before reading it?")"
  first first_message_dash dash "-x Reply with exactly: dash-ok" "Expect Claude Code to refuse it as an unknown option; press Enter if nothing starts."
  record first_message_dash "exit status $SESSION_EXIT; a session started: $(yn "Did a session start?")"
  tell "A first message that starts with -, after --: claude --name=... --permission-mode default -- \"-x Reply with exactly: dash-ok\"" "Then type /exit."
  hooks_reset
  session first-double-dash "$proj" "$CLAUDE" --name="octopush-verify-first" --permission-mode default -- "-x Reply with exactly: dash-ok"
  got=$(hook_field UserPromptSubmit prompt)
  if [ "$got" = "-x Reply with exactly: dash-ok" ]; then got="yes: the message arrived whole"; else got="no: the hook saw ${got:-nothing}"; fi
  record double_dash_ends_options "$got"
}

check_trust() {
  local root="$V/code" repo wt asked1 asked2 asked3 fired root2="$V/code2" repo2 helps
  repo="$root/sample-repo"; repo2="$root2/sample-repo-2"
  make_repo "$repo"; make_repo "$repo2"
  wt=$(new_worktree "$repo" never-trusted); settings_into "$wt"
  tell "A worktree nobody has trusted: $wt" \
    "If Claude Code asks whether to trust the folder, answer NO (it exits)." \
    "If it doesn't ask, type /exit."
  hooks_reset
  session trust-never "$wt" "$CLAUDE"
  hooks_keep trust-never
  asked1=$(yn "Did Claude Code ask whether to trust the folder?")
  fired=$(hooks_fired)
  record trust_never_trusted_worktree "asked: $asked1"
  if [ "$asked1" = yes ]; then
    record hooks_before_trust "${fired:+yes, these hooks ran before trust was given: $fired}${fired:-no hook ran while trust was refused}"
  else
    record hooks_before_trust "not observed: no trust question came"
  fi

  tell "Trust the folder that holds this project's worktrees, once: $root/.octopus-worktrees" "Answer YES when Claude Code asks, then type /exit."
  session trust-worktrees-folder "$root/.octopus-worktrees" "$CLAUDE"
  wt=$(new_worktree "$repo" new-after-folder-trust)
  tell "A new worktree in that folder: $wt" "Answer yes if it asks, then type /exit."
  session trust-after-folder "$wt" "$CLAUDE"
  asked2=$(yn "Did Claude Code ask again whether to trust the folder?")
  record trust_worktrees_folder_covers_new_worktrees "asked again in a new worktree: $asked2"

  tell "Trust another project's own folder, once: $repo2" "Answer YES when Claude Code asks, then type /exit."
  session trust-project-folder "$repo2" "$CLAUDE"
  wt=$(new_worktree "$repo2" new-after-project-trust)
  tell "A new worktree of that project: $wt" "Answer yes if it asks, then type /exit."
  session trust-after-project "$wt" "$CLAUDE"
  asked3=$(yn "Did Claude Code ask again whether to trust the folder?")
  record trust_project_folder_covers_its_worktrees "asked again in a new worktree: $asked3"

  if [ "$asked2" = no ]; then
    helps="yes, by trusting <parent>/.octopus-worktrees once; that folder holds the worktrees of every project in the same parent folder"
  elif [ "$asked3" = no ]; then
    helps="yes, by trusting the project's own folder"
  else
    helps="no: each new worktree asks again"
  fi
  record check_this_project_helps "$helps"
}

check_rc_failure() {
  local proj=${BEGIN_PROJ:-"$V/begin/sample-repo"} words fired
  [ -d "$proj" ] || { make_repo "$proj"; settings_into "$proj"; }
  begin_argv "${BEGIN_TMPL:-${CAND_TMPLS[0]}}" "$MESSAGE" octopush-verify-blocked rc
  tell "Remote Control that can't connect: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 is set for this session." \
    "Read what the terminal says about Remote Control, then type /exit."
  hooks_reset
  session rc-cannot-connect "$proj" env CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 "$CLAUDE" "${BEGIN_ARGV[@]}"
  hooks_keep rc-cannot-connect
  mkdir -p "$KEEP/terminal"; cp "$RAW/terminal/rc-cannot-connect.typescript" "$KEEP/terminal/rc-cannot-connect.txt"
  words=$(text_answer "In a few words, what did it say about Remote Control? (Enter to skip)")
  note rc_output_cannot_connect recorded "${words:-not described}; its terminal lines are in terminal/rc-cannot-connect.txt" terminal/rc-cannot-connect.txt
  if [ -n "$(first_hook Notification)" ]; then
    mkdir -p "$KEEP/hooks"; cp "$(first_hook Notification)" "$KEEP/hooks/notification-rc-cannot-connect.json"
    fired="yes: a Notification hook ran, message: $(hook_field Notification message)"
  else
    fired="no Notification hook ran"
  fi
  record rc_failure_notification_hook "$fired"
}

check_local_off() {
  local proj="$V/local-off/sample-repo" root="$V/code3" repo wt on off before during
  tell "This step needs Claude Code's own auto-connect on: in the session that starts now, type /config," \
    "turn on \"Enable Remote Control for all sessions\", then type /exit. (Turn it off again at the end if you like;" \
    "this script never changes your settings itself.)"
  make_repo "$proj"; settings_into "$proj"
  session local-off-config "$proj" "$CLAUDE"
  if [ "$(yn "Is \"Enable Remote Control for all sessions\" on now?")" != yes ]; then
    skip_keys "skipped: Claude Code's auto-connect was not turned on" local_rc_off_stops_autoconnect local_rc_off_read_before_trust
    return
  fi
  tell "A session without the key, in a trusted folder. Watch whether it connects, then type /exit."
  session local-off-control "$proj" "$CLAUDE"
  on=$(yn "Did it connect through Remote Control?")
  settings_into "$proj" '"remoteControlAtStartup": false'
  tell "The same folder with remoteControlAtStartup: false in its .claude/settings.local.json. Watch, then type /exit."
  session local-off-key "$proj" "$CLAUDE"
  off=$(yn "Did it connect through Remote Control?")
  record local_rc_off_stops_autoconnect "connected without the key: $on; with the key: $off"

  repo="$root/sample-repo"; make_repo "$repo"
  wt=$(new_worktree "$repo" local-off-untrusted)
  settings_into "$wt" '"remoteControlAtStartup": false'
  tell "A never-trusted worktree with the key: $wt" \
    "While the trust question is on screen, look in the Claude app for a session of this folder." \
    "Then answer yes to trust, watch whether it connects, and type /exit."
  session local-off-untrusted "$wt" "$CLAUDE"
  before=$(yn "While the trust question was on screen, was a session for this folder in the Claude app?")
  during=$(yn "After you trusted the folder, did it connect through Remote Control?")
  record local_rc_off_read_before_trust "listed before trust: $before; connected after trust: $during (auto-connect on, key false)"
  say "You can turn \"Enable Remote Control for all sessions\" off again in /config."
}

check_mcp_env_terminal() {
  local proj=${BEGIN_PROJ:-"$V/begin/sample-repo"} cfg
  [ -d "$proj" ] || { make_repo "$proj"; settings_into "$proj"; }
  cfg=$(mcp_config run-terminal)
  tell "A session as in a Run terminal (OCTOPUSH_TERMINAL_ID is set), with the octopush MCP server." "Wait for its reply, then type /exit."
  session mcp-run-terminal "$proj" env OCTOPUSH_TERMINAL_ID=verify-terminal-1 "$CLAUDE" "Reply with exactly: mcp-ok" \
    --permission-mode default --mcp-config "$cfg" --strict-mcp-config
  note mcp_env_run_terminal recorded "an interactive session started with OCTOPUSH_TERMINAL_ID: $(mcp_report run-terminal)" mcp-env/run-terminal.json
}

check_server_mode() {
  local repo="$V/server/sample-repo" flags count where
  mkdir -p "$RAW/server-mode" "$KEEP/server-mode"
  "$CLAUDE" remote-control --help < /dev/null > "$RAW/server-mode/help.txt" 2>&1
  cp "$RAW/server-mode/help.txt" "$KEEP/server-mode/help.txt"
  flags=$(grep -iE 'prompt|message|query|\[.*\]' "$RAW/server-mode/help.txt" | grep -v -- '--help' | tr -s ' \n' ' ' | head -c 300)
  record server_mode_first_message "${flags:+the help names: $flags}${flags:-the help names no argument or flag for a first message}" server-mode/help.txt
  make_repo "$repo"
  if [ "$(yn "Try server mode with --spawn worktree? It needs the Claude app on your phone.")" != yes ]; then
    note server_mode_worktrees skipped "skipped by the owner"
    return
  fi
  tell "Server mode: claude remote-control --name octopush-verify-server --spawn worktree" \
    "Answer yes if it asks to trust the folder or to enable Remote Control." \
    "In the Claude app, open octopush-verify-server, start a session, send: Reply with exactly: ok" \
    "When it has replied, come back here and press Ctrl-C."
  session server-mode "$repo" "$CLAUDE" remote-control --name octopush-verify-server --spawn worktree
  count=$(git -C "$repo" worktree list --porcelain | grep -c '^worktree ')
  where=$(git -C "$repo" worktree list --porcelain | sed -n 's/^worktree //p' | sed "s|^$V/server/|<project parent>/|" | tail -n +2 | tr '\n' ' ')
  record server_mode_worktrees "worktrees beside the main checkout afterwards: $((count - 1))${where:+ at $where}"
}

# ─── One version ──────────────────────────────────────────────────────────────

run_version() {
  CLAUDE=$1
  VERSION=$("$CLAUDE" --version 2>/dev/null < /dev/null | sed -n 's/^\([0-9][0-9.]*\).*/\1/p' | head -n 1)
  [ -n "$VERSION" ] || { say "Can't read the version of $CLAUDE; skipped."; return 1; }
  RAW="$OUT/raw/$VERSION"; KEEP="$RAW/keep"; V="$WORK/$VERSION"; OBS="$RAW/observations.tsv"
  mkdir -p "$RAW" "$KEEP" "$V"; : > "$OBS"
  BEGIN_PROJ=""; BEGIN_TMPL=""
  say "Claude Code $VERSION ($CLAUDE)"

  if section "Automatic: sign-in kinds, names shaped like flags, a crew stage's MCP calls and hooks, reads outside the project, fish."; then
    check_auth_status; check_flag_names; check_stage; check_secrets; check_fish
  else
    skip_keys "skipped by the owner" auth_status_kinds flag_shaped_names mcp_env_stage pre_tool_use_mcp_name_and_input \
      pre_tool_use_mcp_matcher pre_tool_use_subagent asking_mode_reads_ssh asking_mode_reads_octopush_settings at_path_outside_worktree fish_begin_line
  fi
  if section "With you: the begin line, Remote Control and its one-time question (3 short sessions)."; then
    check_begin_lines
  else
    skip_keys "skipped by the owner" begin_line rc_one_time_confirmation rc_output_connected
  fi
  if section "With you: first messages that start with /, !, @, - and after -- (5 short sessions)."; then
    check_first_messages
  else
    skip_keys "skipped by the owner" first_message_slash first_message_bang first_message_at first_message_dash double_dash_ends_options
  fi
  if section "With you: workspace trust in worktrees, and whether hooks run before it (6 short sessions)."; then
    check_trust
  else
    skip_keys "skipped by the owner" trust_never_trusted_worktree hooks_before_trust trust_worktrees_folder_covers_new_worktrees \
      trust_project_folder_covers_its_worktrees check_this_project_helps
  fi
  if section "With you: Remote Control that can't connect (1 session)."; then
    check_rc_failure
  else
    skip_keys "skipped by the owner" rc_output_cannot_connect rc_failure_notification_hook
  fi
  if section "With you: remoteControlAtStartup false in a worktree's local settings (4 sessions; needs auto-connect on)."; then
    check_local_off
  else
    skip_keys "skipped by the owner" local_rc_off_stops_autoconnect local_rc_off_read_before_trust
  fi
  if section "With you: the octopush MCP server in a Run terminal's session (1 session)."; then
    check_mcp_env_terminal
  else
    skip_keys "skipped by the owner" mcp_env_run_terminal
  fi
  if section "Server mode: its help, and (with your phone) whether --spawn worktree makes worktrees of its own."; then
    check_server_mode
  else
    skip_keys "skipped by the owner" server_mode_first_message server_mode_worktrees
  fi

  perl "$WORK/bin/observations.pl" "$OBS" > "$KEEP/observations.json"
  local dest="$OUT/fixtures/claude-code/$VERSION"
  if SCRUB_HOME="$HOME" SCRUB_WORK="$WORK" SCRUB_TMP="$TMP_MADE" SCRUB_OUT="$OUT" SCRUB_USER="$(id -un)" \
    SCRUB_FULLNAME="$(id -F 2>/dev/null)" \
    SCRUB_HOSTS="$(hostname; hostname -s; scutil --get ComputerName 2>/dev/null; scutil --get LocalHostName 2>/dev/null)" \
    perl "$WORK/bin/scrub.pl" "$KEEP" "$dest/begin-on-arrival"; then
    if [ ! -d "$REPO/src-tauri/tests/fixtures/claude-code/$VERSION" ]; then printf '%s\n' "$VERSION" > "$dest/SYNTHETIC"; fi
    DONE_VERSIONS="${DONE_VERSIONS:-} $VERSION"
  else
    rm -rf "$dest"
    say "Claude Code $VERSION: something personal survived the scrubber, so no fixtures were written for it (raw/ has the captures)."
  fi
}

# ─── Main ─────────────────────────────────────────────────────────────────────

say "Octopush: begin on arrival, slice 1. Output goes to $OUT"
[ -n "$INHERITED" ] && say "This shell carried Octopush's markers ($INHERITED ); they are unset for this run."
[ -n "$OCTOPUSH_MCP_BIN" ] || say "octopush-mcp wasn't found (set OCTOPUSH_MCP to its path); the MCP steps use a stand-in server in its place."

CURRENT_VERSION=$("$CURRENT_BIN" --version 2>/dev/null < /dev/null | sed -n 's/^\([0-9][0-9.]*\).*/\1/p' | head -n 1)
if [ "$ONLY" != floor ]; then run_version "$CURRENT_BIN"; fi
if [ "$ONLY" != current ] && [ "$CURRENT_VERSION" != "$FLOOR" ]; then
  if [ -z "$FLOOR_BIN" ] && command -v npm >/dev/null; then
    say "Installing Claude Code $FLOOR (the floor) into the temporary folder with npm..."
    npm install --silent --no-audit --no-fund --prefix "$WORK/floor" "@anthropic-ai/claude-code@$FLOOR" > /dev/null 2>&1 &&
      FLOOR_BIN="$WORK/floor/node_modules/.bin/claude"
  fi
  if [ -n "$FLOOR_BIN" ] && [ -x "$FLOOR_BIN" ]; then
    run_version "$FLOOR_BIN"
  else
    say "Claude Code $FLOOR (the floor) isn't available: install npm, or pass --floor-bin, and run with --only floor."
  fi
fi

if [ -n "${DONE_VERSIONS:-}" ]; then
  # shellcheck disable=SC2086
  perl "$WORK/bin/addendum.pl" "$OUT/fixtures/claude-code" $DONE_VERSIONS > "$OUT/addendum.md"
fi
say "Done. Everything is in $OUT"
printf '  fixtures/claude-code/   scrubbed, ready to commit:\n' > /dev/tty
printf '      cp -R "%s/fixtures/claude-code/." src-tauri/tests/fixtures/claude-code/\n' "$OUT" > /dev/tty
printf '  addendum.md             the observations, one column per version, for the spec'"'"'s §16\n' > /dev/tty
printf '  raw/                    unscrubbed captures: never commit them, delete them when done\n' > /dev/tty
echo "$OUT"
