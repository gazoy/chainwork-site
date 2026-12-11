// The two-tab test, done properly.
//
// The unit test for this uses a hand-written stand-in for navigator.locks in a
// single Node process, which proves the code calls a lock but not that the
// browser's lock does what is wanted. This runs the real Web Locks API in a
// real browser, in TWO PAGES OF ONE CONTEXT — which is what actually shares
// locks and storage. Two separate contexts, or two browser profiles, share
// neither and would pass vacuously whatever the code did.
const { chromium } = require("playwright");
const { stubChain, W: HW } = require("./harness.cjs");

const W = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const SEL = { tip: "0x2755cd2d", target: "0xd4b83992", height: "0x0ef26743",
              orphanCount: "0xaa3d013c", MAX: "0xd49d5181" };
const TIP = "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const ME = "0x0ac996f181c83e9900fcd72d62040ef16f8f848d";
const PORT = process.env.SUBJECT_PORT || "8099";

// A hang is a failure, not a pass that never arrives. Without this a change
// that makes the page wait forever would sit here until something outside
// killed it, and a killed run says nothing.
const WATCHDOG = setTimeout(() => {
  console.log("FAIL the suite did not finish within 90 seconds — treating the hang as a failure");
  process.exit(1);
}, 90000);
WATCHDOG.unref?.();

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

// Drives wallet.mjs's submit() inside the page, with a provider that hangs on
// eth_sendTransaction until told to finish, so both tabs are genuinely
// in flight at the same time.
const DRIVE = ({ me, tip }) => {
  window.__sent = 0;
  window.__release = null;
  const provider = {
    request: async ({ method }) => {
      if (method === "eth_chainId") return "0x1";
      if (method === "eth_accounts") return [me];
      if (method === "eth_estimateGas") return "0x3d090";
      if (method === "eth_sendTransaction") {
        window.__sent++;
        return new Promise((r) => { window.__release = () => r("0x" + "ab".repeat(32)); });
      }
      throw new Error("unexpected " + method);
    },
  };
  window.__prov = provider;
  window.__me = me;
  window.__go = async () => {
    const { submit } = await import("./wallet.mjs");
    const found = { nonce: 612340447747n, hash: tip, tip, miner: me };
    try {
      const r = await submit({ provider, address: me }, found, "0x" + "00".repeat(32));
      return { result: "sent", hash: r.hash };
    } catch (e) {
      return { result: "refused", message: e.message };
    }
  };
};

(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  const context = await browser.newContext();

  await stubChain(context, { tip: TIP, target: W(2n ** 255n), height: 2 });

  const url = "http://127.0.0.1:" + PORT + "/index.html";
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) {
    await p.goto(url, { waitUntil: "domcontentloaded" });
    await p.evaluate(DRIVE, { me: ME, tip: TIP });
  }

  ok(await a.evaluate(() => "locks" in navigator && typeof navigator.locks.request === "function"),
    "the browser really has the Web Locks API (otherwise this test proves nothing)");

  // Tab A gets in first and hangs inside the wallet.
  const first = a.evaluate(() => window.__go());
  await a.waitForFunction(() => window.__sent === 1, { timeout: 10000 });

  // Tab B now tries the same block while A still holds the lock. Deliberately
  // not awaited first: if the lock were missing, B would reach the wallet and
  // sit in it, and awaiting would hang rather than report. The thing that
  // matters — whether a second transaction was offered to a wallet — is read
  // off __sent, so a missing lock fails an assertion instead of stalling.
  const second = b.evaluate(() => window.__go());
  await new Promise((r) => setTimeout(r, 1000));
  const bSent = await b.evaluate(() => window.__sent);
  ok(bSent === 0, "the second tab offered the wallet nothing while the lock was held (sent " + bSent + ")");

  const outcome = await Promise.race([
    second,
    new Promise((r) => setTimeout(() => r({ result: "still waiting" }), 3000)),
  ]);
  ok(outcome.result === "refused", "the second tab was refused rather than queued or sent (" + outcome.result + ")");
  ok(/already submitting/.test(outcome.message || ""), "it says why: " + JSON.stringify(outcome.message));

  // Let A finish, then B must be able to try again — the lock releases.
  await a.evaluate(() => window.__release());
  const firstResult = await first;
  ok(firstResult.result === "sent", "the first tab completed");

  // The lock has been released. The second tab must now be refused by the
  // RECORD of what the first tab sent — which is the whole point of writing it
  // before the send: a Web Lock dies with its tab and the transaction does not.
  await b.evaluate(() => { window.__sent = 0; });
  const third = await b.evaluate(() => window.__go());
  ok(third.result === "refused", "with the lock released the second tab is refused by the record (" + third.result + ")");
  ok(/already sent/.test(third.message || ""), "and told which transaction: " + JSON.stringify(third.message));
  ok((await b.evaluate(() => window.__sent)) === 0, "and it offered the wallet nothing");

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
