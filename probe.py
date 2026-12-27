"""The profiles as rendered, each with what it must take and what it must refuse."""
import glob, os, subprocess, time

B = "/Users/Shared/probe-seat"
bad = 0
for sb in sorted(glob.glob(B + "/*.sb")):
    name, prof = os.path.basename(sb)[:-3], open(sb, encoding="utf-8").read()

    def run(script):
        t = time.time()
        r = subprocess.run(["/usr/bin/sandbox-exec", "-p", prof, "/bin/bash", "-c", "{ %s\n} 2>&1" % script], capture_output=True)
        return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace").strip()[:200], time.time() - t

    start = min(run("true")[3] for _ in range(3))
    print("\n# %s: %d bytes, starts in %.2fs" % (name, len(prof.encode()), start), flush=True)
    for line in open(B + "/%s.checks" % name, encoding="utf-8").read().splitlines():
        want, script = line.split("\t", 1)
        code, out, itself, took = run(script)
        # Anything sandbox-exec says itself is neither.
        good = not itself and code >= 0 and (code == 0 if want == "ok" else code != 0 and "not permitted" in out)
        bad += not good
        print("%-4s %-7s exit %s %.2fs %s %s" % ("GOOD" if good else "BAD", "taken" if want == "ok" else "refused", code, took, itself, "" if good else script.replace(B, "")[:120] + " | " + out[-160:]), flush=True)
print("\nBAD in all: %d" % bad)
