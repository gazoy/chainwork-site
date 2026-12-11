// A reference keccak256 written the way the GPU kernel has to write it.
//
// WGSL has no 64-bit integer type, so every one of keccak's twenty-five 64-bit
// lanes is carried as a pair of 32-bit halves. This file implements the whole
// permutation in exactly that representation — same lane splitting, same
// rotate-by-halves, same round constants — so the arithmetic can be checked
// against the standard vectors here, on a machine with no GPU, before any of
// it is transliterated into a shader.
//
//   node miner/gpu/keccak-ref.mjs            run the known-answer tests
//
// If this file passes and the WGSL is a faithful transliteration, the only
// thing left untested is the shader toolchain, not the algorithm.

// ------------------------------------------------------------- lane algebra
// A lane is { lo, hi }, each a uint32. lo holds bits 0..31, hi bits 32..63,
// matching a little-endian load of eight bytes.

const lane = (lo = 0, hi = 0) => ({ lo: lo >>> 0, hi: hi >>> 0 });
const xor = (a, b) => lane(a.lo ^ b.lo, a.hi ^ b.hi);
const and = (a, b) => lane(a.lo & b.lo, a.hi & b.hi);
const not = (a) => lane(~a.lo, ~a.hi);

/// Rotate left by n, 0 <= n < 64, done in halves. The n === 0 and n === 32
/// cases are separated out because a 32-bit shift by 32 is undefined in WGSL
/// (and in C), and shifting by 0 in the general path would do the same thing.
function rotl(a, n) {
  n &= 63;
  if (n === 0) return lane(a.lo, a.hi);
  if (n === 32) return lane(a.hi, a.lo);
  if (n < 32) {
    const lo = (a.lo << n) | (a.hi >>> (32 - n));
    const hi = (a.hi << n) | (a.lo >>> (32 - n));
    return lane(lo, hi);
  }
  const m = n - 32;
  const lo = (a.hi << m) | (a.lo >>> (32 - m));
  const hi = (a.lo << m) | (a.hi >>> (32 - m));
  return lane(lo, hi);
}

// --------------------------------------------------------------- constants

// Round constants, split into halves. Written as literal pairs so the shader
// can carry the same table with no 64-bit parsing.
const RC = [
  [0x00000001, 0x00000000], [0x00008082, 0x00000000], [0x0000808a, 0x80000000],
  [0x80008000, 0x80000000], [0x0000808b, 0x00000000], [0x80000001, 0x00000000],
  [0x80008081, 0x80000000], [0x00008009, 0x80000000], [0x0000008a, 0x00000000],
  [0x00000088, 0x00000000], [0x80008009, 0x00000000], [0x8000000a, 0x00000000],
  [0x8000808b, 0x00000000], [0x0000008b, 0x80000000], [0x00008089, 0x80000000],
  [0x00008003, 0x80000000], [0x00008002, 0x80000000], [0x00000080, 0x80000000],
  [0x0000800a, 0x00000000], [0x8000000a, 0x80000000], [0x80008081, 0x80000000],
  [0x00008080, 0x80000000], [0x80000001, 0x00000000], [0x80008008, 0x80000000],
].map(([lo, hi]) => lane(lo, hi));

// Rotation offsets for rho, indexed x + 5*y.
const RHO = [
   0,  1, 62, 28, 27,
  36, 44,  6, 55, 20,
   3, 10, 43, 25, 39,
  41, 45, 15, 21,  8,
  18,  2, 61, 56, 14,
];

const RATE = 136; // keccak256: 1088 bits
const RATE_LANES = RATE / 8; // 17

// ------------------------------------------------------------ permutation

function keccakF(S) {
  for (let r = 0; r < 24; r++) {
    // theta
    const C = [];
    for (let x = 0; x < 5; x++) {
      let c = S[x];
      for (let y = 1; y < 5; y++) c = xor(c, S[x + 5 * y]);
      C.push(c);
    }
    const D = [];
    for (let x = 0; x < 5; x++) {
      D.push(xor(C[(x + 4) % 5], rotl(C[(x + 1) % 5], 1)));
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) S[x + 5 * y] = xor(S[x + 5 * y], D[x]);
    }

    // rho and pi together: B[y][(2x+3y)] = rotl(A[x][y], rho)
    const B = new Array(25);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const nx = y;
        const ny = (2 * x + 3 * y) % 5;
        B[nx + 5 * ny] = rotl(S[x + 5 * y], RHO[x + 5 * y]);
      }
    }

    // chi
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        S[x + 5 * y] = xor(B[x + 5 * y], and(not(B[((x + 1) % 5) + 5 * y]), B[((x + 2) % 5) + 5 * y]));
      }
    }

    // iota
    S[0] = xor(S[0], RC[r]);
  }
  return S;
}

// -------------------------------------------------------------- the digest

/// keccak256 over an input shorter than the rate, which is the only case the
/// miner needs: the work preimage is a fixed 84 bytes. Padding is Keccak's
/// original 0x01 ... 0x80, not SHA-3's 0x06.
export function keccak256Short(bytes) {
  if (bytes.length >= RATE) throw new Error("this reference only absorbs one block");
  const block = new Uint8Array(RATE);
  block.set(bytes, 0);
  block[bytes.length] = 0x01;
  block[RATE - 1] |= 0x80;

  const S = [];
  for (let i = 0; i < 25; i++) S.push(lane());
  for (let i = 0; i < RATE_LANES; i++) {
    const o = i * 8;
    const lo = block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24);
    const hi = block[o + 4] | (block[o + 5] << 8) | (block[o + 6] << 16) | (block[o + 7] << 24);
    S[i] = xor(S[i], lane(lo, hi));
  }
  keccakF(S);

  // Squeeze 32 bytes: lanes 0..3, little-endian within each lane.
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    const { lo, hi } = S[i];
    out[i * 8 + 0] = lo & 0xff;
    out[i * 8 + 1] = (lo >>> 8) & 0xff;
    out[i * 8 + 2] = (lo >>> 16) & 0xff;
    out[i * 8 + 3] = (lo >>> 24) & 0xff;
    out[i * 8 + 4] = hi & 0xff;
    out[i * 8 + 5] = (hi >>> 8) & 0xff;
    out[i * 8 + 6] = (hi >>> 16) & 0xff;
    out[i * 8 + 7] = (hi >>> 24) & 0xff;
  }
  return out;
}

/// Big-endian compare of two 32-byte values: true when a <= b.
export function leq(a, b) {
  for (let i = 0; i < 32; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return true;
}
