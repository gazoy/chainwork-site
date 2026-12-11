// The gallery, in a real browser, against real contract output.
//
// The fixtures are the genuine return values of `render` and `renderReverse`
// from a local deployment of the deployed contract's own source — 36 KB of SVG
// per coin. A hand-written stub would prove the page can lay out a card; this
// proves it can take what Ethereum actually sends and draw a coin from it.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { CHROME, SEL, CONTRACT, waitFor } = require("./harness.cjs");

const PORT = process.env.SUBJECT_PORT || "8099";
const SITE = process.env.SUBJECT_SITE_URL || ("http://127.0.0.1:" + PORT);
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, "coins.fixture.json"), "utf8"));

const HOSTS = ["ethereum-rpc.publicnode.com", "eth.drpc.org", "eth.llamarpc.com", "eth.api.onfinality.io"];
const W = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const HEAD = 26623120;
const PIN = HEAD - 1;   // the agreed head, less one

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const WATCHDOG = setTimeout(() => {
  console.log("FAIL the gallery suite did not finish within 120 seconds — treating the hang as a failure");
  process.exit(1);
}, 120000);
WATCHDOG.unref?.();

/// ABI-encode a dynamic string the way an eth_call returns one.
function encString(s) {
  const bytes = Buffer.from(s, "utf8");
  const len = bytes.length;
  const padded = Buffer.concat([bytes, Buffer.alloc((32 - (len % 32)) % 32)]);
  return "0x" + W(32).slice(2) + W(len).slice(2) + padded.toString("hex");
}

(async () => {
  const browser = await chromium.launch(CHROME);
  const context = await browser.newContext();

  let renderCalls = 0;
  const tags = new Set();
  const asked = [];
  for (const host of HOSTS) {
    await context.route("https://" + host + "/**", async (route) => {
      const body = JSON.parse(route.request().postData());
      let result;
      if (body.method === "eth_chainId") result = "0x1";
      else if (body.method === "eth_blockNumber") result = "0x" + BigInt(HEAD).toString(16);
      else {
        const data = body.params[0].data;
        const sel = data.slice(0, 10);
        const id = data.length > 10 ? Number(BigInt("0x" + data.slice(10))) : 0;
        tags.add(body.params[1]);
        asked.push(sel);
        const f = FIX[String(id)];
        if (sel === SEL.height) result = W(2);
        else if (sel === SEL.MAX) result = W(127);
        else if (sel === SEL.render) { renderCalls++; result = encString(f.render); }
        else if (sel === SEL.renderReverse) result = encString(f.renderReverse);
        else if (sel === SEL.ownerOf) result = W(BigInt(f.owner));
        else if (sel === SEL.minerOf) result = W(BigInt(f.miner));
        else if (sel === SEL.noteOf) result = f.note;
        else if (sel === SEL.epochOf) result = W(f.epoch);
        else if (sel === SEL.foldOf) result = W(f.fold);
        else if (sel === SEL.rotationOf) result = W(BigInt(f.rotation) < 0n ? 2n ** 256n + BigInt(f.rotation) : BigInt(f.rotation));
        else if (sel === SEL.changedOf) result = W(f.changed);
        else if (sel === SEL.rewardOf) result = W(f.reward);
        else return route.fulfill({ status: 200, contentType: "application/json",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "unexpected " + sel } }) });
      }
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) });
    });
  }

  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  await page.goto(SITE + "/coins/index.html", { waitUntil: "domcontentloaded" });

  ok(await waitFor(page, () => document.querySelectorAll("#grid .coin").length === 2, { timeout: 60000 }),
    "two cards appeared");
  const broke = await page.$$eval("#grid .coin.err", (els) => els.map((e) => e.textContent));
  ok(broke.length === 0, "both mined coins were drawn" + (broke.length ? ": " + broke.join(" | ") : ""));
  ok((await page.textContent("#count")) === "2 of 127 mined", "the count comes from the chain: " + (await page.textContent("#count")));
  ok(tags.size === 1 && !tags.has("latest"),
    "every read was pinned to one explicit block: " + JSON.stringify([...tags]));
  ok((await page.textContent("#read-at")).includes(PIN.toLocaleString("en-GB")),
    "and the page says which block (" + (await page.textContent("#read-at")) + ")");

  // The picture really is the contract's SVG, carried through as a data URI.
  const imgs = await page.$$eval("#grid .coin img", (els) => els.map((e) => ({
    src: e.getAttribute("src").slice(0, 40),
    len: e.getAttribute("src").length,
    alt: e.getAttribute("alt"),
    w: e.naturalWidth, h: e.naturalHeight,
  })));
  ok(imgs.length === 2, "one picture per coin");
  ok(imgs.length === 2 && imgs.every((i) => i.src.startsWith("data:image/svg+xml;base64,")),
    "each is an inline SVG data URI");
  ok(imgs.length === 2 && imgs.every((i) => i.w === 1000 && i.h === 1000),
    "and the browser decoded it as a 1000x1000 drawing: " + JSON.stringify(imgs.map((i) => i.w + "x" + i.h)));
  ok(imgs.length === 2 && imgs[0].alt === "Chainwork block 1, obverse", "with alt text naming the block and face");

  // An <img>, not inline markup — so nothing inside a coin can ever run.
  const inlineSvg = await page.$$eval("#grid svg", (els) => els.length);
  ok(inlineSvg === 0, "no coin is injected into the page as markup (" + inlineSvg + " inline svg elements)");

  // The facts, and that they came from the agreed path.
  const first = await page.textContent("#grid .coin");
  ok(/the genesis/.test(first), "the first coin is marked as the genesis");
  ok(/Chainwork genesis/.test(first), "its inscription is shown: " + JSON.stringify(first.match(/“[^”]*”/g)));
  ok(/1-fold|2-fold|3-fold|6-fold/.test(first), "its symmetry is shown");
  ok(/agreed by two endpoints/.test(first), "and the card says which reads were agreed and which were not");

  // Flipping to the reverse swaps the picture for a different one.
  const before = await page.$eval("#grid .coin img", (e) => e.getAttribute("src"));
  await page.click("#grid .coin button");
  ok(await waitFor(page, () => /Show the obverse/.test(document.querySelector("#grid .coin button").textContent), { timeout: 5000 }),
    "the flip button turns into its opposite");
  const after = await page.$eval("#grid .coin img", (e) => e.getAttribute("src"));
  ok(after !== before && after.startsWith("data:image/svg+xml;base64,"), "and the picture changes to the reverse");
  ok(after.length < before.length, "which is a smaller drawing, as the contract's reverse is (" +
    before.length + " → " + after.length + " characters)");
  const revAlt = await page.$eval("#grid .coin img", (e) => e.getAttribute("alt"));
  ok(/reverse/.test(revAlt), "and the alt text follows it: " + JSON.stringify(revAlt));

  // One picture per face per coin, and no more: a redraw on every flip would
  // cost the endpoint tens of millions of gas each time.
  ok(renderCalls === 2, "the obverse was computed once per coin, not once per look (" + renderCalls + " render calls)");

  ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join("; ") : ""));

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
