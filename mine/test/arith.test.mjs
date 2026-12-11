// The arithmetic everything else rests on.
//
// `job.mjs` and `keccak-ref.mjs` each carried a self-test that ran only when
// the file was executed directly and imported the native `keccak` addon. An
// audit found that the runner never called them and that they could not run as
// delivered — the site repo has no such dependency — so the packing and the
// reference hash, which the comments point at as the proof that the shader is
// right, had no runnable test at all.
//
// This replaces them with pinned known-answer vectors. No native addon, no
// dependency, runs anywhere Node runs. The first two vectors are the published
// keccak256 answers for the empty string and "abc"; the last is Chainwork's own
// genesis block, whose work hash anybody can read off the chain.

import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = process.env.SUBJECT_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { keccak256Short, leq } = await import(DIR + "/keccak-ref.mjs");
const { buildBlock, targetWords, patchNonce, preimage, RATE, PRE_LEN, NONCE_AT } = await import(DIR + "/job.mjs");

// A hang is a failure, not a pass that never arrives. A planted bug can easily
// stop a loop ever ending — one of the negative controls does exactly that —
// and without this the suite would sit there until something outside killed it,
// which says nothing at all.
const WATCHDOG = setTimeout(() => {
  console.log("FAIL the suite did not finish within 60 seconds — treating the hang as a failure");
  process.exit(1);
}, 60000);
WATCHDOG.unref?.();

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };
const hex = (u8) => "0x" + [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
const bytes = (h) => Uint8Array.from(String(h).replace(/^0x/, "").match(/../g).map((x) => parseInt(x, 16)));

// ------------------------------------------------------------------- vectors

// keccak256, not SHA3-256. The empty-string answer below is the one every
// keccak implementation agrees on and is the quickest way to tell the two
// apart: SHA3-256 of the empty string is a6ff…80a5, which is not this.
const VECTORS = [
  ["the empty string", new Uint8Array(0),
   "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"],
  ["\"abc\"", new TextEncoder().encode("abc"),
   "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"],
  ["84 zero bytes", new Uint8Array(84),
   "0x7733ef1f65c467ebbbb75072ade6f3677cc49a146089f0a95abd1e4015c837b9"],
  ["84 0xff bytes", new Uint8Array(84).fill(0xff),
   "0x9bf5833ddf4a8b9c5aed264abd3b0848061fa53cf2b3031c110c8f689c366294"],
  ["135 bytes, the largest one block holds", Uint8Array.from({ length: 135 }, (_, i) => i & 0xff),
   null], // no pinned answer; checked only for not throwing and for length
];

for (const [name, input, want] of VECTORS) {
  const got = keccak256Short(input);
  ok(got.length === 32, "keccak256 of " + name + " is 32 bytes");
  if (want) ok(hex(got) === want, "keccak256 of " + name + " is " + want + (hex(got) === want ? "" : " but got " + hex(got)));
}

// 136 bytes is the rate: this reference absorbs one block only and must say so
// rather than quietly hashing the wrong thing.
{
  let msg = "";
  try { keccak256Short(new Uint8Array(RATE)); } catch (e) { msg = e.message; }
  ok(/one block/.test(msg), "an input at the rate is refused: " + JSON.stringify(msg));
  ok(RATE === 136 && PRE_LEN === 84 && NONCE_AT === 76, "the layout constants are 136 / 84 / 76");
}

// ------------------------------------------------- Chainwork's own genesis
//
// Block 1 of 127, mined on 10 December 2026. Anyone can check these three
// inputs and the answer against the contract: `work(miner, nonce)` returns it,
// and `tip()` has been that value ever since.

const G = {
  tip: "0xfc9527dfbcae89027eb1643499d761e8cbb001a46e87be07dce4a1192017b32f",
  miner: "0x0ac996f181c83e9900FCD72D62040eF16F8f848d",
  nonce: 612340447747n,
  hash: "0x000000000010baf60494d3e19e7e94b961092aa68fca1f063d7bfb9ca2a9f9ed",
  target: "0x" + (2n ** 215n).toString(16).padStart(64, "0"),
};

{
  const pre = preimage(G.tip, G.miner, G.nonce);
  ok(pre.length === 84, "the preimage is 84 bytes");
  ok(hex(pre.slice(0, 32)) === G.tip.toLowerCase(), "the tip is at bytes 0..31");
  ok(hex(pre.slice(32, 52)) === G.miner.toLowerCase(), "the miner's address is at bytes 32..51");
  ok(hex(pre.slice(52, 76)) === "0x" + "00".repeat(24), "bytes 52..75 of the nonce are zero");
  ok(BigInt(hex(pre.slice(76))) === G.nonce, "the nonce's eight bytes are big-endian at 76..83");

  const h = keccak256Short(pre);
  ok(hex(h) === G.hash, "hashing it gives the genesis work hash " + G.hash + (hex(h) === G.hash ? "" : " but got " + hex(h)));
  ok(leq(h, bytes(G.target)), "and that hash is at or under the 2^215 start target, as the contract agreed");
}

// The shader is handed lanes, not bytes. These must be the same bytes.
{
  const lanes = patchNonce(buildBlock(G.tip, G.miner),
    Number((G.nonce >> 32n) & 0xffffffffn), Number(G.nonce & 0xffffffffn));
  ok(lanes.length === 34, "the block is 34 u32 lane halves");

  // Rebuild the padded block from the lanes and compare with the padded
  // preimage. If these agree, the GPU hashes exactly what the CPU hashes.
  const fromLanes = new Uint8Array(RATE);
  for (let i = 0; i < 17; i++) {
    for (let b = 0; b < 4; b++) {
      fromLanes[i * 8 + b] = (lanes[2 * i] >>> (8 * b)) & 0xff;
      fromLanes[i * 8 + 4 + b] = (lanes[2 * i + 1] >>> (8 * b)) & 0xff;
    }
  }
  const padded = new Uint8Array(RATE);
  padded.set(preimage(G.tip, G.miner, G.nonce), 0);
  padded[PRE_LEN] = 0x01;
  padded[RATE - 1] |= 0x80;
  ok(hex(fromLanes) === hex(padded), "the lanes the GPU is given are byte-for-byte the padded preimage");
  ok(fromLanes[PRE_LEN] === 0x01 && fromLanes[RATE - 1] === 0x80,
    "keccak's padding is 0x01 … 0x80, not SHA-3's 0x06");
}

// buildBlock refuses anything but a 32-byte tip and a 20-byte address, because
// a short address would shift the nonce and mine for a different person.
{
  for (const [tip, miner, what] of [
    ["0x1234", G.miner, "a short tip"],
    [G.tip, "0x1234", "a short address"],
    [G.tip + "ff", G.miner, "an over-long tip"],
    ["0xzz" + "00".repeat(31), G.miner, "a non-hex tip"],
  ]) {
    let threw = false;
    try { buildBlock(tip, miner); } catch { threw = true; }
    ok(threw, what + " is refused");
  }
}

// ------------------------------------------------------------- targetWords
//
// Big-endian, most significant word first — the order the shader compares in.
// Getting this backwards would mine against a target 2^224 times wrong and
// nothing else in the page would notice.
{
  const w = targetWords(G.target);
  ok(w.length === 8, "the target is eight words");
  ok(w[0] === 0, "the most significant word of 2^215 is zero");
  ok(w[1] === 0x00800000, "its only non-zero word is word 1 (" + w[1].toString(16) + ")");
  ok(w.slice(2).every((x) => x === 0), "words 2..7 are zero");

  const all = targetWords("0x" + "ff".repeat(32));
  ok(all.every((x) => x === 0xffffffff), "an all-ones target is all-ones words");

  const asc = targetWords("0x" + [...Array(32)].map((_, i) => i.toString(16).padStart(2, "0")).join(""));
  ok(asc[0] === 0x00010203, "word 0 takes the FIRST four bytes: " + asc[0].toString(16).padStart(8, "0"));
  ok(asc[7] === 0x1c1d1e1f, "word 7 takes the LAST four bytes: " + asc[7].toString(16).padStart(8, "0"));

  // The self-test's gate target is the genesis block's own work hash, and it
  // must have the same word shape as the live target: word 0 zero, so the
  // comparison ties there and falls through to word 1. A target whose only
  // non-zero word is word 0 — which is what the self-test used before — never
  // exercises the path the real job takes on every single hash, and a shader
  // bug confined to it would pass the gate and then find nothing all night.
  //
  // Any target that exercises that path the hard way costs 2^32 hashes or
  // more, which is why the gate uses a known answer and starts beside it
  // instead.
  const gate = targetWords(G.hash);
  ok(gate[0] === 0, "the gate target's word 0 is zero, as the live target's is");
  ok(gate[1] !== 0, "and its deciding word is word 1 (" + gate[1].toString(16) + ")");
  ok(w[0] === 0 && w[1] !== 0, "which is the same shape as 2^215");
}

// --------------------------------------------------------------------- leq
//
// Big-endian compare, a <= b. The direction matters: reversed, the miner would
// report every hash as a winner and none of them would be.
{
  const z = new Uint8Array(32);
  const one = new Uint8Array(32); one[31] = 1;
  const topOne = new Uint8Array(32); topOne[0] = 1;
  const max = new Uint8Array(32).fill(0xff);

  ok(leq(z, z) === true, "equal values compare true — the contract's test is <=, not <");
  ok(leq(z, one) === true, "zero is under one");
  ok(leq(one, z) === false, "one is not under zero");
  ok(leq(max, max) === true, "all-ones equals all-ones");
  ok(leq(one, topOne) === true, "the first byte decides before the last: 0x00..01 <= 0x01..00");
  ok(leq(topOne, one) === false, "and not the other way round");
  ok(leq(bytes(G.hash), bytes(G.target)) === true, "the genesis hash is under its target");
  ok(leq(bytes(G.target), bytes(G.hash)) === false, "and the target is not under the hash");

  // A value differing from the target in the last byte only, either way.
  const t = bytes(G.target); const lo = Uint8Array.from(t); lo[31] = 0;
  const hi = Uint8Array.from(t); hi[31] = 1;
  ok(leq(lo, t) === true && leq(hi, t) === false, "the last byte decides when all others tie");
}

clearTimeout(WATCHDOG);
console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);
