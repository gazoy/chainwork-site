#!/usr/bin/env bash
# Everything, in order. Run from this directory.
#
#   ./run-all.sh
#
# The negative controls at the end are the part that matters most: they prove
# the suites above them can fail. A green run without them means nothing.
#
# `pipefail` is not decoration. Without it the one pipeline in this script —
# negative.sh into grep — reported grep's status, so the whole anti-vacuity
# layer could fail while this script printed EVERYTHING PASSED and exited 0.
# An audit demonstrated exactly that. Until the status is honest, nothing
# below can be trusted to have run.
set -u
set -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
cd "$HERE"
rc=0
srv=""

# An ephemeral port, not a fixed one. A suite pointed at a fixed port will
# happily test whichever tree is already serving it: a broken tree reported
# ALL PASS when a good one was squatting on 8099.
pick_port() {
  python3 - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
}

ssrv=""
cleanup() { [ -n "$srv" ] && kill "$srv" 2>/dev/null; [ -n "$ssrv" ] && kill "$ssrv" 2>/dev/null; }
trap cleanup EXIT INT TERM

echo "### the arithmetic — pinned known answers, no dependency, no server"
node arith.test.mjs || rc=1

echo
echo "### the mining loop — real control flow on a stub GPU device"
node miner.test.mjs || rc=1

echo
echo "### the whole site as it will be published (links, hosts, policies)"
node site.test.cjs || rc=1

echo
echo "### the read layer (network stubbed, agreement and pinning under test)"
node chain.test.mjs || rc=1

echo
echo "### the money path (every guard made to fire)"
node wallet.test.mjs || rc=1

# The browser suites need the page served over http, because ES modules and
# the content policy both behave differently from a file:// URL.
PORT="$(pick_port)"
(cd "$APP" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
srv=$!
i=0
until curl -sf -o /dev/null "http://127.0.0.1:$PORT/index.html" || [ "$i" -ge 40 ]; do sleep .25; i=$((i+1)); done
if ! curl -sf -o /dev/null "http://127.0.0.1:$PORT/index.html"; then
  echo "FAIL could not serve the page on 127.0.0.1:$PORT — not running the browser suites"
  echo
  echo "SOMETHING FAILED"
  exit 1
fi
# The suites check this against what the server reports, so a green run cannot
# be about a tree other than the one just started.
export SUBJECT_PORT="$PORT"
export SUBJECT_APP="$APP"

echo
echo "### the self-test, against a stub device"
node selftest.test.cjs || rc=1

echo
echo "### the found block and the controls that can destroy it"
node found.test.cjs || rc=1

# The gallery is a page of the SITE, not of the miner directory, and it imports
# the miner's chain module by relative path — so it needs the whole site served,
# not just mine/.
SITE="$(cd "$APP/.." && pwd)"
SPORT="$(pick_port)"
(cd "$SITE" && exec python3 -m http.server "$SPORT" --bind 127.0.0.1 >/dev/null 2>&1) &
ssrv=$!
i=0
until curl -sf -o /dev/null "http://127.0.0.1:$SPORT/coins/index.html" || [ "$i" -ge 40 ]; do sleep .25; i=$((i+1)); done

echo
echo "### the gallery, against real render() output from the contract"
SUBJECT_SITE_URL="http://127.0.0.1:$SPORT" node coins.test.cjs || rc=1
kill "$ssrv" >/dev/null 2>&1; wait "$ssrv" 2>/dev/null

echo
echo "### the page, end to end in Chrome"
node page.test.cjs || rc=1

echo
echo "### two real tabs, one browser context, the real Web Locks API"
node lock.test.cjs || rc=1

echo
echo "### the real shader, compiled and executed (SwiftShader if there is no GPU)"
node gpu.test.cjs || rc=1

cleanup; srv=""

echo
echo "### negative controls — each suite must FAIL with a bug planted"
./negative.sh 2>&1 | grep -v '^Terminated' || rc=1

echo
[ "$rc" -eq 0 ] && echo "EVERYTHING PASSED" || echo "SOMETHING FAILED"
exit "$rc"
