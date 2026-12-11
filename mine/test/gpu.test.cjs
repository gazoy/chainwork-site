// The real shader, compiled and executed.
//
// Every other suite stubs the GPU, so none of them can tell a working shader
// from one that compiles and computes nonsense. This one runs the actual WGSL —
// on SwiftShader when there is no graphics card, which works in this container
// but ONLY in a secure context, so the page must be served over http rather
// than opened as about:blank. Chrome reports no `navigator.gpu` at all
// otherwise, which is what led four earlier passes over this code to conclude
// the shader could not be exercised here.
//
// If no adapter can be had, this suite says so loudly and exits 0. It must
// never pass silently: a skipped shader test that looks like a green one is
// exactly the kind of thing the negative controls exist to catch.
const { chromium } = require("playwright");
const { CHROME, GPU_ARGS, GATE, ME, stubChain, WALLET_SCRIPT, TIP, W, waitFor } = require("./harness.cjs");

const PORT = process.env.SUBJECT_PORT || "8099";
const URL = "http://127.0.0.1:" + PORT + "/index.html";

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const WATCHDOG = setTimeout(() => {
  console.log("FAIL the shader suite did not finish within 240 seconds");
  process.exit(1);
}, 240000);
WATCHDOG.unref?.();

(async () => {
  const browser = await chromium.launch({ ...CHROME, args: GPU_ARGS });
  const context = await browser.newContext();
  await stubChain(context);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message)));
  await page.goto(URL, { waitUntil: "domcontentloaded" });

  const adapter = await page.evaluate(async () => {
    if (!("gpu" in navigator)) return { ok: false, why: "navigator.gpu is absent" };
    try {
      const a = await navigator.gpu.requestAdapter();
      if (!a) return { ok: false, why: "no adapter" };
      const i = a.info ?? {};
      return { ok: true, vendor: i.vendor || "?", arch: i.architecture || "?" };
    } catch (e) { return { ok: false, why: e.message }; }
  });

  if (!adapter.ok) {
    console.log("");
    console.log("  ####################################################################");
    console.log("  #  SKIPPED: no WebGPU adapter here (" + adapter.why + ").");
    console.log("  #  The shader was NOT compiled and NOT executed by this run.");
    console.log("  #  Nothing below was checked. Do not read this as a pass.");
    console.log("  ####################################################################");
    console.log("");
    clearTimeout(WATCHDOG);
    await browser.close();
    process.exit(0);
  }
  ok(true, "a WebGPU adapter is available: " + adapter.vendor + " / " + adapter.arch);

  // 1. The shader compiles. A diagnostic here is the whole point of the suite:
  //    `naga --validate` passing on a developer's machine says nothing about
  //    whether a given driver will accept it.
  const compiled = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    const code = await (await fetch("./keccak.wgsl")).text();
    const mod = device.createShaderModule({ code });
    const info = await mod.getCompilationInfo?.();
    const msgs = (info?.messages || []).map((m) => m.type + " " + m.lineNum + ": " + m.message);
    return { bytes: code.length, errors: msgs.filter((m) => m.startsWith("error")), all: msgs.length };
  });
  ok(compiled.errors.length === 0,
    "the shader compiles on this driver (" + compiled.bytes + " bytes, " + compiled.all + " diagnostics)" +
    (compiled.errors.length ? ": " + compiled.errors.join("; ") : ""));

  // 2. The real thing: the self-test's first pass, driven through the page's own
  //    code, with the real shader. It must return the nonce that won
  //    Chainwork's genesis block — a published answer this page cannot fake.
  const t0 = Date.now();
  const gate = await page.evaluate(async (G) => {
    const { GpuMiner } = await import("./miner.mjs");
    const { preimage } = await import("./job.mjs");
    const { keccak256Short } = await import("./keccak-ref.mjs");
    const m = new GpuMiner({ onError: () => {} });
    await m.init();
    const from = BigInt(G.nonce) - (1n << 18n);
    let overshot = false;
    const got = await m.mine({
      tip: G.tip, miner: G.miner, target: G.target, from, batch: 2048,
      onProgress: ({ nonce }) => { if (nonce > BigInt(G.nonce) + (1n << 18n)) { overshot = true; m.stop(); } },
    });
    const hex = (u8) => "0x" + [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
    return {
      overshot,
      nonce: got === null ? null : String(got),
      rehash: got === null ? null : hex(keccak256Short(preimage(G.tip, G.miner, got))),
    };
  }, { ...GATE, nonce: String(GATE.nonce) });

  ok(gate.overshot === false, "it did not search past the answer");
  ok(gate.nonce === String(GATE.nonce),
    "the real shader found the nonce that won Chainwork's genesis: " + gate.nonce +
    (gate.nonce === String(GATE.nonce) ? "" : " (expected " + GATE.nonce + ")"));
  ok(gate.rehash === GATE.target,
    "and re-hashing it in JavaScript gives that block's work hash");
  console.log("     (" + ((Date.now() - t0) / 1000).toFixed(2) + "s on this adapter)");

  // 3. A nonce the shader must NOT report: the same window against a different
  //    address. The genesis nonce is only a winner for the address it was mined
  //    for, so a shader that ignores the address bytes would still "find" it.
  const other = await page.evaluate(async (G) => {
    const { GpuMiner } = await import("./miner.mjs");
    const m = new GpuMiner({ onError: () => {} });
    await m.init();
    const from = BigInt(G.nonce) - (1n << 18n);
    let seen = 0;
    const got = await m.mine({
      tip: G.tip, miner: "0x1111111111111111111111111111111111111111",
      target: G.target, from, batch: 2048,
      onProgress: () => { if (++seen >= 2) m.stop(); },
    });
    return got === null ? null : String(got);
  }, { ...GATE, nonce: String(GATE.nonce) });
  ok(other === null,
    "the same nonce window finds nothing for a different address — the address really is hashed" +
    (other === null ? "" : " (it returned " + other + ")"));

  // 4. And the page's own self-test button, end to end, with a wallet.
  //    The wallet script has to be installed BEFORE the page loads: it listens
  //    for the request the page dispatches at boot, and a listener added after
  //    that has already missed it.
  await context.addInitScript(WALLET_SCRIPT, { me: ME, tip: TIP, target: W(2n ** 215n), estimate: "0x3209c" });
  await page.reload({ waitUntil: "domcontentloaded" });
  ok(await waitFor(page, () => document.getElementById("s-tip").textContent.startsWith("0x")), "setup: the chain panel filled");
  await page.click("#w-choices button");
  ok(await waitFor(page, () => document.getElementById("w-log").textContent.includes("Connected"), { timeout: 10000 }),
    "setup: the wallet connected");
  await page.click("#t-run");
  ok(await waitFor(page, () => /PASS|Problem/.test(document.getElementById("t-log").textContent), { timeout: 180000 }),
    "setup: the self-test finished");
  const tlog = await page.textContent("#t-log");
  ok(/PASS, both ways/.test(tlog), "the page's own self-test passes both ways on the real shader: " +
    JSON.stringify(tlog.split("\n")[0].slice(0, 100)));
  ok(!(await page.isDisabled("#m-start")), "and mining unlocks");
  ok(errors.length === 0, "no page errors" + (errors.length ? ": " + errors.join("; ") : ""));

  clearTimeout(WATCHDOG);
  await browser.close();
  console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
  process.exit(fail === 0 ? 0 : 1);
})();
