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


def tell(label, blocks):
    prof = profile(blocks)
    how, _, err, took = run(prof, "true")
    print("%-66s rules %4d filters %5d profile %7d | %s %.2fs %s" % (label, len(blocks), sum(len(r) for _, r in blocks), len(prof.encode()), how, took, err.replace("sandbox-exec: ", "")), flush=True)
    return how == "ok"


print("\n# how it grows: one rule an operation, 4 KB regexes")
for kind, names in (("alike", ALIKE), ("words", WORDY), ("unlike", UNLIKE)):
    for n in (100, 200, 300, 500, 1000, 2000, 3000):
        tell("%d %s names" % (n, kind), [(op, regexes(names[:n], 4096)) for op in W2])

print("\n# 1,000 unlike names, put otherwise")
N = UNLIKE[:1000]
tell("one operation only", [("file-write*", regexes(N, 4096))])
tell("both operations in one rule", [("file-write* file-link", regexes(N, 4096))])
tell("900 byte regexes", [(op, regexes(N, 900)) for op in W2])
tell("a regex a name", [(op, regexes(N, 1)) for op in W2])
tell("one regex for all", [(op, regexes(N, 10 ** 9)) for op in W2])
for k in (2, 4, 8, 16):
    many = regexes(N, 4096)
    tell("split over %d rules an operation" % k, [(op, many[i::k]) for op in W2 for i in range(k)])
tell("a rule a regex", [(op, [r]) for op in W2 for r in regexes(N, 4096)])
tell("as written, not in any case", [(op, ["(regex %s)" % pieces("^" + esc(P) + "/(" + "|".join(esc(x) for x in N[i:i + 80]) + ")(/|$)") for i in range(0, 1000, 80)]) for op in W2])
tell("subpaths", [(op, ["(subpath %s)" % q(P + "/" + x) for x in N]) for op in W2])
tell("literals", [(op, ["(literal %s)" % q(P + "/" + x) for x in N]) for op in W2])
tell("with the other start, optional", [(op, regexes(N, 4096, "^(%s)?%s" % (D, C))) for op in W2])
tell("with the other start, twice as many regexes", [(op, regexes(N, 4096) + regexes(N, 4096, "^" + D + C)) for op in W2])

print("\n# how many fit")
for kind, names in (("words", WORDY), ("unlike", UNLIKE)):
    for label, make in (
        ("one rule", lambda n: [(op, regexes(names[:n], 4096)) for op in W2]),
        ("a rule a 4 KB regex", lambda n: [(op, [r]) for op in W2 for r in regexes(names[:n], 4096)]),
        ("a rule a 900 byte regex", lambda n: [(op, [r]) for op in W2 for r in regexes(names[:n], 900)]),
        ("a regex a name, one rule", lambda n: [(op, regexes(names[:n], 1)) for op in W2]),
    ):
        lo, hi = 10, 6000
        t = time.time()
        while hi - lo > 20:
            mid = (lo + hi) // 2
            prof = profile(make(mid))
            fits = len(prof.encode()) < 900000 and run(prof, "true")[0] == "ok"
            lo, hi = (mid, hi) if fits else (lo, mid)
        prof = profile(make(hi))
        how, _, err, took = run(prof, "true") if len(prof.encode()) < 900000 else ("too long an argument", "", "", 0)
        print("%-10s %-28s some %4d fit; %d: %s %s; %d start in %.2fs" % (kind, label, lo, hi, how, err, lo, run(profile(make(lo)), "true")[3]), flush=True)
shutil.rmtree(H)
