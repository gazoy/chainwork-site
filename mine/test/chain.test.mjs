// Tests for the read layer, with the network stubbed.
//
// What is under test: that no single endpoint is ever believed, that the five
// values of a state read describe ONE moment rather than five, that a lying or
// lagging endpoint cannot lock the page out or drag it backwards, and that a
// malformed or absurd answer stops the page rather than reaching the miner.
//
// The stubs assert the block tag they are given. Without that, an audit found
// that changing "latest" to "earliest" was undetectable by any test here — a
// page reading genesis state would have mined a tip superseded 126 blocks ago.
delete globalThis.Buffer;

import path from "node:path";
import { fileURLToPath } from "node:url";

// Relative by default, so the suite runs wherever the repository is checked
// out; SUBJECT_DIR points it at a deliberately broken copy for the negative
// controls.
const DIR = process.env.SUBJECT_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const W = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const SEL = { tip: "0x2755cd2d", target: "0xd4b83992", height: "0x0ef26743",
              orphanCount: "0xaa3d013c", MAX: "0xd49d5181", mine: "0xe43e322c" };
const GOOD_TIP = "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const HOSTS = ["ethereum-rpc.publicnode.com", "eth.drpc.org", "eth.llamarpc.com", "eth.api.onfinality.io"];

// nodes[host] = { chainId, height, state: {selector}, dead, noHead }
// HISTORY[block] = the chain's state at that block, shared by every node that
// has reached it — set by a test when it wants the past to differ from now.
let nodes = {};
let HISTORY = {};
let tags = [];      // every block tag an eth_call was made with
let aborted = 0;

globalThis.fetch = async (url, opts) => {
  const host = new URL(url).host;
  const n = nodes[host];
  const body = JSON.parse(opts.body);

  if (!n || n.dead) {
    if (opts.signal) {
      // Behave like a black hole: never answer of its own accord, and record
      // that the caller cancelled. It does give up after eight seconds, so a
      // bug that removes the cancellation fails an assertion rather than
      // hanging this suite for ever.
      return new Promise((_, reject) => {
        opts.signal.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); });
        setTimeout(() => reject(new Error("the black hole gave up")), 8000);
      });
    }
    throw new Error("down");
  }

  if (body.method === "eth_chainId") return json(n.chainId ?? "0x1");
  if (body.method === "eth_blockNumber") {
    if (n.noHead) throw new Error("no head");
    return json("0x" + BigInt(n.height).toString(16));
  }
  if (body.method === "eth_call") {
    if (n.callDead) throw new Error("no eth_call here");
    const sel = body.params[0].data;
    const tag = body.params[1];
    tags.push(tag);
    if (tag !== "latest" && !/^0x[0-9a-f]+$/.test(tag)) throw new Error("bad block tag: " + tag);
    const at = tag === "latest" ? null : Number(BigInt(tag));
    // A node cannot serve a block it has not seen. It CAN serve any block it
    // has, and the state at a given block is the same for every node that has
    // it — which is the whole reason pinning works.
    if (at !== null && at > n.height) throw new Error("unknown block " + at);
    const src = at !== null && HISTORY[at] ? HISTORY[at] : n.state;
    return json(src[sel]);
  }
  throw new Error("unexpected method " + body.method);
};

function json(result) {
  return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
}

const chain = await import(DIR + "/chain.mjs");

// A hang is a failure, not a pass that never arrives. A planted bug can easily
// stop a loop ever ending — one of the negative controls does exactly that —
// and without this the suite would sit there until something outside killed it,
// which says nothing at all.
const WATCHDOG = setTimeout(() => {
  console.log("FAIL the suite did not finish within 60 seconds — treating the hang as a failure");
  process.exit(1);
}, 60000);
WATCHDOG.unref?.();

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
async function throws(fn, frag, m) {
  try { await fn(); ok(false, m + " (did not throw)"); }
  catch (e) { ok(e.message.includes(frag), m + (e.message.includes(frag) ? "" : " — got: " + e.message)); }
}

const STATE = { [SEL.tip]: GOOD_TIP, [SEL.target]: W(2n ** 215n), [SEL.height]: W(2),
                [SEL.orphanCount]: W(0), [SEL.MAX]: W(127) };

/// Four honest endpoints at the same height, unless told otherwise.
let base = 26602000;
function honest(over = {}) {
  nodes = {};
  HISTORY = {};
  tags = [];
  // `lastPinned` in the module under test never goes backwards — by design, so
  // the panel cannot appear to un-mine blocks. Each scenario therefore starts
  // above the last, except where going backwards is the thing being tested.
  base += 1000;
  for (const h of HOSTS) nodes[h] = { chainId: "0x1", height: base, state: { ...STATE }, ...(over[h] || {}) };
  return nodes;
}

// --------------------------------------------------- one snapshot, not five

honest();
let st = await chain.readState();
ok(st.tip === GOOD_TIP, "four agreeing endpoints are believed");
ok(st.target === 2n ** 215n, "the target parses");
ok(st.expected === 2n ** 41n, "expected hashes = 2^41 at 2^215");
ok(st.height === 2 && st.max === 127, "height and supply parse");
ok(st.block === base - 1, "the read is pinned one below the agreed head (" + st.block + ")");
ok(new Set(tags).size === 1,
  "all five values were read at ONE explicit block: " + JSON.stringify([...new Set(tags)]));
ok(tags.length === 20, "five values asked of four endpoints each (" + tags.length + " calls)");
ok(tags[0] !== "latest", "and not at \"latest\"");

// The defect A-02/B-5 describes: with five independent reads at "latest", two
// endpoints at the head and two a block behind could settle the tip at one
// height and the target at another. Pinning is what stops it — and the reason
// it works is that the state at a block is the same for everyone who has that
// block, so the laggards are not wrong, only behind.
{
  honest();
  const older = { ...STATE, [SEL.target]: W(2n ** 216n), [SEL.height]: W(1) };
  HISTORY = { [base - 1]: older };
  for (const h of [HOSTS[2], HOSTS[3]]) nodes[h].height = base - 1;  // a block behind
  tags = [];
  st = await chain.readState();
  ok(new Set(tags).size === 1, "with a lagging pair the five reads still share one block");
  ok(st.target === 2n ** 216n && st.height === 1,
    "and every value comes from that one block, not a mixture (target 2^" +
    (st.target.toString(2).length - 1) + ", height " + st.height + ")");
  ok(st.block === base - 1, "which is one below the agreed head");
}

{
  // An endpoint that cannot serve the pinned block is simply one fewer answer,
  // not a disagreement — and two of the others still have to agree.
  honest();
  for (const h of [HOSTS[2], HOSTS[3]]) nodes[h].height = base - 1000;  // far behind
  st = await chain.readState();
  ok(st.block === base - 1,
    "two badly lagging endpoints do not drag the pin down — the head is still what two of them reached (" + st.block + ")");
  ok(st.tip === GOOD_TIP, "and the read succeeds on the two that can serve that block");
}

// ------------------------------------------------------------ the head rule

{
  // One endpoint a hundred blocks ahead must neither move the pin nor lock the
  // page out. This is the regression test for one auditor's own proposed fix,
  // which was to take the maximum.
  honest();
  nodes[HOSTS[0]].height = base + 100;
  tags = [];
  let r100 = null, err100 = null;
  try { r100 = await chain.readState(); } catch (e) { err100 = e; }
  ok(r100 && r100.block === base - 1,
    "a single endpoint 100 ahead does not move the pin (" +
    (r100 ? r100.block : "it threw: " + err100.message) + ")");
  ok(r100 && r100.tip === GOOD_TIP, "and does not lock the page out");
}

{
  // Fewer than two heights: refuse, and leave nothing half-read.
  honest();
  for (const h of HOSTS.slice(1)) nodes[h].noHead = true;
  await throws(() => chain.readState(), "fewer than two endpoints reported a block height",
    "fewer than two heads refuses by name");
}

{
  // Monotonic: the pin never goes backwards, however the endpoints flap.
  honest();
  st = await chain.readState();
  const first = st.block;
  for (const h of HOSTS) nodes[h].height = first - 100;
  await throws(() => chain.readState(), "went backwards", "a pin below the last accepted one refuses");
  for (const h of HOSTS) nodes[h].height = first + 50;
  st = await chain.readState();
  ok(st.block > first, "but a genuinely higher head is accepted (" + first + " → " + st.block + ")");
  base = st.block;
}

// ---------------------------------------------------------------- chain id
//
// Which chain an endpoint is on is asked once and remembered — re-asking on
// every read would double the traffic for an answer that does not change. So
// these cases need a module whose cache is cold, which a fresh import gives.

{
  const fresh = await import(DIR + "/chain.mjs?chainid=1");
  honest();
  // Two endpoints are a testnet behind a mis-routed load balancer, and they
  // return a well-formed lie. Shape-checking cannot catch that; asking which
  // chain they are on can.
  for (const h of [HOSTS[0], HOSTS[1]]) {
    nodes[h].chainId = "0x5";
    nodes[h].state = { ...STATE, [SEL.tip]: W(666) };
  }
  let r = null, err = null;
  try { r = await fresh.readState(); } catch (e) { err = e; }
  ok(r && r.tip === GOOD_TIP,
    "endpoints on another chain are dropped, not merely outvoted" + (r ? "" : " (threw: " + err.message + ")"));
}

{
  const fresh = await import(DIR + "/chain.mjs?chainid=2");
  honest();
  for (const h of HOSTS) nodes[h].chainId = "0x89";
  await throws(() => fresh.readState(), "on Ethereum mainnet",
    "no mainnet endpoints at all refuses by name");
}

// --------------------------------------------------------------- agreement

{
  // A modal answer, not the first repeat: with four endpoints and a split, the
  // first-repeat rule settled on whichever pair happened to be asked together.
  honest();
  nodes[HOSTS[0]].state = { ...STATE, [SEL.tip]: W(1) };
  nodes[HOSTS[1]].state = { ...STATE, [SEL.tip]: W(1) };
  nodes[HOSTS[2]].state = { ...STATE, [SEL.tip]: W(1) };
  st = await chain.readState();
  ok(st.tip === W(1), "the answer three of four give wins");
}

{
  honest();
  nodes[HOSTS[0]].state = { ...STATE, [SEL.tip]: W(1) };
  nodes[HOSTS[1]].state = { ...STATE, [SEL.tip]: W(1) };
  nodes[HOSTS[2]].state = { ...STATE, [SEL.tip]: W(2) };
  nodes[HOSTS[3]].state = { ...STATE, [SEL.tip]: W(2) };
  await throws(() => chain.readState(), "split evenly", "an even split refuses rather than picking");
}

{
  honest();
  for (const h of HOSTS.slice(1)) nodes[h].dead = true;
  await throws(() => chain.readState(), "fewer than two endpoints reported a block height",
    "one live endpoint is not enough");
  ok(aborted > 0, "and the black-holed requests were aborted rather than left in flight (" + aborted + ")");
}

{
  // The agreement rule on its own. All four report a height, so nothing about
  // the head can explain a refusal; only one of them will answer the call.
  // Without the two-must-agree rule, that one endpoint's word would be taken.
  honest();
  for (const h of HOSTS.slice(1)) nodes[h].callDead = true;
  await throws(() => chain.readState(), "no two endpoints agreed",
    "one endpoint answering the call is not enough, however healthy the heads");
}

{
  honest();
  nodes[HOSTS[2]].state = { ...STATE, [SEL.tip]: GOOD_TIP.toUpperCase().replace("0X", "0x") };
  st = await chain.readState();
  ok(st.tip === GOOD_TIP, "upper-case hex agrees with lower-case");
}

// ------------------------------------------------------------------ shapes

for (const bad of ["0x", "0x1234", "not hex", null]) {
  honest();
  for (const h of HOSTS) nodes[h].state = { ...STATE, [SEL.tip]: bad };
  await throws(() => chain.readState(), bad === null ? "" : "shape",
    "refuses a tip of " + JSON.stringify(bad));
}

{
  honest();
  for (const h of HOSTS) nodes[h].state = { ...STATE, [SEL.target]: W(0) };
  await throws(() => chain.readState(), "target read as zero", "refuses a zero target");
}

{
  honest();
  for (const h of HOSTS) nodes[h].state = { ...STATE, [SEL.height]: W(200) };
  await throws(() => chain.readState(), "above supply", "refuses a height above supply");
}

// --------------------------------------------------------- the poll and pin

{
  honest();
  tags = [];
  ok((await chain.readTip()) === GOOD_TIP, "readTip returns the tip");
  ok(tags.every((t) => t === "latest"), "the 20-second poll reads the head, not a pinned block");
  ok(tags.length <= 4, "and asks for nothing but the tip (" + tags.length + " calls)");
}

{
  honest();
  tags = [];
  const r = await chain.readPinnedTip();
  ok(r.tip === GOOD_TIP && typeof r.block === "number", "readPinnedTip returns a tip and its block");
  ok(tags.every((t) => t !== "latest"), "pinned to an explicit block");
}

// --------------------------------------------------------------- constants

ok(chain.CONTRACT === "0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE", "contract address is the deployed one");
ok(chain.CHAIN_ID === "0x1", "chain is mainnet");

// Selectors against literals taken from keccak256 of the signatures. Checked
// against hard-coded values on purpose: comparing the calldata with the
// module's own constant would pass even if every one were wrong.
const WANT = { tip: "0x2755cd2d", target: "0xd4b83992", height: "0x0ef26743",
               orphanCount: "0xaa3d013c", MAX: "0xd49d5181", mine: "0xe43e322c" };
for (const k of Object.keys(WANT)) {
  ok(chain.SEL[k] === WANT[k], "selector for " + k + "() is " + WANT[k] + (chain.SEL[k] === WANT[k] ? "" : " but the module says " + chain.SEL[k]));
}

// ------------------------------------------------------------ the inscription
//
// It is cut into the token for ever, so it is never truncated behind the
// person's back, and anything that would render as something other than what
// was typed is refused by name rather than silently rewritten.

const { noteToBytes32, bytes32ToNote, mineCalldata, noteProblem } = chain;

ok(noteToBytes32("Chainwork genesis").length === 66, "a note encodes to 32 bytes");
ok(bytes32ToNote(noteToBytes32("Chainwork genesis")) === "Chainwork genesis", "a note round-trips");
ok(bytes32ToNote(noteToBytes32("")) === "", "an empty note round-trips");
ok(noteToBytes32("x".repeat(31)) !== null, "31 ASCII characters fit");
ok(noteToBytes32("x".repeat(32)) === null, "32 ASCII characters are refused, not truncated");
ok(noteToBytes32("é".repeat(15)) !== null, "15 two-byte characters fit");
ok(noteToBytes32("é".repeat(16)) === null, "16 two-byte characters are refused (32 bytes)");
ok(noteToBytes32("🪙".repeat(8)) === null, "eight four-byte characters are refused (32 bytes)");
ok(noteToBytes32("🪙".repeat(7)) !== null, "seven four-byte characters fit");

// NFC, so two inscriptions that look identical are the same inscription — and
// so that a decomposed string is not refused for a length the visitor cannot see.
ok(noteToBytes32("éclair") === noteToBytes32("éclair"),
  "a decomposed accent is normalised to the same bytes as a composed one");

// Named refusals.
ok(/surrogate/i.test(noteProblem("hi\uD800there") || ""), "a lone surrogate is refused by name");
ok(/control/i.test(noteProblem("a\u0000b") || ""), "a NUL is refused by name");
ok(/control/i.test(noteProblem("a\u001b[31mb") || ""), "an escape sequence is refused by name");
ok(/direction|bidi/i.test(noteProblem("a‮b") || ""), "a right-to-left override is refused by name");
ok(/direction|bidi/i.test(noteProblem("a⁦b") || ""), "an isolate is refused by name");
ok(noteProblem("Chainwork block 2") === null, "an ordinary inscription has no problem");
ok(noteProblem("café ☕") === null, "accents and emoji are fine");
ok(/\b31\b/.test(noteProblem("x".repeat(32)) || "") && /bytes/.test(noteProblem("x".repeat(32)) || ""), "over-long says so in bytes: " + JSON.stringify(noteProblem("x".repeat(32))));
ok(noteToBytes32("hi\uD800there") === null, "and noteToBytes32 refuses what noteProblem names");

// ------------------------------------------------------------- the calldata

const NONCE = 3948976248971n;
const NOTE = noteToBytes32("Chainwork block 2");
const cd = mineCalldata(NONCE, NOTE);
ok(cd.slice(0, 10) === WANT.mine, "calldata begins with the mine selector");
ok(cd.length === 10 + 128, "calldata is the selector and exactly two words");
ok(BigInt("0x" + cd.slice(10, 74)) === NONCE, "the nonce word decodes to the nonce");
ok("0x" + cd.slice(74) === NOTE, "the second word is the note");
ok(mineCalldata(NONCE, NOTE.toUpperCase().replace("0X", "0x")) === cd, "an upper-case note gives the same calldata");
try { mineCalldata(NONCE, "0x12"); ok(false, "a short note is refused"); }
catch (e) { ok(e.message.includes("32 bytes"), "a short note is refused"); }
try { mineCalldata(NONCE, "0x" + "zz".repeat(32)); ok(false, "a non-hex note is refused"); }
catch (e) { ok(e.message.includes("32 bytes"), "a non-hex note is refused"); }

clearTimeout(WATCHDOG);
console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);
