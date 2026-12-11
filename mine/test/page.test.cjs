// The page, end to end in a real browser.
//
// What this suite is uniquely for: that the content policy lets the page work
// and blocks what it claims to block, that every figure on screen came from the
// chain rather than from a constant or a text box, that the gates hold, and
// that the numbers shown are true. The deeper behaviours have suites of their
// own (selftest, found, lock, gpu).
const { chromium } = require("playwright");
const { CHROME, GATE, PASS2_NONCE, ME, TIP, W, SEL, stubChain, WALLET_SCRIPT, GPU_SCRIPT,
        waitFor } = require("./harness.cjs");

const PORT = process.env.SUBJECT_PORT || "8099";
const URL = "http://127.0.0.1:" + PORT + "/index.html";
const EASY = "0x0000ffff" + "0".repeat(56);

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const WATCHDOG = setTimeout(() => {
  console.log("FAIL the suite did not finish within 180 seconds — treating the hang as a failure");
  process.exit(1);
}, 180000);
WATCHDOG.unref?.();

(async () => {
  // Which tree is this? A suite pointed at a fixed port once reported ALL PASS
  // on a broken tree because a good one was answering. The runner exports the
  // port it started, and the page must be served from the same directory as
  // this file's parent.
  const probe = await fetch(URL).then((r) => r.text()).catch(() => "");
  ok(/id="m-start"/.test(probe), "the page being tested is the Chainwork miner, served on port " + PORT);

  const browser = await chromium.launch(CHROME);
  const context = await browser.newContext();

  const errors = [];
  const violations = [];
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error("CSP blocked " + e.violatedDirective + " " + e.blockedURI));
  });
  await context.addInitScript(GPU_SCRIPT);
  await context.addInitScript(WALLET_SCRIPT, { me: ME, tip: TIP, target: EASY, estimate: "0x3209c" });

  const live = { tip: TIP, target: EASY, height: 2, orphans: 3, max: 127, block: 26602000 };
  const seen = await stubChain(context, () => live);

  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  await page.goto(URL, { waitUntil: "domcontentloaded" });

  // 1. Alive and styled — a policy that blocked the stylesheet or the module
  //    would show up here.
  ok((await page.title()).includes("Mine"), "page loaded");
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  ok(bg === "rgb(17, 17, 17)", "stylesheet applied under the policy (" + bg + ")");

  // 2. The panel filled itself from the chain, at one block.
  const filled = await waitFor(page, () => document.getElementById("s-tip").textContent.startsWith("0x"));
  ok(filled && (await page.textContent("#s-tip")) === TIP, "the tip came from the chain");
  ok((await page.textContent("#s-height")) === "2 of 127", "height and supply shown");
  ok((await page.textContent("#s-target")) === EASY, "the target in full");
  ok((await page.textContent("#s-block")) === "26,601,999", "the block it was read at is shown: " + (await page.textContent("#s-block")));
  ok(new Set(seen.tags).size === 1, "and every value was read at that one block");
  ok((await page.textContent("#s-orphans")) === "3", "orphan count shown");

  // A-13: the two places the same figure appears must agree, and neither may
  // round a power of two down by as much as half.
  const sWork = await page.textContent("#s-work");
  const kWork = await page.textContent("#k-work");
  const pow = sWork.match(/2\^[\d.]+/);
  ok(pow && kWork.includes(pow[0]), "the work figure agrees in both places: " + sWork + " / " + kWork);
  ok(/2\^1[56]\.\d/.test(sWork), "and is given to a decimal place rather than rounded down: " + sWork);

  // 3. There is no text box anywhere that could feed the miner a tip.
  const inputs = await page.$$eval("input", (els) => els.map((e) => e.id));
  ok(inputs.length === 1 && inputs[0] === "f-note",
    "the only input on the page is the inscription: " + JSON.stringify(inputs));

  // 4. The gates hold, in order.
  ok(await page.isDisabled("#m-start"), "start is disabled before the self-test");
  ok(/self-test/.test(await page.textContent("#m-log")), "and it says what it is waiting for");
  ok((await page.textContent("#w-choices")).includes("Test Wallet"), "the announced wallet is offered");
  await page.click("#w-choices button");
  const conn = await waitFor(page, () => document.getElementById("w-log").textContent.includes("Connected"), { timeout: 10000 });
  ok(conn && (await page.textContent("#w-log")).toLowerCase().includes(ME), "the connected address is shown");
  ok(await page.isDisabled("#m-start"), "a wallet alone still does not unlock mining");

  await page.evaluate((f) => { window.__gpu.finds = f; }, [String(GATE.nonce), String(PASS2_NONCE)]);
  await page.click("#t-run");
  const tested = await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 40000 });
  ok(tested && /PASS, both ways/.test(await page.textContent("#t-log")), "the self-test passes and unlocks mining");
  ok(!(await page.isDisabled("#m-start")), "and Start is offered");

  // 5. The progress line: no figure that comes down as the session goes on.
  //    Mining is memoryless, and a countdown is the gambler's fallacy dressed
  //    up as help — it is also the number people use to decide whether to keep
  //    paying for electricity.
  await page.evaluate(() => { window.__gpu.finds = []; window.__gpu.delayMs = 60; });
  await page.click("#m-start");
  ok(await waitFor(page, () => /hashes in/.test(document.getElementById("m-log").textContent), { timeout: 30000 }),
    "setup: the search reports progress");
  const lines = [];
  for (let i = 0; i < 3; i++) {
    lines.push(await page.textContent("#m-log"));
    await new Promise((r) => setTimeout(r, 400));
  }
  ok(lines.every((l) => /does not come down as you go/.test(l)),
    "the progress line says the figure does not come down");
  ok(lines.every((l) => !/to go/.test(l)), "and there is no \"to go\" countdown at all");
  const averages = lines.map((l) => (l.match(/a block takes about ([\d.]+ \w+)/) || [])[1]);
  ok(averages.every(Boolean), "it reports an average time a block takes: " + JSON.stringify(averages));
  ok(/session average/.test(lines[0]), "and separates the current rate from the session average");
  await page.click("#m-stop");

  // D-2: a terminal message must survive the dispatch that was in flight when
  // it was written. This is the finding that made every ending silent.
  ok(await waitFor(page, () => /stopped/.test(document.getElementById("m-log").textContent), { timeout: 10000 }),
    "setup: Stop was acknowledged");
  await new Promise((r) => setTimeout(r, 900));
  ok(/stopped/.test(await page.textContent("#m-log")),
    "\"stopped.\" is still on screen a dispatch later: " + JSON.stringify((await page.textContent("#m-log")).slice(0, 40)));
  ok((await page.textContent("#m-rate")).trim() === "", "and the rate box stays cleared");

  // 6. The tip moving under a running search says so, and that message survives
  //    too.
  await page.evaluate(() => { window.__gpu.finds = []; });
  await page.click("#m-start");
  ok(await waitFor(page, () => /hashes in/.test(document.getElementById("m-log").textContent), { timeout: 30000 }),
    "setup: the search is running again");
  live.tip = "0x0000000000aaaaaa0494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
  const noticed = await waitFor(page, () => /Someone mined this block/.test(document.getElementById("m-log").textContent), { timeout: 40000 });
  await new Promise((r) => setTimeout(r, 900));
  ok(noticed && /Someone mined this block/.test(await page.textContent("#m-log")),
    "\"someone mined this block\" survives the in-flight dispatch");
  ok((await page.textContent("#m-rate")).trim() === "", "and the rate box is cleared, not refilled");

  // 7. Nothing broke, and the policy blocked nothing it should not have.
  const unexpected = errors.filter((e) => !/WebGPU|gpu/i.test(e));
  ok(unexpected.length === 0, "no unexpected console errors" +
    (unexpected.length ? ":\n     " + unexpected.join("\n     ") : ""));

  // 8. The policy really does block an off-site script and an off-list request,
  //    by behaviour rather than by reading the header.
  const blocked = await page.evaluate(async () => {
    const out = {};
    try {
      await new Promise((res, rej) => {
        const s = document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/lodash";
        s.onload = () => res("loaded");
        s.onerror = () => rej(new Error("blocked"));
        document.head.appendChild(s);
        setTimeout(() => rej(new Error("blocked")), 2000);
      });
      out.script = "loaded";
    } catch { out.script = "blocked"; }
    try {
      await fetch("https://example.com/");
      out.fetch = "allowed";
    } catch { out.fetch = "blocked"; }
    return out;
  });
  ok(blocked.script === "blocked", "an off-site script is blocked");
  ok(blocked.fetch === "blocked", "and so is a request to a host not on the list");

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
