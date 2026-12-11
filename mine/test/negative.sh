#!/usr/bin/env bash
# Negative controls: prove the test suites can fail.
#
# A test that cannot fail is worse than no test, because it reports green while
# detecting nothing. Each case below plants one bug in a throwaway copy of the
# app, runs the suite that is supposed to catch it, and the control passes only
# if that suite fails ON THE NAMED ASSERTION.
#
# The named assertion matters. An earlier version accepted any failing line,
# and an audit found a control credited to an assertion that had nothing to do
# with the bug planted — the guard it claimed to police was still working.
#
# The mutation count matters too: a mutation that no longer matches the source,
# because the source moved under it, is reported BROKEN rather than quietly
# counted as planted.

set -u
APP="$(cd "$(dirname "$0")/.." && pwd)"
TESTS="$APP/test"
SITE="$(cd "$APP/.." && pwd)"
pass=0; fail=0

pick_port() {
  python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
}

# plant <name> <file> <suite> <expected FAIL text> <python mutation>
#
# `suite` is one of: arith miner chain wallet | page lock selftest found gpu | site
plant() {
  local name="$1" file="$2" suite="$3" want="$4" mut="$5"
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/mine"
  cp -r "$APP"/*.mjs "$APP"/*.wgsl "$APP"/index.html "$APP"/app.css "$dir/mine"/
  # A gallery mutation names a path outside mine/, so lay that out first.
  case "$file" in coins/*) mkdir -p "$dir/coins"; cp -r "$SITE/coins/." "$dir/coins/";; esac
  target="$dir/mine/$file"
  case "$file" in coins/*) target="$dir/$file";; esac

  if ! python3 - "$target" <<PY
import sys
p = sys.argv[1]
s = open(p).read()
before = s
$mut
if s == before:
    sys.exit("MUTATION DID NOT APPLY")
open(p, "w").write(s)
PY
  then
    echo "BROKEN   $name — the mutation no longer matches the source"
    fail=$((fail+1)); rm -rf "$dir"; return
  fi

  local out rc port=""
  case "$suite" in
    arith|miner|chain|wallet)
      out="$(cd "$TESTS" && SUBJECT_DIR="$dir/mine" node "$suite.test.mjs" 2>&1)"; rc=$?
      ;;
    coins)
      # The gallery is a page of its own that imports the miner's chain module,
      # so it needs the site laid out around it.
      cp -r "$SITE/coins" "$dir/coins"
      cp "$SITE/index.html" "$dir/index.html"
      cp "$SITE/CNAME" "$dir/CNAME"
      port="$(pick_port)"
      (cd "$dir" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
      srv2=$!
      i=0
      until curl -sf -o /dev/null "http://127.0.0.1:$port/coins/index.html" || [ "$i" -ge 40 ]; do sleep .25; i=$((i+1)); done
      out="$(cd "$TESTS" && SUBJECT_SITE_URL="http://127.0.0.1:$port" node coins.test.cjs 2>&1)"; rc=$?
      kill "$srv2" >/dev/null 2>&1; wait "$srv2" 2>/dev/null
      ;;
    site)
      # The site suite needs a whole site around the miner, so build the
      # smallest one that is recognisably this site.
      cp "$SITE/index.html" "$dir/index.html"
      cp "$SITE/CNAME" "$dir/CNAME"
      if [ -n "${6:-}" ]; then
        python3 - "$dir/${6}" <<PY
import sys
p = sys.argv[1]
s = open(p).read()
before = s
$7
if s == before:
    sys.exit("SITE MUTATION DID NOT APPLY")
open(p, "w").write(s)
PY
      fi
      out="$(cd "$TESTS" && SUBJECT_SITE="$dir" node site.test.cjs 2>&1)"; rc=$?
      ;;
    *)
      port="$(pick_port)"
      (cd "$dir/mine" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
      local srv=$!
      local i=0
      until curl -sf -o /dev/null "http://127.0.0.1:$port/index.html" || [ "$i" -ge 40 ]; do sleep .25; i=$((i+1)); done
      out="$(cd "$TESTS" && SUBJECT_PORT="$port" SUBJECT_SITE="$dir" node "$suite.test.cjs" 2>&1)"; rc=$?
      kill "$srv" >/dev/null 2>&1; wait "$srv" 2>/dev/null
      ;;
  esac
  rm -rf "$dir"

  local why; why="$(echo "$out" | grep -m1 "^FAIL.*$want")"
  local any; any="$(echo "$out" | grep -m1 '^FAIL')"
  if [ "$rc" -eq 0 ]; then
    fail=$((fail+1))
    printf 'MISSED   %-52s the suite passed with this bug planted\n' "$name"
  elif [ -n "$why" ]; then
    pass=$((pass+1))
    printf 'caught   %-52s %s\n' "$name" "$(echo "$why" | cut -c1-62)"
  elif [ -n "$any" ]; then
    fail=$((fail+1))
    printf 'WRONG    %-52s failed on an unrelated assertion, not %s:\n         %s\n' \
      "$name" "\"$want\"" "$(echo "$any" | cut -c1-90)"
  else
    fail=$((fail+1))
    printf 'BROKEN   %-52s suite errored without a failed assertion:\n         %s\n' \
      "$name" "$(echo "$out" | grep -viE '^(ok|\s*$)' | head -2 | tr '\n' ' ' | cut -c1-110)"
  fi
}

echo "=== negative controls: each suite must FAIL on the named assertion ==="

# --- the arithmetic --------------------------------------------------------

plant "reference keccak broken (one round constant)" keccak-ref.mjs arith \
  "keccak256 of the empty string is 0xc5d2" '
s = s.replace("0x00008082", "0x00008083")'

plant "leq compares the wrong way round" keccak-ref.mjs arith \
  "zero is under one" '
s = s.replace("if (a[i] !== b[i]) return a[i] < b[i];", "if (a[i] !== b[i]) return a[i] > b[i];")'

plant "target packed least-significant word first" job.mjs arith \
  "word 0 takes the FIRST four bytes" '
s = s.replace("w[i] = ((b[i * 4] << 24)", "w[7 - i] = ((b[i * 4] << 24)")'

plant "nonce written at the wrong preimage offset" job.mjs arith \
  "hashing it gives the genesis work hash" '
s = s.replace("const NONCE_AT = 76;", "const NONCE_AT = 75;")'

plant "keccak padding changed to the SHA-3 delimiter" job.mjs arith \
  "the lanes the GPU is given are byte-for-byte" '
s = s.replace("block[PRE_LEN] = 0x01;", "block[PRE_LEN] = 0x06;")'

plant "miner address packed at the wrong offset" job.mjs arith \
  "the miner.s address is at bytes 32" '
s = s.replace("buf.set(hexToBytes(minerHex), 32);", "buf.set(hexToBytes(minerHex), 31);")'

# --- the mining loop -------------------------------------------------------

plant "the nonce advance deleted" miner.mjs miner \
  "every dispatch had a different nonce base" '
s = s.replace("        nonce += BigInt(thisBatch) * BigInt(WORKGROUP);", "")'

plant "the nonce advanced twice, leaving gaps" miner.mjs miner \
  "the searched ranges are contiguous" '
s = s.replace("        nonce += BigInt(thisBatch) * BigInt(WORKGROUP);",
              "        nonce += 2n * BigInt(thisBatch) * BigInt(WORKGROUP);")'

plant "from ignored, so every visitor starts at 0" miner.mjs miner \
  "the start is rounded down to a multiple of 256" '
s = s.replace("let nonce = BigInt(from) & ~0xffn;", "let nonce = 0n;")'

plant "the 256-alignment of the start removed" miner.mjs miner \
  "the start is rounded down to a multiple of 256" '
s = s.replace("let nonce = BigInt(from) & ~0xffn;", "let nonce = BigInt(from);")'

plant "onProgress called after the flag clears" miner.mjs miner \
  "an outside stop.. ends reporting immediately" '
s = s.replace("        if (this.running) {\n          progress({", "        if (true) {\n          progress({")'

plant "re-entrancy guard removed" miner.mjs miner \
  "a second job on a running miner is refused" '
s = s.replace("    if (this.running) throw new Error(\"already mining\");", "")'

plant "per-job callbacks ignored" miner.mjs miner \
  "per-job callback is used in preference" '
s = s.replace("    const progress = onProgress || this.onProgress;", "    const progress = this.onProgress;")'

plant "batch clamped to a constant, not the adapter ceiling" miner.mjs miner \
  "default batch takes the adapter" '
s = s.replace("batch = Math.max(1, Math.min(batch, ceiling));", "batch = Math.max(1, Math.min(batch, 65535));")'

plant "a lost device is kept and reused" miner.mjs miner \
  "the dead device is let go" '
s = s.replace("      this._device = null;\n      this.onError", "      this.onError")'

plant "a failed shader fetch compiled anyway" miner.mjs miner \
  "a 404 on the shader is reported" '
s = s.replace("    if (!res.ok) throw new Error(\"the shader could not be loaded: HTTP \" + res.status);", "")'

# --- the read layer --------------------------------------------------------

plant "one endpoint believed without agreement" chain.mjs chain \
  "one endpoint answering the call is not enough" '
s = s.replace("  if (bestN < 2) throw new Error(\"no two endpoints agreed — not safe to mine on this\");", "")'

plant "reads back to \"latest\" instead of a pinned block" chain.mjs chain \
  "and not at .latest." '
s = s.replace("async function callAt(data, block) {\n  return agreed(\"eth_call\", [{ to: CONTRACT, data }, \"0x\" + block.toString(16)]);",
              "async function callAt(data, block) {\n  return agreed(\"eth_call\", [{ to: CONTRACT, data }, \"latest\"]);")'

plant "the head taken as the maximum" chain.mjs chain \
  "a single endpoint 100 ahead does not move the pin" '
s = s.replace("  const pin = heights[1] - 1;", "  const pin = heights[0] - 1;")'

plant "the monotonic check removed" chain.mjs chain \
  "a pin below the last accepted one refuses" '
s = s.replace("  if (pin < lastPinned) {", "  if (false) {")'

plant "the chain-id check removed" chain.mjs chain \
  "endpoints on another chain are dropped" '
s = s.replace("      chainOk.set(url, String(id).toLowerCase() === CHAIN_ID);", "      chainOk.set(url, true);")'

plant "malformed hex accepted as a tip" chain.mjs chain \
  "refuses a tip of" '
s = s.replace("if (typeof x !== \"string\" || !/^0x[0-9a-fA-F]{64}$/.test(x)) throw new Error(\"shape\");", "")'

plant "a zero target accepted" chain.mjs chain \
  "refuses a zero target" '
s = s.replace("if (target === 0n) throw new Error(\"target read as zero — refusing to mine\");", "")
s = s.replace("    expected: (2n ** 256n) / target,", "    expected: target === 0n ? 0n : (2n ** 256n) / target,")'

plant "an inscription silently truncated" chain.mjs chain \
  "32 ASCII characters are refused, not truncated" '
s = s.replace("  if (noteProblem(text) !== null) return null;", "")
s = s.replace("  out.set(bytes, 0);", "  out.set(bytes.slice(0, 31), 0);")'

plant "a lone surrogate silently replaced" chain.mjs chain \
  "a lone surrogate is refused by name" '
s = s.replace("  if (typeof s.isWellFormed === \"function\" ? !s.isWellFormed() : /[\\uD800-\\uDFFF]/.test(s.replace(/[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]/g, \"\"))) {", "  if (false) {")'

plant "direction overrides allowed through" chain.mjs chain \
  "right-to-left override is refused by name" '
s = s.replace("  const bidi = s.match(", "  const bidi = null; const unusedBidi = s.match(")'

plant "no NFC, so look-alikes differ" chain.mjs chain \
  "decomposed accent is normalised" '
s = s.replace("  return String(text).normalize(\"NFC\");", "  return String(text);")'

plant "wrong selector for mine()" chain.mjs chain \
  "selector for mine.. is 0xe43e322c" '
s = s.replace("mine: \"0xe43e322c\"", "mine: \"0xdeadbeef\"")'

plant "wrong contract address" chain.mjs chain \
  "contract address is the deployed one" '
s = s.replace("0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE", "0x1111111111111111111111111111111111111111")'

plant "timeouts no longer cancel the request" chain.mjs chain \
  "requests were aborted rather than left in flight" '
s = s.replace("  const t = setTimeout(() => ctl.abort(), ms);", "  const t = setTimeout(() => {}, ms);")'

# --- the money path --------------------------------------------------------

plant "the wallet.s own node no longer asked" wallet.mjs wallet \
  "WALLET.s node says the tip moved" '
s = s.replace("      viaWallet(provider, SEL.tip, 4000),", "      Promise.resolve(null),")'

plant "the public read no longer consulted" wallet.mjs wallet \
  "public endpoints say the tip moved" '
s = s.replace("      readPinnedTip().then((r) => r.tip, () => null),", "      Promise.resolve(null),")'

plant "the gas magnitude gate deleted" wallet.mjs wallet \
  "estimate at the orphan figure" '
s = s.replace("    if (est < 160000n) {", "    if (false) {")'

plant "the record written AFTER the send" wallet.mjs wallet \
  "the record exists at the moment the wallet is asked" '
s = s.replace("    const kept = remember(found.tip, { at: Date.now(), nonce: String(found.nonce), miner: who, hash: null });",
              "    const kept = true;")'

plant "the record no longer refuses a second send" wallet.mjs wallet \
  "refuses a second submit for a tip already recorded" '
s = s.replace("    if (prior && !force) {", "    if (false) {")'

plant "a post-broadcast error re-offers the button" wallet.mjs wallet \
  "post-broadcast error does not re-offer" '
s = s.replace("        { allowRetry: false, sent: true }\n      );\n    }\n\n    if (!/^0x[0-9a-fA-F]{64}$/",
              "        { allowRetry: true, sent: true }\n      );\n    }\n\n    if (!/^0x[0-9a-fA-F]{64}$/")'

plant "a malformed transaction hash accepted" wallet.mjs wallet \
  "malformed hash is rejected" '
s = s.replace("    if (!/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {", "    if (false) {")'

plant "the account guard reads the live wallet again" wallet.mjs wallet \
  "sent from found.miner, not from the wallet object" '
s = s.replace("  const who = String(found.miner || wallet.address).toLowerCase();", "  const who = String(wallet.address).toLowerCase();")'

plant "found is not cleared on a tip refusal" wallet.mjs wallet \
  "refuses when the tip has moved" '
s = s.replace("          { clearFound: true, allowRetry: false }\n        );\n      }\n    }",
              "          { clearFound: false, allowRetry: true }\n        );\n      }\n    }")'

plant "sends to an address other than the contract" wallet.mjs wallet \
  "sends to the Chainwork contract and nowhere else" '
s = s.replace("        params: [{ from: who, to: CONTRACT, data, gas: limit }],",
              "        params: [{ from: who, to: \"0x2222222222222222222222222222222222222222\", data, gas: limit }],")'

plant "no lock, so two tabs can both submit" wallet.mjs wallet \
  "concurrent submission is refused" '
s = s.replace("  if (typeof navigator !== \"undefined\" && navigator.locks && navigator.locks.request) {", "  if (false) {")'

plant "an orphan receipt reported as a mint" wallet.mjs wallet \
  "minted nothing reports orphaned" '
s = s.replace("      const minted = Array.isArray(r.logs) && r.logs.length >= 2;", "      const minted = true;")'

# --- the page --------------------------------------------------------------

plant "a text box that could feed the miner a tip" index.html page \
  "only input on the page is the inscription" '
s = s.replace("<p class=\"log\" id=\"s-log\"></p>",
              "<p class=\"log\" id=\"s-log\"></p>\n    <p><input type=\"text\" id=\"s-tip-override\"></p>")'

plant "mining unlocked before the self-test" app.mjs page \
  "start is disabled before the self-test" '
s = s.replace("  const ready = gatePassed && addrPassed && onChain && state && state.height < state.max && !found;",
              "  const ready = true;")'

plant "the chain panel filled from a constant" app.mjs page \
  "the tip came from the chain" '
s = s.replace("  $(\"s-tip\").textContent = state.tip;", "  $(\"s-tip\").textContent = \"0x\" + \"11\".repeat(32);")'

plant "the gambler.s-fallacy countdown restored" app.mjs page \
  "no .to go. countdown at all" '
s = s.replace("      \" on average — and that figure does not come down as you go, because every hash is an independent attempt\" +",
              "      \" on average, so roughly \" + durStr((Number(minedExpected) - Number(hashes)) / rate) + \" to go\" +")'

plant "the work figure rounded down again" app.mjs page \
  "given to a decimal place" '
s = s.replace("  return \"2^\" + (bits + frac).toFixed(1);", "  return \"2^\" + bits;")'

plant "the two work figures allowed to diverge" app.mjs page \
  "work figure agrees in both places" '
s = s.replace("  $(\"k-work\").textContent = \"about \" + powStr(state.expected);",
              "  $(\"k-work\").textContent = \"about 2^99.9\";")'

plant "the tip poll switched off (20 s to 20000 s)" app.mjs page \
  "someone mined this block. survives" '
s = s.replace("  }, 20000);", "  }, 20000000);")'

plant "the tip poll never stops the search" app.mjs page \
  "someone mined this block. survives" '
s = s.replace("    if (now !== minedTip) {", "    if (false) {")'

# --- the self-test ---------------------------------------------------------

plant "the self-test CPU re-hash removed" app.mjs selftest \
  "wrong nonce fails, naming both" '
s = s.replace("    if (nonce !== GATE.nonce) {", "    if (false) {")'

plant "the self-test window unbounded" app.mjs selftest \
  "FAILS rather than running for ever" '
s = s.replace("        if (at > GATE.nonce + GATE.window) { overshot = true; miner.stop(); }", "")'

plant "the second pass skipped" app.mjs selftest \
  "pass 2 reports using the visitor" '
s = s.replace("    await runAddressPass(card);", "    addrPassed = true;")'

# --- the found block -------------------------------------------------------

plant "the onFound CPU re-verification removed" app.mjs found \
  "re-computed here, not the GPU" '
s = s.replace("    const h = keccak256Short(preimage(minedTip, minedBy, nonce));",
              "    const h = hexToBytes(\"0x\" + \"00\".repeat(32));")'

plant "the CPU re-hash fed the wrong address" app.mjs found \
  "re-computed here, not the GPU" '
s = s.replace("    const h = keccak256Short(preimage(minedTip, minedBy, nonce));",
              "    const h = keccak256Short(preimage(minedTip, \"0x1111111111111111111111111111111111111111\", nonce));")'

plant "Start left enabled while a block waits" app.mjs found \
  "Start is disabled while an unsubmitted block" '
s = s.replace("  const ready = gatePassed && addrPassed && onChain && state && state.height < state.max && !found;",
              "  const ready = gatePassed && addrPassed && onChain && state && state.height < state.max;")'

plant "a failed refresh no longer stops Start" app.mjs found \
  "failed read leaves Start disabled" '
s = s.replace("  if (!(await refresh())) {", "  if (false) {")'

plant "the inscription counted in characters" app.mjs found \
  "counts as 4 bytes" '
s = s.replace("  const n = noteBytes(text);", "  const n = [...text].length;")'

plant "a lost device left mining unlocked" app.mjs found \
  "lost device re-locks mining" '
s = s.replace("        gatePassed = false;\n        addrPassed = false;", "")'

plant "the found block not kept across a reload" app.mjs found \
  "survives a reload of the tab" '
s = s.replace("    sessionStorage.setItem(KEEP, JSON.stringify({ ...found, nonce: String(found.nonce) }));", "")'

# --- the gallery -----------------------------------------------------------

plant "a coin injected as markup instead of an image" coins/coins.mjs coins \
  "injected into the page as markup" '
s = s.replace("  faces.appendChild(img);",
              "  faces.appendChild(img); faces.insertAdjacentHTML(\"beforeend\", decodeString(obv.result));")'

plant "the reverse drawn from the obverse" coins/coins.mjs coins \
  "picture changes to the reverse" '
s = s.replace("reverse: svgDataUri(decodeString(rev.result))", "reverse: svgDataUri(decodeString(obv.result))")'

plant "the coins read at latest, not at one block" coins/coins.mjs coins \
  "pinned to one explicit block" '
s = s.replace("    agreedCallAt(callOne(SEL.ownerOf, id), block),", "    agreedCallAt(callOne(SEL.ownerOf, id), block + 1),")'

plant "the obverse recomputed on every flip" coins/coins.mjs coins \
  "computed once per coin" '
s = s.replace("    img.src = uris[showing];",
              "    singleCallAt(callOne(SEL.render, id), block).then((r) => { img.src = svgDataUri(decodeString(r.result)); });")'

plant "the count taken from the number of cards" coins/coins.mjs coins \
  "count comes from the chain" '
s = s.replace("  $(\"count\").textContent = height + \" of \" + max + \" mined\";",
              "  $(\"count\").textContent = \"many of \" + max + \" mined\";")'

# --- the site -------------------------------------------------------------

plant "the canonical moved to www" index.html site \
  "canonical does not use www" '
s = s.replace("https://chainwork.art/mine/", "https://www.chainwork.art/mine/")'

plant "rel=noopener dropped from an external link" index.html site \
  "rel=noopener" '
s = s.replace("target=\"_blank\" rel=\"noopener\">verified", "target=\"_blank\">verified")'

plant "an off-site script added to the miner page" index.html site \
  "loads no off-site script" '
s = s.replace("<script type=\"module\" src=\"./app.mjs\"></script>",
              "<script src=\"https://cdn.example.com/x.js\"></script>\n<script type=\"module\" src=\"./app.mjs\"></script>")'

plant "an inline style the page.s own policy forbids" index.html site \
  "no inline style attributes" '
s = s.replace("<h1>Mine</h1>", "<h1 style=\"color:red\">Mine</h1>")'

plant "a link to a file that is not there" index.html site \
  "exists" '
s = s.replace("<link rel=\"stylesheet\" href=\"./app.css\">", "<link rel=\"stylesheet\" href=\"./missing.css\">")'

plant "a second, wrong contract address on the page" index.html site \
  "names only the deployed contract" '
s = s.replace("<h1>Mine</h1>", "<h1>Mine</h1><p>0x1234567890abcdef1234567890abcdef12345678</p>")'

echo
echo "controls caught: $pass    missed, wrong or broken: $fail"
[ "$fail" -eq 0 ] || exit 1
