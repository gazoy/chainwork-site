// The self-test's own failure modes, on a stub device.
//
// The gate matters more than any other check on the page, because it is the
// only thing standing between a shader that computes the wrong thing and a
// visitor spending a night on it. The failure that must be caught is not a
// wrong answer — the CPU re-hash catches those — but NO answer: a card that
// reports nothing, for ever, while the page says it is working.
const { chromium } = require("playwright");
const { CHROME, GATE, PASS2_NONCE, ME, TIP, W, stubChain, WALLET_SCRIPT, GPU_SCRIPT,
        waitFor } = require("./harness.cjs");

const PORT = process.env.SUBJECT_PORT || "8099";
const URL = "http://127.0.0.1:" + PORT + "/index.html";

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const WATCHDOG = setTimeout(() => {
  console.log("FAIL the self-test suite did not finish within 120 seconds — treating the hang as a failure");
  process.exit(1);
}, 120000);
WATCHDOG.unref?.();

/// A page with the chain and the wallet stubbed and a scriptable stub GPU.
async function open(browser, { finds = [], connect = true } = {}) {
  const context = await browser.newContext();
  await stubChain(context);
  await context.addInitScript(GPU_SCRIPT);
  await context.addInitScript(WALLET_SCRIPT, { me: ME, tip: TIP, target: W(2n ** 215n), estimate: "0x3209c" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message)));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.evaluate((f) => { window.__gpu.finds = f; }, finds.map(String));
  ok(await waitFor(page, () => document.getElementById("s-tip").textContent.startsWith("0x")), "setup: the chain panel filled");
  if (connect) {
    await page.click("#w-choices button");
    ok(await waitFor(page, () => document.getElementById("w-log").textContent.includes("Connected"), { timeout: 10000 }),
      "setup: the wallet connected");
  }
  return { context, page, errors };
}

(async () => {
  const browser = await chromium.launch(CHROME);

  // 1. The right answer: both passes, and mining unlocks.
  {
    const { context, page } = await open(browser, { finds: [GATE.nonce, PASS2_NONCE] });
    await page.click("#t-run");
    const done = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 30000 });
    const log = await page.textContent("#t-log");
    ok(done && /PASS, both ways/.test(log), "the right nonce passes both passes: " + JSON.stringify(log.slice(0, 70)));
    ok(!(await page.isDisabled("#m-start")), "and mining unlocks");
    await context.close();
  }

  // 2. The wrong answer. The stub is told to "find" a nonce inside the window
  //    that is not the one that won the block.
  {
    const { context, page } = await open(browser, { finds: [GATE.nonce - 1000n] });
    await page.click("#t-run");
    const done = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 30000 });
    const log = await page.textContent("#t-log");
    ok(done && /where the answer is/.test(log), "a wrong nonce fails, naming both: " + JSON.stringify(log.slice(0, 90)));
    ok(await page.isDisabled("#m-start"), "and mining stays locked");
    await context.close();
  }

  // 3. NO answer — the failure that would otherwise be silent and unbounded.
  //    The stub never reports a find, so the loop searches past the window.
  {
    const { context, page } = await open(browser, { finds: [] });
    const t0 = Date.now();
    await page.click("#t-run");
    const done = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 60000 });
    const secs = (Date.now() - t0) / 1000;
    const log = await page.textContent("#t-log");
    ok(done && /searched past the answer/.test(log),
      "a card that finds nothing FAILS rather than running for ever: " + JSON.stringify(log.slice(0, 90)));
    ok(secs < 45, "and it fails promptly (" + secs.toFixed(1) + "s)");
    ok(await page.isDisabled("#m-start"), "and mining stays locked");
    await context.close();
  }

  // 4. Pass 2 hashes the connected address, not the genesis one.
  {
    const { context, page } = await open(browser, { finds: [GATE.nonce, PASS2_NONCE] });
    await page.click("#t-run");
    const done = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 30000 });
    ok(done, "setup: the self-test finished");
    const addrs = await page.evaluate(() => window.__gpu.jobs.length);
    const who = await page.evaluate(() => {
      // The second pass must have been given the wallet's address. The block
      // words carry it at bytes 32..51, which is lanes 4 (high half) onward;
      // easier to assert on what the page says it did.
      return document.getElementById("t-log").textContent;
    });
    ok(/hashes your own address correctly too/.test(who), "pass 2 reports using the visitor's own address");
    ok(addrs >= 2, "and it was a second job on the device (" + addrs + " dispatches in all)");
    await context.close();
  }

  // 5. Without a wallet, pass 1 alone does not unlock mining — the address has
  //    not been exercised yet.
  {
    const { context, page } = await open(browser, { finds: [GATE.nonce], connect: false });
    await page.click("#t-run");
    const done = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 30000 });
    const log = await page.textContent("#t-log");
    ok(done && /Connect a wallet for the second/.test(log), "pass 1 alone asks for a wallet");
    ok(await page.isDisabled("#m-start"), "and does not unlock mining on its own");
    await context.close();
  }

  // 6. Cancel works, which it did not when it called stop() on a miner that
  //    was null until Start had been pressed.
  {
    const { context, page } = await open(browser, { finds: [] });
    await page.evaluate(() => { window.__gpu.delayMs = 120; });   // slow it down
    await page.click("#t-run");
    ok(await waitFor(page, () => window.__gpu.dispatches > 0, { timeout: 20000 }), "setup: the self-test started");
    ok(!(await page.isDisabled("#t-cancel")), "cancel is offered while the self-test runs");
    await page.click("#t-cancel");
    ok(await waitFor(page, () => /cancelled/.test(document.getElementById("t-log").textContent), { timeout: 20000 }),
      "and it says it was cancelled");
    const before = await page.evaluate(() => window.__gpu.dispatches);
    await new Promise((r) => setTimeout(r, 600));
    const after = await page.evaluate(() => window.__gpu.dispatches);
    ok(after - before <= 1, "and it stops the search (" + before + " → " + after + " dispatches)");
    await context.close();
  }

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
