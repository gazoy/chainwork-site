// Whole-site checks, over the files as they will be published.
//
// These are the mistakes that do not show up when you look at one page: a link
// to a file that is not there, a canonical pointing at the wrong host, an
// inline style that the page's own policy forbids, a stray script on a page
// that claims to have none. The previous projects in this series were caught
// twice by a www-versus-apex mismatch, which is why the host is checked rather
// than eyeballed.
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(process.env.SUBJECT_SITE || path.resolve(__dirname, "../.."));
const HOST = "https://chainwork.art";

let fail = 0;
const ok = (c, m) => { console.log((c ? "ok   " : "FAIL ") + m); if (!c) fail++; };

const pages = [];
(function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const abs = path.join(dir, e.name);
    const r = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) walk(abs, r);
    else if (e.name.endsWith(".html")) pages.push({ rel: r, abs, text: fs.readFileSync(abs, "utf8") });
  }
})(ROOT, "");

// Pages the audit rigs generate; not published.
const published = pages.filter((p) => !p.rel.includes("/test/") && !p.rel.startsWith("audit/"));
ok(published.length >= 2, "found the published pages: " + published.map((p) => p.rel).join(", "));

for (const p of published) {
  // 1. Every local link and asset resolves to a file that exists.
  const refs = [...p.text.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1])
    .filter((u) => !/^(https?:|data:|mailto:|#)/.test(u));
  for (const u of refs) {
    const base = path.dirname(path.join(ROOT, p.rel));
    const clean = u.split(/[?#]/)[0];
    const target = path.resolve(base, clean);
    const hit = fs.existsSync(target) &&
      (!fs.statSync(target).isDirectory() || fs.existsSync(path.join(target, "index.html")));
    ok(hit, p.rel + " -> " + u + " exists");
  }

  // 2. The canonical names the apex, with no www, and matches the page's own
  //    place in the tree. Two predecessor projects shipped this wrong.
  const canon = (p.text.match(/rel="canonical" href="([^"]+)"/) || [])[1];
  ok(!!canon, p.rel + " has a canonical link");
  if (canon) {
    const want = HOST + "/" + p.rel.replace(/(^|\/)index\.html$/, "$1");
    ok(canon === want, p.rel + " canonical is " + want + (canon === want ? "" : " but says " + canon));
    ok(!/\/\/www\./.test(canon), p.rel + " canonical does not use www");
  }

  // 3. No inline style attributes: both pages set style-src without
  //    'unsafe-inline', so an inline style is silently dropped.
  const csp = (p.text.match(/Content-Security-Policy" content="([^"]+)"/) || [])[1] || "";
  const styleSrc = (csp.match(/style-src ([^;]+)/) || [])[1] || "";
  if (styleSrc && !styleSrc.includes("unsafe-inline")) {
    const inline = [...p.text.matchAll(/<[^>]+\sstyle="/g)].length;
    ok(inline === 0, p.rel + " has no inline style attributes under style-src " + styleSrc.trim() + " (" + inline + " found)");
  }

  // 4. A policy at all, and nothing fetched from somewhere else. Loading a
  //    script from a CDN on a wallet page was a finding in an earlier project.
  ok(csp.includes("default-src 'none'"), p.rel + " starts its policy at default-src 'none'");
  const scripts = [...p.text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  const offsite = scripts.filter((s) => /src="https?:/.test(s));
  ok(offsite.length === 0, p.rel + " loads no off-site script");
  const inlineScript = scripts.filter((s) => !/src=/.test(s));
  if (!/script-src[^;]*unsafe-inline/.test(csp)) {
    ok(inlineScript.length === 0, p.rel + " has no inline script under its policy (" + inlineScript.length + " found)");
  }
  ok(!/\s(on[a-z]+)="/.test(p.text), p.rel + " has no inline event handlers");

  // 5. The contract address, wherever it appears, is the deployed one.
  const addrs = [...p.text.matchAll(/0x[0-9a-fA-F]{40}/g)].map((m) => m[0]);
  const wrong = addrs.filter((a) => a.toLowerCase() !== "0xe9f069ffe7efe6f74813cc71c3a5f91aba8089de");
  ok(wrong.length === 0, p.rel + " names only the deployed contract" + (wrong.length ? ": also " + wrong.join(", ") : ""));

  // 6. External links do not hand the opener over.
  const ext = [...p.text.matchAll(/<a\b[^>]*href="https?:[^"]*"[^>]*>/g)].map((m) => m[0]);
  const unsafe = ext.filter((a) => !/rel="[^"]*noopener/.test(a));
  ok(unsafe.length === 0, p.rel + " gives every external link rel=noopener" + (unsafe.length ? ": " + unsafe.join(" ") : ""));
}

// 7. The front page still carries no script at all — it is the page most
//    people will see, and it has no reason to run anything.
const front = published.find((p) => p.rel === "index.html");
ok(!!front, "there is a front page at the root of the site");
ok(front && !/<script/.test(front.text), "the front page runs no script");

// 8. GitHub Pages serves the apex because of this file, and nothing else.
let cname = null;
try { cname = fs.readFileSync(path.join(ROOT, "CNAME"), "utf8").trim(); } catch { /* reported below */ }
ok(cname === "chainwork.art", "CNAME is the apex: " + JSON.stringify(cname));

// 9. The front page links to the miner, and the miner back.
ok(front && /href="\.\/mine\/"/.test(front.text), "the front page links to the miner");
const mine = published.find((p) => p.rel === "mine/index.html");
ok(mine && /href="\.\.\/"/.test(mine.text), "the miner links back to the collection");

console.log(fail === 0 ? "\nALL PASS" : "\n" + fail + " FAILURES");
process.exit(fail === 0 ? 0 : 1);
