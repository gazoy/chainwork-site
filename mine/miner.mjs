// WebGPU miner for Chainwork. Browser module, no dependencies, no build step.
//
//   import { GpuMiner, probe } from "./miner.mjs";
//
// Searches for a nonce whose work hash is at or under the target. It does not
// touch a wallet, a key or the network: it is handed a tip, a miner address and
// a target, and it reports nonces. Submitting one is the caller's business.
//
// The shader is generated and its arithmetic is tested on the host in
// gen-kernel.mjs and job.mjs. What cannot be tested without a GPU is whether a
// given driver compiles and runs it, which is what probe() is for.

import { buildBlock, targetWords } from "./job.mjs";

const WORKGROUP = 256;

/// Is WebGPU usable here, and on what? Returns a plain object either way, so a
/// page can explain itself rather than just failing.
export async function probe() {
  if (!("gpu" in navigator)) {
    return { ok: false, reason: "this browser has no WebGPU (try Chrome or Edge 113+)" };
  }
  let adapter;
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch (e) {
    return { ok: false, reason: "WebGPU adapter request failed: " + e.message };
  }
  if (!adapter) {
    return { ok: false, reason: "no WebGPU adapter — on a laptop this often means the discrete GPU is disabled for the browser" };
  }
  // `adapter.info` is the standard property; `requestAdapterInfo()` was the
  // earlier spelling and has been removed from recent Chrome, where asking for
  // it alone leaves the page reporting "GPU: unknown".
  const info = adapter.info ?? (await adapter.requestAdapterInfo?.()) ?? {};
  return {
    ok: true,
    vendor: info.vendor || "unknown",
    architecture: info.architecture || "",
    description: info.description || "",
    maxWorkgroups: adapter.limits.maxComputeWorkgroupsPerDimension,
    maxInvocations: adapter.limits.maxComputeInvocationsPerWorkgroup,
  };
}

export class GpuMiner {
  constructor({ onProgress, onFound, onError } = {}) {
    this.onProgress = onProgress || (() => {});
    this.onFound = onFound || (() => {});
    this.onError = onError || ((e) => console.error(e));
    this.running = false;
    this._device = null;
  }

  async init(shaderUrl = new URL("./keccak.wgsl", import.meta.url)) {
    const p = await probe();
    if (!p.ok) throw new Error(p.reason);
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    this._device = await adapter.requestDevice();
    this._device.lost.then((info) => {
      this.running = false;
      // Discard the dead device, so a later init() can build a new one. Kept,
      // this cached a device every later job would fail on for the life of the
      // page, with no way for the visitor to know a reload was what was needed.
      this._device = null;
      this.onError(new Error("the GPU device was lost: " + (info.reason || "unknown")));
    });

    const res = await fetch(shaderUrl);
    if (!res.ok) throw new Error("the shader could not be loaded: HTTP " + res.status);
    const code = await res.text();
    // Surface compilation diagnostics rather than failing silently on a
    // driver that rejects something.
        const module = this._device.createShaderModule({ code });
    const info = await module.getCompilationInfo?.();
    const errors = (info?.messages || []).filter((m) => m.type === "error");
    if (errors.length) {
      throw new Error("shader did not compile: " + errors.map((m) => `${m.lineNum}: ${m.message}`).join("; "));
    }

    this._pipeline = await this._device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    this._adapterInfo = p;
    this._maxWorkgroups = adapter.limits.maxComputeWorkgroupsPerDimension;
    return p;
  }

  stop() {
    this.running = false;
  }

  /// Mine until a nonce is found or stop() is called.
  ///
  /// tip      the contract's current tip, 0x-prefixed 32 bytes
  /// miner    the address that will own the coin
  /// target   the contract's current target, 0x-prefixed
  /// from     where to start searching (default 0) — give different miners
  ///          different starting points so they do not all grind the same
  ///          nonces
  /// batch    workgroups per dispatch. Defaults to as many as the adapter
  ///          allows, which is what makes the difference between being
  ///          round-trip bound and compute bound: at a million hashes a
  ///          dispatch the wait for the buffer map dominates, and the same
  ///          card measures three times slower than at sixteen million.
  ///
  /// onProgress / onFound / onError may be given per job. They default to the
  /// instance's, but a job that passes its own cannot have them taken over by
  /// another job on the same device — which is what let one click on the
  /// self-test end a two-hour mining run and route its block to a no-op.
  async mine({ tip, miner, target, from = 0n, batch = Infinity,
               onProgress, onFound, onError } = {}) {
    // Claimed before the first await, so there is no window for a second job
    // to slip in behind this one. `running` and the device are shared state.
    if (this.running) throw new Error("already mining");
    this.running = true;
    try {
      return await this._run({ tip, miner, target, from, batch, onProgress, onFound, onError });
    } finally {
      this.running = false;
    }
  }

  async _run({ tip, miner, target, from, batch, onProgress, onFound, onError }) {
    const progress = onProgress || this.onProgress;
    const found = onFound || this.onFound;
    if (!this._device) throw new Error("call init() first");
    const dev = this._device;

    const blockWords = buildBlock(tip, miner);
    const targetW = targetWords(target);

    // The job buffer: 34 block words, 8 target words, nonceHi, nonceLoBase.
    const job = new Uint32Array(44);
    job.set(blockWords, 0);
    job.set(targetW, 34);

    const jobBuf = dev.createBuffer({
      size: job.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const foundBuf = dev.createBuffer({
      size: 12,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = dev.createBuffer({ size: 12, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const bind = dev.createBindGroup({
      layout: this._pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: jobBuf } },
        { binding: 1, resource: { buffer: foundBuf } },
      ],
    });

    // A dispatch is a full GPU round-trip: encode, submit, wait for the map.
    // At a million hashes a dispatch the wait dominates, so push the batch as
    // high as the adapter allows.
    const ceiling = this._maxWorkgroups || 65535;
    batch = Math.max(1, Math.min(batch, ceiling));
    this.lastBatch = batch;
    const perDispatch = BigInt(batch) * BigInt(WORKGROUP);
    // Aligned to a workgroup's worth of nonces. The shader adds the invocation
    // index to the low 32-bit word only, so a dispatch must not straddle a
    // 32-bit boundary; with an aligned start, every dispatch of a whole number
    // of workgroups divides that boundary exactly, and the clamp below never
    // has to produce a partial one. Unaligned, the first window ended short
    // and the deficit was made up in a way no test could see.
    let nonce = BigInt(from) & ~0xffn;
    let hashes = 0n;
    const started = performance.now();
    let lastT = started;
    let ema = null;
    const ALPHA = 2 / 9; // an eight-dispatch exponential mean

    try {
      while (this.running) {
        const hi = Number((nonce >> 32n) & 0xffffffffn);
        const lo = Number(nonce & 0xffffffffn);
        // A dispatch must not cross a 32-bit boundary, because the shader adds
        // the invocation index to the low word only. Because `nonce` starts
        // aligned to 256 and every dispatch advances by a whole number of
        // workgroups, `room` is always a multiple of 256 here, so this divides
        // exactly and the `|| 1` is unreachable — kept as belt and braces, not
        // as the mechanism. (The audit found that without the aligned start it
        // *was* the mechanism, and that a mistake there would have been
        // invisible: the arithmetic self-corrected a window later.)
        const room = 0x100000000n - BigInt(lo);
        const thisBatch = room < perDispatch ? Number(room / BigInt(WORKGROUP)) || 1 : batch;

        job[42] = hi;
        job[43] = lo;
        dev.queue.writeBuffer(jobBuf, 0, job);
        dev.queue.writeBuffer(foundBuf, 0, new Uint32Array([0, 0, 0]));

        const enc = dev.createCommandEncoder();
        const pass = enc.beginComputePass();
        pass.setPipeline(this._pipeline);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(thisBatch);
        pass.end();
        enc.copyBufferToBuffer(foundBuf, 0, readBuf, 0, 12);
        dev.queue.submit([enc.finish()]);

        await readBuf.mapAsync(GPUMapMode.READ);
        const got = new Uint32Array(readBuf.getMappedRange().slice(0));
        readBuf.unmap();

        hashes += BigInt(thisBatch) * BigInt(WORKGROUP);

        if (got[0] !== 0) {
          const hit = (BigInt(got[2]) << 32n) | BigInt(got[1]);
          this.running = false;
          found({ nonce: hit, hashes, seconds: (performance.now() - started) / 1000 });
          return hit;
        }

        nonce += BigInt(thisBatch) * BigInt(WORKGROUP);
        const now = performance.now();
        const secs = (now - started) / 1000;
        const dt = Math.max((now - lastT) / 1000, 1e-9);
        lastT = now;
        const inst = (thisBatch * WORKGROUP) / dt;
        ema = ema === null ? inst : ema + ALPHA * (inst - ema);
        // Only while the flag is still set. A stop that lands mid-dispatch —
        // which is what the tip poll, the Stop button and a lost device all do
        // — used to let this line fire once more and overwrite the message
        // that had just explained why the search ended, leaving a frozen
        // counter and a rate for a GPU that was no longer working.
        if (this.running) {
          progress({
            hashes, nonce, seconds: secs,
            rate: ema,                                 // what it is doing now
            averageRate: Number(hashes) / secs,        // over the whole session
            dispatch: thisBatch * WORKGROUP,
          });
        }
        // No timer here on purpose. `await readBuf.mapAsync(...)` above is
        // already a real yield — it is resolved by the GPU finishing the
        // dispatch, not by a clock — so the page stays responsive and stop()
        // still lands. A `setTimeout` would do the same in a visible tab, but
        // Chrome clamps timers to roughly one a second in a background tab,
        // which throttled this loop to a sixth of its speed the moment the
        // window lost focus.
      }
      return null;
    } finally {
      jobBuf.destroy();
      foundBuf.destroy();
      readBuf.destroy();
    }
  }
}
