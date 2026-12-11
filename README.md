# chainwork.art

The site for Chainwork — 127 coins on Ethereum, mined rather than bought.

| | |
|---|---|
| contract | [`0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE`](https://etherscan.io/address/0xE9f069FFE7efe6f74813Cc71C3a5F91Aba8089DE#code) on Ethereum mainnet, source verified |
| owner | none — no owner, no upgrade path, no pause |
| supply | 127, all mineable, including the genesis |
| host | GitHub Pages, custom domain on the **apex** `chainwork.art` |

Three pages:

- `index.html` — the collection, and what came before it. No script of any kind.
- `coins/` — every coin mined so far, drawn by the contract. No image file
  exists: each is `render(id)` running inside the contract, returned as an SVG
  document and shown in an `<img>` so that nothing a coin contains can run.
- `mine/` — the miner. Reads the chain, searches on the visitor's GPU,
  submits from the visitor's own wallet.

Both are static. No build step, no dependency, no server, no cookies, no
analytics, no external script, font or image. Each page carries a
Content-Security-Policy that starts at `default-src 'none'` and names only what
that page actually needs.

## The apex, not www

The canonical host is the bare domain. Three things must agree and are checked
by `mine/test/site.test.cjs`:

- `CNAME` contains `chainwork.art`
- every `<link rel="canonical">` is `https://chainwork.art/...` with no `www`
- GitHub → Settings → Pages → Custom domain reads `chainwork.art`

Getting this wrong does not break the site visibly — it makes every canonical
link point at a URL that 301s somewhere else. It was caught twice on earlier
projects in this series, which is why there is now a test for it.

DNS at name.com:

| type | host | answer |
|---|---|---|
| A | `@` | `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153` |
| AAAA | `@` | `2606:50c0:8000::153`, `:8001::153`, `:8002::153`, `:8003::153` |
| CNAME | `www` | `gazoy.github.io` |

With both sets present GitHub redirects `www` to the apex itself; no URL
forwarding rule is needed.

## How the miner works

`mine/` is four modules and no framework:

| file | what it does |
|---|---|
| `chain.mjs` | reads `tip`, `target`, `height`, `orphanCount`, `MAX`; **two of four endpoints must agree** before a value is believed; builds the `mine` calldata |
| `wallet.mjs` | EIP-6963 wallet discovery, connect, and the submit path with its guards |
| `miner.mjs` | the WebGPU search loop |
| `app.mjs` | wiring, gating, progress and the found-block card |
| `job.mjs`, `keccak-ref.mjs` | host-side packing, and a CPU keccak used to check the GPU |
| `keccak.wgsl` | the shader, generated from a single statement stream alongside a JavaScript twin |

The design decisions worth knowing, each of which an audit argued for:

- **Nothing the miner uses is typed in.** There is no input on the page except
  the inscription. The tip comes from the contract or the page does not mine.
- **One endpoint is never believed, and the five values are one snapshot.** Two
  of four must agree, and all five reads are pinned to one block height — read
  at "latest" they were five independent races, and a lagging pair could settle
  the tip at one height and the target at another. The head is the
  second-highest of at least two answers, never the maximum, so one endpoint
  claiming to be a hundred blocks ahead cannot lock the page out; and the
  pinned height never goes backwards. Endpoints are asked which chain they are
  on and dropped if the answer is not mainnet.
- **Mining is locked** until the self-test passes *and* a wallet is connected.
  The self-test is a known-answer test: the GPU is given Chainwork's own
  genesis block and must find the nonce that won it, starting from a point
  nearby. A card that returns the wrong nonce fails, and so does one that
  returns nothing — which is the failure that would otherwise cost somebody a
  whole night in silence. A second, instant pass uses the visitor's own address.
- **The tip is polled every 20 s while mining** and the search stops within one
  dispatch of the chain moving. If the tip cannot be read at all, the page says
  so rather than mining on quietly.
- **Nothing is reported after the loop is told to stop.** The in-flight
  dispatch used to call back one last time and overwrite whatever message had
  just explained why the search ended — so losing the race, the commonest
  outcome on the page, showed as a frozen counter and a live-looking rate.
- **The last checks are made through the wallet's own node**, because that is
  the node that will broadcast. Tip and target are re-read there, and the gas
  estimate's own magnitude is a free second opinion: a block that lands costs
  about 205,000 and an orphan about 125,000, so anything under 160,000 means
  that node has already decided the work is behind the tip.
- **A record of the send is written before the send.** Five routes led to two
  fees for one block — a wallet that broadcasts then errors, a retry after the
  page's own refusal, a second tab, a second machine, and mining the same tip
  again — and a Web Lock cannot close them, because a lock dies with its tab
  and the transaction does not.
- **Every GPU result is re-hashed on the CPU** before it is offered, against the
  address the work was captured for rather than whatever the wallet holds now.
- **The rim is shown as the contract will cut it.** The contract stores all 31
  bytes but draws only digits, letters, space and `. , - '`, blanking the rest,
  so an inscription with an accent in it is kept for ever and never shown. The
  page mirrors that allowlist and says plainly when the two differ, rather than
  promising a rim that will not appear.
- **The inscription is handled in bytes, shown before signing, and never
  silently altered.** Unpaired surrogates, control characters and direction
  overrides are refused by name; text is NFC-normalised so two inscriptions
  that look identical are the same inscription.

## Tests

```
cd mine/test
./run-all.sh
```

Needs Node 22, Playwright and Chrome at `/usr/bin/google-chrome`. The suites
serve the page over HTTP on 127.0.0.1:8099, because ES modules and the content
policy both behave differently from a `file://` URL.

428 assertions across eleven suites, then 71 negative controls.

| suite | what it covers |
|---|---|
| `arith.test.mjs` | keccak and the byte packing, against pinned known answers — including Chainwork's own genesis block, whose nonce and work hash anyone can read off the chain. No dependency: it runs anywhere Node runs |
| `miner.test.mjs` | the mining loop's real control flow on a stub GPU device: the nonce strictly increases, the searched ranges are contiguous, no dispatch crosses the 32-bit boundary, nothing is reported after the loop is stopped, a second job on one device is refused |
| `coins.test.cjs` | the gallery, against real `render` output captured from the contract: the SVG decodes and draws at 1000x1000, the reverse differs from the obverse, nothing is injected as markup, and a coin is computed once rather than on every look |
| `site.test.cjs` | the published files: links resolve, canonicals match the apex, no inline style or script, no off-site script, one contract address |
| `chain.test.mjs` | the agreement rule and the pinning: a single endpoint refused, an even split refused, one lying endpoint outvoted, a wrong chain dropped, a head claimed far ahead ignored, the pin never going backwards, black-holed requests actually aborted; the inscription's byte handling; the calldata byte for byte |
| `wallet.test.mjs` | every submit guard made to fire, each asserting that nothing was sent — including the wallet's own node disagreeing with the public endpoints, the gas-magnitude gate, and the record that refuses a second send |
| `selftest.test.cjs` | the self-test's failure modes: a wrong answer, and — the one that matters — no answer at all, which must fail promptly rather than run for ever |
| `found.test.cjs` | the found block and everything that could destroy it: Start held, the address it belongs to, a reload, a wallet changed mid-run, the inscription's byte counter and named refusals |
| `page.test.cjs` | the page in Chrome: the panel fills from the chain at one block, the gates hold, the progress line carries no countdown, terminal messages survive the in-flight dispatch, and the policy really blocks an off-site script and an off-list request |
| `lock.test.cjs` | two real tabs in one browser context with the real Web Locks API — two contexts or two profiles share no locks and would pass vacuously |
| `gpu.test.cjs` | **the real shader**, compiled and executed. On a machine with no graphics card it runs on SwiftShader, which works in a secure context: `--enable-features=Vulkan,UseSkiaRenderer --enable-unsafe-webgpu --use-vulkan=swiftshader`. It must find the genesis nonce, and must find nothing for a different address. If no adapter can be had it says so loudly and never silently |
| `negative.sh` | **the one that matters**: plants a bug and requires the named assertion in the suite above to fail. A green run without these means nothing |

`negative.sh` plants 71 bugs and passes only if every one is caught *on the
assertion it names* — an earlier version accepted any failing line, and an
audit found a control credited to an assertion that had nothing to do with the
bug planted. A mutation that no longer matches the source is reported BROKEN
rather than counted as planted.

It has earned its place several times over. It found a whole group of
inscription and calldata assertions that existed only in a scratch file; a
selector test that compared the code against its own constant and so could not
fail; and, with 18 bugs planted by an auditor, that 16 of them passed every
suite there was — among them a mining loop that never advanced the nonce, which
would have shown a healthy hash rate and found nothing for ever.

One line above all of them: `run-all.sh` piped `negative.sh` into `grep`, so
the whole anti-vacuity layer could fail while the runner printed EVERYTHING
PASSED and exited 0. `set -o pipefail` is the first line of the script for that
reason.
