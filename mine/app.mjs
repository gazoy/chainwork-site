// The mining page's controller. No framework, no build step, no dependency.

import { readState, readTip, noteToBytes32, noteProblem, noteBytes, bytes32ToNote,
         rimText, rimBlanked } from "./chain.mjs";
import { GpuMiner, probe } from "./miner.mjs";
import { preimage } from "./job.mjs";
import { keccak256Short, leq } from "./keccak-ref.mjs";
import { discover, available, connect, switchToMainnet, submit, follow, Refused } from "./wallet.mjs";

// A meta content policy cannot send frame-ancestors, and GitHub Pages will not
// send a header, so this is the only way to refuse being framed. A page that
// can be framed can be covered with somebody else's buttons.
if (self !== top) {
  try { top.location = self.location; } catch { document.documentElement.textContent = ""; }
}

const $ = (id) => document.getElementById(id);
const hex = (u8) => "0x" + [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");

function hexToBytes(h) {
  const s = String(h).replace(/^0x/, "").padStart(64, "0");
  return Uint8Array.from(s.match(/../g).map((x) => parseInt(x, 16)));
}

/// Status carries a word as well as a colour, because colour alone is no use
/// to a reader who cannot see it.
function say(el, text, cls) {
  const prefix = cls === "err" ? "Problem: " : cls === "ok" ? "Done: " : "";
  el.textContent = text ? prefix + text : "";
  el.className = "log" + (cls ? " " + cls : "");
}

function rateStr(h) {
  if (!isFinite(h) || h <= 0) return "—";
  if (h >= 1e9) return (h / 1e9).toFixed(2) + " GH/s";
  if (h >= 1e6) return (h / 1e6).toFixed(1) + " MH/s";
  if (h >= 1e3) return (h / 1e3).toFixed(1) + " kH/s";
  return h.toFixed(0) + " H/s";
}

const bigStr = (n) => n.toLocaleString("en-GB");

/// "about 2^41.7". To one decimal place, because rounding down said 2^41 for
/// anything up to 2^42 — understating the work by as much as half.
function powStr(n) {
  const x = typeof n === "bigint" ? n : BigInt(Math.round(n));
  const bits = x.toString(2).length - 1;
  const frac = Math.log2(Number(x) / Number(2n ** BigInt(bits)));
  return "2^" + (bits + frac).toFixed(1);
}

function durStr(secs) {
  if (!isFinite(secs) || secs <= 0) return "—";
  if (secs < 90) return Math.round(secs) + " seconds";
  if (secs < 5400) return Math.round(secs / 60) + " minutes";
  if (secs < 172800) return (secs / 3600).toFixed(1) + " hours";
  return (secs / 86400).toFixed(1) + " days";
}

// ------------------------------------------------------------- chain state

let state = null;

/// Returns whether it worked. The caller must care: an earlier version left
/// `state` holding an old value after a failed read and said nothing, so Start
/// would quietly mine whatever the page last managed to see.
async function refresh() {
  say($("s-log"), "asking the endpoints…");
  let next;
  try {
    next = await readState();
  } catch (e) {
    state = null;
    say($("s-log"), "could not read the chain: " + e.message, "err");
    $("s-height").textContent = "—";
    gate();
    return false;
  }
  state = next;
  $("s-height").textContent = state.height + " of " + state.max;
  $("s-tip").textContent = state.tip;
  $("s-target").textContent = state.targetHex;
  $("s-work").textContent = "about " + powStr(state.expected) + " hashes (" + bigStr(state.expected) + ")";
  $("s-orphans").textContent = state.orphans;
  $("s-block").textContent = bigStr(state.block);
  $("k-work").textContent = "about " + powStr(state.expected);
  say($("s-log"), "read at block " + bigStr(state.block) + ", " + new Date(state.at).toLocaleTimeString(), "ok");

  if (state.height >= state.max) {
    say($("m-log"), "All " + state.max + " coins have been mined. There is nothing left to find.", "err");
    $("m-start").disabled = true;
    return true;
  }
  gate();
  return true;
}

// ---------------------------------------------------------------- self-test

let gatePassed = false;   // pass 1: the GPU can find an answer we already know
let addrPassed = false;   // pass 2: the visitor's own address packs and hashes
let gpu = null;           // one device for the page; a second would leak one

async function gpuReady() {
  if (gpu) return gpu;
  const m = new GpuMiner({
    onError: (e) => {
      // A driver reset is not a transient hiccup: the device is gone. Kept
      // cached, it left Start enabled and every later attempt failing for the
      // life of the page, with nothing to say a reload was what was needed.
      if (/device was lost/i.test(e.message)) {
        gpu = null;
        gatePassed = false;
        addrPassed = false;
        stopPoll();
        $("m-rate").textContent = "";
        say($("t-log"), "the GPU was reset by the driver, so the self-test has to be run again before mining.", "err");
        say($("m-log"), "the GPU was reset, so mining stopped. Run the self-test again.", "err");
        gate();
        return;
      }
      say($("t-log"), e.message, "err");
    },
  });
  await m.init();
  gpu = m;
  return gpu;
}

// Chainwork's own first coin. The nonce that won it, the address it was won
// for, and the hash it produced are all on chain, so this is a question with a
// published answer — which is what makes it a test rather than a demonstration.
// A card that returns the wrong nonce fails, and so does one that returns
// nothing, which is the failure that would otherwise cost somebody a whole
// evening in silence.
const GATE = {
  tip: "0xfc9527dfbcae89027eb1643499d761e8cbb001a46e87be07dce4a1192017b32f",
  miner: "0x0ac996f181c83e9900FCD72D62040eF16F8f848d",
  nonce: 612340447747n,
  target: "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed",
  window: 1n << 18n,
};

// The second pass: a target found in a moment, against the visitor's own
// address, so the twenty bytes that will be hashed for hours are the twenty
// bytes that were checked. About 2^16 hashes.
//
// It does NOT exercise the word-0-ties-then-word-1 comparison the live target
// depends on — any target that does needs 2^32 hashes or more, which is not a
// thing to put in front of somebody as a "self-test". Pass 1 covers that path
// instead, and for free: the genesis hash has word 0 zero and word 1 non-zero,
// exactly like the live target, and the answer is already known so only 2^18
// nonces have to be searched to reach it.
const EASY = "0x0000ffff" + "0".repeat(56);

async function runSelfTest() {
  const log = $("t-log");
  $("t-run").disabled = true;
  $("t-cancel").disabled = false;
  try {
    const p = await probe();
    if (!p.ok) { say(log, p.reason, "err"); return; }
    const card = [p.vendor, p.architecture, p.description].filter(Boolean).join(" ") || "unknown";
    say(log, "GPU: " + card + "\ncompiling the shader…");

    const miner = await gpuReady();

    // ---- pass 1: the known answer
    say(log, "GPU: " + card + "\nlooking for a nonce this page already knows…");
    let overshot = false;
    const from = GATE.nonce - GATE.window;
    const nonce = await miner.mine({
      tip: GATE.tip, miner: GATE.miner, target: GATE.target, from,
      batch: 2048,                                   // 2^19 nonces a dispatch
      onProgress: ({ nonce: at }) => {
        if (at > GATE.nonce + GATE.window) { overshot = true; miner.stop(); }
      },
    });
    if (overshot || nonce === null) {
      say(log, "your GPU searched past the answer without finding it. This page knows the nonce for " +
        "Chainwork's first coin, and your card did not return it, so the shader or the byte packing is " +
        "wrong on this machine. Mining would run all night and find nothing.", "err");
      gatePassed = false;
      return;
    }
    if (nonce !== GATE.nonce) {
      say(log, "your GPU returned nonce " + nonce + " where the answer is " + GATE.nonce +
        ". Not mining with this.", "err");
      gatePassed = false;
      return;
    }
    const h1 = keccak256Short(preimage(GATE.tip, GATE.miner, nonce));
    if (hex(h1) !== GATE.target) {
      say(log, "the nonce is right but re-hashing it here gives " + hex(h1) +
        ", which is not the hash that won that block. Not mining with this.", "err");
      gatePassed = false;
      return;
    }
    gatePassed = true;

    // ---- pass 2: the visitor's own address
    if (!wallet) {
      say(log, "PASS — your GPU found the nonce that won Chainwork's first coin (" + GATE.nonce +
        "), and an independent JavaScript keccak confirms the hash.\nGPU: " + card +
        "\nConnect a wallet for the second, instant pass on your own address.", "ok");
      gate();
      return;
    }
    await runAddressPass(card);
  } catch (e) {
    say(log, e.message, "err");
  } finally {
    $("t-run").disabled = false;
    $("t-cancel").disabled = true;
    gate();
  }
}

async function runAddressPass(card) {
  const log = $("t-log");
  const miner = await gpuReady();
  const nonce = await miner.mine({
    tip: state ? state.tip : GATE.tip, miner: wallet.address, target: EASY, from: 0n, batch: 256,
  });
  if (nonce === null) {
    say(log, "the second pass, on your own address, found nothing. Not mining with this.", "err");
    addrPassed = false;
    return;
  }
  const h = keccak256Short(preimage(state ? state.tip : GATE.tip, wallet.address, nonce));
  if (!leq(h, hexToBytes(EASY))) {
    say(log, "the second pass returned nonce " + nonce + ", but re-hashing it here gives " + hex(h) +
      ", which is over that target. Not mining with this.", "err");
    addrPassed = false;
    return;
  }
  addrPassed = true;
  say(log, "PASS, both ways. Your GPU found the nonce that won Chainwork's first coin (" + GATE.nonce +
    "), and it hashes your own address correctly too.\nGPU: " + card, "ok");
}

$("t-run").addEventListener("click", runSelfTest);
$("t-cancel").addEventListener("click", () => {
  if (gpu) gpu.stop();
  say($("t-log"), "cancelled.");
});

// ------------------------------------------------------------------- wallet

let wallet = null;

function renderWallets() {
  const box = $("w-choices");
  const list = available();
  box.textContent = "";
  if (list.length === 0) {
    say($("w-log"), "No wallet found in this browser. MetaMask, Rabby, Frame and anything else that injects a provider will appear here.", "err");
    return;
  }
  for (const w of list) {
    const b = document.createElement("button");
    b.textContent = w.name;
    b.disabled = !!(gpu && gpu.running);
    b.addEventListener("click", () => doConnect(w.rdns));
    box.appendChild(b);
  }
}

async function doConnect(rdns) {
  const log = $("w-log");
  say(log, "waiting for the wallet…");
  try {
    wallet = await connect(rdns);
    if (String(wallet.chainId).toLowerCase() !== "0x1") {
      say(log, "Connected " + wallet.address + ", but the wallet is not on Ethereum mainnet. Asking it to switch…");
      await switchToMainnet(wallet.provider);
      // Checked again afterwards: a wallet can decline, or switch to something
      // else, and saying "Connected" either way was a false statement about
      // what had been verified.
      wallet.chainId = await wallet.provider.request({ method: "eth_chainId" });
      if (String(wallet.chainId).toLowerCase() !== "0x1") {
        const bad = wallet.chainId;
        wallet = null;
        say(log, "the wallet is still not on Ethereum mainnet (chain " + bad + "). Switch it there and connect again.", "err");
        gate();
        return;
      }
    }
    watchWallet(wallet.provider);
    say(log, "Connected: " + wallet.address +
      "\nThis address is hashed into every attempt, so the work is yours alone.", "ok");
    if (gatePassed && !addrPassed) await runAddressPass("as before");
    gate();
  } catch (e) {
    wallet = null;
    say(log, "not connected: " + (e.message || "the wallet refused"), "err");
    gate();
  }
}

/// A wallet that changes account or chain under a running job invalidates
/// nothing already found — the block belongs to the address it was mined for —
/// but it must not go on mining for an address nobody is holding.
let watched = new WeakSet();
function watchWallet(provider) {
  if (!provider.on || watched.has(provider)) return;
  watched.add(provider);
  provider.on("accountsChanged", (accts) => {
    const now = accts && accts[0] ? String(accts[0]).toLowerCase() : null;
    if (gpu && gpu.running) {
      gpu.stop();
      say($("m-log"), "the wallet changed account while mining, so the search was stopped. " +
        (found ? "The block already found is still yours — it belongs to the address it was mined for." : ""), "err");
    }
    if (wallet) wallet.address = now;
    if (!now) wallet = null;
    say($("w-log"), now ? "account is now " + now : "the wallet disconnected.", now ? null : "err");
    gate();
  });
  provider.on("chainChanged", (id) => {
    if (gpu && gpu.running) gpu.stop();
    if (wallet) wallet.chainId = id;
    say($("w-log"), String(id).toLowerCase() === "0x1"
      ? "back on Ethereum mainnet."
      : "the wallet moved to chain " + id + ", which is not Ethereum mainnet. Nothing can be submitted from there.",
      String(id).toLowerCase() === "0x1" ? null : "err");
    gate();
  });
}

// -------------------------------------------------------------------- mining

let poll = null;
let found = null;

function gate() {
  const onChain = !!(wallet && String(wallet.chainId).toLowerCase() === "0x1");
  const ready = gatePassed && addrPassed && onChain && state && state.height < state.max && !found;
  const running = !!(gpu && gpu.running);

  $("m-start").disabled = !ready || running;
  $("m-stop").disabled = !running;
  // Everything that could interrupt a running job, or move the figures under
  // it, is out of reach while it runs. One click on the self-test used to end
  // a two-hour search in silence.
  $("t-run").disabled = running;
  $("s-refresh").disabled = running;
  for (const b of $("w-choices").querySelectorAll("button")) b.disabled = running;

  if (running) return;
  const log = $("m-log");
  const housekeeping = log.textContent === "" || /^(Waiting on|Ready\.)/.test(log.textContent);
  if (found) {
    if (housekeeping) say(log, "A block is waiting to be submitted below. Mining is paused until you submit or discard it.");
    return;
  }
  if (ready) {
    if (housekeeping) say(log, "Ready. Mining tip " + state.tip + " for " + wallet.address + ".");
    return;
  }
  if (!housekeeping) return;
  const missing = [];
  if (!gatePassed) missing.push("the self-test");
  if (!onChain) missing.push("a wallet on Ethereum mainnet");
  else if (!addrPassed) missing.push("the second self-test pass on your address");
  if (!state) missing.push("the chain state");
  if (missing.length) say(log, "Waiting on " + missing.join(" and ") + ".");
}

/// A random starting point, so two sessions of your own do not grind the same
/// numbers. The top bit is cleared: the shader carries the nonce as two 32-bit
/// words and would wrap silently past 2^64, so every session is given 2^63 of
/// room ahead of it, which no session can use. (Two DIFFERENT miners never
/// collide in any case — the address is part of what is hashed.)
function randomStart() {
  const r = new Uint32Array(2);
  crypto.getRandomValues(r);
  return ((BigInt(r[0]) & 0x7fffffffn) << 32n) | BigInt(r[1]);
}

$("m-start").addEventListener("click", async () => {
  // Disabled on the first line, before any await. The read below takes seconds,
  // and two clicks inside it used to start two searches on one device, each
  // reporting half the truth.
  $("m-start").disabled = true;
  const log = $("m-log");
  if (!(await refresh())) {
    say(log, "the chain could not be read just now, so nothing was started.", "err");
    gate();
    return;
  }
  if (!state || state.height >= state.max || !wallet) { gate(); return; }

  const minedTip = state.tip;
  const minedTarget = state.target;
  const minedBy = wallet.address;              // captured, never read live
  const minedExpected = state.expected;
  found = null;
  $("f-card").classList.add("hide");

  let miner;
  try {
    say(log, "starting the GPU…");
    miner = await gpuReady();
  } catch (e) {
    say(log, "could not start the GPU: " + e.message, "err");
    gate();
    return;
  }

  const onProgress = ({ hashes, rate, averageRate, seconds, dispatch }) => {
    $("m-rate").textContent = rateStr(rate);
    say(log,
      bigStr(hashes) + " hashes in " + durStr(seconds) +
      "\nat this rate a block takes about " + durStr(Number(minedExpected) / rate) +
      " on average — and that figure does not come down as you go, because every hash is an independent attempt" +
      "\nsession average " + rateStr(averageRate) + ", dispatch " + bigStr(dispatch) + " hashes"
    );
  };

  const onFound = ({ nonce, hashes, seconds }) => {
    stopPoll();
    const h = keccak256Short(preimage(minedTip, minedBy, nonce));
    const okWork = leq(h, hexToBytes("0x" + minedTarget.toString(16).padStart(64, "0")));
    $("m-rate").textContent = "";
    if (!okWork) {
      say(log, "The GPU reported nonce " + nonce + ", but re-hashing it here gives " + hex(h) +
        ", which is NOT under the target. Nothing will be submitted. Please report this.", "err");
      gate();
      return;
    }
    found = { nonce, hash: hex(h), tip: minedTip, miner: minedBy };
    keepFound();
    say(log, "Found after " + bigStr(hashes) + " hashes in " + durStr(seconds) +
      ", and verified independently on the CPU.", "ok");
    showFound();
    $("f-card").scrollIntoView({ behavior: "smooth", block: "center" });
    gate();
  };

  try {
    startPoll(minedTip);
    const start = randomStart();
    say(log, "mining tip " + minedTip + " from nonce " + bigStr(start));
    // Started, THEN gated: mine() claims `running` before its first await, so
    // calling gate() after this line is what disables the self-test, the
    // refresh and the wallet buttons and enables Stop. Gating first left Stop
    // dead for the life of the job.
    const job = miner.mine({
      tip: minedTip, miner: minedBy,
      target: "0x" + minedTarget.toString(16).padStart(64, "0"),
      from: start,
      onProgress, onFound,
      onError: (e) => { stopPoll(); say(log, "the GPU stopped: " + e.message, "err"); gate(); },
    });
    gate();
    await job;
  } catch (e) {
    say(log, "could not mine: " + e.message, "err");
  } finally {
    stopPoll();
    gate();
  }
});

$("m-stop").addEventListener("click", () => {
  if (gpu) gpu.stop();
  stopPoll();
  $("m-rate").textContent = "";
  say($("m-log"), "stopped.");
  gate();
});

/// While mining, watch the tip. Carrying on after it moves is the one mistake
/// that costs a whole session's work. A failure to read it is said out loud
/// after two tries: silence here used to mean the page mined for hours with no
/// watch at all and no way for anyone to know.
let pollFails = 0;
function startPoll(minedTip) {
  stopPoll();
  pollFails = 0;
  poll = setInterval(async () => {
    let now;
    try {
      now = await readTip();
      pollFails = 0;
    } catch (e) {
      if (++pollFails === 2) {
        say($("m-log"), "the endpoints will not say what the current block is (" + e.message +
          "), so the tip is no longer being watched. The search is still running; stop it if you would " +
          "rather not grind against a chain you cannot see.", "err");
      }
      return;
    }
    if (now !== minedTip) {
      if (gpu) gpu.stop();
      stopPoll();
      $("m-rate").textContent = "";
      say($("m-log"), "Someone mined this block. The tip moved to " + now +
        ", so the search was stopped — every hash from here would be against a parent the chain has " +
        "left behind. Press start to mine the new tip.", "err");
      refresh();
    }
  }, 20000);
}

function stopPoll() {
  if (poll) clearInterval(poll);
  poll = null;
}

// -------------------------------------------------------- the found block

const KEEP = "chainwork:found";

/// Kept for this tab only, so a reload does not throw away hours of work.
function keepFound() {
  try {
    sessionStorage.setItem(KEEP, JSON.stringify({ ...found, nonce: String(found.nonce) }));
  } catch { /* nothing to do */ }
}
function dropFound() {
  found = null;
  try { sessionStorage.removeItem(KEEP); } catch { /* nothing to do */ }
  $("f-card").classList.add("hide");
}

function showFound() {
  $("f-nonce").textContent = String(found.nonce);
  $("f-hash").textContent = found.hash;
  $("f-tip").textContent = found.tip;
  $("f-miner").textContent = found.miner;
  $("f-submit").disabled = false;
  $("f-discard").textContent = "Discard block " + found.nonce;
  say($("f-log"), "");
  updateNote();
  $("f-card").classList.remove("hide");
}

/// The inscription, in bytes, as it will be sent — and decoded back from those
/// bytes, so what is shown is what the chain will hold rather than what was
/// typed at it.
function updateNote() {
  const text = $("f-note").value;
  const n = noteBytes(text);
  $("f-count").textContent = n + "/31 bytes";
  const problem = noteProblem(text);
  if (problem) {
    say($("f-preview"), problem, "err");
    $("f-submit").disabled = true;
    return;
  }
  const bytes32 = noteToBytes32(text);
  const rim = rimText(text);
  const blanked = rimBlanked(text);
  const el = $("f-preview");

  if (text === "") {
    el.className = "log";
    el.textContent = "The rim will be blank.";
  } else if (blanked === 0) {
    el.className = "log";
    el.textContent = "The rim will read “" + rim + "”\nstored as " + bytes32;
  } else {
    // The contract keeps all 31 bytes but draws only its own allowlist, so an
    // accent or an emoji is kept for ever and never shown. Saying "the rim
    // will read" what was typed would be a false statement at the moment of
    // signing, which is the one place it matters most.
    el.className = "log err";
    el.textContent =
      "The rim will read “" + rim + "” — not what you typed.\n" +
      "The contract draws only digits, letters, space and . , - ' and blanks " +
      "everything else, so " + blanked + " byte" + (blanked === 1 ? "" : "s") +
      " of this will be kept on chain for ever and never shown. You can submit " +
      "it anyway; it just will not appear on the coin.\nstored as " + bytes32;
  }
  $("f-submit").disabled = false;
}

$("f-note").addEventListener("input", updateNote);

$("f-discard").addEventListener("click", () => {
  if (!found) return;
  const n = found.nonce;
  dropFound();
  say($("m-log"), "discarded block " + n + ". You can start mining again.");
  gate();
});

// A found block is hours of work that exists nowhere else yet.
window.addEventListener("beforeunload", (e) => {
  if (found) { e.preventDefault(); e.returnValue = ""; }
});

// ----------------------------------------------------------------- submitting

$("f-submit").addEventListener("click", async () => {
  const log = $("f-log");
  if (!found || !wallet) return;
  const note = noteToBytes32($("f-note").value);
  if (note === null) { say(log, noteProblem($("f-note").value), "err"); return; }

  $("f-submit").disabled = true;
  try {
    const { hash } = await submit(wallet, found, note, {
      onStep: (step) => say(log, step + "…"),
      confirm: async (question) => window.confirm(question),
    });
    say(log, "Sent. Transaction " + hash +
      "\nIt is not yours until it confirms, and a transaction that confirms can still have been recorded " +
      "as an orphan rather than minting. Watching for the receipt.", "ok");
    const a = document.createElement("a");
    a.href = "https://etherscan.io/tx/" + hash;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "follow it on Etherscan";
    log.appendChild(document.createTextNode("\n"));
    log.appendChild(a);
    dropFound();
    $("f-note").value = "";
    $("m-start").disabled = true;    // until the next good refresh
    gate();

    const r = await follow(wallet, hash, { onStep: () => {} });
    const words = {
      minted: "It minted. The coin is yours.",
      orphaned: "It confirmed, but as an orphan: the fee was spent and no coin was minted. Someone else's block landed first.",
      failed: "The transaction failed on chain. No coin, and the gas is spent.",
      pending: "Still not mined after five minutes. Nothing is wrong with the page; check the transaction yourself.",
    };
    say(log, words[r.state] || "unknown outcome", r.state === "minted" ? "ok" : "err");
    refresh();
  } catch (e) {
    say(log, e.message || "the wallet refused", "err");
    if (e instanceof Refused || e.name === "Refused") {
      if (e.clearFound) { dropFound(); }
      if (e.allowRetry && found) $("f-submit").disabled = false;
    } else {
      $("f-submit").disabled = false;
    }
    gate();
  }
});

// ----------------------------------------------------------------------- boot

discover();
renderWallets();
// Wallets announce themselves whenever they are ready, which is not always
// before this line runs.
window.addEventListener("eip6963:announceProvider", () => setTimeout(renderWallets, 0));

// Restore an unsubmitted block after a reload, rather than losing the session.
try {
  const raw = sessionStorage.getItem(KEEP);
  if (raw) {
    const f = JSON.parse(raw);
    if (f && f.tip && f.hash && f.miner) {
      found = { ...f, nonce: BigInt(f.nonce) };
      showFound();
      say($("m-log"), "a block found earlier in this tab is still waiting to be submitted.");
    }
  }
} catch { /* nothing to restore */ }

$("s-refresh").addEventListener("click", refresh);
refresh();
