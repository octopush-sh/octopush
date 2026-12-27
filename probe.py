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


def profile(regexes, ops=("file-write*", "file-link"), one_rule=True):
    p = "(version 1)\n(allow default)\n(deny file-write*)\n(deny file-link)\n"
    p += "(allow file-write*\n  (subpath \"/dev\")\n  (subpath %s)\n)\n(allow file-link\n  (subpath %s)\n)\n" % (q(W), q(W))
    for op in ops:
        if one_rule:
            p += "(deny %s\n%s)\n" % (op, "".join("  (regex %s)\n" % q(r) for r in regexes))
        else:
            p += "".join("(deny %s (regex %s))\n" % (op, q(r)) for r in regexes)
    return p


def write(prof, path):
    r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/bin/bash", "-c", 'echo x > "$0"', path], capture_output=True)
    code = r.returncode
    how = "ok" if code == 0 else ("signal %d" % -code if code < 0 else "exit %d" % code)
    return how, " ".join(r.stderr.decode("utf-8", "replace").split())[:230]


def probe(label, regexes, refused, allowed=None, **kw):
    prof = profile(regexes, **kw)
    t = time.time()
    a, ea = write(prof, allowed or W + "/free.txt")
    b, eb = write(prof, refused)
    good = a == "ok" and b == "exit 1" and "not permitted" in eb
    longest = max(len(r.encode()) for r in regexes)
    print("%-4s %-46s regexes %4d longest %6d profile %7d | allowed: %s %s | refused: %s %s | %.2fs"
          % ("GOOD" if good else "BAD", label, len(regexes), longest, len(prof.encode()), a, "" if a == "ok" else ea, b, "" if good else eb, time.time() - t), flush=True)
    return good


print(subprocess.run(["sw_vers"], capture_output=True, text=True).stdout.replace("\n", " "), "ARG_MAX", os.sysconf("SC_ARG_MAX"), "path length", len(P))
E, C = esc(P), ci_path(P)
D = ci_path("/System/Volumes/Data")

print("\n# each form by itself")
probe("plain", ["^%s/a(/|$)" % E], P + "/a")
probe("letter case", ["^%s/[Aa](/|$)" % C], P + "/a")
probe("optional start", ["^(%s)?%s/a(/|$)" % (esc("/System/Volumes/Data"), E)], P + "/a")
probe("optional start, any case", ["^(%s)?%s/a(/|$)" % (D, C)], P + "/a")
probe("a group of one, slash inside", ["^%s(/a)(/|$)" % E], P + "/a")
probe("a group of two, slash inside", ["^%s(/b|/a)(/|$)" % E], P + "/a")
probe("a group of two, slash outside", ["^%s/(b|a)(/|$)" % E], P + "/a")
probe("a group of two, ends there", ["^%s(/b|/a)$" % E], P + "/a")
probe("groups in a group", ["^%s(/((S|s)[Tt]|(x|y))z|/a)(/|$)" % E], P + "/a")
probe("letters past ASCII", ["^%s(/((S|s|\u017f)[Tt]|(\ufb05|\ufb06))z|/a)(/|$)" % E], P + "/a")
probe("letters past ASCII, matched", ["^%s/r\u00e9(/|$)" % E], P + "/r\u00e9")
probe("escaped dot", ["^%s(/b\\.c|/a\\.d)(/|$)" % E], P + "/a.d")
probe("any run", ["^%s/[^/]+\\.d(/|$)" % E], P + "/a.d")
probe("a group with plus", ["^%s/(f|F|\ufb00)+(/|$)" % E], P + "/ffff")

print("\n# the names the real rule holds")
NAMES = "skills agents commands plugins hooks rules output-styles workflows agent-memory themes ide jobs daemon local mods dev-mods settings.json settings.local.json claude.md agents.md keybindings.json remote-settings.json mcp.json .config.json policy-limits.json".split()
for label, f, at in (("as written", esc, E), ("any case", ci, C)):
    for n in (1, 2, 3, 4, 6, 8, 12, 16, 20, 25):
        some = sorted(NAMES)[:n]
        probe("%d names in one, %s" % (n, label), ["^%s(%s)(/|$)" % (at, "|".join("/" + f(x) for x in some))], P + "/" + some[-1])
probe("one regex a name, any case", ["^%s/%s(/|$)" % (C, ci(x)) for x in NAMES], P + "/" + NAMES[-1])

print("\n# growing: names of 14 characters in one regex")
for label, f, at in (("as written", esc, E), ("any case", ci, C)):
    for size in (512, 1024, 2048, 4096, 8192, 16384):
        some, n = [], 0
        while sum(len(x.encode()) + 1 for x in some) < size:
            some.append("/" + f("script-%04d.md" % n))
            n += 1
        probe("%d bytes, %d names, %s" % (size, n, label), ["^%s(%s)(/|$)" % (at, "|".join(some))], P + "/script-%04d.md" % (n - 1))

print("\n# growing: how many regexes")
for n in (1, 10, 40, 100, 300, 1000):
    probe("%d regexes in one rule" % n, ["^%s/%s(/|$)" % (C, ci("script-%04d.md" % i)) for i in range(n)], P + "/script-%04d.md" % (n - 1))
for n in (300, 1000):
    probe("%d regexes, a rule each" % n, ["^%s/%s(/|$)" % (C, ci("script-%04d.md" % i)) for i in range(n)], P + "/script-%04d.md" % (n - 1), one_rule=False)
for n in (10, 40):
    for size in (1024, 4096):
        regexes, k = [], 0
        for _ in range(n):
            some = []
            while sum(len(x.encode()) + 1 for x in some) < size:
                some.append("/" + ci("script-%04d.md" % k))
                k += 1
            regexes.append("^%s(%s)(/|$)" % (C, "|".join(some)))
        probe("%d regexes of %d bytes" % (n, size), regexes, P + "/script-%04d.md" % (k - 1))
shutil.rmtree(H)
