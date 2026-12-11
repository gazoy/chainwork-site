// Connecting a wallet, and submitting a block.
//
// The only transaction this page can ever build is mine(nonce, note) to the
// Chainwork contract. There is no approval, no transfer, no signature request
// of any other kind, and no path by which a different address or a different
// function can be reached.
//
// Submission is deliberately obstructive, and the checks are made through the
// WALLET'S OWN node wherever possible — because that is the node that will
// broadcast the transaction. An audit found the earlier version asked the same
// four public endpoints it had been mining on, and that ordinary lag was enough
// for all four to confirm a tip the chain had already left behind: the estimate
// then succeeded, because the contract accepts superseded work rather than
// rejecting it, and the visitor paid for a guaranteed orphan.
//
// It also keeps a record of what it sent BEFORE it sends it, because the five
// ways to pay twice for one block all look identical from the page's side: a
// wallet that broadcasts and then errors, a retry after the page's own refusal,
// a second tab, a second machine, and mining the same tip again after a
// successful send.

import {
  CONTRACT, CHAIN_ID, SEL, mineCalldata, readPinnedTip,
} from "./chain.mjs";

const providers = new Map(); // rdns -> { info, provider }

/// EIP-6963. Wallets announce themselves, which is how more than one can be
/// offered rather than whichever won the race for `window.ethereum`. That
/// property is still read as a fallback for wallets older than the standard —
/// see `available()`.
export function discover() {
  window.addEventListener("eip6963:announceProvider", (e) => {
    const d = e.detail;
    if (d && d.info && d.provider && d.info.rdns) {
      providers.set(d.info.rdns, { info: d.info, provider: d.provider });
    }
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}

export function available() {
  const list = [...providers.values()].map((p) => ({
    rdns: p.info.rdns,
    name: p.info.name,
    icon: p.info.icon,
  }));
  // A wallet that predates EIP-6963 still deserves to work.
  if (list.length === 0 && window.ethereum) {
    list.push({ rdns: "legacy", name: "Injected wallet", icon: null });
  }
  return list;
}

function providerFor(rdns) {
  if (rdns === "legacy") return window.ethereum;
  const p = providers.get(rdns);
  if (!p) throw new Error("that wallet is no longer there");
  return p.provider;
}

export async function connect(rdns) {
  const provider = providerFor(rdns);
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  if (!Array.isArray(accounts) || accounts.length === 0) throw new Error("no account");
  const chainId = await provider.request({ method: "eth_chainId" });
  return { provider, rdns, address: accounts[0], chainId };
}

export async function switchToMainnet(provider) {
  await provider.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: CHAIN_ID }],
  });
}

/// Hex quantity, no leading zeros — what JSON-RPC wants, which is not what
/// toString(16) always gives.
function qty(n) {
  const h = BigInt(n).toString(16);
  return "0x" + (h === "" ? "0" : h.replace(/^0+(?=.)/, ""));
}

/**
 * Submit a found block.
 *
 * @param wallet   from connect()
 * @param found    { nonce, hash, tip } — the tip the nonce was found against
 * @param note     32-byte hex, from chain.mjs noteToBytes32
 * @param onStep   called with a short line per check, so the person can see
 *                 what is being verified rather than watching a spinner
 */
/// A refusal, carrying what the page should do about it.
///
/// `clearFound` means the block is dead and the card must go: offering it again
/// is how one of the double-fee routes worked. `allowRetry` means pressing the
/// button again is safe — which is true only when the wallet told us plainly
/// that nothing was sent.
export class Refused extends Error {
  constructor(message, { clearFound = false, allowRetry = true, sent = false } = {}) {
    super(message);
    this.name = "Refused";
    this.clearFound = clearFound;
    this.allowRetry = allowRetry;
    this.sent = sent;
  }
}

const RECORD = "chainwork:sent:";

/// Browser storage, treated as the unreliable thing it is: it can be absent,
/// full, or throw outright in a private window.
function recall(tip) {
  try {
    const raw = localStorage.getItem(RECORD + tip);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function remember(tip, rec) {
  try { localStorage.setItem(RECORD + tip, JSON.stringify(rec)); return true; }
  catch { return false; }
}
function forget(tip) {
  try { localStorage.removeItem(RECORD + tip); } catch { /* nothing to do */ }
}

function raceTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + " timed out")), ms)),
  ]);
}

/// Ask the wallet's own node. A hardware wallet or a WalletConnect transport
/// may not serve `eth_call` at all, which is "could not check" rather than a
/// refusal — so it is returned, not thrown.
async function viaWallet(provider, selector, ms) {
  try {
    const r = await raceTimeout(
      provider.request({ method: "eth_call", params: [{ to: CONTRACT, data: selector }, "latest"] }),
      ms, "the wallet's node"
    );
    return /^0x[0-9a-fA-F]{64}$/.test(String(r)) ? String(r).toLowerCase() : null;
  } catch { return null; }
}

/**
 * Submit a found block.
 *
 * @param wallet   from connect()
 * @param found    { nonce, hash, tip, miner } — miner is the address the work
 *                 was done for, captured when mining started, NOT read live:
 *                 a wallet switched mid-run would otherwise invalidate a block
 *                 that is perfectly good for the address that earned it.
 * @param note     32-byte hex, from chain.mjs noteToBytes32
 * @param opts     { onStep, confirm, force }
 *                 confirm(question) -> Promise<boolean> for the two cases that
 *                 are a visitor's judgement rather than a rule.
 *                 force skips the "already sent" record, for the one case where
 *                 the visitor knows better than we do.
 */
export async function submit(wallet, found, note, opts = {}) {
  const onStep = typeof opts === "function" ? opts : (opts.onStep || (() => {}));
  const confirm = (typeof opts === "object" && opts.confirm) || (async () => false);
  const force = typeof opts === "object" && opts.force === true;
  const { provider } = wallet;
  const who = String(found.miner || wallet.address).toLowerCase();
  const data = mineCalldata(found.nonce, note);

  const run = async () => {
    onStep("checking the network");
    const chainId = await provider.request({ method: "eth_chainId" });
    if (String(chainId).toLowerCase() !== CHAIN_ID) {
      throw new Refused("wallet is not on Ethereum mainnet — switch and try again");
    }

    onStep("checking the account still matches");
    const accounts = await provider.request({ method: "eth_accounts" });
    if (!accounts || !accounts[0] || String(accounts[0]).toLowerCase() !== who) {
      throw new Refused(
        "this block was mined for " + who + ", and the wallet is now on " +
        (accounts && accounts[0] ? accounts[0] : "no account") +
        ". The address is part of what was hashed, so it can only be submitted from the one it was mined for."
      );
    }

    // Have we already sent something for this parent? This is the guard that
    // covers a retry after a wallet error, a second tab, and a second machine,
    // because the record is written before the send and survives the tab.
    const prior = recall(found.tip);
    if (prior && !force) {
      throw new Refused(
        "a transaction for this block was already sent from this browser at " +
        new Date(prior.at).toLocaleString() +
        (prior.hash ? " (" + prior.hash + ")" : " — the wallet never told us its hash") +
        ". Sending another would pay a second fee for the same block. Check that one first.",
        { allowRetry: false, sent: true }
      );
    }

    onStep("checking for a transaction of yours already in flight");
    let pend = null, late = null;
    try {
      [pend, late] = await Promise.all([
        raceTimeout(provider.request({ method: "eth_getTransactionCount", params: [who, "pending"] }), 4000, "pending count"),
        raceTimeout(provider.request({ method: "eth_getTransactionCount", params: [who, "latest"] }), 4000, "latest count"),
      ]);
    } catch { /* not every transport serves this; it is a warning, not a gate */ }
    if (pend !== null && late !== null && BigInt(pend) !== BigInt(late)) {
      const go = await confirm(
        "This account already has " + (BigInt(pend) - BigInt(late)) +
        " transaction(s) waiting to be mined. That may be something else entirely, " +
        "but if it is a submission for this block, sending again pays twice. Send anyway?"
      );
      if (!go) throw new Refused("not sent — you have an unmined transaction on this account.");
    }

    // The question that matters, asked of the node that will broadcast, and of
    // a pinned public read, at the same time. Either one saying the tip has
    // moved is enough to stop.
    onStep("asking your wallet's own node whether the block is still there");
    const [wTip, wTarget, pub] = await Promise.all([
      viaWallet(provider, SEL.tip, 4000),
      viaWallet(provider, SEL.target, 4000),
      readPinnedTip().then((r) => r.tip, () => null),
    ]);

    if (wTip === null && pub === null) {
      throw new Refused(
        "neither your wallet's node nor the public endpoints would say what the current block is, " +
        "so there is no way to tell whether this work is still good. Nothing was sent."
      );
    }
    for (const [src, t] of [["your wallet's own node", wTip], ["the public endpoints", pub]]) {
      if (t !== null && t !== String(found.tip).toLowerCase()) {
        throw new Refused(
          "someone else mined this block — " + src + " reports the chain has moved on. " +
          "Your nonce is for the old parent, so it could only be recorded as an orphan. Nothing was sent.",
          { clearFound: true, allowRetry: false }
        );
      }
    }
    if (wTarget !== null && BigInt(found.hash) > BigInt(wTarget)) {
      throw new Refused(
        "the difficulty has risen and this hash no longer beats the target. Nothing was sent.",
        { clearFound: true, allowRetry: false }
      );
    }

    onStep("asking the contract whether it would accept this");
    let gas;
    try {
      gas = await provider.request({
        method: "eth_estimateGas",
        params: [{ from: who, to: CONTRACT, data }],
      });
    } catch (e) {
      throw new Refused(
        "the contract rejected this before any gas was spent: " +
          (e && e.message ? e.message : "estimate failed") +
          ". Nothing was sent.",
        { clearFound: true, allowRetry: false }
      );
    }

    // The estimate's own magnitude is a second opinion, and a free one: it
    // comes from the node that will broadcast, costs nothing extra, and tells
    // apart the two things the estimate otherwise cannot. A block that lands
    // costs about 205,000 and an orphan about 125,000, so a low figure means
    // the node has already decided this work is behind the tip.
    const est = BigInt(gas);
    if (est < 160000n) {
      throw new Refused(
        "the node that would broadcast this estimates about " + est +
        " gas. A block that lands costs around 205,000 and an orphan around 125,000, " +
        "so that node has already decided this work is behind the tip. Nothing was sent.",
        { clearFound: true, allowRetry: false }
      );
    }
    if (est > 400000n) {
      // Not a refusal: a smart-contract wallet legitimately estimates higher.
      const go = await confirm(
        "The estimate is " + est + " gas, which is well above the 205,000 a block should cost. " +
        "That is normal for a smart-contract wallet and odd for anything else. Send anyway?"
      );
      if (!go) throw new Refused("not sent — the gas estimate was higher than expected.");
    }

    const limit = qty((est * 12n) / 10n);

    // Written BEFORE the send, because the failure this guards against is a
    // wallet that broadcasts and then loses its reply. Afterwards would be too
    // late in exactly the case that matters.
    const kept = remember(found.tip, { at: Date.now(), nonce: String(found.nonce), miner: who, hash: null });

    onStep("waiting for you to confirm in your wallet");
    let hash;
    try {
      hash = await provider.request({
        method: "eth_sendTransaction",
        params: [{ from: who, to: CONTRACT, data, gas: limit }],
      });
    } catch (e) {
      // 4001 is the standard "the user rejected this". Only then do we know
      // nothing went out, so only then is the record removed and the button
      // offered again.
      if (e && (e.code === 4001 || /user rejected|denied/i.test(e.message || ""))) {
        forget(found.tip);
        throw new Refused("you turned it down in the wallet — nothing was sent.");
      }
      throw new Refused(
        "the wallet reported an error after it had the transaction: " +
          (e && e.message ? e.message : "unknown") +
          ". It may already be on the network, so this page will not offer to send it again. " +
          "Check your wallet, or your address on Etherscan, before doing anything else.",
        { allowRetry: false, sent: true }
      );
    }

    if (!/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {
      throw new Refused(
        "the wallet returned " + JSON.stringify(hash) + " instead of a transaction hash. " +
        "The transaction may still have been sent; check your wallet.",
        { allowRetry: false, sent: true }
      );
    }
    hash = String(hash).toLowerCase();
    if (kept) remember(found.tip, { at: Date.now(), nonce: String(found.nonce), miner: who, hash });
    return { hash, storedRecord: kept };
  };

  // The lock covers the run, not the life of the transaction: a Web Lock dies
  // with its tab and the transaction does not, so it cannot be the thing that
  // stops a second machine. That is the record's job.
  if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
    return navigator.locks.request("chainwork-submit", { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Refused("another Chainwork tab is already submitting");
      return run();
    });
  }
  return run();
}

/// What became of it. Polled through the wallet, because that is the node that
/// has the transaction. An orphan is a SUCCESSFUL transaction that mints
/// nothing, so "it confirmed" is not the same as "you got the coin" — the
/// height is what settles it.
export async function follow(wallet, hash, { onStep = () => {}, everyMs = 5000, forMs = 300000 } = {}) {
  const until = Date.now() + forMs;
  while (Date.now() < until) {
    let r = null;
    try {
      r = await wallet.provider.request({ method: "eth_getTransactionReceipt", params: [hash] });
    } catch { /* keep waiting */ }
    if (r && r.blockNumber) {
      const okStatus = r.status === "0x1" || r.status === 1 || r.status === undefined;
      if (!okStatus) return { state: "failed", receipt: r };
      // One log means Transfer (a mint). An Orphaned event alone means the fee
      // was spent and no coin was minted.
      const minted = Array.isArray(r.logs) && r.logs.length >= 2;
      return { state: minted ? "minted" : "orphaned", receipt: r };
    }
    onStep("waiting for it to be mined");
    await new Promise((res) => setTimeout(res, everyMs));
  }
  return { state: "pending" };
}
