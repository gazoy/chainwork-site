// The coins mined so far, drawn by the contract.
//
// Nothing here is an image file. Each coin is computed from its own block hash
// by `render(id)` running inside the contract, and what arrives is an SVG
// document in the return value of an eth_call. The page turns that into a data
// URI and puts it in an <img>.
//
// An <img> and not inline markup, deliberately. The contract already passes
// the miner's inscription through a strict allowlist, so nothing hostile can
// reach the SVG through it — but an <img> renders SVG with scripts and
// external loads disabled whatever the document contains, which means even a
// fault in the contract could not turn somebody else's inscription into code
// running on this page. It costs nothing to be sure.

import {
  CONTRACT, SEL, pinnedHead, agreedCallAt, singleCallAt, callOne, decodeString,
  bytes32ToNote, rimText,
} from "../mine/chain.mjs";

const $ = (id) => document.getElementById(id);

if (self !== top) {
  try { top.location = self.location; } catch { document.documentElement.textContent = ""; }
}

const uint = (hex) => BigInt(hex);
const int256 = (hex) => {
  const v = BigInt(hex);
  return v >= 2n ** 255n ? v - 2n ** 256n : v;
};
const addr = (hex) => "0x" + hex.replace(/^0x/, "").slice(24);
const word = (hex) => "0x" + hex.replace(/^0x/, "").padStart(64, "0");

/// Bytes to base64, without pulling in a dependency for it.
function svgDataUri(svg) {
  const bytes = new TextEncoder().encode(svg);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return "data:image/svg+xml;base64," + btoa(bin);
}

function popcount(v) {
  let n = 0;
  let x = BigInt(v);
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

let state = null;

async function load() {
  say("reading the chain…");
  let block, height, max;
  try {
    block = await pinnedHead();
    const [h, m] = await Promise.all([
      agreedCallAt(SEL.height, block),
      agreedCallAt(SEL.MAX, block),
    ]);
    height = Number(uint(h));
    max = Number(uint(m));
  } catch (e) {
    say("could not read the chain: " + e.message, "err");
    return;
  }
  state = { block, height, max };
  $("count").textContent = height + " of " + max + " mined";
  $("read-at").textContent = "read at block " + block.toLocaleString("en-GB");

  if (height === 0) {
    say("Nothing has been mined yet. The contract deployed empty — even the genesis has to be found.", null);
    return;
  }

  $("grid").textContent = "";
  for (let id = 1; id <= height; id++) {
    say("drawing coin " + id + " of " + height + "… each one is computed inside the contract, which takes a moment.");
    try {
      await one(id, block);
    } catch (e) {
      const card = document.createElement("div");
      card.className = "coin";
      card.textContent = "Coin " + id + " could not be drawn: " + e.message;
      card.classList.add("err");
      $("grid").appendChild(card);
    }
  }
  say(height + " of " + max + " drawn, straight from the contract.", "ok");
}

async function one(id, block) {
  // The scalars first: cheap, and two endpoints have to agree on them, because
  // they say who owns what.
  const [ownerR, minerR, noteR, epochR, foldR, rotR, changedR, rewardR] = await Promise.all([
    agreedCallAt(callOne(SEL.ownerOf, id), block),
    agreedCallAt(callOne(SEL.minerOf, id), block),
    agreedCallAt(callOne(SEL.noteOf, id), block),
    agreedCallAt(callOne(SEL.epochOf, id), block),
    agreedCallAt(callOne(SEL.foldOf, id), block),
    agreedCallAt(callOne(SEL.rotationOf, id), block),
    agreedCallAt(callOne(SEL.changedOf, id), block),
    agreedCallAt(callOne(SEL.rewardOf, id), block),
  ]);

  // Then the two pictures, from one endpoint each. These are the expensive
  // part — a coin is tens of millions of gas to compute — and nothing is spent
  // on the strength of them.
  const obv = await singleCallAt(callOne(SEL.render, id), block);
  const rev = await singleCallAt(callOne(SEL.renderReverse, id), block);

  const note = bytes32ToNote(word(noteR));
  const rim = rimText(note);

  const card = document.createElement("div");
  card.className = "coin";

  const faces = document.createElement("div");
  faces.className = "faces";
  const img = document.createElement("img");
  img.src = svgDataUri(decodeString(obv.result));
  img.alt = "Chainwork block " + id + ", obverse";
  img.loading = "lazy";
  faces.appendChild(img);
  card.appendChild(faces);

  const flip = document.createElement("button");
  let showing = "obverse";
  const uris = { obverse: img.src, reverse: svgDataUri(decodeString(rev.result)) };
  flip.textContent = "Show the reverse";
  flip.addEventListener("click", () => {
    showing = showing === "obverse" ? "reverse" : "obverse";
    img.src = uris[showing];
    img.alt = "Chainwork block " + id + ", " + showing;
    flip.textContent = showing === "obverse" ? "Show the reverse" : "Show the obverse";
  });

  const dl = document.createElement("dl");
  const rows = [
    ["block", id + " of " + state.max + (id === 1 ? " — the genesis" : "")],
    ["epoch", String(Number(uint(epochR)) + 1)],
    ["reward", String(uint(rewardR)) + " mark" + (uint(rewardR) === 1n ? "" : "s")],
    ["marks re-cut", String(popcount(uint(changedR)))],
    ["symmetry", Number(uint(foldR)) + "-fold"],
    ["die rotation", String(int256(rotR))],
    ["inscription", note === "" ? "(blank)" : "“" + rim + "”" +
      (rim.trimEnd() !== note.trimEnd() ? " — stored as “" + note + "”, which the die cannot cut" : "")],
    ["mined by", addr(minerR)],
    ["held by", addr(ownerR)],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }
  card.appendChild(dl);

  const row = document.createElement("p");
  row.className = "row gap-top";
  row.appendChild(flip);
  const link = document.createElement("a");
  link.href = "https://etherscan.io/nft/" + CONTRACT + "/" + id;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "on Etherscan";
  row.appendChild(link);
  card.appendChild(row);

  const from = document.createElement("p");
  from.className = "note";
  from.textContent = "Drawn by " + obv.from + ". The nine facts above were agreed by two endpoints; " +
    "the picture was not, because nothing is spent on the strength of a picture.";
  card.appendChild(from);

  $("grid").appendChild(card);
}

function say(text, cls) {
  const el = $("log");
  el.textContent = text;
  el.className = "log" + (cls ? " " + cls : "");
}

$("reload").addEventListener("click", load);
load();
