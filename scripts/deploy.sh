#!/usr/bin/env bash
set -euo pipefail

# Load local deploy target from gitignored .env.local if present
if [ -f ".env.local" ]; then
  # shellcheck disable=SC1091
  source ".env.local"
fi

# Override with env vars if needed, e.g.:
#   DECK_HOST=deck@steamdeck.local npm run deploy
DECK_HOST="${DECK_HOST:-}"
if [ -z "$DECK_HOST" ]; then
  echo "DECK_HOST is not set. Export DECK_HOST=user@host or add it to .env.local."
  exit 1
fi
PLUGIN_DIR="${PLUGIN_DIR:-decky-add-dict}"
PLUGIN_NAME="${PLUGIN_NAME:-Decky Add-Dict}"

if [ ! -f "dist/index.js" ]; then
  echo "dist/index.js not found. Run 'npm run build' first."
  exit 1
fi

echo "==> Pushing dist/index.js and main.py to ${DECK_HOST}..."
scp -q dist/index.js "${DECK_HOST}:~/homebrew/plugins/${PLUGIN_DIR}/dist/index.js"
scp -q main.py "${DECK_HOST}:~/homebrew/plugins/${PLUGIN_DIR}/main.py"

echo "==> Triggering Decky hot-reload for '${PLUGIN_NAME}'..."
ssh "${DECK_HOST}" "PLUGIN_NAME='${PLUGIN_NAME}' python3 -" << 'PY'
import base64, json, os, socket, struct, sys, urllib.request

plugin_name = os.environ["PLUGIN_NAME"]
targets = json.loads(urllib.request.urlopen("http://127.0.0.1:8080/json", timeout=5).read())
ctx = next((t for t in targets if t.get("title") == "SharedJSContext"), None)
if not ctx:
    print("SharedJSContext not found; reload manually in Decky Developer settings.")
    sys.exit(0)

path = ctx["webSocketDebuggerUrl"].split("127.0.0.1:8080", 1)[1]
s = socket.create_connection(("127.0.0.1", 8080), timeout=5)
key = base64.b64encode(os.urandom(16)).decode()
s.sendall(
    f"GET {path} HTTP/1.1\r\n"
    f"Host: 127.0.0.1:8080\r\n"
    f"Upgrade: websocket\r\n"
    f"Connection: Upgrade\r\n"
    f"Sec-WebSocket-Key: {key}\r\n"
    f"Sec-WebSocket-Version: 13\r\n\r\n".encode()
)
resp = b""
while b"\r\n\r\n" not in resp:
    resp += s.recv(4096)

def send_msg(obj):
    data = json.dumps(obj).encode()
    mask = os.urandom(4)
    hdr = bytearray([0x81])
    n = len(data)
    if n < 126:
        hdr.append(0x80 | n)
    elif n < 65536:
        hdr.append(0x80 | 126)
        hdr.extend(struct.pack("!H", n))
    else:
        hdr.append(0x80 | 127)
        hdr.extend(struct.pack("!Q", n))
    hdr.extend(mask)
    s.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def recv_msg():
    def exact(n):
        buf = b""
        while len(buf) < n:
            chunk = s.recv(n - len(buf))
            if not chunk:
                raise EOFError
            buf += chunk
        return buf
    _, b2 = exact(2)
    length = b2 & 0x7F
    if length == 126:
        length = struct.unpack("!H", exact(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", exact(8))[0]
    return json.loads(exact(length).decode())

expr = f"""(async () => {{
  if (window.DeckyBackend?.call) {{
    await window.DeckyBackend.call('loader/reload_plugin', {json.dumps(plugin_name)});
    return 'reloaded via DeckyBackend (loader/reload_plugin)';
  }}
  return 'no reload hook available';
}})()"""

send_msg({
    "id": 1,
    "method": "Runtime.evaluate",
    "params": {"expression": expr, "awaitPromise": True, "returnByValue": True},
})
while True:
    msg = recv_msg()
    if msg.get("id") == 1:
        val = msg.get("result", {}).get("result", {}).get("value")
        err = msg.get("result", {}).get("exceptionDetails")
        if err:
            print("Reload warning:", err.get("text"))
        else:
            print("Result:", val)
        break
PY
echo "==> Done!"
