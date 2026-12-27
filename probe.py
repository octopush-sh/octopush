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


WRITE = "file-write*"


def length(blocks):
    """The compiled length, which is told only when it is over the limit."""
    how, _, err, _ = run(profile(blocks), "true")
    m = re.search(r"data object length (\d+)", err)
    return int(m.group(1)) if m else (how + " " + err)


F = UNLIKE[:2750]
FILL = regexes(F, 4096)
L0 = length([(WRITE, FILL)])
print("filler of 2750 unlike names:", L0, "| in two operations:", length([(op, FILL) for op in W2]), "| in 900 byte regexes:", length([(WRITE, regexes(F, 900))]),
      "| a rule a regex:", length([(WRITE, [r]) for r in FILL]), "| twice:", length([(WRITE, FILL + FILL)]))
for n in (3000, 3500, 4000, 5000):
    print("  %d unlike names: %s" % (n, length([(WRITE, regexes(UNLIKE[:n], 4096))])))
for n in (4000, 5000, 6000):
    print("  %d word names: %s   %d alike names: %s" % (n, length([(WRITE, regexes(WORDY[:n], 4096))]), n, length([(WRITE, regexes(ALIKE[:n], 4096))])), flush=True)


def adds(label, names=None, rules=None, per=None):
    rules = rules if rules is not None else regexes(names, 4096)
    got = length([(WRITE, FILL + rules)])
    n = per or (len(names) if names else 1)
    print("%-62s %s" % (label, "adds %d, %.1f each" % (got - L0, (got - L0) / n) if isinstance(got, int) and isinstance(L0, int) else got), flush=True)


def rnd(chars, long, n=100):
    out = set()
    while len(out) < n:
        out.add("".join(R.choice(chars) for _ in range(long)))
    return sorted(out)


az = "abcdefghijlmnopqrtuvwxyz"
print("\n# what 100 more names add, all in the same folder")
for long in (8, 17, 34, 68):
    adds("letters, %d" % long, rnd(az, long))
for long in (17, 34):
    adds("digits, %d" % long, rnd("0123456789", long))
    adds("s and k, %d" % long, rnd("sk", long))
    adds("letters as written, %d" % long, None, ["(regex %s)" % pieces("^" + C + "(" + "|".join("/" + esc(x) for x in rnd(az, long)) + ")(/|$)")], 100)


def raw(make, n=100):
    return ["(regex %s)" % pieces("^" + C + "(" + "|".join(make() for _ in range(n)) + ")(/|$)")]


ACC = [("\u00e1", "\u00c1", "a\u0301", "A\u0301"), ("\u00e9", "\u00c9", "e\u0301", "E\u0301"), ("\u00f3", "\u00d3", "o\u0301", "O\u0301"), ("\u00fa", "\u00da", "u\u0301", "U\u0301")]
HAN = [chr(x) for x in range(0x4e00, 0x4e40)]
for long in (17, 34):
    adds("letters with an accent, %d" % long, None, raw(lambda: "/" + "".join("(" + "|".join(R.choice(ACC)) + ")" for _ in range(long))), 100)
    adds("letters of three bytes, %d" % long, None, raw(lambda: "/" + "".join(R.choice(HAN) for _ in range(long))), 100)
adds("runs of f, 16, after 6 letters", [x + "f" * 16 for x in rnd(az.replace("f", ""), 6)])
adds("runs of s, 16, after 6 letters", [x + "s" * 16 for x in rnd(az, 6)])
adds("any run after 6 letters", None, raw(lambda: "/" + ci("".join(R.choice(az) for _ in range(6))) + "[^/]+\\.x"), 100)

print("\n# the way there")
ten = rnd(az, 17)
deep = "".join("/" + x for x in rnd(az, 17, 5))
adds("the 100 in a folder beside, 17 letters", None, regexes(ten, 4096, "^" + C + "/" + ci(rnd(az, 17, 1)[0])), 100)
adds("the 100 five folders of 17 down", None, regexes(ten, 4096, "^" + C + ci_path(deep)), 100)
adds("the 100 from the root, 17 letters", None, regexes(ten, 4096, "^/" + ci(rnd(az, 17, 1)[0])), 100)
adds("the 100, ending there", None, regexes(ten, 4096, "^" + C, "$"), 100)
adds("the 100 by the other start, on its own", None, regexes(ten, 4096, "^" + D + C), 100)
adds("the 100 by either start, optional", None, regexes(ten, 4096, "^(%s)?%s" % (D, C)), 100)
adds("the 100 by either start, twice the regexes", None, regexes(ten, 4096) + regexes(ten, 4096, "^" + D + C), 100)
for n in (1200, 1500):
    print("%d unlike by either start, optional: %s; twice the regexes: %s" % (n, length([(WRITE, regexes(UNLIKE[:n], 4096, "^(%s)?%s" % (D, C)))]), length([(WRITE, regexes(UNLIKE[:n], 4096) + regexes(UNLIKE[:n], 4096, "^" + D + C))])), flush=True)
adds("100 subpaths", None, ["(subpath %s)" % q(P + "/" + x) for x in ten], 100)
adds("100 literals", None, ["(literal %s)" % q(P + "/" + x) for x in ten], 100)
shutil.rmtree(H)
