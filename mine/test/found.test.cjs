// The found block, and everything that used to be able to destroy it.
//
// Hours of work exist only in this page until the transaction is sent. The
// audit found four ways to lose it — a stray click on Start, a wallet button
// pressed mid-run, a reload, and a submit button re-offered after the page had
// already refused — and one way to mine for the wrong address entirely.
const { chromium } = require("playwright");
const { CHROME, GATE, PASS2_NONCE, ME, TIP, TIP2, W, stubChain, WALLET_SCRIPT, GPU_SCRIPT,
        waitFor, waitVisible } = require("./harness.cjs");

const PORT = process.env.SUBJECT_PORT || "8099";
const URL = "http://127.0.0.1:" + PORT + "/index.html";
const EASY = "0x0000ffff" + "0".repeat(56);
const OTHER = "0x1111111111111111111111111111111111111111";

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const WATCHDOG = setTimeout(() => {
  console.log("FAIL the found-block suite did not finish within 180 seconds — treating the hang as a failure");
  process.exit(1);
}, 180000);
WATCHDOG.unref?.();

/// A page where mining is cheap: the stubbed target is loose enough that a
/// precomputed nonce really satisfies it, so the page's own CPU verification
/// runs for real rather than being bypassed.
async function open(browser, { chain = {}, finds = [GATE.nonce, PASS2_NONCE] } = {}) {
  const context = await browser.newContext();
  const live = { tip: TIP, target: EASY, height: 2, ...chain };
  const seen = await stubChain(context, () => live);
  await context.addInitScript(GPU_SCRIPT);
  await context.addInitScript(WALLET_SCRIPT, { me: ME, tip: TIP, target: EASY, estimate: "0x3209c" });
  // A fixed starting nonce, so the precomputed answer is inside the first
  // window. The randomness is tested in miner.test.mjs, not here.
  await context.addInitScript(() => {
    const real = crypto.getRandomValues.bind(crypto);
    crypto.getRandomValues = (a) => { if (a.length === 2) { a[0] = 0; a[1] = 0; return a; } return real(a); };
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message)));
  await page.goto(URL, { waitUntil: "domcontentloaded" });
  await page.evaluate((f) => { window.__gpu.finds = f; }, finds.map(String));
  ok(await waitFor(page, () => document.getElementById("s-tip").textContent.startsWith("0x")),
    "setup: the chain panel filled");
  await page.click("#w-choices button");
  ok(await waitFor(page, () => document.getElementById("w-log").textContent.includes("Connected"), { timeout: 10000 }),
    "setup: the wallet connected");
  await page.click("#t-run");
  ok(await waitFor(page, () => /PASS, both ways/.test(document.getElementById("t-log").textContent), { timeout: 40000 }),
    "setup: the self-test passed");
  // The self-test has consumed its two answers. Mining finds nothing until a
  // test asks for it, so a search can be observed running.
  await page.evaluate(() => { window.__gpu.finds = []; });
  return { context, page, errors, live };
}

async function mineOne(page, nonce = PASS2_NONCE) {
  await page.evaluate((n) => { window.__gpu.finds = [n]; }, String(nonce));
  await page.click("#m-start");
  const shown = await waitVisible(page, "#f-card:not(.hide)", 40000);
  ok(shown, "a block was found and the card appeared");
  return shown;
}

(async () => {
  const browser = await chromium.launch(CHROME);

  // 1. A block is found, and the card names what it is and who it is for.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    ok((await page.textContent("#f-nonce")) === String(PASS2_NONCE), "the card names the nonce found");
    ok((await page.textContent("#f-miner")).toLowerCase() === ME, "and the address it was mined for");
    ok((await page.textContent("#f-tip")) === TIP, "and the tip it was mined against");
    // The hash shown must be the one this page computed itself from the tip,
    // the address and the nonce. Taking the GPU's word for it is the one thing
    // standing between a wrong shader and a wasted fee.
    const shown = await page.textContent("#f-hash");
    const want = await page.evaluate(async (args) => {
      const { preimage } = await import("./job.mjs");
      const { keccak256Short } = await import("./keccak-ref.mjs");
      const h = keccak256Short(preimage(args.tip, args.me, BigInt(args.nonce)));
      return "0x" + [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
    }, { tip: TIP, me: ME, nonce: String(PASS2_NONCE) });
    ok(shown === want, "and the work hash is the one re-computed here, not the GPU's word for it");

    // The one that cost hours: Start was enabled while a block waited, and one
    // click on it threw the block away with no confirmation.
    ok(await page.isDisabled("#m-start"), "Start is disabled while an unsubmitted block is on screen");
    ok(/Found after|waiting to be submitted/.test(await page.textContent("#m-log")),
      "and the box says what happened: " + JSON.stringify((await page.textContent("#m-log")).split("\n")[0].slice(0, 60)));
    ok((await page.textContent("#f-discard")).includes(String(PASS2_NONCE)),
      "discarding is a separate button that names the block: " + JSON.stringify(await page.textContent("#f-discard")));
    await context.close();
  }

  // 2. A wallet button pressed mid-run. The block belongs to the address it was
  //    mined for; reading the address live made the page destroy a valid block
  //    and blame the visitor's GPU.
  {
    const { context, page } = await open(browser);
    await page.click("#m-start");
    ok(await waitFor(page, () => /hashes in/.test(document.getElementById("m-log").textContent), { timeout: 30000 }),
      "setup: the search is running");
    await page.evaluate((other) => { window.__w.accounts = [other]; window.__fire("accountsChanged", [other]); }, OTHER);
    ok(await waitFor(page, () => /changed account/.test(document.getElementById("m-log").textContent), { timeout: 10000 }),
      "a mid-run account change stops the search and says so");
    await context.close();
  }

  // 2b. The same, with a block already found: it must survive and still name
  //     the address that earned it.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    await page.evaluate((other) => { window.__w.accounts = [other]; window.__fire("accountsChanged", [other]); }, OTHER);
    await new Promise((r) => setTimeout(r, 300));
    ok(!(await page.isHidden("#f-card")), "a found block survives the wallet changing account");
    ok((await page.textContent("#f-miner")).toLowerCase() === ME,
      "and still names the address it was mined for, not the new one");
    await context.close();
  }

  // 3. A failed chain read must stop Start and say so where the visitor is
  //    looking — not leave it mining the last state it happened to see.
  {
    const { context, page, live } = await open(browser);
    live.dead = true;
    await page.click("#m-start");
    const said = await waitFor(page, () => /could not be read/.test(document.getElementById("m-log").textContent), { timeout: 40000 });
    ok(said && await page.isDisabled("#m-start"), "a failed read leaves Start disabled");
    ok(/could not be read/.test(await page.textContent("#m-log")), "and says so in the mining box, not only in the panel");
    ok((await page.evaluate(() => window.__gpu.dispatches)) <= 5,
      "and nothing was mined on the stale state (" + (await page.evaluate(() => window.__gpu.dispatches)) + " dispatches, all from the self-test)");
    await context.close();
  }

  // 4. The inscription: bytes, not characters, with the exact bytes shown.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    for (const [text, bytes] of [["hello", 5], ["café", 5], ["🪙", 4], ["", 0]]) {
      await page.fill("#f-note", text);
      ok((await page.textContent("#f-count")) === bytes + "/31 bytes",
        JSON.stringify(text) + " counts as " + bytes + " bytes");
    }
    await page.fill("#f-note", "Chainwork block 3");
    ok(/will read/.test(await page.textContent("#f-preview")) &&
       /0x436861696e776f726b20626c6f636b2033/.test(await page.textContent("#f-preview")),
      "the exact bytes are shown before anything is signed");

    await page.fill("#f-note", "x".repeat(32));
    ok(/32 bytes and the rim holds 31/.test(await page.textContent("#f-preview")), "over-long is refused in bytes");
    ok(await page.isDisabled("#f-submit"), "and submitting is blocked");

    // A lone surrogate used to become U+FFFD on chain, for ever, with the
    // refusal blaming accents.
    await page.evaluate(() => {
      const el = document.getElementById("f-note");
      el.value = "hi\uD800there";
      el.dispatchEvent(new Event("input"));
    });
    ok(/unpaired surrogate/.test(await page.textContent("#f-preview")),
      "a lone surrogate is refused by name: " + JSON.stringify((await page.textContent("#f-preview")).slice(0, 60)));
    await page.evaluate(() => {
      const el = document.getElementById("f-note");
      el.value = "a‮b";
      el.dispatchEvent(new Event("input"));
    });
    ok(/direction-changing/.test(await page.textContent("#f-preview")), "a right-to-left override is refused by name");
    await context.close();
  }

  // 5. After a send: the card goes, the note clears, and Start stays off until
  //    the chain has been read again.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    await page.fill("#f-note", "Chainwork");
    await page.click("#f-submit");
    // The receipt poll answers instantly against the stub, so the "sent"
    // line may already have been replaced by the outcome.
    ok(await waitFor(page, () => /Sent\. Transaction|It minted/.test(document.getElementById("f-log").textContent), { timeout: 30000 }),
      "setup: the submission completed");
    ok((await page.evaluate(() => window.__w.txs.length)) === 1, "one transaction was sent");
    const tx = await page.evaluate(() => window.__w.txs[0]);
    ok(tx.to.toLowerCase() === "0xe9f069ffe7efe6f74813cc71c3a5f91aba8089de", "to the Chainwork contract");
    ok(tx.data.slice(0, 10) === "0xe43e322c", "calling mine(uint256,bytes32)");
    ok(await page.isHidden("#f-card"), "the card is gone");
    ok((await page.inputValue("#f-note")) === "", "the inscription box is cleared");
    ok(/It minted/.test(await page.textContent("#f-log")),
      "and the receipt is followed through to an outcome: " + JSON.stringify(await page.textContent("#f-log")));
    ok(await page.evaluate((t) => localStorage.getItem("chainwork:sent:" + t) !== null, TIP),
      "and a record of the send was kept, so a retry is refused");
    await context.close();
  }

  // 6. A device loss re-locks mining and says the self-test must be run again.
  {
    const { context, page } = await open(browser);
    ok(!(await page.isDisabled("#m-start")), "mining is unlocked after the self-test");
    await page.evaluate(() => window.__loseGpu());
    const told = await waitFor(page, () => /device was lost|GPU was reset/.test(
      document.getElementById("t-log").textContent + document.getElementById("m-log").textContent), { timeout: 10000 });
    ok(told && await page.isDisabled("#m-start"), "a lost device re-locks mining");
    await context.close();
  }

  // 7. Discarding, deliberately.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    await page.click("#f-discard");
    ok(await page.isHidden("#f-card"), "discarding hides the card");
    ok(/discarded block/.test(await page.textContent("#m-log")), "and says what was discarded");
    ok(await waitFor(page, () => !document.getElementById("m-start").disabled, { timeout: 10000 }),
      "and mining is offered again");
    await context.close();
  }

  // 8. A reload does not lose it.
  {
    const { context, page } = await open(browser);
    await mineOne(page);
    await page.evaluate(() => { window.onbeforeunload = null; });
    await page.reload({ waitUntil: "domcontentloaded" });
    const back = await waitVisible(page, "#f-card:not(.hide)", 20000);
    ok(back && (await page.textContent("#f-nonce")) === String(PASS2_NONCE),
      "a found block survives a reload of the tab");
    ok(await page.isDisabled("#m-start"), "and mining stays paused until it is dealt with");
    await context.close();
  }

  // 9. The page refuses, and does NOT re-offer the button — the fifth and worst
  //    double-fee route: refuse correctly, then send on the next press.
  {
    const { context, page, live } = await open(browser);
    await mineOne(page);
    await page.evaluate((t) => { window.__w.tip = t; }, TIP2);   // the wallet's node knows
    await page.click("#f-submit");
    ok(await waitFor(page, () => /someone else mined/i.test(document.getElementById("f-log").textContent), { timeout: 30000 }),
      "refuses when the tip has moved");
    ok((await page.evaluate(() => window.__w.txs.length)) === 0, "nothing was sent");
    ok(await page.isHidden("#f-card"), "the card is taken away, so there is nothing to press again");
    ok((await page.evaluate(() => window.__w.sent.includes("eth_estimateGas"))) === false,
      "and it stopped before the gas estimate");
    await context.close();
  }

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
