#!/bin/sh
# Dom smoke test: build the real binary, serve it on a scratch SQLite DB at a
# free port, then drive a headless Chromium over CDP (tests/dom/run.mjs).
#
# Prints SKIP and exits 0 when no chromium binary is present, unless
# LOOM_REQUIRE_CHROME=1 (CI sets it), which turns a missing browser into a
# failure so the gate cannot silently pass. Any failed assertion exits
# non-zero. Never touches the production database and never binds 18090.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "FAIL: node is required for the DOM test" >&2
  exit 1
fi

CHROME=$(node tests/dom/run.mjs --which-chrome 2>/dev/null || true)
if [ -z "${CHROME:-}" ]; then
  # CI sets LOOM_REQUIRE_CHROME=1: a missing browser there means the gate is
  # broken, so fail loudly instead of reporting a vacuous pass. Local dev keeps
  # the friendly SKIP (the browser is optional on a workstation).
  if [ "${LOOM_REQUIRE_CHROME:-0}" = "1" ]; then
    echo "FAIL: LOOM_REQUIRE_CHROME=1 but no chromium binary found (install chromium/chrome or set LOOM_CHROME)" >&2
    exit 1
  fi
  echo "SKIP: no chromium binary found (set LOOM_CHROME, or install chromium/chrome; LOOM_REQUIRE_CHROME=1 makes this fail)"
  exit 0
fi

# Chromium profiles must live where a snap-confined browser can write:
# generic /tmp is private to the snap, so use the user cache by default
# (LOOM_TMPDIR overrides, e.g. /tmp/opencode on this host). The harness
# deletes the profile on success.
BASE="${LOOM_TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}}"
mkdir -p "$BASE"
SCRATCH=$(mktemp -d "$BASE/loom-dom.XXXXXX")
SERVER_PID=
STATUS=0

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "building loom..."
if ! go build -o "$SCRATCH/loom" ./cmd/loom; then
  echo "FAIL: go build failed" >&2
  exit 1
fi

PORT=$(node -e 'const net = require("node:net"); const s = net.createServer(); s.unref(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
if [ -z "$PORT" ]; then
  echo "FAIL: could not allocate a free port" >&2
  exit 1
fi

echo "starting loom on 127.0.0.1:$PORT (scratch db $SCRATCH/loom.db)"
"$SCRATCH/loom" --addr "127.0.0.1:$PORT" --data "$SCRATCH/loom.db" --web "$ROOT/web" \
  >"$SCRATCH/server.log" 2>&1 &
SERVER_PID=$!

READY=0
i=0
while [ "$i" -lt 150 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "FAIL: server exited during startup" >&2
    cat "$SCRATCH/server.log" >&2
    exit 1
  fi
  if node -e 'fetch(process.argv[1]).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))' "http://127.0.0.1:$PORT/" 2>/dev/null; then
    READY=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$READY" -ne 1 ]; then
  echo "FAIL: server never answered HTTP 200 on 127.0.0.1:$PORT" >&2
  cat "$SCRATCH/server.log" >&2
  exit 1
fi

echo "server ready (pid $SERVER_PID)"
set +e
node "$ROOT/tests/dom/run.mjs" --url "http://127.0.0.1:$PORT" --chrome "$CHROME" --tmp "$SCRATCH"
STATUS=$?
set -e

cleanup
SERVER_PID=

if [ "$STATUS" -ne 0 ]; then
  echo ""
  echo "server log (tail):"
  tail -n 40 "$SCRATCH/server.log" 2>/dev/null || true
  echo "artifacts kept in $SCRATCH (screenshot, chromium profile, scratch db)"
  exit "$STATUS"
fi

rm -rf "$SCRATCH"
echo "PASS: DOM test"
