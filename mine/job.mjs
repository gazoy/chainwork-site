// Host-side packing for the GPU kernel, and its self-test.
//
//   node miner/gpu/job.mjs      check the packing against a native keccak
//
// The shader receives a job already laid out the way keccak wants it: the
// 136-byte padded block as seventeen little-endian 64-bit lanes, and the target
// as eight big-endian words. Getting that layout wrong would make the miner
// quietly search for the wrong thing, so it is built here by functions that can
// be tested on a machine with no GPU.

export const RATE = 136;
export const PRE_LEN = 84; // bytes32 tip + address miner + uint256 nonce
export const NONCE_AT = 76; // the nonce's low eight bytes

// No Buffer here: this module runs in the browser as well as in Node.
function hexToBytes(h) {
  let x = String(h).replace(/^0x/, "");
  if (x.length % 2) x = "0" + x;
  if (!/^[0-9a-fA-F]*$/.test(x)) throw new Error("not hex: " + h);
  const out = new Uint8Array(x.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(x.substr(i * 2, 2), 16);
  return out;
}

/// The padded block for keccak256 over the 84-byte preimage, with the nonce's
/// eight bytes left at zero for the shader to fill. Returns 34 u32s: lane i's
/// low half at 2i, high half at 2i+1.
export function buildBlock(tipHex, minerHex) {
  const tip = hexToBytes(tipHex);
  const miner = hexToBytes(minerHex);
  if (tip.length !== 32) throw new Error("tip must be 32 bytes");
  if (miner.length !== 20) throw new Error("miner must be a 20-byte address");

  const block = new Uint8Array(RATE);
  block.set(tip, 0);
  block.set(miner, 32);
  // bytes 52..83 are the nonce; only 76..83 ever vary, the rest stay zero.
  block[PRE_LEN] = 0x01; // keccak's padding delimiter, not SHA-3's 0x06
  block[RATE - 1] |= 0x80;

  const lanes = new Uint32Array(34);
  for (let i = 0; i < 17; i++) {
    const o = i * 8;
    lanes[2 * i] =
      (block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24)) >>> 0;
    lanes[2 * i + 1] =
      (block[o + 4] | (block[o + 5] << 8) | (block[o + 6] << 16) | (block[o + 7] << 24)) >>> 0;
  }
  return lanes;
}

/// The target as eight big-endian words, most significant first — the order
/// the shader compares in.
export function targetWords(targetHex) {
  const b = hexToBytes(targetHex.replace(/^0x/, "").padStart(64, "0"));
  if (b.length !== 32) throw new Error("target must be 32 bytes");
  const w = new Uint32Array(8);
  for (let i = 0; i < 8; i++) {
    w[i] = ((b[i * 4] << 24) | (b[i * 4 + 1] << 16) | (b[i * 4 + 2] << 8) | b[i * 4 + 3]) >>> 0;
  }
  return w;
}

const bswap = (v) =>
  (((v & 0x000000ff) << 24) | ((v & 0x0000ff00) << 8) | ((v >>> 8) & 0x0000ff00) | ((v >>> 24) & 0xff)) >>> 0;

/// Exactly what the shader does to insert a nonce: lane 9's high half and lane
/// 10's low half, byte-reversed. Kept here so the two can be compared.
export function patchNonce(lanes, nonceHi, nonceLo) {
  const out = Uint32Array.from(lanes);
  out[2 * 9 + 1] = bswap(nonceHi >>> 0);
  out[2 * 10] = bswap(nonceLo >>> 0);
  return out;
}

/// The 84-byte preimage, for checking the packing against a real keccak.
export function preimage(tipHex, minerHex, nonce) {
  const buf = new Uint8Array(PRE_LEN);
  buf.set(hexToBytes(tipHex), 0);
  buf.set(hexToBytes(minerHex), 32);
  new DataView(buf.buffer).setBigUint64(NONCE_AT, BigInt(nonce));
  return buf;
}
