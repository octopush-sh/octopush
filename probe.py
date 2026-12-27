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


def profile(rules, head=""):
    p = "(version 1)\n" + head + "(allow default)\n(deny file-write*)\n(deny file-link)\n"
    p += "(allow file-write*\n  (subpath \"/dev\")\n  (subpath %s)\n)\n(allow file-link\n  (subpath %s)\n)\n" % (q(W), q(W))
    for op in ("file-write*", "file-link"):
        p += "(deny %s\n%s)\n" % (op, "".join("  %s\n" % r for r in rules))
    return p


def run(prof, script, *args):
    t = time.time()
    r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/bin/bash", "-c", script, *args], capture_output=True)
    code = r.returncode
    how = "ok" if code == 0 else ("signal %d" % -code if code < 0 else "exit %d" % code)
    return how, r.stdout.decode("utf-8", "replace").strip(), " ".join(r.stderr.decode("utf-8", "replace").split())[:160], time.time() - t


def takes(rule):
    how, _, err, _ = run(profile([rule]), "true")
    return how == "ok", how + " " + err


def longest(make, lo=100, hi=5000):
    while hi - lo > 1:
        mid = (lo + hi) // 2
        lo, hi = (mid, hi) if takes(make(mid))[0] else (lo, mid)
    return lo


print(subprocess.run(["sw_vers"], capture_output=True, text=True).stdout.replace("\n", " "), "ARG_MAX", os.sysconf("SC_ARG_MAX"), "path length", len(P))
E, C = esc(P), ci_path(P)
D = ci_path("/System/Volumes/Data")


print("\n# the longest string the reader takes, by what is in it")
for label, make in (
    ("regex, letters", lambda n: "(regex %s)" % q("^/" + "a" * (n - 2))),
    ("regex, two bytes a character (count in characters)", lambda n: "(regex %s)" % q("^/" + "\u00e9" * (n - 2))),
    ("regex, escaped backslashes (count once read)", lambda n: "(regex %s)" % q("^/" + "\\." * ((n - 2) // 2))),
    ("subpath, letters", lambda n: "(subpath %s)" % q("/" + "a" * (n - 1))),
    ("literal, letters", lambda n: "(literal %s)" % q("/" + "a" * (n - 1))),
):
    n = longest(make)
    print("%-52s takes %d, not %d: %s" % (label, n, n + 1, takes(make(n + 1))[1]), flush=True)

NAMES = ["script-%04d.sh" % n if n % 10 != 5 else "revisi\u00f3n-%04d.sh" % n for n in range(3000)]


def name_ci(n):
    return "".join(ci(x) if x.isascii() else "(\u00f3|\u00d3|o\u0301|O\u0301)" for x in re.split("(\u00f3)", n))


def rules_for(names, size, start, head=""):
    out, some, n = [], [], 0
    for x in names:
        x = "/" + name_ci(x)
        b = len(x.encode()) + 1
        if some and n + b > size:
            out.append(some)
            some, n = [], 0
        some.append(x)
        n += b
    out.append(some)
    return [start("(" + "|".join(s) + ")(/|$)") for s in out]


def check(label, names, rules, head=""):
    prof = profile(rules, head)
    took = min(run(prof, "true")[3] for _ in range(3))
    how, _, err, _ = run(prof, "true")
    if how != "ok":
        print("BAD  %-44s rules %4d profile %7d | %s %s" % (label, len(rules), len(prof.encode()), how, err), flush=True)
        return
    for n in names:
        open(P + "/" + n, "w").write("own")
    # Each of them refused, by its name and in capitals; and each with one more letter taken.
    script = 'cd "$1"; shift; for n in "$@"; do if (echo x > "$n") 2>/dev/null; then echo "wrote $n"; fi; if ! (echo x > "z$n") 2>/dev/null; then echo "closed z$n"; fi; done'
    wrong = []
    for k in range(0, len(names), 500):
        _, out, err, _ = run(prof, "" + script, "bash", P, *names[k:k + 500])
        wrong += out.splitlines()
    print("%-4s %-44s rules %4d profile %7d | start %.2fs | wrong %d %s" % ("BAD" if wrong else "GOOD", label, len(rules), len(prof.encode()), took, len(wrong), wrong[:3]), flush=True)
    shutil.rmtree(P)
    os.makedirs(P)


def whole(t):
    return "(regex %s)" % pieces("^" + C + t)


print("\n# one long regex, joined from pieces")
for size in (1024, 2048, 4096, 8192, 16384, 32768):
    names, n = [], 0
    while n < size:
        names.append(NAMES[len(names)])
        n += len(name_ci(names[-1]).encode()) + 2
    check("%d bytes, %d names" % (size, len(names)), names, rules_for(names, 10 ** 9, whole))

print("\n# all of them, by the size of each regex")
for total in (300, 1000, 3000):
    for size in (600, 2048, 4096, 8192, 16384):
        if total == 3000 and size in (600, 16384):
            continue
        check("%d names, %d bytes each" % (total, size), NAMES[:total], rules_for(NAMES[:total], size, whole))

print("\n# the way there written once")
head = '(define here %s)\n' % pieces("^" + C)
for total, size in ((1000, 900), (1000, 4096), (3000, 900), (3000, 4096)):
    def start(t):
        p = pieces(t)
        return "(regex (string-append here %s))" % (p if p.startswith('"') else p[len("(string-append "):-1])
    check("%d names, %d bytes each" % (total, size), NAMES[:total], rules_for(NAMES[:total], size, start), head)
shutil.rmtree(H)
