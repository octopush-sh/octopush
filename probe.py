"""Which forms of a path regex a sandbox profile takes, one at a time.

For each form: one write that the profile allows and one that it refuses, with
the exit code, the signal and what sandbox-exec says itself.
"""
import os, re, shutil, subprocess, sys, tempfile, time

H = os.path.realpath(tempfile.mkdtemp())
W = H + "/work"
os.makedirs(W + "/notes/set")
P = W + "/notes/set"


def esc(s):
    return re.sub(r"([\\.^$|?*+()\[\]{}])", r"\\\1", s)


LIG = [("ff", "\ufb00"), ("fi", "\ufb01"), ("fl", "\ufb02"), ("ffi", "\ufb03"), ("ffl", "\ufb04"), ("st", "\ufb05\ufb06"), ("ss", "\xdf\u1e9e")]
ONE = {"s": "Ss\u017f", "k": "Kk\u212a"}


def forms_at(s):
    out = [(1, ONE.get(s[0], s[0].upper() + s[0] if s[0].isalpha() else s[0]))]
    return out + sorted((len(a), b) for a, b in LIG if s.startswith(a))


def any_of(f):
    if len(f) == 1:
        return esc(f)
    if f.isascii():
        return "[" + f + "]"
    return "(" + "|".join(esc(c) for c in f) + ")"


def spelled(s):
    m = len(s) // 2
    if m == 0:
        return "".join(any_of(f) for _, f in forms_at(s)) if s else ""
    ways = [spelled(s[:m]) + spelled(s[m:])]
    for at in range(m):
        for n, f in forms_at(s[at:]):
            if at + n > m:
                ways.append(spelled(s[:at]) + any_of(f) + spelled(s[at + n:]))
    return ways[0] if len(ways) == 1 else "(" + "|".join(ways) + ")"


def ci(name):
    s, out, i = name.lower(), "", 0
    while i < len(s):
        j, end = i, i + 1
        while j < end:
            end = max(end, j + max(n for n, _ in forms_at(s[j:])))
            j += 1
        out += spelled(s[i:end])
        i = end
    return out


def ci_path(p):
    return "".join("/" + ci(n) for n in p.split("/") if n)


def q(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


PIECE = 1000


def pieces(s, most=PIECE):
    """The string s, joined from pieces the reader takes when it is long."""
    out, cur, n = [], "", 0
    for c in s:
        b = len(q(c).encode()) - 2
        if n + b > most:
            out.append(cur)
            cur, n = "", 0
        cur += c
        n += b
    out.append(cur)
    return q(out[0]) if len(out) == 1 else "(string-append %s)" % " ".join(q(x) for x in out)


def profile(blocks):
    """blocks: (operation, filters) for each deny rule."""
    p = "(version 1)\n(allow default)\n(deny file-write*)\n(deny file-link)\n"
    p += "(allow file-write*\n  (subpath \"/dev\")\n  (subpath %s)\n)\n(allow file-link\n  (subpath %s)\n)\n" % (q(W), q(W))
    return p + "".join("(deny %s\n%s)\n" % (op, "".join("  %s\n" % r for r in rules)) for op, rules in blocks)


def run(prof, script, *args):
    t = time.time()
    r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/bin/bash", "-c", script, *args], capture_output=True)
    code = r.returncode
    how = "ok" if code == 0 else ("signal %d" % -code if code < 0 else "exit %d" % code)
    return how, r.stdout.decode("utf-8", "replace").strip(), " ".join(r.stderr.decode("utf-8", "replace").split())[:160], time.time() - t


print(subprocess.run(["sw_vers"], capture_output=True, text=True).stdout.replace("\n", " "), "path length", len(P))
C = ci_path(P)
D = ci_path("/System/Volumes/Data")
import random
R = random.Random(7)
LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789-_"
UNLIKE = list(dict.fromkeys("".join(R.choice(LETTERS) for _ in range(14)) + ".sh" for _ in range(6000)))
WORDS = "deploy build check notes theme prompt status backup sync daily weekly report client branch review format clean fetch merge print colour window session agent local remote export import search index".split()
WORDY = list(dict.fromkeys("-".join(R.choice(WORDS) for _ in range(R.choice((2, 2, 3)))) + R.choice((".sh", ".md", ".json", ".py")) for _ in range(20000)))
ALIKE = ["script-%04d.sh" % n for n in range(6000)]
W2 = ("file-write*", "file-link")


def regexes(names, size, start="^" + C, end="(/|$)"):
    out, some, n = [], [], 0
    for x in names:
        x = "/" + ci(x)
        b = len(x.encode()) + 1
        if some and n + b > size:
            out.append(some)
            some, n = [], 0
        some.append(x)
        n += b
    out.append(some)
    return ["(regex %s)" % pieces(start + "(" + "|".join(s) + ")" + end) for s in out]


FILL = "(deny file-write*\n%s)\n" % "".join("  %s\n" % r for r in regexes(UNLIKE[:2750], 4096))


def length(prof):
    r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/usr/bin/true"], capture_output=True)
    m = re.search(r"data object length (\d+)", r.stderr.decode())
    return int(m.group(1)) if m else 0


NONE = length("(version 1)\n(allow default)\n" + FILL)
print("the filler alone:", NONE)
import glob

B = "/Users/Shared/probe-seat"
bad = 0
for sb in sorted(glob.glob(B + "/*.sb")):
    name, prof = os.path.basename(sb)[:-3], open(sb, encoding="utf-8").read()

    def run(script):
        t = time.time()
        r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/bin/bash", "-c", "{ %s\n} 2>&1" % script], capture_output=True)
        return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace").strip()[:200], time.time() - t

    start = min(run("true")[3] for _ in range(3))
    print("\n# %s: %d bytes, starts in %.2fs, takes %d of 65535 compiled" % (name, len(prof.encode()), start, length(prof + FILL) - NONE), flush=True)
    for line in open(B + "/%s.checks" % name, encoding="utf-8").read().splitlines():
        want, script = line.split("\t", 1)
        code, out, itself, took = run(script)
        # Anything sandbox-exec says itself is neither.
        good = not itself and code >= 0 and (code == 0 if want == "ok" else code != 0 and "not permitted" in out)
        bad += not good
        print("%-4s %-7s exit %s %.2fs %s %s" % ("GOOD" if good else "BAD", "taken" if want == "ok" else "refused", code, took, itself, "" if good else script.replace(B, "")[:120] + " | " + out[-160:]), flush=True)
print("\nBAD in all: %d" % bad)
