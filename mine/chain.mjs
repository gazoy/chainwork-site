// Reading the chain, without trusting any single node.
//
// Everything the miner needs — the tip it mines against, the target it must
// beat — comes from here and nowhere else. A wrong target means mining for the
// wrong thing for hours; a stale tip means every hash is wasted on a parent the
// chain has already moved past. So no value on this page is ever typed in by a
// person or taken from one node's word.

export const CONTRACT = "0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE";
export const CHAIN_ID = "0x1"; // Ethereum mainnet

// Public read-only nodes. These are used ONLY for reading; nothing is ever
// signed or sent through them. An answer counts only when two different ones
// agree on it.
const RPCS = [
  "https://ethereum-rpc.publicnode.com",
  "https://eth.drpc.org",
  "https://eth.llamarpc.com",
  "https://eth.api.onfinality.io",
];

// First four bytes of keccak256 of each signature. Checked against the
// contract's ABI in the page's own self-test.
export const SEL = {
  tip: "0x2755cd2d",
  target: "0xd4b83992",
  height: "0x0ef26743",
  orphanCount: "0xaa3d013c",
  MAX: "0xd49d5181",
  mine: "0xe43e322c", // mine(uint256,bytes32)
  render: "0xc321118c",
  renderReverse: "0x6383d68a",
  ownerOf: "0x6352211e",
  minerOf: "0x5f9604a0",
  noteOf: "0xbc91f34d",
  epochOf: "0xa3d545f5",
  foldOf: "0xa7f6c3e0",
  rotationOf: "0x47a34d30",
  changedOf: "0xd669819a",
  rewardOf: "0xdaa3770c",
};

const TIMEOUT = 6000;
const HEAD_TIMEOUT = 4000;

/// A 32-byte hex word, lower-cased. Anything else is a node misbehaving.
function word(x) {
  if (typeof x !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x)) throw new Error("shape");
  return x.toLowerCase();
}

/// One request, with a timeout that actually cancels it.
///
/// The first version raced a timer against the fetch and left the fetch
/// running. With two endpoints black-holed, a single readState abandoned six
/// requests, and a two-hour session's tip poll left several hundred in flight.
async function ask(url, method, params, ms = TIMEOUT) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error("node " + res.status);
    const j = await res.json();
    if (!j || typeof j !== "object" || Array.isArray(j) || j.error || !("result" in j)) {
      throw new Error("node");
    }
    return j.result;
  } finally {
    clearTimeout(t);
  }
}

/// Endpoints that have told us which chain they are on. An endpoint that is
/// not on mainnet is dropped: shape-checking an answer does not help when a
/// fork returns a well-formed lie.
const chainOk = new Map(); // url -> true | false

async function usable() {
  await Promise.all(RPCS.map(async (url) => {
    if (chainOk.has(url)) return;
    try {
      const id = await ask(url, "eth_chainId", [], HEAD_TIMEOUT);
      chainOk.set(url, String(id).toLowerCase() === CHAIN_ID);
    } catch {
      // Leave it unknown rather than condemned: a blink now should not retire
      // an endpoint for the rest of the session.
    }
  }));
  const live = RPCS.filter((u) => chainOk.get(u) !== false);
  if (live.length < 2) throw new Error("fewer than two endpoints are on Ethereum mainnet");
  return live;
}

/// Two DIFFERENT endpoints must return the same answer, and the answer most of
/// them give — not the first repeat stumbled upon, which with four endpoints
/// and two lagging could settle on either value depending on the order asked.
///
/// Honest about what this buys: the four are operated by different companies,
/// but this code cannot prove they do not share a backend, so agreement is a
/// guard against one endpoint being broken, stale or misconfigured rather than
/// proof against a lagging pair or a determined lie. The page says as much
/// where it reports these values.
async function agreed(method, params, ms = TIMEOUT) {
  const live = await usable();
  const answers = await Promise.all(live.map(async (url) => {
    try {
      const r = await ask(url, method, params, ms);
      return typeof r === "string" ? r.toLowerCase() : JSON.stringify(r);
    } catch {
      return null;
    }
  }));

  const tally = new Map();
  for (const a of answers) if (a !== null) tally.set(a, (tally.get(a) || 0) + 1);
  if (tally.size === 0) throw new Error("no endpoint answered — not safe to mine on this");

  let best = null, bestN = 0, tied = false;
  for (const [v, n] of tally) {
    if (n > bestN) { best = v; bestN = n; tied = false; }
    else if (n === bestN) tied = true;
  }
  if (bestN < 2) throw new Error("no two endpoints agreed — not safe to mine on this");
  if (tied) throw new Error("the endpoints are split evenly — not safe to mine on this");
  return best;
}

/// The chain's head, by agreement rather than by trust.
///
/// Not the maximum: one endpoint claiming a head a hundred blocks ahead would
/// then pin every read to a block the others have never seen, and the page
/// would be locked out by a single misbehaving node. Not "two must agree on a
/// number" either — `eth_blockNumber` moves every twelve seconds, so honest
/// endpoints legitimately differ. The second-highest of at least two answers
/// is a head that more than one endpoint has reached; one block below it is a
/// block all of them can serve.
let lastPinned = 0;

async function head() {
  const live = await usable();
  const heights = (await Promise.all(live.map(async (url) => {
    try {
      return Number(BigInt(await ask(url, "eth_blockNumber", [], HEAD_TIMEOUT)));
    } catch {
      return null;
    }
  }))).filter((h) => Number.isSafeInteger(h) && h > 0);

  if (heights.length < 2) {
    throw new Error("fewer than two endpoints reported a block height — not safe to mine on this");
  }
  heights.sort((a, b) => b - a);
  const pin = heights[1] - 1;
  // Never go backwards. Without this the pinned height would flap about as
  // endpoints caught up with each other, and the panel would appear to
  // un-mine blocks.
  if (pin < lastPinned) {
    throw new Error("the endpoints went backwards (" + pin + " below " + lastPinned + ") — not reading that");
  }
  lastPinned = pin;
  return pin;
}

/// An eth_call at one explicit block, so several reads describe one moment.
async function callAt(data, block) {
  return agreed("eth_call", [{ to: CONTRACT, data }, "0x" + block.toString(16)]);
}

/// The agreed head, for a caller that wants to pin its own batch of reads.
export async function pinnedHead() {
  return head();
}

/// A pinned, agreed call — for anything a decision rests on.
export async function agreedCallAt(data, block) {
  return callAt(data, block);
}

/// A pinned call to ONE endpoint, for things nothing is spent on the strength
/// of. The coin pictures are the case: they are tens of megabytes of gas to
/// compute, a wrong one is visibly wrong, and no money moves either way — so
/// asking four endpoints for each would cost four times as much to defend
/// against a risk that is not there. Anything a miner acts on goes through
/// agreedCallAt instead. The gallery says which of the two it used.
export async function singleCallAt(data, block) {
  const live = await usable();
  let lastErr = null;
  for (const url of live) {
    try {
      const r = await ask(url, "eth_call", [{ to: CONTRACT, data }, "0x" + block.toString(16)], 20000);
      if (typeof r === "string" && r.startsWith("0x") && r.length > 2) return { result: r, from: new URL(url).host };
    } catch (e) { lastErr = e; }
  }
  throw new Error("no endpoint would run that call" + (lastErr ? " (" + lastErr.message + ")" : ""));
}

/// Calldata for a one-argument view function.
export function callOne(selector, id) {
  return selector + BigInt(id).toString(16).padStart(64, "0");
}

/// A dynamic string, as an eth_call returns it: offset, length, then bytes.
export function decodeString(hex) {
  const b = hex.replace(/^0x/, "");
  if (b.length < 128) throw new Error("not a string return");
  const off = Number(BigInt("0x" + b.slice(0, 64))) * 2;
  const len = Number(BigInt("0x" + b.slice(off, off + 64)));
  const body = b.slice(off + 64, off + 64 + len * 2);
  if (body.length !== len * 2) throw new Error("string return is truncated");
  const bytes = Uint8Array.from(body.match(/../g).map((x) => parseInt(x, 16)));
  return new TextDecoder().decode(bytes);
}

/// The whole state the miner needs: five values, each confirmed by two
/// endpoints, all read at ONE block height.
///
/// Read at "latest" they were five independent races. Two endpoints at the head
/// and two a block behind could settle the tip at one height and the target at
/// another, and the page would mine the current tip against a target four
/// times too loose — telling the visitor it had found a block, CPU-verified,
/// against a target the contract no longer uses.
export async function readState() {
  const block = await head();
  const [tipRaw, targetRaw, heightRaw, orphansRaw, maxRaw] = await Promise.all([
    callAt(SEL.tip, block),
    callAt(SEL.target, block),
    callAt(SEL.height, block),
    callAt(SEL.orphanCount, block),
    callAt(SEL.MAX, block),
  ]);
  const tip = word(tipRaw);
  const target = BigInt(word(targetRaw));
  const height = Number(BigInt(word(heightRaw)));
  const orphans = Number(BigInt(word(orphansRaw)));
  const max = Number(BigInt(word(maxRaw)));

  if (target === 0n) throw new Error("target read as zero — refusing to mine");
  if (height > max) throw new Error("height above supply — refusing to mine");

  return {
    tip,
    block,
    target,
    targetHex: "0x" + target.toString(16).padStart(64, "0"),
    height,
    orphans,
    max,
    // Expected hashes for one block, which is what turns a hashrate into an
    // honest estimate of someone's evening.
    expected: (2n ** 256n) / target,
    at: Date.now(),
  };
}

/// Just the tip, at the head rather than at a pinned block — for the 20-second
/// poll, where noticing the chain has moved matters more than consistency with
/// anything else. Deliberately NOT used in the submit path any more: there the
/// question is what the node that will broadcast thinks, which is wallet.mjs's
/// business.
export async function readTip() {
  return word(await agreed("eth_call", [{ to: CONTRACT, data: SEL.tip }, "latest"]));
}

/// The tip at an agreed, pinned block — the public half of the pre-send check.
export async function readPinnedTip() {
  const block = await head();
  return { tip: word(await callAt(SEL.tip, block)), block };
}

/// Calldata for mine(nonce, note). Built here rather than by a library so the
/// page carries no dependency that could change under it.
export function mineCalldata(nonce, noteBytes32) {
  const n = BigInt(nonce).toString(16).padStart(64, "0");
  const note = String(noteBytes32).replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(note)) throw new Error("note must be 32 bytes");
  return SEL.mine + n + note;
}

/// Normalised to NFC first. Two inscriptions that look identical should be the
/// same inscription, and a decomposed accent should not be refused for a length
/// nobody can see on screen: "éclair" typed with a combining mark is 8 bytes,
/// composed it is 7.
export function normaliseNote(text) {
  return String(text).normalize("NFC");
}

/// What is wrong with this inscription, in words, or null if nothing is.
///
/// It is milled into the coin's rim and kept on chain for ever, so nothing here
/// is silently rewritten. A lone surrogate used to become U+FFFD — the visitor
/// typed one thing and something else was permanent — and the refusal message
/// then blamed accents. Direction overrides and control characters passed
/// straight through, so an inscription could be made to render as something
/// other than its bytes, including as somebody else's name.
export function noteProblem(text) {
  const s = normaliseNote(text);

  if (typeof s.isWellFormed === "function" ? !s.isWellFormed() : /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))) {
    return "That contains an unpaired surrogate — half of a character, usually from a copy and paste that went wrong. It cannot be written down as it stands, and I will not guess what it was meant to be.";
  }
  const ctrl = s.match(/[\u0000-\u001f\u007f-\u009f]/);
  if (ctrl) {
    return "That contains a control character (" + codeName(ctrl[0]) +
      "), which cannot be read back as text — anything displaying the rim later would act on it instead of showing it.";
  }
  const bidi = s.match(/[‎‏‪-‮⁦-⁩]/);
  if (bidi) {
    return "That contains a direction-changing character (" + codeName(bidi[0]) +
      "), which would make the inscription render as something other than what you typed.";
  }
  const n = new TextEncoder().encode(s).length;
  if (n > 31) {
    return "That is " + n + " bytes and the rim holds 31. Plain letters are one byte each, accented letters two, and most emoji four.";
  }
  return null;
}

function codeName(ch) {
  return "U+" + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
}

/// How many bytes an inscription takes — what the counter on the page shows.
export function noteBytes(text) {
  return new TextEncoder().encode(normaliseNote(text)).length;
}

/// What the coin's rim will actually read.
///
/// The contract keeps the full 31 bytes, but when it draws the coin it passes
/// the note through an allowlist — digits, A-Z, a-z, space, full stop, comma,
/// hyphen and apostrophe — and replaces everything else with a space. So an
/// inscription with an accent or an emoji in it is stored faithfully and then
/// never shown. The page has to say that before anyone signs, or it is telling
/// them their rim will read something it will not.
const RIM_ALLOWED = /[0-9A-Za-z .,'-]/;

export function rimText(text) {
  const s = normaliseNote(text);
  let out = "";
  for (const ch of s) {
    // Byte by byte, as the contract does: a multi-byte character becomes one
    // space per byte, not one space per character.
    const bytes = new TextEncoder().encode(ch);
    if (bytes.length === 1 && RIM_ALLOWED.test(ch)) out += ch;
    else out += " ".repeat(bytes.length);
  }
  return out;
}

/// How many bytes of the inscription the contract will blank when it draws it.
export function rimBlanked(text) {
  const s = normaliseNote(text);
  let n = 0;
  for (const ch of s) {
    const bytes = new TextEncoder().encode(ch);
    if (!(bytes.length === 1 && RIM_ALLOWED.test(ch))) n += bytes.length;
  }
  return n;
}

/// Up to 31 bytes of UTF-8, right-padded — the inscription milled into the
/// coin's rim. Returns null when it cannot be written as typed, so the page can
/// say which of the reasons above it is rather than truncating or substituting
/// something somebody meant.
export function noteToBytes32(text) {
  if (noteProblem(text) !== null) return null;
  const bytes = new TextEncoder().encode(normaliseNote(text));
  const out = new Uint8Array(32);
  out.set(bytes, 0);
  return "0x" + [...out].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function bytes32ToNote(hex) {
  const b = hex.replace(/^0x/, "").match(/../g).map((h) => parseInt(h, 16));
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return new TextDecoder().decode(Uint8Array.from(b.slice(0, end)));
}
