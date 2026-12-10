# chainwork.art — holding page

A single static page. No scripts, no external requests, no tracking. The
Content-Security-Policy in the page forbids all of it.

## Publishing

1. Create a new **public** repo `gazoy/chainwork-site` on GitHub.
2. Put `index.html`, `CNAME` and this README in it and push to `main`.
3. Settings → Pages → Source: *Deploy from a branch*, branch `main`, folder `/`.
4. Settings → Pages → Custom domain: `www.chainwork.art`, then tick
   *Enforce HTTPS* once the certificate is issued (can take a few minutes).

## DNS at name.com

| type | host | answer |
|---|---|---|
| CNAME | `www` | `gazoy.github.io` |

For the bare domain to work as well, add name.com's URL forwarding from
`chainwork.art` to `https://www.chainwork.art`. Keep `www` as the canonical
host — the `CNAME` file, the `<link rel="canonical">` and the GitHub Pages
custom-domain setting must all say `www.chainwork.art` and agree with each
other.

## When the real site replaces this

The full page needs the chain's live state, each coin's art pulled from
`tokenURI`, the WebGPU miner and wallet submission — and its own audit before
it goes live, on the same pattern as the Federation site.
