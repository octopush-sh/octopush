"""What ports a command reaches inside Claude Code's own sandbox. Scratch."""
import http.server, json, os, pathlib, re, socket, socketserver, subprocess, sys, tempfile, threading, time

CLAUDE = sys.argv[1]
MAC = sys.platform == "darwin"
T = pathlib.Path(tempfile.mkdtemp(prefix="ports-", dir="/tmp")).resolve()
STAGE = {"permissions": {"blockWritesOutsideWorkingDirectories": True}, "worktree": {"baseRef": "head"}}
OWN, OTHER = 40020, 40050
calls = {"command": "", "asks": 0}

class Api(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self, code, kind, body):
        self.send_response(code); self.send_header("content-type", kind); self.send_header("content-length", str(len(body))); self.send_header("connection", "close"); self.end_headers(); self.wfile.write(body)
        self.close_connection = True
    def do_HEAD(self): self.answer(200, "text/plain", b"")
    def do_GET(self): self.answer(404, "application/json", b"{}")
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0))).decode("utf8", "replace")
        calls["asks"] += 1
        if "count_tokens" in self.path: return self.answer(200, "application/json", b'{"input_tokens":1}')
        call = '"name":"Bash"' in body and '"type":"tool_result"' not in body
        block = {"type": "tool_use", "id": "toolu_sample", "name": "Bash", "input": {"command": calls["command"], "description": "Ask the ports"}} if call else {"type": "text", "text": "Done."}
        stop = "tool_use" if call else "end_turn"
        base = {"id": "msg_sample", "type": "message", "role": "assistant", "model": "sample", "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}
        if '"stream":true' not in body.replace(" ", ""): return self.answer(200, "application/json", json.dumps({**base, "content": [block], "stop_reason": stop}).encode())
        delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])} if call else {"type": "text_delta", "text": "Done."}
        start = {**block, "input": {}} if call else {"type": "text", "text": ""}
        events = [{"type": "message_start", "message": {**base, "content": [], "stop_reason": None}}, {"type": "content_block_start", "index": 0, "content_block": start}, {"type": "content_block_delta", "index": 0, "delta": delta}, {"type": "content_block_stop", "index": 0}, {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 1}}, {"type": "message_stop"}]
        self.answer(200, "text/event-stream", "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode())

class Threads(socketserver.ThreadingMixIn, http.server.HTTPServer): daemon_threads = True
api = Threads(("127.0.0.1", 0), Api); threading.Thread(target=api.serve_forever, daemon=True).start()

seen = []
def listen(port, family, host):
    s = socket.socket(family, socket.SOCK_STREAM); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if family == socket.AF_INET6: s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    s.bind((host, port)); s.listen(20)
    def go():
        while True:
            c, _ = s.accept(); seen.append((port, host))
            try:
                c.settimeout(3); c.recv(4096); body = f"word-{port}-{'6' if ':' in host else '4'}"
                c.sendall(f"HTTP/1.1 200 OK\r\ncontent-length: {len(body)}\r\nconnection: close\r\n\r\n{body}".encode())
            except OSError: pass
            c.close()
    threading.Thread(target=go, daemon=True).start()
for p in (OWN, OWN + 9, OTHER, OTHER + 9):
    listen(p, socket.AF_INET, "127.0.0.1")
    try: listen(p, socket.AF_INET6, "::1")
    except OSError as e: print("no IPv6 loopback:", e.strerror)

def case(name, user, ports, extra=None):
    home = T / re.sub(r"\W+", "-", name); (home / ".claude").mkdir(parents=True); work = home / "work"; work.mkdir()
    if user is not None: (home / ".claude/settings.json").write_text(json.dumps(user))
    subprocess.run(["git", "init", "-q", str(work)], check=True, env={"PATH": os.environ["PATH"], "HOME": str(home), "GIT_CONFIG_GLOBAL": "/dev/null"})
    settings = json.loads(json.dumps(STAGE))
    if ports is not None: settings["sandbox"] = {"network": {"allowLocalPorts": ports}}
    asks = [(h, p) for h in ("127.0.0.1", "localhost", "[::1]") for p in (OWN, OWN + 9, OTHER, OTHER + 9)]
    script = "; ".join(f"echo \"{h}:{p} $(curl -sS -m 3 --noproxy '*' http://{h}:{p}/ 2>&1 | tr '\\n' ' ')\"" for h, p in asks)
    script += f"; if echo x > {T}/outside 2>/dev/null; then echo 'outside written'; rm -f {T}/outside; else echo 'outside refused'; fi"
    bind = "import socket,sys\\nfor p in (%d,%d):\\n  s=socket.socket()\\n  try: s.bind((\"127.0.0.1\",p)); s.listen(1); print(\"bind\",p,\"ok\")\\n  except OSError as e: print(\"bind\",p,e.strerror)" % (OWN + 5, OTHER + 5)
    script += f"; printf '{bind}' > b.py; python3 b.py 2>&1"
    calls["command"] = script; seen.clear()
    args = [CLAUDE, "-p", "--output-format", "stream-json", "--verbose", "--model", "sample", "--append-system-prompt", "sys", "--permission-mode", "bypassPermissions", "--max-turns", "10", "--settings", json.dumps(settings), "--disallowedTools", "AskUserQuestion"]
    env = {"PATH": f"{T}/bin:" + os.environ["PATH"], "HOME": str(home), "SHELL": "/bin/zsh" if MAC else "/bin/bash", "TERM": "dumb", "TMPDIR": str(home), "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{api.server_address[1]}", "ANTHROPIC_API_KEY": "sample", "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", **({} if MAC else {"IS_SANDBOX": "1"}), **(extra or {})}
    at = time.time()
    out = subprocess.run(args, cwd=work, env=env, input="Ask the ports.", capture_output=True, text=True, timeout=120)
    print(f"\n== {name} ({time.time() - at:.1f} s, exit {out.returncode})")
    for line in out.stdout.splitlines():
        try: e = json.loads(line)
        except ValueError: continue
        if e.get("type") == "user":
            for b in e["message"]["content"]:
                if b.get("type") == "tool_result":
                    text = b["content"] if isinstance(b["content"], str) else "".join(x.get("text", "") for x in b["content"])
                    print("  " + text.replace(str(T), "T").replace("\n", "\n  "))
        if e.get("type") == "result" and e.get("is_error"): print("  result:", json.dumps(e)[:400].replace(str(T), "T"))
    if out.stderr.strip(): print("  stderr:", out.stderr.strip()[:400].replace(str(T), "T"))
    print("  listeners saw:", sorted(set(seen)))

(T / "bin").mkdir(); s = T / "bin/security"; s.write_text("#!/bin/sh\nexit 44\n"); s.chmod(0o755)
block = list(range(OWN, OWN + 10))
on = {"sandbox": {"enabled": True}}
net = lambda **k: {"sandbox": {"enabled": True, "network": k}}
print(subprocess.run([CLAUDE, "--version"], capture_output=True, text=True, env={"PATH": os.environ["PATH"], "HOME": str(T)}).stdout.strip())
CASES = [("no sandbox", None, None), ("sandbox, no ports", on, None), ("sandbox, our ports", on, block), ("sandbox, part of them", on, block[:5]),
         ("the user's list names another", net(allowLocalPorts=[OTHER]), block), ("the user's list alone", net(allowLocalPorts=[OTHER]), None), ("the user's list is empty", net(allowLocalPorts=[]), block),
         ("the user opens local binding", net(allowLocalBinding=True), block), ("local binding off", net(allowLocalBinding=False), block)]
for c in CASES if MAC else CASES[:2]:
    try: case(*c)
    except Exception as e: print(f"== {c[0]}: {type(e).__name__} {str(e)[:300]}")
subprocess.run(["rm", "-rf", str(T)])
