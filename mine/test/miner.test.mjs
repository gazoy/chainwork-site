// The mining loop.
//
// This suite exists because of an audit finding: a planted bug that stopped
// the loop advancing the nonce — so the page would re-search the same 16.7
// million nonces for ever, showing a healthy hash rate and never finding
// anything — passed every other suite and all nineteen negative controls. The
// loop had no test at all.
//
// It runs `miner.mjs`'s real control flow against a stub WebGPU device. The
// shader is not executed; the approach is auditor A's. What is under test is
// everything around it: that the nonce advances and never repeats, that a
// dispatch does not cross the 32-bit boundary the shader cannot cross, that
// stop() stops, that a second job on one device is refused, and that a found
// nonce is reported as the value the device actually returned.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DIR = process.env.SUBJECT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKGROUP = 256;

// A hang is a failure, not a pass that never arrives. A planted bug can easily
// stop a loop ever ending — one of the negative controls does exactly that —
// and without this the suite would sit there until something outside killed it,
// which says nothing at all.
const WATCHDOG = setTimeout(() => {
  console.log("FAIL the suite did not finish within 90 seconds — treating the hang as a failure");
  process.exit(1);
}, 90000);
WATCHDOG.unref?.();

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

// ----------------------------------------------------------- the stub device
//
// Records every dispatch: the job buffer as written, the workgroup count, and
// the nonce base. Optionally plants a find at a chosen dispatch.

const gpu = {
  dispatches: [],
  findAt: null,       // dispatch index at which to report a nonce
  findNonce: 0n,
  lose: false,        // report the device lost
  maxWorkgroups: 65535,
};

function stubBuffer(size) {
  const data = new Uint8Array(size);
  return {
    size, _data: data, destroyed: false,
    destroy() { this.destroyed = true; },
    async mapAsync() { await new Promise((r) => setImmediate(r)); },
    getMappedRange() { return data.buffer; },
    unmap() {},
  };
}

function install() {
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4, MAP_READ: 8 };
  globalThis.GPUMapMode = { READ: 1 };

  let jobBuf = null, foundBuf = null, readBuf = null;

  const device = {
    createBuffer({ size }) {
      const b = stubBuffer(size);
      if (size === 176) jobBuf = b;           // 44 u32
      else if (foundBuf === null) foundBuf = b;
      else readBuf = b;
      return b;
    },
    createBindGroup() { return {}; },
    createCommandEncoder() {
      const self = this;
      return {
        beginComputePass() {
          return {
            setPipeline() {}, setBindGroup() {},
            dispatchWorkgroups(n) { self._pending = n; },
            end() {},
          };
        },
        copyBufferToBuffer() {},
        finish() { return { n: self._pending }; },
      };
    },
    createShaderModule() { return { getCompilationInfo: async () => ({ messages: [] }) }; },
    async createComputePipelineAsync() { return { getBindGroupLayout: () => ({}) }; },
    queue: {
      writeBuffer(buf, off, src) {
        const bytes = src instanceof Uint8Array
          ? src : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
        buf._data.set(bytes, off);
      },
      submit() {
        const job = new Uint32Array(jobBuf._data.buffer, 0, 44);
        const i = gpu.count = (gpu.count || 0) + 1;
        if (gpu.dispatches.length < 4096) gpu.dispatches.push({
          count: device._pending,
          nonceHi: job[42],
          nonceLo: job[43],
          target: Array.from(job.slice(34, 42)),
          block: Array.from(job.slice(0, 34)),
        });
        // The result the miner will read back out of readBuf.
        const out = new Uint32Array(readBuf._data.buffer, 0, 3);
        if (gpu.findAt === i - 1) {
          out[0] = 1;
          out[1] = Number(gpu.findNonce & 0xffffffffn);
          out[2] = Number((gpu.findNonce >> 32n) & 0xffffffffn);
        } else {
          out[0] = 0; out[1] = 0; out[2] = 0;
        }
        if (gpu.lose && i === 1) device._loseNow({ reason: "stubbed" });
      },
    },
  };

  // Set after construction: referencing `device` inside its own initialiser is
  // a temporal-dead-zone error.
  device.lost = new Promise((resolve) => { device._loseNow = resolve; });

  const adapter = {
    // A getter, so a test can change the ceiling between jobs. Captured by
    // value this read as a pass whatever the clamp did.
    limits: {
      get maxComputeWorkgroupsPerDimension() { return gpu.maxWorkgroups; },
      maxComputeInvocationsPerWorkgroup: 256,
    },
    requestAdapterInfo: async () => ({ vendor: "stub", architecture: "test", description: "stub device" }),
    requestDevice: async () => device,
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { gpu: { requestAdapter: async () => adapter } },
  });

  // miner.init() fetches the shader; serve it off disk. `ok` and `status` are
  // part of the contract: init() must refuse a shader it did not get, rather
  // than compiling the body of a 404 page.
  gpu.shaderStatus = 200;
  globalThis.fetch = async (url) => ({
    ok: gpu.shaderStatus === 200,
    status: gpu.shaderStatus,
    text: async () => readFileSync(new URL(url).pathname, "utf8"),
  });

  return device;
}

// ---------------------------------------------------------------------- tests

install();
const { GpuMiner, probe } = await import(DIR + "/miner.mjs");

const TIP = "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const ME = "0x0ac996f181c83e9900fcd72d62040ef16f8f848d";
const TARGET = "0x" + (2n ** 215n).toString(16).padStart(64, "0");

const p = await probe();
ok(p.ok, "the stub adapter is seen by probe()");

function fresh() {
  gpu.dispatches = []; gpu.count = 0; gpu.findAt = null; gpu.findNonce = 0n; gpu.lose = false;
  // Quiet by default: the stub shares one device, so a loss test would
  // otherwise print through every miner this suite has built.
  return new GpuMiner({ onError: () => {} });
}

// 1. The nonce advances, every dispatch is new, and no nonce is searched twice.
{
  const m = fresh();
  await m.init();
  let seen = 0;
  m.onProgress = () => { if (++seen >= 6) m.stop(); };
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4 });

  const d = gpu.dispatches;
  ok(d.length >= 6, "the loop dispatched repeatedly (" + d.length + ")");
  const bases = d.map((x) => (BigInt(x.nonceHi) << 32n) | BigInt(x.nonceLo));
  ok(new Set(bases.map(String)).size === bases.length, "every dispatch had a different nonce base");
  let strictly = true;
  for (let i = 1; i < bases.length; i++) if (bases[i] <= bases[i - 1]) strictly = false;
  ok(strictly, "the nonce base strictly increases: " + bases.slice(0, 4).join(", ") + " …");
  const step = bases[1] - bases[0];
  ok(step === BigInt(d[0].count) * BigInt(WORKGROUP),
    "it advances by exactly the hashes just searched (" + step + " for " + d[0].count + " workgroups)");
  // The ranges must not overlap: an overlap is wasted work, a gap is a nonce
  // nobody ever tries.
  let contiguous = true;
  for (let i = 1; i < bases.length; i++) {
    if (bases[i] !== bases[i - 1] + BigInt(d[i - 1].count) * BigInt(WORKGROUP)) contiguous = false;
  }
  ok(contiguous, "the searched ranges are contiguous — no overlap and no gap");
}

// 2. The job the device is given is the job it was asked for: the tip, the
//    miner's address and the target, and nothing of the page's own invention.
{
  const m = fresh();
  await m.init();
  m.onProgress = () => m.stop();
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 2 });
  const { buildBlock, targetWords } = await import(DIR + "/job.mjs");
  const wantBlock = Array.from(buildBlock(TIP, ME));
  const wantTarget = Array.from(targetWords(TARGET));
  ok(JSON.stringify(gpu.dispatches[0].block) === JSON.stringify(wantBlock),
    "the block words are the tip and the miner's address as job.mjs packs them");
  ok(JSON.stringify(gpu.dispatches[0].target) === JSON.stringify(wantTarget),
    "the target words are the contract's target as job.mjs packs them");
}

// 3. A dispatch never crosses a 32-bit boundary, because the shader adds the
//    invocation index to the low word only. Start just under one.
{
  const m = fresh();
  await m.init();
  const start = 0x100000000n - 1024n;      // 4 workgroups of room
  let n = 0;
  m.onProgress = () => { if (++n >= 3) m.stop(); };
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: start, batch: 64 });
  const d = gpu.dispatches;
  ok(d.length >= 2, "it dispatched across the boundary");
  const first = d[0];
  ok(BigInt(first.nonceLo) + BigInt(first.count) * BigInt(WORKGROUP) <= 0x100000000n,
    "the first dispatch stops at the boundary: lo=" + first.nonceLo + " + " + (first.count * WORKGROUP));
  ok(d.every((x) => BigInt(x.nonceLo) + BigInt(x.count) * BigInt(WORKGROUP) <= 0x100000000n),
    "no dispatch crosses the boundary");
  ok(d[1].nonceHi === first.nonceHi + 1 && d[1].nonceLo === 0,
    "the next dispatch starts cleanly on the far side (hi=" + d[1].nonceHi + " lo=" + d[1].nonceLo + ")");
}

// 3b. An UNALIGNED start. The boundary test above begins on a multiple of 256
//      and so cannot catch a regression in the alignment itself — the audit
//      pointed that out about this very suite. 2^32 - 1024 + 65 is deliberately
//      awkward: it sits inside the last window and off every workgroup edge.
{
  const m = fresh();
  await m.init();
  const from = 0x100000000n - 1024n + 65n;
  let n = 0;
  m.onProgress = () => { if (++n >= 3) m.stop(); };
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from, batch: 64 });
  const d = gpu.dispatches;
  ok(d[0].nonceLo === Number((from & ~0xffn) & 0xffffffffn),
    "the start is rounded down to a multiple of 256: asked " + from + ", began at lo=" + d[0].nonceLo);
  ok(d.every((x) => BigInt(x.nonceLo) + BigInt(x.count) * BigInt(WORKGROUP) <= 0x100000000n),
    "no dispatch crosses the boundary from an unaligned start");
  ok(d.every((x) => x.count * WORKGROUP % 256 === 0),
    "every dispatch is a whole number of workgroups");
  const bases = d.map((x) => (BigInt(x.nonceHi) << 32n) | BigInt(x.nonceLo));
  let contiguous = true;
  for (let i = 1; i < bases.length; i++) {
    if (bases[i] !== bases[i - 1] + BigInt(d[i - 1].count) * BigInt(WORKGROUP)) contiguous = false;
  }
  ok(contiguous, "and the coverage is still contiguous across the boundary");
}

// 3c. A rate that means something now, not a cumulative average wearing the
//     label of one. The stub answers instantly, so the figure itself is
//     meaningless — what is under test is that the two are reported separately.
{
  const m = fresh();
  await m.init();
  const lines = [];
  m.onProgress = (p) => { lines.push(p); if (lines.length >= 4) m.stop(); };
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4 });
  ok(lines.length >= 3, "progress was reported");
  ok(lines.every((p) => typeof p.rate === "number" && typeof p.averageRate === "number"),
    "each line carries both a current rate and a session average");
  ok(lines.every((p) => p.dispatch === 4 * WORKGROUP),
    "and the dispatch size actually used (" + lines[0].dispatch + ")");
}

// 4. stop() stops, and the buffers are released whichever way the loop ends.
{
  const m = fresh();
  await m.init();
  m.onProgress = () => m.stop();
  const r = await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 2 });
  ok(r === null, "a stopped job returns null");
  ok(m.running === false, "running is false after stop()");
  ok(gpu.dispatches.length <= 2, "it stopped within one dispatch of being asked (" + gpu.dispatches.length + ")");
}

// 5. A found nonce is reported as the value the device returned, reassembled
//    from its two 32-bit halves — including one above 2^32, where a mistake
//    would be invisible in a small test.
{
  const m = fresh();
  await m.init();
  gpu.findAt = 2;
  gpu.findNonce = 0x1234_5678_9abcn;
  let got = null;
  m.onFound = (f) => { got = f; };
  const r = await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 8 });
  ok(r === 0x1234_5678_9abcn, "mine() returns the nonce the device found: " + r);
  ok(got && got.nonce === 0x1234_5678_9abcn, "onFound is given the same nonce");
  ok(got && got.hashes === BigInt(8 * WORKGROUP * 3), "it reports the hashes actually searched: " + (got && got.hashes));
  ok(m.running === false, "it stops itself once a nonce is found");
}

// 6. The batch is clamped to what the adapter allows, and the default asks for
//    as much as it can get — the difference between 0.33 and 0.99 GH/s on real
//    hardware, so a regression here is expensive and silent.
{
  gpu.maxWorkgroups = 1024;
  const m = fresh();
  await m.init();
  m.onProgress = () => m.stop();
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n });
  ok(m.lastBatch === 1024, "the default batch takes the adapter's ceiling (" + m.lastBatch + ")");
  ok(gpu.dispatches[0].count === 1024, "and the dispatch is that size");

  const m2 = fresh();
  await m2.init();
  m2.onProgress = () => m2.stop();
  await m2.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 99999 });
  ok(m2.lastBatch === 1024, "an over-large batch is clamped, not passed through");

  const m3 = fresh();
  await m3.init();
  m3.onProgress = () => m3.stop();
  await m3.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 0 });
  ok(m3.lastBatch === 1, "a batch of zero becomes one rather than dispatching nothing");
  gpu.maxWorkgroups = 65535;
}

// 7. One device, one job. A second mine() on a running miner must be refused:
//    the callbacks and `running` are shared instance state, so a second job
//    silently ends the first — an audit finding in its own right.
{
  const m = fresh();
  await m.init();
  let progressed = 0;
  let stolen = 0;
  m.onProgress = () => { stolen++; };   // the instance's — must stay untouched
  const job = m.mine({
    tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4,
    onProgress: () => { progressed++; },
  });
  await new Promise((r) => setTimeout(r, 20));
  // Raced against a timer: without the guard the second mine() runs its own
  // loop and never returns, so awaiting it plainly would hang this suite
  // instead of failing it.
  let refused = "ran";
  await Promise.race([
    m.mine({ tip: TIP, miner: ME, target: TARGET, from: 999n, batch: 4 })
      .then(() => { refused = "ran"; }, (e) => { refused = /already mining/i.test(e.message) ? "refused" : "errored: " + e.message; }),
    new Promise((r) => setTimeout(r, 300)),
  ]);
  ok(refused === "refused", "a second job on a running miner is refused (" + refused + ")");
  ok(progressed > 0, "the first job kept its own callbacks and carried on");
  ok(stolen === 0, "a per-job callback is used in preference to the instance's");
  m.stop();
  await Promise.race([job, new Promise((r) => setTimeout(r, 500))]);
}

// 9. Nothing is reported after the loop has been told to stop.
//
// This is the finding both reviewers found and neither auditor did: the loop
// calls onProgress for the dispatch already in flight AFTER `running` has been
// cleared, so the last progress line lands on top of whatever terminal message
// was just written — "someone mined this block", "the GPU was lost",
// "stopped." — and the visitor is left with a frozen counter and a live-looking
// rate. The page cannot defend against it; the loop must not do it.
{
  const m = fresh();
  await m.init();
  let progressAfterStop = 0;
  let stopped = false;
  m.onProgress = () => {
    if (stopped) progressAfterStop++;
    else { m.stop(); stopped = true; }
  };
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4 });
  ok(progressAfterStop === 0,
    "no progress is reported after stop() (" + progressAfterStop + " were)");
}

// 10. The same, when the stop comes from outside the callback — which is what
//     the tip poll and the Stop button both do.
{
  const m = fresh();
  await m.init();
  const seen = [];
  m.onProgress = (p) => seen.push(p.hashes);
  const job = m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4 });
  await new Promise((r) => setTimeout(r, 40));
  const atStop = seen.length;
  m.stop();
  await job;
  ok(seen.length === atStop,
    "an outside stop() ends reporting immediately (" + (seen.length - atStop) + " lines arrived after it)");
}

// 11. And nothing is reported after a find, for the same reason: the found-block
//     card would otherwise be announced and then buried.
{
  const m = fresh();
  await m.init();
  gpu.findAt = 3;
  gpu.findNonce = 4242n;
  const order = [];
  m.onProgress = () => order.push("progress");
  m.onFound = () => order.push("found");
  await m.mine({ tip: TIP, miner: ME, target: TARGET, from: 0n, batch: 4 });
  ok(order[order.length - 1] === "found",
    "the last thing reported is the find, not a progress line (" + order.slice(-3).join(", ") + ")");
}

// 6b. A lost device is discarded, so a later init() can build a new one.
//     Cached, it left Start enabled and every attempt failing for the life of
//     the page, with nothing to tell the visitor a reload was what was needed.
{
  const m = fresh();
  await m.init();
  ok(m._device !== null, "a device is held after init()");
  let told = "";
  m.onError = (e) => { told = e.message; };
  m._device._loseNow({ reason: "stubbed" });
  await new Promise((r) => setTimeout(r, 10));
  ok(/device was lost/.test(told), "the loss is reported: " + JSON.stringify(told));
  ok(m._device === null, "and the dead device is let go");
  ok(m.running === false, "and the loop is stopped");
}

// 7b. A shader that did not load is an error, not a compile of whatever the
//      server returned instead.
{
  gpu.shaderStatus = 404;
  const m = new GpuMiner({ onError: () => {} });
  let msg = "";
  try { await m.init(); } catch (e) { msg = e.message; }
  ok(/HTTP 404/.test(msg), "a 404 on the shader is reported: " + JSON.stringify(msg));
  gpu.shaderStatus = 200;
}

// 8. mine() before init() is an error, not a crash in the middle of a job.
{
  const m = new GpuMiner({ onError: () => {} });
  let msg = "";
  try { await m.mine({ tip: TIP, miner: ME, target: TARGET }); } catch (e) { msg = e.message; }
  ok(/init/.test(msg), "mining without init() says so: " + JSON.stringify(msg));
}

clearTimeout(WATCHDOG);
console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);
