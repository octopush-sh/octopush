import os, pty, random, sys, time, glob, select, signal
script, n, presses = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
random.seed(7); bad = {"left": 0, "went on": 0, "procs": 0}; codes = {}
have = set(glob.glob("/tmp/spike.*"))
for _ in range(n):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir("/tmp/theirs"); os.environ["GIT_CONFIG_GLOBAL"] = "/dev/null"
        os.execv("/bin/bash", ["bash", script, "--no-download"])
    at = time.time(); wait = random.uniform(0.0, 0.7); sent = 0; out = b""
    while True:
        r, _, _ = select.select([fd], [], [], 0.01)
        if r:
            try: d = os.read(fd, 65536)
            except OSError: break
            if not d: break
            out += d
        if sent < presses and time.time() - at > wait + sent * 0.03: os.write(fd, b"\x03"); sent += 1
    end = time.time() - at
    _, st = os.waitpid(pid, 0); code = os.waitstatus_to_exitcode(st); codes[code] = codes.get(code, 0) + 1
    if b"| Question" in out and sent: bad["went on"] += 1
    if code != 130: print("  not 130:", code, f"pressed at {wait:.2f}, ended at {end:.2f}")
    now = set(glob.glob("/tmp/spike.*")) - have
    if now: bad["left"] += 1; os.system("rm -rf " + " ".join(now))
print(presses, "Ctrl-C:", codes, bad)
