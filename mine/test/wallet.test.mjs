// Tests for the submit path. This is the code that spends money, so each guard
// is tested by making it fire and checking that NOTHING was sent — and the
// happy path is checked byte for byte, because the only transaction this page
// may ever build is mine(nonce, note) to one address.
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
              orphanCount: "0xaa3d013c", MAX: "0xd49d5181" };
const TIP = "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const TIP2 = "0x0000000000aaaaaa0494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const CONTRACT = "0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE";
const ME = "0x0ac996f181c83e9900fcd72d62040ef16f8f848d";
const HOSTS = ["ethereum-rpc.publicnode.com", "eth.drpc.org", "eth.llamarpc.com", "eth.api.onfinality.io"];

// The public endpoints, which the submit path now consults only as a second
// source alongside the wallet's own node.
let publicTip = TIP;
let publicHeight = 26602000;

globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  if (body.method === "eth_chainId") return json("0x1");
  if (body.method === "eth_blockNumber") return json("0x" + BigInt(publicHeight).toString(16));
  const sel = body.params[0].data;
  const map = { [SEL.tip]: publicTip, [SEL.target]: W(2n ** 215n), [SEL.height]: W(2),
                [SEL.orphanCount]: W(0), [SEL.MAX]: W(127) };
  return json(map[sel]);
};
function json(result) {
  return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result }) };
}

// A localStorage that behaves, and a Web Locks stand-in — the real one is
// tested for real, in a real browser with two real tabs, in lock.test.cjs.
let store = {};
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
});
let held = false;
Object.defineProperty(globalThis.navigator, "locks", {
  configurable: true,
  value: {
    request: async (name, o, fn) => {
      if (held && o.ifAvailable) return fn(null);
      held = true;
      try { return await fn({ name }); } finally { held = false; }
    },
  },
});

const { submit, Refused, follow } = await import(DIR + "/wallet.mjs");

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

// --------------------------------------------------------------- the wallet
//
// A scriptable provider. `walletTip` is what the wallet's own node reports, so
// it can be made to differ from the public endpoints — which is the finding
// the whole of this rewrite exists for.

let sent = [];
let txs = [];
let walletTip = TIP;
let walletTarget = W(2n ** 215n);
let estimate = "0x3209c";  // 205,004
let recordAtSend = null;

function provider(over = {}) {
  return {
    request: async ({ method, params }) => {
      sent.push(method);
      if (over[method]) return over[method](params);
      switch (method) {
        case "eth_chainId": return "0x1";
        case "eth_accounts": return [ME];
        case "eth_getTransactionCount": return "0x5";
        case "eth_call": {
          const sel = params[0].data;
          if (sel === SEL.tip) return walletTip;
          if (sel === SEL.target) return walletTarget;
          throw new Error("unexpected eth_call " + sel);
        }
        case "eth_estimateGas": return estimate;
        case "eth_sendTransaction":
          recordAtSend = store["chainwork:sent:" + TIP] || null;
          txs.push(params[0]);
          return "0x" + "cd".repeat(32);
      }
      throw new Error("unexpected method " + method);
    },
  };
}

const FOUND = {
  nonce: 3948976248971n,
  hash: "0x00000000002e1bebb7bcfb8605c667df2c9b8330ea242cda0acd12b256ac8607",
  tip: TIP,
  miner: ME,
};
const NOTE = "0x" + "00".repeat(32);

function reset() {
  sent = []; txs = []; store = {}; recordAtSend = null;
  walletTip = TIP; walletTarget = W(2n ** 215n); publicTip = TIP; estimate = "0x3209c";
}

/// Clears only what was observed, never the scenario — an earlier version
/// reset the whole world here and so silently tested the happy path four
/// times while reporting that four guards had failed to fire.
async function refuses(wallet, frag, m, { found = FOUND, note = NOTE, opts = {}, expect = {} } = {}) {
  sent = []; txs = []; recordAtSend = null;
  if (expect.preStore) store["chainwork:sent:" + found.tip] = JSON.stringify(expect.preStore);
  try {
    await submit(wallet, found, note, opts);
    ok(false, m + " (it SENT)");
  } catch (e) {
    const quiet = txs.length === 0;
    const matched = e.message.includes(frag);
    let extra = true, why = "";
    if (expect.clearFound !== undefined && e.clearFound !== expect.clearFound) {
      extra = false; why = " — clearFound was " + e.clearFound;
    }
    if (expect.allowRetry !== undefined && e.allowRetry !== expect.allowRetry) {
      extra = false; why = " — allowRetry was " + e.allowRetry;
    }
    ok(matched && quiet && extra,
      m + (matched ? (quiet ? (extra ? "" : why) : " — BUT IT SENT") : " — got: " + e.message));
  }
}

// ------------------------------------------------------- the original guards

reset();
await refuses({ provider: provider({ eth_chainId: () => "0x89" }), address: ME },
  "not on Ethereum mainnet", "refuses a wallet on the wrong chain");

reset();
await refuses({ provider: provider({ eth_accounts: () => ["0x1111111111111111111111111111111111111111"] }), address: ME },
  "it was mined for", "refuses when the wallet switched account");

{
  reset();
  walletTip = TIP2; publicTip = TIP2;
  await refuses({ provider: provider(), address: ME }, "someone else mined this block",
    "refuses when the tip has moved", { expect: { clearFound: true, allowRetry: false } });
}

{
  reset();
  walletTarget = W(2n ** 100n);
  await refuses({ provider: provider(), address: ME }, "no longer beats the target",
    "refuses when difficulty outran the hash", { expect: { clearFound: true } });
}

reset();
await refuses({ provider: provider({ eth_estimateGas: () => { throw new Error("execution reverted: BadWork"); } }), address: ME },
  "rejected this before any gas was spent", "refuses when the contract would revert",
  { expect: { clearFound: true, allowRetry: false } });

reset();
await refuses({ provider: provider(), address: ME }, "note must be 32 bytes",
  "refuses a malformed note", { note: "0xdead" });

// ------------------------------------------------- the findings this closes
//
// B-1: the wallet's own node is the one that will broadcast. If it says the tip
// has moved, it does not matter that all four public endpoints agree it has
// not — they are what the visitor has been mining on, and lag is ordinary.

{
  reset();
  walletTip = TIP2;     // the broadcasting node knows
  publicTip = TIP;      // the four the page mined on do not
  await refuses({ provider: provider(), address: ME },
    "your wallet's own node",
    "refuses when the WALLET's node says the tip moved although the public endpoints agree it has not",
    { expect: { clearFound: true, allowRetry: false } });
}

{
  // And the other way round: a public read that has moved on is believed too.
  reset();
  walletTip = TIP;
  publicTip = TIP2;
  await refuses({ provider: provider(), address: ME }, "the public endpoints",
    "refuses when the public endpoints say the tip moved although the wallet's node has not");
}

{
  // A transport that cannot serve eth_call at all is "could not check", not a
  // refusal — a hardware wallet or a WalletConnect bridge may be like that.
  reset();
  const p = provider({ eth_call: () => { throw new Error("method not supported"); } });
  const r = await submit({ provider: p, address: ME }, FOUND, NOTE);
  ok(txs.length === 1, "a wallet that cannot serve eth_call still submits, on the pinned public read");
  ok(r.hash === "0x" + "cd".repeat(32), "and returns the hash");
}

{
  // But if NEITHER source will answer, nothing is sent.
  reset();
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("down"); };
  const p = provider({ eth_call: () => { throw new Error("method not supported"); } });
  try {
    await submit({ provider: p, address: ME }, FOUND, NOTE);
    ok(false, "refuses when no source can say what the tip is (it SENT)");
  } catch (e) {
    ok(/no way to tell/.test(e.message) && txs.length === 0,
      "refuses when no source can say what the tip is");
  }
  globalThis.fetch = savedFetch;
}

// D-7: the estimate's own magnitude tells an orphan from a mint, for free.

{
  reset();
  estimate = "0x1e9ba";   // 125,354 — the measured orphan path
  await refuses({ provider: provider(), address: ME }, "has already decided this work is behind the tip",
    "refuses an estimate at the orphan figure (125,354)", { expect: { clearFound: true, allowRetry: false } });
}

{
  reset();
  estimate = "0x3209c";   // 204,956 — about what a block that lands costs
  const r = await submit({ provider: provider(), address: ME }, FOUND, NOTE);
  ok(txs.length === 1, "accepts an estimate at the figure a block that lands costs");
  ok(BigInt(txs[0].gas) === (BigInt(estimate) * 12n) / 10n,
    "and asks for that plus a fifth: " + BigInt(estimate) + " → " + BigInt(txs[0].gas));
}

{
  reset();
  estimate = "0x7a120";   // 500,000
  let asked = "";
  const r = await submit({ provider: provider(), address: ME }, FOUND, NOTE,
    { confirm: async (q) => { asked = q; return true; } });
  ok(/500000/.test(asked), "warns above 400,000 rather than refusing: " + asked.slice(0, 60) + "…");
  ok(txs.length === 1, "and sends once confirmed");
}

{
  reset();
  estimate = "0x7a120";
  try {
    await submit({ provider: provider(), address: ME }, FOUND, NOTE, { confirm: async () => false });
    ok(false, "a declined high-gas warning sends nothing (it SENT)");
  } catch (e) {
    ok(txs.length === 0 && /higher than expected/.test(e.message), "a declined high-gas warning sends nothing");
  }
}

// The record: written before the send, and it is what stops the second fee.

{
  reset();
  await submit({ provider: provider(), address: ME }, FOUND, NOTE);
  ok(recordAtSend !== null, "the record exists at the moment the wallet is asked to send");
  const rec = JSON.parse(recordAtSend);
  ok(rec.nonce === String(FOUND.nonce) && rec.miner === ME, "and it names the nonce and the address");
  ok(JSON.parse(store["chainwork:sent:" + TIP]).hash === "0x" + "cd".repeat(32),
    "the hash is stamped on afterwards");
}

reset();
await refuses({ provider: provider(), address: ME }, "was already sent from this browser",
  "refuses a second submit for a tip already recorded",
  { expect: { preStore: { at: Date.now(), nonce: "1", miner: ME, hash: "0x" + "ab".repeat(32) }, allowRetry: false } });

{
  // The visitor may override it, but only deliberately.
  reset();
  store["chainwork:sent:" + TIP] = JSON.stringify({ at: Date.now(), nonce: "1", miner: ME, hash: null });
  const r = await submit({ provider: provider(), address: ME }, FOUND, NOTE, { force: true });
  ok(txs.length === 1, "an explicit override may still send");
}

// A wallet that breaks AFTER broadcasting: the button must not come back.

{
  reset();
  const p = provider({
    eth_sendTransaction: (params) => {
      recordAtSend = store["chainwork:sent:" + TIP] || null;
      txs.push(params[0]);                 // it DID go out
      throw new Error("Request timed out");
    },
  });
  try {
    await submit({ provider: p, address: ME }, FOUND, NOTE);
    ok(false, "a post-broadcast error is reported (it returned)");
  } catch (e) {
    ok(e.allowRetry === false, "a post-broadcast error does not re-offer the button");
    ok(e.sent === true, "and says the transaction may be on the network");
    ok(store["chainwork:sent:" + TIP] !== undefined, "and keeps the record, so a retry is refused");
  }
}

{
  // Only an explicit rejection clears the record and offers the button again.
  reset();
  const p = provider({
    eth_sendTransaction: () => { const e = new Error("User rejected the request."); e.code = 4001; throw e; },
  });
  try {
    await submit({ provider: p, address: ME }, FOUND, NOTE);
    ok(false, "a rejection is reported (it returned)");
  } catch (e) {
    ok(e.allowRetry === true, "a wallet rejection does re-offer the button");
    ok(store["chainwork:sent:" + TIP] === undefined, "and clears the record");
  }
}

{
  reset();
  const p = provider({ eth_sendTransaction: () => "not a hash" });
  try {
    await submit({ provider: p, address: ME }, FOUND, NOTE);
    ok(false, "a malformed hash is rejected (it returned)");
  } catch (e) {
    ok(/instead of a transaction hash/.test(e.message) && e.allowRetry === false,
      "a malformed transaction hash is refused and the button stays dead");
  }
}

// A pending transaction on the account is a warning, not a gate.

{
  reset();
  const p = provider({ eth_getTransactionCount: (params) => (params[1] === "pending" ? "0x6" : "0x5") });
  let asked = "";
  await submit({ provider: p, address: ME }, FOUND, NOTE, { confirm: async (q) => { asked = q; return true; } });
  ok(/waiting to be mined/.test(asked), "an unmined transaction on the account is a warning");
  ok(txs.length === 1, "and sending is still allowed once confirmed");
}

// --------------------------------------------------------- the happy path

{
  reset();
  const r = await submit({ provider: provider(), address: ME }, FOUND, NOTE);
  const tx = txs[0];
  ok(r.hash === "0x" + "cd".repeat(32), "returns the transaction hash");
  ok(tx.to === CONTRACT, "sends to the Chainwork contract and nowhere else");
  ok(tx.from === ME, "sends from the address the block was mined for");
  ok(tx.data.slice(0, 10) === "0xe43e322c", "calls mine(uint256,bytes32)");
  ok(BigInt("0x" + tx.data.slice(10, 74)) === FOUND.nonce, "carries the found nonce");
  ok(tx.data.length === 2 + 8 + 128, "carries nothing beyond nonce and note");
  ok(!/^0x0/.test(tx.gas) || tx.gas === "0x0", "gas is hex with no leading zeros: " + tx.gas);
  ok(!sent.includes("eth_sign") && !sent.includes("personal_sign") && !sent.includes("eth_signTypedData_v4"),
    "asks for no signature but the transaction itself");
}

{
  // The address comes from the block, not from the live wallet object: a wallet
  // switched mid-run must not invalidate work that is good for the address that
  // earned it.
  reset();
  let threw = null;
  try {
    await submit({ provider: provider(), address: "0x2222222222222222222222222222222222222222" }, FOUND, NOTE);
  } catch (e) { threw = e.message; }
  ok(txs.length === 1 && txs[0].from === ME,
    "the transaction is sent from found.miner, not from the wallet object" +
    (txs.length ? "" : " (it refused instead: " + threw + ")"));
}

// Ordering: nothing reaches the wallet's signing prompt before the chain checks.

{
  reset();
  walletTip = TIP2;
  try { await submit({ provider: provider(), address: ME }, FOUND, NOTE); } catch {}
  ok(!sent.includes("eth_estimateGas"), "a moved tip stops it before the gas estimate");
}

// The lock, in its proper scope: it covers the run, not the life of the
// transaction. Two real tabs are tested for real in lock.test.cjs.

{
  reset();
  let release;
  const slow = provider({ eth_sendTransaction: (p) => new Promise((r) => { txs.push(p); release = () => r("0x" + "ef".repeat(32)); }) });
  const first = submit({ provider: slow, address: ME }, FOUND, NOTE);
  await new Promise((r) => setTimeout(r, 30));
  try {
    await submit({ provider: provider(), address: ME }, FOUND, NOTE);
    ok(false, "the lock let a second submission through");
  } catch (e) {
    ok(/already submitting/.test(e.message), "a concurrent submission is refused");
  }
  release();
  ok((await first).hash === "0x" + "ef".repeat(32), "the first submission still completes");
}

// ------------------------------------------------------------ what became of it

{
  const receipt = { blockNumber: "0x1", status: "0x1", logs: [{}, {}] };
  const r = await follow({ provider: { request: async () => receipt } }, "0x" + "cd".repeat(32));
  ok(r.state === "minted", "a receipt with a mint reports minted");
}
{
  const receipt = { blockNumber: "0x1", status: "0x1", logs: [{}] };
  const r = await follow({ provider: { request: async () => receipt } }, "0x" + "cd".repeat(32));
  ok(r.state === "orphaned", "a successful transaction that minted nothing reports orphaned, not success");
}
{
  const r = await follow({ provider: { request: async () => null } }, "0x" + "cd".repeat(32),
    { everyMs: 1, forMs: 20 });
  ok(r.state === "pending", "and an unmined transaction reports pending rather than claiming either");
}

clearTimeout(WATCHDOG);
console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);
