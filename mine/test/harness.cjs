// Shared scaffolding for the browser suites: the public endpoints stubbed, a
// scriptable EIP-6963 wallet, and a stub WebGPU device so the page's real
// control flow runs on a machine with no graphics card.
//
// The stub device is for the suites that are about the PAGE. The real shader is
// exercised separately, in gpu.test.cjs, on SwiftShader — which works here, but
// only in a secure context, so those pages must be served over http rather
// than opened as about:blank.

const W = (n) => "0x" + BigInt(n).toString(16).padStart(64, "0");

const SEL = {
  tip: "0x2755cd2d", target: "0xd4b83992", height: "0x0ef26743",
  orphanCount: "0xaa3d013c", MAX: "0xd49d5181", mine: "0xe43e322c",
  // The gallery's reads. Left out of an earlier version, which made every
  // `SEL.render` comparison in the gallery test undefined === something and so
  // quietly answered the wrong thing to every call.
  render: "0xc321118c", renderReverse: "0x6383d68a", ownerOf: "0x6352211e",
  minerOf: "0x5f9604a0", noteOf: "0xbc91f34d", epochOf: "0xa3d545f5",
  foldOf: "0xa7f6c3e0", rotationOf: "0x47a34d30", changedOf: "0xd669819a",
  rewardOf: "0xdaa3770c",
};
const HOSTS = ["ethereum-rpc.publicnode.com", "eth.drpc.org", "eth.llamarpc.com", "eth.api.onfinality.io"];
const CONTRACT = "0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE";
const ME = "0x0ac996f181c83e9900fcd72d62040ef16f8f848d";
const TIP = "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";
const TIP2 = "0x0000000000aaaaaa0494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed";

// Chainwork's genesis, which the self-test's first pass uses as its known
// answer. All of it is on chain.
// A nonce that genuinely beats the self-test's second-pass target for the
// stubbed address and tip above, found by brute force with the reference
// keccak. Pass 2's CPU check is real, so a made-up number would fail it.
const PASS2_NONCE = 248935n;

const GATE = {
  tip: "0xfc9527dfbcae89027eb1643499d761e8cbb001a46e87be07dce4a1192017b32f",
  miner: "0x0ac996f181c83e9900FCD72D62040eF16F8f848d",
  nonce: 612340447747n,
  target: "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed",
};

const CHROME = { executablePath: "/usr/bin/google-chrome" };
const GPU_ARGS = [
  "--enable-features=Vulkan,UseSkiaRenderer",
  "--enable-unsafe-webgpu",
  "--use-vulkan=swiftshader",
];

/// Route the four endpoints at the context, so every page in it is stubbed.
async function stubChain(context, opts = {}) {
  const get = () => ({
    tip: TIP, target: W(2n ** 215n), height: 2, orphans: 0, max: 127, block: 26602000,
    ...(typeof opts === "function" ? opts() : opts),
  });
  const seen = { calls: 0, tags: [] };
  for (const host of HOSTS) {
    await context.route("https://" + host + "/**", async (route) => {
      const body = JSON.parse(route.request().postData());
      const s = get();
      if (s.dead) return route.abort();
      let result;
      if (body.method === "eth_chainId") result = "0x1";
      else if (body.method === "eth_blockNumber") result = "0x" + BigInt(s.block).toString(16);
      else {
        seen.calls++;
        seen.tags.push(body.params[1]);
        const map = { [SEL.tip]: s.tip, [SEL.target]: s.target, [SEL.height]: W(s.height),
                      [SEL.orphanCount]: W(s.orphans), [SEL.MAX]: W(s.max) };
        result = map[body.params[0].data];
      }
      await route.fulfill({ status: 200, contentType: "application/json",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) });
    });
  }
  return seen;
}

/// A wallet announced the way a real one does, with a scriptable node.
const WALLET_SCRIPT = ({ me, tip, target, estimate }) => {
  window.__w = { sent: [], txs: [], tip, target, estimate, accounts: [me], chainId: "0x1", fail: null };
  const handlers = {};
  const provider = {
    on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
    request: async ({ method, params }) => {
      window.__w.sent.push(method);
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts": return window.__w.accounts;
        case "eth_chainId": return window.__w.chainId;
        case "eth_getTransactionCount": return "0x5";
        case "eth_call": {
          const sel = params[0].data;
          if (sel === "0x2755cd2d") return window.__w.tip;
          if (sel === "0xd4b83992") return window.__w.target;
          throw new Error("unsupported");
        }
        case "eth_estimateGas": return window.__w.estimate;
        case "eth_sendTransaction":
          if (window.__w.fail) { const e = new Error(window.__w.fail.message); e.code = window.__w.fail.code; throw e; }
          window.__w.txs.push(params[0]);
          return "0x" + "cd".repeat(32);
        case "eth_getTransactionReceipt":
          return { blockNumber: "0x1", status: "0x1", logs: [{}, {}] };
      }
      throw new Error("unexpected " + method);
    },
  };
  window.__fire = (ev, arg) => (handlers[ev] || []).forEach((f) => f(arg));
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", {
    detail: { info: { uuid: "x", name: "Test Wallet", rdns: "test.wallet", icon: "data:," }, provider },
  }));
  window.addEventListener("eip6963:requestProvider", announce);
};

/// A stub WebGPU device. miner.mjs's real loop runs on it; only the shader is
/// not executed. `window.__gpu` scripts what it "finds".
const GPU_SCRIPT = () => {
  // `finds` is a queue of nonces the stub will report, each when a dispatch
  // window actually contains it — so a test cannot prove something the loop
  // never did. The self-test needs two: the genesis answer for pass 1, and a
  // nonce that genuinely beats pass 2's easy target for the stubbed address,
  // because pass 2's CPU check is real.
  window.__gpu = { dispatches: 0, finds: [], delayMs: 2, jobs: [] };
  window.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4, MAP_READ: 8 };
  window.GPUMapMode = { READ: 1 };

  const mk = (size) => {
    const data = new Uint8Array(size);
    return {
      size, _data: data,
      destroy() {}, async mapAsync() { await new Promise((r) => setTimeout(r, window.__gpu.delayMs)); },
      getMappedRange() { return data.buffer; }, unmap() {},
    };
  };
  let jobBuf = null, foundBuf = null, readBuf = null;
  const device = {
    createBuffer({ size }) {
      const b = mk(size);
      if (size === 176) jobBuf = b; else if (!foundBuf) foundBuf = b; else readBuf = b;
      return b;
    },
    createBindGroup: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createComputePipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createCommandEncoder() {
      return {
        beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups(n) { device._n = n; }, end() {} }),
        copyBufferToBuffer() {}, finish: () => ({}),
      };
    },
    queue: {
      writeBuffer(buf, off, src) {
        const b = src instanceof Uint8Array ? src : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
        buf._data.set(b, off);
      },
      submit() {
        const job = new Uint32Array(jobBuf._data.buffer, 0, 44);
        const base = (BigInt(job[42]) << 32n) | BigInt(job[43]);
        window.__gpu.dispatches++;
        window.__gpu.jobs.push({ base: base.toString(), count: device._n });
        const out = new Uint32Array(readBuf._data.buffer, 0, 3);
        out[0] = 0; out[1] = 0; out[2] = 0;
        const span = BigInt(device._n) * 256n;
        for (let i = 0; i < window.__gpu.finds.length; i++) {
          const n = BigInt(window.__gpu.finds[i]);
          if (n >= base && n < base + span) {
            out[0] = 1;
            out[1] = Number(n & 0xffffffffn);
            out[2] = Number((n >> 32n) & 0xffffffffn);
            window.__gpu.finds.splice(i, 1);
            break;
          }
        }
      },
    },
  };
  device.lost = new Promise((res) => { window.__loseGpu = () => res({ reason: "stubbed" }); });
  // `navigator.gpu` is a read-only getter, so a plain assignment is dropped on
  // the floor — and on localhost the real one exists, returning no adapter,
  // which then looks exactly like a machine with no graphics card.
  Object.defineProperty(navigator, "gpu", {
    configurable: true,
    value: {
      requestAdapter: async () => ({
        limits: { maxComputeWorkgroupsPerDimension: 65535, maxComputeInvocationsPerWorkgroup: 256 },
        info: { vendor: "stub", architecture: "test", description: "stub device" },
        requestDevice: async () => device,
      }),
    },
  });
};

module.exports = { W, SEL, HOSTS, CONTRACT, ME, TIP, TIP2, GATE, PASS2_NONCE, CHROME, GPU_ARGS,
                   stubChain, WALLET_SCRIPT, GPU_SCRIPT };

/// Wait for something, and report rather than throw.
///
/// A bare page.waitForFunction throws a Playwright timeout, which kills the
/// suite before its own assertion is reached. The negative controls then score
/// the control as BROKEN — "the suite errored without a failed assertion" —
/// which is true and useless: it proves nothing about whether the assertion
/// polices the guard. These return false instead, so the caller can fail the
/// named assertion.
async function waitFor(page, fn, { timeout = 20000, arg } = {}) {
  try { await page.waitForFunction(fn, arg, { timeout }); return true; }
  catch { return false; }
}

async function waitVisible(page, selector, timeout = 20000) {
  try { await page.waitForSelector(selector, { timeout }); return true; }
  catch { return false; }
}

module.exports.waitFor = waitFor;
module.exports.waitVisible = waitVisible;
