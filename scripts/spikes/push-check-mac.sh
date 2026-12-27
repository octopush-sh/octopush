#!/bin/bash
# What the pre-push secret check needs to know from a real Mac: slice 0 of
# docs/superpowers/specs/2026-12-23-pre-push-secret-check.md (#1932).
#
#   scripts/spikes/push-check-mac.sh [--claude] [--no-download]
#
# Prints a Markdown table, one line per question. It holds no path, user name
# or host name, so it can be pasted into an issue.
#
# Everything happens in one new folder, removed at the end: a home, a git
# configuration with no credential helper, repositories, and bare ones they
# push to. The environment is rebuilt from a short list, so no token of yours
# reaches what runs here. Nothing is installed on the machine: Husky, lefthook
# and pre-commit are downloaded into that folder. With --no-download, or when
# they can't be, their lines say so.
#
# --claude also asks Claude Code which git its own shell finds. It runs the
# `claude` on PATH with that home, against a stand-in for the API that this
# script starts on the loopback: no account, no cost. When it looks for a
# sign-in in the keychain (`security`), a stand-in answers that there is none.
#
# On Linux the lines that need macOS are skipped.
#
# It runs in two stages. The first makes the folder, starts the second in it
# and in a process group of its own, and removes both when that ends or is
# interrupted. The second works, and only inside that folder.
set -u

HUSKY=9.1.7 LEFTHOOK=2.3.3 PRE_COMMIT=4.7.0

claude= download=1
for arg in "$@"; do
  case $arg in
    --claude) claude=1 ;;
    --no-download) download= ;;
    *) sed -n '2,/^set -u/s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
  esac
done

# Whether `$1` is a folder this script made, by its shape: the only thing it
# ever removes, and the only place it works in. The name is short because macOS
# allows 104 bytes for a socket's path.
ours() { [[ $1 =~ ^(/private)?/tmp/spike\.[A-Za-z0-9]{6}$ ]] && [ -d "$1" ]; }

if [ -z "${SPIKE_TMP:-}" ]; then
  T= work=
  finish() {
    trap '' INT TERM HUP
    # The whole group: the servers, and what a tool left running.
    [ -n "$work" ] && { kill -KILL -- "-$work"; wait "$work"; } 2>/dev/null
    ours "$T" || return
    cd / && chmod -R u+w "$T" 2>/dev/null
    rm -rf "$T"
  }
  trap 'finish; exit 130' INT TERM HUP
  T=$(mktemp -d /tmp/spike.XXXXXX) && T=$(cd "${T:-/nowhere}" 2>/dev/null && pwd -P)
  ours "$T" || { echo "No folder could be made under /tmp. Nothing was run." >&2; exit 1; }
  # Nothing of the caller's but where programs are, how this machine reaches
  # the network, and the names to keep out of the table.
  keep=("SPIKE_TMP=$T" "PATH=$PATH" "SPIKE_WHO=$(id -un)" "SPIKE_HOST=$(hostname -s 2>/dev/null)" LANG=C
    "SPIKE_HOME=$HOME" "SPIKE_FROM=$(pwd -P)" "SPIKE_SELF=$(cd "$(dirname "$0")" && pwd -P)")
  for name in DEVELOPER_DIR HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy NODE_EXTRA_CA_CERTS SSL_CERT_FILE PIP_CERT; do
    [ -n "${!name:-}" ] && keep+=("$name=${!name}")
  done
  set -m
  env -i "${keep[@]}" /bin/bash "$0" "$@" < /dev/null &
  work=$!
  set +m
  wait "$work"; code=$?
  finish
  exit "$code"
fi

T=$SPIKE_TMP
ours "$T" && cd "$T" || exit 1
mkdir -p "$T/home" "$T/tmp" "$T/bin" "$T/hooks" "$T/notes" "$T/other" "$T/repos" || exit 1
# A git outside the repositories made here finds none, whatever is above.
export GIT_CEILING_DIRECTORIES="$T:$T/repos"
export HOME="$T/home" TMPDIR="$T/tmp" GIT_CONFIG_GLOBAL="$T/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export npm_config_cache="$T/npm" npm_config_update_notifier=false PRE_COMMIT_HOME="$T/pre-commit" PIP_DISABLE_PIP_VERSION_CHECK=1
cat > "$GIT_CONFIG_GLOBAL" <<'EOF'
[user]
	name = sample
	email = sample@example.invalid
[init]
	defaultBranch = main
[credential]
	helper =
[commit]
	gpgSign = false
EOF
mac=; [ "$(uname)" = Darwin ] && mac=1

say() { echo "$*" >&2; }

# ─── The table ─────────────────────────────────────────────────────────

table="$T/table"
# A line of a program's output, with nothing of this machine in it.
clean() {
  printf '%s' "$1" | head -n 1 | tr -d '\r|`' | perl -pe '
    BEGIN { @paths = sort { length $b <=> length $a } grep { length > 1 } @ENV{qw(SPIKE_TMP SPIKE_HOME SPIKE_FROM SPIKE_SELF)}; @names = grep { length } @ENV{qw(SPIKE_WHO SPIKE_HOST)} }
    for my $path (@paths) { s/\Q$path\E/.../g }
    for my $name (@names) { s/(?<![A-Za-z0-9])\Q$name\E(?![A-Za-z0-9])/.../g }' | cut -c 1-160
}
# row <question> <answer> <version> <what the design says if it isn't as hoped>
row() {
  local version=${3:--}; case $2 in skipped*) version=- ;; esac
  printf '| %s | %s | %s | %s |\n' "$1" "$(clean "$2")" "$(clean "$version")" "$4" >> "$table"
  say "  $(clean "$2")"
}

# limited <seconds> <command…>: macOS has no `timeout`. 124 when time is up.
limited() {
  perl -e '
    my $seconds = shift; my $child = fork // exit 127;
    if (!$child) { exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill "KILL", $child; waitpid $child, 0; exit 124 };
    alarm $seconds; waitpid $child, 0; exit($? & 127 ? 128 + ($? & 127) : $? >> 8)' "$@"
}

# ─── The prototype: the wrapper and the check's hooks ──────────────────

cat > "$T/bin/git" <<'EOF'
#!/bin/sh
# A push gets one setting more, the check's hooks folder. The rest is git's.
sub= skip=
for word in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case $word in
    -C | -c | --git-dir | --work-tree | --namespace | --config-env) skip=1 ;;
    -*) ;;
    *) sub=$word; break ;;
  esac
done
if [ "$sub" = push ] && [ "${SPIKE_ATTACH:-entry}" = option ]; then
  exec "$SPIKE_GIT" -c "core.hooksPath=$SPIKE_HOOKS" "$@"
elif [ "$sub" = push ]; then
  n=${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$n=core.hooksPath" "GIT_CONFIG_VALUE_$n=$SPIKE_HOOKS" "GIT_CONFIG_COUNT=$((n + 1))"
fi
exec "$SPIKE_GIT" "$@"
EOF
cat > "$T/hooks/pre-push" <<'EOF'
#!/bin/sh
# The check, then the person's own hook, with the same words and lines.
name=$(basename "$0")
lines=$(mktemp "$SPIKE_NOTES/lines.XXXXXX") || exit 1
cat > "$lines"
if [ "$name" = pre-push ]; then
  sent=$(find "$SPIKE_REMOTE/lfs/objects" -type f 2>/dev/null | grep -c .)
  if [ "$sent" = 0 ]; then echo check; else echo "check after an upload"; fi >> "$SPIKE_NOTES/order"
  if [ "${SPIKE_CHECK:-}" = refuse ]; then echo "Refused by the check." >&2; exit 1; fi
fi
if [ "${SPIKE_ATTACH:-entry}" = option ]; then
  unset GIT_CONFIG_PARAMETERS
else
  n=$((GIT_CONFIG_COUNT - 1))
  unset "GIT_CONFIG_KEY_$n" "GIT_CONFIG_VALUE_$n" GIT_CONFIG_COUNT
  [ "$n" = 0 ] || export "GIT_CONFIG_COUNT=$n"
fi
theirs=$("$SPIKE_GIT" rev-parse --git-path hooks)/$name || exit 1
[ -x "$theirs" ] || exit 0
exec "$theirs" "$@" < "$lines"
EOF
cp "$T/hooks/pre-push" "$T/hooks/reference-transaction"
# What each tool is told to run: it leaves its name, and refuses when asked.
cat > "$T/theirs" <<'EOF'
#!/bin/sh
echo "$1" >> "$SPIKE_NOTES/order"
[ "${SPIKE_THEIRS:-}" != refuse ]
EOF
chmod 755 "$T/bin/git" "$T/hooks/pre-push" "$T/hooks/reference-transaction" "$T/theirs"
export SPIKE_HOOKS="$T/hooks" SPIKE_NOTES="$T/notes" SPIKE_ATTACH=entry
plain=$PATH

# A repository with one commit, whose origin is a bare one here. It is where
# the shell stands afterwards, or this fails.
repository() {
  local repo="$T/repos/$1"
  export SPIKE_REMOTE="$repo.git"
  mkdir "$repo" && cd "$repo" && "$SPIKE_GIT" init -q --bare "$SPIKE_REMOTE" && "$SPIKE_GIT" init -q . &&
    [ "$("$SPIKE_GIT" rev-parse --show-toplevel)" = "$repo" ] && "$SPIKE_GIT" remote add origin "file://$SPIKE_REMOTE" && change
}
change() { date +%s%N >> notes.txt; echo "$RANDOM" >> notes.txt; "$SPIKE_GIT" add notes.txt && "$SPIKE_GIT" commit -q --no-verify -m change; }
# in_new <repository> <command…>: what the command says in a repository made
# for it. Nothing runs when there is none.
in_new() (
  repository "$1" > /dev/null 2>&1 || { echo "couldn't tell: no repository could be made"; exit; }
  shift; "$@"
)

# push <who runs after the check> <ok|refused>: a push through the wrapper,
# and whether everything happened in its order. Says what didn't.
push() {
  local before after code=0
  : > "$SPIKE_NOTES/order"
  before=$("$SPIKE_GIT" -C "$SPIKE_REMOTE" rev-parse -q --verify refs/heads/main)
  PATH="$T/bin:$PATH" limited 60 git push origin main > "$T/push.log" 2>&1 || code=$?
  after=$("$SPIKE_GIT" -C "$SPIKE_REMOTE" rev-parse -q --verify refs/heads/main)
  ran=$(paste -s -d ' ' "$SPIKE_NOTES/order")
  if [ "$ran" != "$1" ]; then echo "what ran was \"${ran:-nothing}\", not \"$1\""
  elif [ "$2" = ok ] && [ "$code" != 0 ]; then echo "the push failed: $(tail -n 1 "$T/push.log")"
  elif [ "$2" = ok ] && [ "$after" != "$("$SPIKE_GIT" rev-parse HEAD)" ]; then echo "the commit didn't arrive"
  elif [ "$2" = refused ] && [ "$code" = 0 ]; then echo "the push went through"
  elif [ "$2" = refused ] && [ "$after" != "$before" ]; then echo "something was sent"
  fi
}

# with_their_hook <tool>: the check first, then the tool's hook, whose refusal
# holds, and not at all once the check refuses. Neither changes our folder.
with_their_hook() {
  local wrong folder
  folder=$(cat "$T/hooks/"* | cksum; ls -l "$T/hooks" | cut -c 1-10)
  wrong=$(SPIKE_CHECK=refuse push check refused)
  [ -n "$wrong" ] || wrong=$(SPIKE_THEIRS=refuse push "check $1" refused)
  [ -n "$wrong" ] || wrong=$(push "check $1" ok)
  [ -n "$wrong" ] || [ "$folder" = "$(cat "$T/hooks/"* | cksum; ls -l "$T/hooks" | cut -c 1-10)" ] || wrong="it wrote in the check's folder"
  if [ -n "$wrong" ]; then echo "no: $wrong"; else echo "yes"; fi
}

# ─── 1. The machine's git ──────────────────────────────────────────────

version_of() { "$1" --version 2>/dev/null | sed 's/^git version //'; }

# Whether a push meets a hooks folder given as an entry.
reads_entries() {
  local wrong; wrong=$(SPIKE_ATTACH=entry push check ok)
  [ -z "$wrong" ] && { echo yes; return; }
  change
  wrong=$(SPIKE_ATTACH=option push check ok)
  if [ -z "$wrong" ]; then echo "no; with -c, yes"; else echo "couldn't tell: $wrong"; fi
}

say "The machine's git"
fallback="The wrapper attaches with \`-c\` instead of an entry"
first=$(command -v git || true)
if [ -n "$mac" ] && ! xcode-select -p >/dev/null 2>&1; then
  row "Apple's git (\`/usr/bin/git\`): does it read the \`GIT_CONFIG_*\` entries?" "skipped: not installed" "" "$fallback"
elif [ -x /usr/bin/git ]; then
  whose="Apple's git"; [ -n "$mac" ] || whose="The system's git"
  answer=$(SPIKE_GIT=/usr/bin/git in_new system reads_entries)
  row "$whose (\`/usr/bin/git\`): does it read the \`GIT_CONFIG_*\` entries?" "$answer" "$(version_of /usr/bin/git)" "$fallback"
  # The rest runs with this one, attached the way it takes.
  first=/usr/bin/git
  case $answer in "no; with -c"*) export SPIKE_ATTACH=option ;; esac
fi
other=$(command -v git || true)
if [ -n "$other" ] && [ "$other" != "$first" ]; then
  row "The first git on PATH: the same" "$(SPIKE_GIT=$other in_new path reads_entries)" "$(version_of "$other")" "$fallback"
fi
if [ -z "$first" ]; then say "No git here: nothing else to ask."; cat "$table" 2>/dev/null; exit 1; fi
export SPIKE_GIT=$first

# ─── 2. The tools that install a hook ──────────────────────────────────

layout="That layout is handled in slice 2, or listed as not supported"
q="installed, then a push through the wrapper: the check first, then its hook, and nothing when either refuses?"

# get <command…>: a download into the folder; the reason it isn't there.
get() {
  [ -n "$download" ] || { echo "skipped: --no-download"; return 1; }
  command -v "$1" >/dev/null || { echo "skipped: not installed"; return 1; }
  limited 180 "$@" > "$T/get.log" 2>&1 || { echo "skipped: it couldn't be downloaded"; return 1; }
}
package() { echo '{"private":true}' > package.json; echo node_modules > .gitignore; get npm install --no-save --no-audit --no-fund --ignore-scripts "$1"; }

# installed <what it said to do>: whether the tool put its hook in.
installed() { PATH="$T/bin:$PATH" "$@" > "$T/tool.log" 2>&1 || { echo "couldn't tell: it didn't install its hook: $(tail -n 1 "$T/tool.log")"; return 1; }; }

say "Husky"
husky() {
  package "husky@$HUSKY" && installed ./node_modules/.bin/husky || return
  echo "$T/theirs husky" > .husky/pre-push
  with_their_hook husky
}
row "Husky: $q" "$(in_new husky husky)" "$HUSKY" "$layout"

say "lefthook"
lefthook() {
  printf 'pre-push:\n  jobs:\n    - name: theirs\n      run: %s lefthook\n' "$T/theirs" > lefthook.yml
  package "lefthook@$LEFTHOOK" && installed ./node_modules/.bin/lefthook install || return
  with_their_hook lefthook
}
row "lefthook: $q" "$(in_new lefthook lefthook)" "$LEFTHOOK" "$layout"

say "pre-commit"
pre_commit() {
  local tool; tool=$(command -v pre-commit || true)
  if [ -z "$tool" ]; then
    if [ -n "$mac" ] && [ "$(command -v python3)" = /usr/bin/python3 ] && ! xcode-select -p >/dev/null 2>&1; then
      echo "skipped: not installed"; return
    fi
    get python3 -m venv "$T/venv" && get "$T/venv/bin/python" -m pip install -q "pre-commit==$PRE_COMMIT" || return
    tool="$T/venv/bin/pre-commit"
  fi
  "$tool" --version | sed 's/^pre-commit //' > "$T/version"
  cat > .pre-commit-config.yaml <<EOF
repos:
  - repo: local
    hooks:
      - id: theirs
        name: theirs
        language: system
        entry: $T/theirs pre-commit
        stages: [pre-push]
        always_run: true
        pass_filenames: false
EOF
  "$SPIKE_GIT" add .pre-commit-config.yaml && installed "$tool" install --hook-type pre-push || return
  with_their_hook pre-commit
}
answer=$(in_new pre-commit pre_commit)
row "pre-commit: $q" "$answer" "$(cat "$T/version" 2>/dev/null)" "$layout"

# ─── 3. Git LFS ────────────────────────────────────────────────────────

say "Git LFS"
# The large files the remote has.
uploads() { find "$SPIKE_REMOTE/lfs/objects" -type f 2>/dev/null | grep -c .; }
large_file() { git lfs install && git lfs track '*.bin' && head -c 100000 /dev/urandom > large.bin && git add .gitattributes large.bin && git commit -q -m large; }
lfs() {
  command -v git-lfs >/dev/null || { echo "skipped: not installed"; return; }
  installed large_file || return
  local wrong; wrong=$(SPIKE_CHECK=refuse push check refused)
  [ -n "$wrong" ] || [ "$(uploads)" = 0 ] || wrong="a refused push uploaded the file"
  [ -n "$wrong" ] || wrong=$(push check ok)
  [ -n "$wrong" ] || [ "$(uploads)" = 1 ] || wrong="the file wasn't uploaded"
  if [ -n "$wrong" ]; then echo "no: $wrong"; else echo yes; fi
}
row "Git LFS: does its upload run after the check, and not when the push is refused?" "$(in_new lfs lfs)" \
  "$(git-lfs version 2>/dev/null | sed 's/^git-lfs\///; s/ .*//')" "Slice 2 waits for a fix"

# ─── 4. The socket and the notes, from a sandboxed command ─────────────

rule="The sandbox profile gets one rule, for those two paths"
if [ -n "$mac" ]; then
  say "The sandbox"
  version="macOS $(sw_vers -productVersion)"
  run="$T/home/.octopush/run" sock="$T/home/.octopush/run/app.sock" stage="$T/stage"
  mkdir -p "$run" "$stage"; chmod 700 "$run"
  # Answers `allow` to each line it gets.
  perl -MIO::Socket::UNIX -e '
    my $s = IO::Socket::UNIX->new(Local => shift, Listen => 5) or die;
    while (my $c = $s->accept) { my $line = <$c>; print $c "allow\n"; close $c }' "$sock" 2>/dev/null &
  disown
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S "$sock" ] && break; sleep 0.2; done
  asks='use IO::Socket::UNIX; my $c = IO::Socket::UNIX->new(Peer => shift) or do { print "$!"; exit 1 }; print $c "push\n"; print scalar <$c>'

  # As the app writes its profiles (orchestrator/sandbox.rs): every write
  # denied but in the stage's own folders. `closed` adds the network rules of
  # the first-build one, where only the loopback is open.
  writes="(version 1)(allow default)(deny file-write*)(deny file-link)(allow file-write* (subpath \"/dev\") (subpath \"$stage\"))"
  closed='(deny network*)(allow network-outbound (remote ip "localhost:*"))(allow network-bind network-inbound (local ip "localhost:*"))'
  reach="(allow network-outbound (literal \"$sock\"))"
  in_sandbox() { local p=$1; shift; limited 20 /usr/bin/sandbox-exec -p "$p" "$@" 2>&1; }

  if [ "$(perl -e "$asks" "$sock")" != allow ]; then
    row "The check's socket, from a sandboxed command" "couldn't tell: the socket didn't answer outside it" "$version" "$rule"
  elif in_sandbox "$writes" /usr/bin/touch "$T/outside" >/dev/null || [ -e "$T/outside" ]; then
    row "The check's socket, from a sandboxed command" "couldn't tell: the sandbox let a write through" "$version" "$rule"
  else
    # connects <profile>: `yes`, or why not and whether the rule opens it.
    connects() {
      local said; said=$(in_sandbox "$1" /usr/bin/perl -e "$asks" "$sock")
      [ "$said" = allow ] && { echo yes; return; }
      [ "$(in_sandbox "$1$reach" /usr/bin/perl -e "$asks" "$sock")" = allow ] && { echo "no ($said); with one rule for its path, yes"; return; }
      echo "no ($said), and not with a rule for its path"
    }
    row "A sandboxed command (writes confined): does it reach the check's socket?" "$(connects "$writes")" "$version" "$rule"
    row "The first build's sandbox (only the loopback open): the same" "$(connects "$writes$closed")" "$version" "$rule"
    in_sandbox "$writes$closed" /bin/sh -c "mkdir '$stage/notes' && echo refused > '$stage/notes/note'" >/dev/null
    row "That one, the stricter: does it leave a note in the stage's own temporary folder?" "$([ -s "$stage/notes/note" ] && echo yes || echo no)" "$version" "$rule"
  fi
else
  row "The check's socket and the notes folder, from a sandboxed command" "skipped: macOS only" "" "$rule"
fi

# ─── 5. Claude Code's own shell ────────────────────────────────────────

file="Slice 7 sets that file; if neither works, Claude Code stages stay as today and slice 7 ships API stages"
q="Claude Code's own shell: is \`git\` ours?"
if [ -z "$claude" ]; then
  row "$q" "skipped: not asked (--claude)" "" "$file"
elif ! PATH=$plain command -v claude >/dev/null; then
  row "$q" "skipped: not installed" "" "$file"
else
  say "Claude Code. This will run \`claude --version\`, then \`claude -p\` four times, with a home of its own,"
  say "against a stand-in for the API on this machine's loopback. No account, no cost."
  # Answers as the API does: first a Bash call, then, once it has its result,
  # a word. Its port goes to the file it is given.
  cat > "$T/api.pl" <<'EOF'
use IO::Socket::INET;
my ($port_file, $command) = @ARGV;
my $s = IO::Socket::INET->new(LocalAddr => "127.0.0.1", LocalPort => 0, Listen => 20, ReuseAddr => 1) or die;
open my $f, ">", "$port_file.new" or die; print $f $s->sockport; close $f; rename "$port_file.new", $port_file;
$SIG{CHLD} = "IGNORE";
while (my $c = $s->accept) {
  next if fork;
  my ($ask, $length, $body) = (scalar(<$c>), 0, "");
  while (my $h = <$c>) { last if $h =~ /^\r?\n$/; $length = $1 if $h =~ /^content-length:\s*(\d+)/i }
  read $c, $body, $length if $length;
  my $reply = sub { my ($code, $type, $text) = @_; print $c "HTTP/1.1 $code\r\ncontent-type: $type\r\ncontent-length: " . length($text) . "\r\nconnection: close\r\n\r\n$text"; close $c; exit };
  $reply->("200 OK", "application/json", '{"input_tokens":1}') if $ask =~ m{/count_tokens};
  $reply->("404 Not Found", "application/json", '{"type":"error","error":{"type":"not_found_error","message":"none"}}') unless $ask =~ m{^POST /v1/messages};
  my $call = $body =~ /"name":"Bash"/ && $body !~ /"type":"tool_result"/;
  (my $quoted = $command) =~ s/(["\\])/\\$1/g;
  my $input = "{\"command\":\"$quoted\"}";
  my $block = $call ? qq({"type":"tool_use","id":"toolu_sample","name":"Bash","input":$input}) : '{"type":"text","text":"Done."}';
  my $stop = $call ? "tool_use" : "end_turn";
  my $message = '"id":"msg_sample","type":"message","role":"assistant","model":"sample","stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}';
  $reply->("200 OK", "application/json", qq({$message,"content":[$block],"stop_reason":"$stop"})) unless $body =~ /"stream":\s*true/;
  (my $json = $input) =~ s/(["\\])/\\$1/g;
  my ($start, $delta) = $call
    ? ('{"type":"tool_use","id":"toolu_sample","name":"Bash","input":{}}', qq({"type":"input_json_delta","partial_json":"$json"}))
    : ('{"type":"text","text":""}', '{"type":"text_delta","text":"Done."}');
  my @events = (
    qq({"type":"message_start","message":{$message,"content":[],"stop_reason":null}}),
    qq({"type":"content_block_start","index":0,"content_block":$start}),
    qq({"type":"content_block_delta","index":0,"delta":$delta}),
    '{"type":"content_block_stop","index":0}',
    qq({"type":"message_delta","delta":{"stop_reason":"$stop","stop_sequence":null},"usage":{"output_tokens":1}}),
    '{"type":"message_stop"}',
  );
  $reply->("200 OK", "text/event-stream", join "", map { /"type":"(\w+)"/; "event: $1\ndata: $_\n\n" } @events);
}
EOF
  perl "$T/api.pl" "$T/port" "command -v git > $T/found" 2>/dev/null &
  disown
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.2; done
  # Straight to the stand-in, and nowhere else: never through a proxy.
  unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
  export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_TMPDIR="$T/tmp"
  version=$(limited 60 claude --version 2>/dev/null | awk '{print $1}')
  shell=/bin/bash; [ -x /bin/zsh ] && shell=/bin/zsh
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$SPIKE_GIT" > "$T/other/git"; chmod 755 "$T/other/git"
  printf 'unalias git 2>/dev/null\nunset -f git 2>/dev/null\nexport PATH="%s:$PATH"\n' "$T/bin" > "$T/env.sh"
  : > "$T/keychain"
  printf '#!/bin/sh\necho asked >> "%s"\nexit 44\n' "$T/keychain" > "$T/bin/security"; chmod 755 "$T/bin/security"
  mkdir -p "$T/project"

  # asked <home> [<variable>…]: which git that shell finds.
  asked() {
    local home=$1 log="$T/claude.log" code=0; shift
    rm -f "$T/found"
    (cd "$T/project" && limited 120 env HOME="$home" PATH="$T/bin:$plain" SHELL="$shell" TERM=dumb "$@" \
      ANTHROPIC_BASE_URL="http://127.0.0.1:$(cat "$T/port")" ANTHROPIC_API_KEY=sample \
      claude -p --allowedTools Bash --model sample "Which git is it?" > "$log" 2>&1) || code=$?
    case $(cat "$T/found" 2>/dev/null) in
      "$T/bin/git") echo yes ;;
      "") if [ "$code" = 124 ]; then echo "couldn't tell: no answer in two minutes"; else echo "couldn't tell: $(tail -n 1 "$log")"; fi ;;
      "$T/other/git") echo "no: the one its startup files put first" ;;
      alias* | *aliased*) echo "no: their alias" ;;
      *) echo "no: $(cat "$T/found")" ;;
    esac
  }
  mkdir -p "$T/home-plain" "$T/home-path" "$T/home-alias"
  for name in .zshenv .zprofile .zshrc .bash_profile .bashrc; do
    # As Homebrew's own line does, in every file that shell may read.
    printf 'export PATH="%s:$PATH"\n' "$T/other" > "$T/home-path/$name"
    echo "alias git=$T/other/git" > "$T/home-alias/$name"
  done
  row "$q No startup files" "$(asked "$T/home-plain")" "$version" "$file"
  row "The same, with startup files that put another folder first on PATH" "$(asked "$T/home-path")" "$version" "$file"
  row "With startup files that make \`git\` an alias" "$(asked "$T/home-alias")" "$version" "$file"
  row "The same alias, and \`CLAUDE_ENV_FILE\` naming a file of ours" "$(asked "$T/home-alias" CLAUDE_ENV_FILE="$T/env.sh")" "$version" "$file"
  say "It asked for the keychain $(grep -c . "$T/keychain" || true) times, and was told that it is empty."
fi

echo
echo '| Question | Answer | Version | If not as hoped |'
echo '|---|---|---|---|'
cat "$table"
