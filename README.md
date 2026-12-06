# DalloPay Corridor Agent

A settlement agent for people who are paid in dollars but live in local currency.

A client pays a freelancer in **USD₮ on Celo**. The agent takes that payment, converts it on an FX
rail, pays out the **local stablecoin to the freelancer's own wallet**, and anchors **one receipt**
that lists every transaction. Every transaction carries the Celo hackathon attribution code
`celo_544ef6831a4a` as an ERC-8021 calldata suffix — and the registry contract refuses to store a
receipt that arrives without it.

Built for **Celo · Agents Open for Business** (Track 1, Stablecoin Corridors).

![Settlement dashboard](docs/screenshots/02-settlement-receipt.png)

![Payment link](docs/screenshots/01-payment-link.png)

---

## What it does (30 seconds)

1. **Seller quote.** `POST /api/quotes {amountUsd:"0.05", localToken:"IDRX"}` freezes the terms for
   15 minutes: how much USD₮ must arrive, at which token address, at which deposit address, which
   local token leaves, to which freelancer wallet, at which FX source and fee. The terms hash
   (`keccak256` over the canonical JSON) is returned with the quote.
2. **Buyer pays.** The buyer agent sends a plain ERC-20 transfer to the quote's deposit address with
   the ERC-8021 suffix appended. The live checkout inserts the quote's terms hash before the attribution suffix, so a deposit cannot be matched to another invoice.
3. **Agent verifies.** Before anything moves, the agent checks the transaction on-chain: token
   address, deposit address, **exact** amount, bound payer, attribution suffix (parsed byte by byte
   *and* cross-checked against the official Celo SDK), confirmations, replay, quote window. Any
   mismatch is refused with a code — `AMOUNT_MISMATCH`, `RECIPIENT_MISMATCH`, `WRONG_ATTRIBUTION_TAG`,
   `TX_ALREADY_USED`, `QUOTE_EXPIRED`, … — never rounded, never "accepted anyway".
4. **Convert, pay out.** The payment becomes the local stablecoin (Textile FX in live mode; a
   deterministic simulated corridor in the demo), and the net amount leaves to the freelancer's own
   wallet. Both legs are tagged transactions.
5. **Receipt + anchor.** A canonical JSON receipt lists every hash; its `keccak256` is anchored in
   `ReceiptRegistry`, which re-parses `msg.data` to prove the anchoring transaction itself was
   tagged, and refuses a second receipt for the same quote.

The UI is one page: quote → payment request link → settlement timeline → receipt with a
"Re-hash & verify" button. The badge reads **Celo Testnet · Demo** because that ledger is simulated.

---

## Verified / Not verified

Everything below was produced by this repository. Hashes are real values; anything that could not be
proven is marked and the reason is given.

| Item | Status | Evidence |
| --- | --- | --- |
| Contract + tests (on-chain ERC-8021 parsing, duplicate quote/receipt, zero checks, permissionless) | **Verified** | `npm run contract:test` → 10 passing; `contracts/ReceiptRegistry.sol` |
| Corridor flow end to end (quote → verify → convert → payout → receipt → anchor) | **Verified** on the simulated ledger | `npm run demo`; receipt hash `0x4c3e03a005d7158be0f6619b3ac3a5dfb36bf7a41805c16a1d7af05a7ba6aabf` (`docs/demo-receipt.json`, re-hashed → matches) |
| Payment verification, replay protection, amount/recipient/token/payer/tag rejection | **Verified** | `test/verify.test.ts` (13 tests), `test/settlement.test.ts` (11 tests) |
| ERC-8021 suffix format (`[codes][len][schema 0][marker]`), encode + independent decode + SDK cross-check | **Verified** | `npm run tag:proof` → `docs/tag-proof.json` (35-byte suffix at byte offset 68 of a real `transfer` call) |
| Celo mainnet RPC reachable, USD₮ token, ERC-8004 registries have code | **Verified** live | `NETWORK=celo-mainnet npm run check` → 11/11, `docs/chain-check-celo-mainnet.json` (chainId 42220) |
| Celo Sepolia RPC + USD₮ `0xd077A400…4fDb` are real ("USD₮", 6 decimals) | **Verified** live | `NETWORK=celo-sepolia npm run check` → `docs/chain-check-celo-sepolia.json` |
| Textile FX has a live USD₮→IDRX corridor on Celo mainnet; 0.05 USD₮ previews at 921.96 IDRX | **Verified** live | `docs/chain-check-celo-mainnet.json`, `docs/textile-preview.json`, `npm run fx:preview` |
| Textile FX client (preview / firm request with `takerProof` / submit with `X-Rfq-Claim` / status) | **Verified** against a local stub that replays the documented API | `test/textile.test.ts` (8 tests) |
| A2A agent card and ERC-8004 registration document | **Verified** (served and shape-tested) | `GET /.well-known/agent-card.json`, `GET /agent/registration.json`, `test/server.test.ts` |
| Real Celo mainnet corridor (payment → Textile FX swap → IDRX payout → receipt anchor) | **Verified on Celo mainnet** (2026-12-06), recipient is the builder's own wallet | Quote `q_75650b9e0c17`, settlement `s_60e741018380`, 1 USD₮ → **18,435.09 IDRX**. Payment [`0x461b1e63…a57f`](https://celoscan.io/tx/0x461b1e639e9b127be9d0be6c5a792c4e5a54491907b27ef9ba79cd8d7502a57f) (block 84653463, 10:50:21 UTC, from buyer `0xF5dB…7B3B`) · approve [`0xf685fbbb…d1d2`](https://celoscan.io/tx/0xf685fbbb692e1980f8c391190569021393d48e0349c12ded8dc614e3177ad1d2) · swap [`0x1cfcd8a6…47ee`](https://celoscan.io/tx/0x1cfcd8a66fdf36875d294979a62bd2b3133a5645947e05bb6c1b61ede40847ee) (block 84653476, 10:50:34 UTC) · payout [`0x75118f75…8606`](https://celoscan.io/tx/0x75118f7596be3135b3076a422b43a73679c0b5fd0c68b03c8d8ffa698d418606) (block 84654136, 11:01:34 UTC) · anchor [`0x1c22641d…50d6`](https://celoscan.io/tx/0x1c22641d3e38fb3dd4ed6852fa41ace954f12c7e06e23c29f8d48752600d50d6) (block 84654138, 11:01:36 UTC). All five read back with status `success` and `celo_544ef6831a4a` in the calldata (decoder + SDK agree). The recipient `0x3a3C03bb…eDF1` held 0 IDRX at block 84652807 and holds exactly 1843509 raw (18,435.09 IDRX) after the payout; the agent kept the 46.20 IDRX fee. Receipt hash `0xc14f494a…fac7` re-hashes to match (`docs/mainnet-receipt.json`). **The recipient is the builder's own wallet (a team self-test), not an independent freelancer.** The first settlement stopped before the payout on `INSUFFICIENT_FLOAT`: the balance read right after the mined swap returned 0 IDRX from a lagging node. No payout had been signed; after the fix (`6d811ab`: wait for the credit, resume a settlement stopped before its payout) presenting the same payment hash finished it once, from the payout step. |
| Firm Textile FX quote / actual FX conversion | **Verified on Celo mainnet** | Firm RFQ `rfq_nwSso1V708msDVFu` for the agent wallet; the swap receipt shows 0.999801 USD₮ + 0.000199 USD₮ fee leaving the agent and **18,481.29 IDRX** arriving from the maker (1 USD₮ = 18,481.29), at or above the quoted payout. Corridor minimum is **1 USD₮** (`minSellAmount 1000000`). |
| ERC-8004 on-chain registration (`agentId`) | **Verified on Celo mainnet** (and earlier on Celo Sepolia) | Mainnet: `agentId` **10281** in the identity registry `0x8004A169…a432`, owner `0x4D6CDa87…DAF58`, register tx [`0xda03028e…b17e`](https://celoscan.io/tx/0xda03028efdf974fb89e22d97d1e2c88c63f762340e17efc9698a0388f6d0b17e) (block 84652496, 2026-12-06 10:34:14 UTC); `ownerOf(10281)` and the tag in the calldata read back. Sepolia: `agentId` **1233** in `0x8004A818…BD9e`, tx [`0x408fad7c…83e8`](https://sepolia.celoscan.io/tx/0x408fad7c11360c1b660534d6dd799eb5f36a76713dbd7fdb909e5445ffe983e8) (block 43191106, 2026-12-05 12:51:34 UTC). |
| Re-pointing a registration (`npm run erc8004:set-uri`) and the public-origin check | **Verified on Celo mainnet** and on Celo Sepolia | Mainnet: `setAgentURI(10281, …)` tx [`0x5a552902…669c`](https://celoscan.io/tx/0x5a5529026dc4f9b505c68db01cc523c678090d123dda678df49f352451c1669c) (block 84652522, 2026-12-06 10:34:40 UTC); the stored document names `agentId 10281` and services on the stable origin. Sepolia: `setAgentURI(1233, …)` tx [`0x0207f213…3fd39`](https://sepolia.celoscan.io/tx/0x0207f213290d96e954f15ff1047e95136cfca3f9bf541c37b88a18f407a3fd39) (block 43192602, 2026-12-05 13:16:30 UTC, gas used 267,568). Status, the tag in the calldata and `ownerOf(1233)` were read back; `tokenURI(1233)` decodes to services on the stable origin and `registrations: [{agentId: 1233, agentRegistry: eip155:11142220:0x8004A818…BD9e}]`. Before that, with the temporary origin, the script refused `--yes` without sending. `test/public-origin.test.ts` (7 tests). |
| Stable public origin (`deploy/cloudflare-worker`, Worker + Workers VPC → named tunnel → the agent on the operator's PC) | **Verified** on 2026-12-05 | Through `https://dallopay-celo-agent.nanna5934.workers.dev`: `/health`, agent card, registration document, `/logo.svg` and `/` answered 200 from the agent; `POST /a2a` returned its JSON-RPC result. With the agent stopped the Worker answered `503 AGENT_OFFLINE`. The origin answers only while the operator's PC runs the connector and the agent. See `docs/https.md`. |
| ReceiptRegistry deployed to Celo | **Verified on Celo mainnet** (and on Celo Sepolia) | Mainnet [`0xf1b11312Fb587c1D15f6ed946eF785d80057Af33`](https://celoscan.io/address/0xf1b11312Fb587c1D15f6ed946eF785d80057Af33), deploy tx [`0x1e89fb62…9a6a`](https://celoscan.io/tx/0x1e89fb626f3863f5f03ecb378c148baee809616428171a62c0fec3ee67389a6a) (block 84652472, 2026-12-06 10:33:50 UTC); `attributionCode()` returns `celo_544ef6831a4a`, and it holds the receipt of the corridor run above. Same address on Sepolia (same deployer, same nonce): tx [`0xc9945924…65aa`](https://sepolia.celoscan.io/tx/0xc99459248b69080f19e1a7a31cc5a50a31a4f8daa87cab8c7cb5752ed13f65aa) (block 43191085, 2026-12-05 12:51:13 UTC). |
| Live swap path (`src/fx/swap.ts` `TextileSwap`) | **Exercised on Celo mainnet** (one run) | The corridor run above: firm quote, allowance top-up, tagged `executeBatch` to the Textile reactor `0xa9AA0a64…35b3`, transfers verified in the mined receipt, hash reported to Textile. |
| Independent recipient (a freelancer other than the builder) | **Not verified** | The one mainnet payout went to the builder's own wallet. A payout to an independent, named recipient has not been made. |
| Faucet claim | **Celo Sepolia only** | 1 testnet CELO from faucet.celo.org to the agent wallet on 2026-12-05 (the owner passed the reCAPTCHA in their own browser). The mainnet hackathon faucets were not claimed. Addresses and codes below. |

**Honest numbers.** DalloPay is a one-person, non-custodial stablecoin checkout (dallopay.com) with
no settled payments and no revenue. This repository is new code written during the hackathon window.
The demo moves simulated value only. The FX figures are the prices the live Textile FX preview
returned on **2026-12-01**, not a promise of execution.

---

## How it works

```
 buyer agent                corridor agent (this repo)                     Celo
     │                              │                                        │
     │  POST /api/quotes            │                                        │
     ├─────────────────────────────▶│  rate (indicative | Textile preview)   │
     │◀─────────────────────────────┤  terms_hash = keccak(canonical terms)  │
     │                              │                                        │
     │  ERC-20 transfer + 8021 tag  │                                        │
     ├──────────────────────────────┼───────────────────────────────────────▶│
     │                              │  verifyPayment(): token, to, amount,   │
     │                              │  payer, tag, confirmations, replay,    │
     │                              │  quote window                          │
     │                              │                                        │
     │                              │  swap  (Textile FX | simulated)  ─────▶│  tagged
     │                              │  payout to freelancer's wallet  ──────▶│  tagged
     │                              │  receipt = keccak(canonical JSON)      │
     │                              │  anchorReceipt(hash, quoteId, …) ─────▶│  tagged + contract
     │                              │                                        │  re-parses msg.data
     │  GET /api/settlements/:id    │                                        │
     │◀─────────────────────────────┤  timeline + receipt + anchor           │
```

### Design decisions that matter

- **The quote is the contract.** Amount, token, deposit address, payout wallet, fee and FX source
  are hashed into `terms_hash`. Verification recomputes it; a quote edited in the store is rejected
  (`TERMS_TAMPERED`) even if the payment itself is perfect.
- **Exact amounts, both directions.** Underpayment is a shortfall; overpayment cannot be refunded by
  an agent with no support desk, so it is refused too.
- **Replay protection in two places.** The store consumes the payment hash before any value moves
  (so two in-flight requests cannot both pass), and the contract rejects a second receipt for the
  same `quoteId`.
- **The tag is enforced on chain, not in a README.** `ReceiptRegistry.anchorReceipt` reads the
  ERC-8021 suffix out of `msg.data` and reverts with `MissingAttributionTag` when it is absent or
  carries a different code. Trailing calldata is invisible to the ABI decoder, so this costs nothing
  at execution and makes "we tagged every transaction" a state transition condition.
- **Tagging at the client.** In RPC mode the suffix is attached with
  `createWalletClient({ dataSuffix })`, the pattern Celo recommends, so a future call site cannot
  forget it.
- **A failed anchor does not rewrite history.** If anchoring fails after the payout, the settlement
  stays `settled` with `anchor.anchored = false` — the freelancer did receive the money, and
  reporting otherwise would misstate it.
- **Demo mode is loud.** Simulated receipts say `network.mode = "simulated"`, the UI badge says
  `Celo Testnet · Demo`, and `docs/demo-receipt.json` is labelled as simulated. Nothing simulated is
  presented as on-chain.

---

## Run it

Requires Node 20+ (Node 22 recommended — Hardhat's EDR warns on 20).

```bash
npm install
npm run demo          # full corridor on the simulated ledger, writes docs/demo-receipt.json
npm start             # http://localhost:8787  (dashboard)  ·  /pay/:id (payment link)
npm test              # unit and HTTP regression tests (node:test)
npm run contract:test # 10 Hardhat tests for ReceiptRegistry
npm run typecheck && npm run build
```

Hardhat's native addon ships as an optional platform package, which npm sometimes skips on a clean
install (npm/cli#4828). `postinstall` runs `scripts/ensure-edr.cjs` to fetch the one this machine
needs; if `npm run contract:test` still reports a missing native binding, run
`npm install --include=optional`.

### Host the judge demo over HTTPS

Use the [Render Blueprint dashboard](https://dashboard.render.com/blueprints) to select this repository
and the branch containing `render.yaml`, then deploy the free web service. Render assigns the
HTTPS origin and supplies it to the app for its agent card and payment links. On a custom domain,
set `PUBLIC_URL` to that HTTPS origin. The first request after inactivity may take a minute.

Open the assigned URL. Check that `/health` reports `mode: sim` and the agent card at
`/.well-known/agent-card.json` advertises the same origin. Create a quote, open its payment link,
run the demo payment and re-hash the receipt. The public demo uses an indicative exchange rate,
requires no wallet key, and starts a new simulated ledger on each restart. Create fresh links
after a restart. Use fictional recipient details in the public demo.

[English Track 1 submission copy and outstanding evidence](docs/track-1-submission.md) · [One-click HTTPS deployment and Windows operator setup](docs/https.md)

### Read-only checks against live Celo

```bash
NETWORK=celo-mainnet npm run check        # RPC, token, ERC-8004 registries, corridor, faucets; exits 1 if a required check fails (faucets are informational)
npm run preflight                         # run readiness: local server, public origin, wallet balances, registry/agent id, Textile at 1 USD₮
npm run fund:celo                         # dry run of the Base USDC → Celo funding (Relay); --yes signs it
NETWORK=celo-sepolia npm run check
NETWORK=celo-mainnet npm run fx:preview -- --usd=0.05   # live Textile FX preview
npm run tag:proof                         # byte-level ERC-8021 proof
npm run agent:metadata                    # out/agent-card.json, out/erc8004-registration.json
npm run screenshots                       # regenerates docs/screenshots (needs Playwright's chromium)
```

### Configuration

Copy `.env.example` to `.env`. Nothing secret belongs in the repository; `.env*` is ignored and the
only key the code ever reads is `AGENT_PRIVATE_KEY`.

| Variable | Meaning |
| --- | --- |
| `NETWORK` | `celo-sepolia` (default) or `celo-mainnet` |
| `CHAIN_MODE` | `sim` (default, simulated ledger) or `rpc` (real node; needs key + registry) |
| `AGENT_PRIVATE_KEY` | corridor wallet; only read in `rpc` mode and by the deploy/register scripts |
| `REGISTRY_ADDRESS` | `ReceiptRegistry` deployment |
| `RECIPIENT_ADDRESS` | the freelancer's own wallet (must not be funded by us) |
| `FREELANCER_NAME`, `FREELANCER_COUNTRY` | the recipient named on quotes and receipts; required in `rpc` mode (the simulated ledger uses the fictional demo identity) |
| `PUBLIC_URL` | the HTTPS origin written into the agent card and the ERC-8004 registration; it must be a hostname you control, not a temporary tunnel name |
| `ATTRIBUTION_TAG` | `celo_544ef6831a4a` |
| `FX_SOURCE` | `indicative` (bundled table from the live preview) or `textile-preview` (live preview per quote) |
| `FEE_BPS` | corridor fee, default 25 bps of the local amount |
| `ALLOW_LIVE_MAINNET` | must be `1` for the live Textile swap path |

---

## Attribution (ERC-8021)

Wire format, schema 0:

```
[ codes: utf-8, comma separated ][ 1 byte length ][ 1 byte schema = 0x00 ][ 16 byte marker 0x8021 × 8 ]
```

For `celo_544ef6831a4a` that is 35 bytes:

```
63656c6f5f353434656636383331613461 11 00 802180218021802180218021802180218021
└──────── "celo_544ef6831a4a" ─────┘ len schema        marker
```

`npm run tag:proof` builds a real USD₮ `transfer` call, appends the suffix, and decodes it twice —
with our own parser and with `@celo/attribution-tags` — so a regression in either direction shows up.
The contract performs a third, independent parse on chain.

---

## Receipts and the registry

```bash
npm run contract:compile
NETWORK=celo-sepolia AGENT_PRIVATE_KEY=0x… npm run deploy:registry -- --yes
# → add REGISTRY_ADDRESS to .env
```

`ReceiptRegistry` stores `{receiptHash, quoteId, payer, payTo, usdAmountRaw, payoutAmountRaw, flowId,
anchoredAt, anchoredBy}` and is ownerless: anchoring is permissionless, append-only, and the only
transitions are "not anchored → anchored" and "quote not settled → quote settled".

Anyone can verify a receipt without trusting the agent:

```bash
curl -s localhost:8787/api/settlements/<id> | jq '.settlement.receipt' > receipt.json
curl -s -X POST localhost:8787/api/receipts/verify \
  -H 'Content-Type: application/json' \
  -d "{\"receipt\": $(cat receipt.json), \"hash\": \"0x…\"}"
```

---

## Agent identity

- **A2A agent card** — `GET /.well-known/agent-card.json` (protocol 0.3.0, three skills:
  quote, verify payment, verify receipt). `POST /a2a` accepts JSON-RPC `message/send` with one user data part containing `skill` and its arguments. For example, `{"skill":"quote_corridor_payout","amountUsd":"1","localToken":"IDRX"}` returns a quote. For `verify_payment`, supply `quoteId` and `txHash`. For `verify_receipt`, supply `receipt` and `hash`.
- **ERC-8004 registration** — `GET /agent/registration.json`, type
  `https://eips.ethereum.org/EIPS/eip-8004#registration-v1`, services `web` + `A2A`, `x402Support:
  false`, `supportedTrust: ["reputation"]`.
- **Register** — `AGENT_PRIVATE_KEY=0x… npm run erc8004:register -- --yes`. It embeds the
  registration file as a `data:` URI, mints the identity to that wallet, reads the `agentId` from the
  `Registered` event, and tells you to set `AGENT_ID` so the served file publishes
  `registrations: [{agentId, agentRegistry}]`. Until that runs, the file lists no registrations.
  Before minting it fetches `PUBLIC_URL`'s `/health`, agent card and registration document and
  refuses `--yes` unless they answer for this chain and wallet from an owned HTTPS hostname
  (temporary tunnel names such as `*.trycloudflare.com` are refused; a testnet run can pass
  `--allow-temporary-url`).
- **Re-point** — `AGENT_ID=<id> npm run erc8004:set-uri -- --yes` sends `setAgentURI` with the
  current document. Run it once after registering, so the on-chain document names its own
  `agentId`, and again whenever `PUBLIC_URL` changes. It checks ownership and the origin, simulates
  the call, and reads `tokenURI` back after the transaction.
- **Registries used** (from docs.celo.org): Celo mainnet identity
  `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`, Sepolia identity
  `0x8004A818BFB912233c491871b3d84c89A494BD9e`. Both were confirmed to hold code by `npm run check`.

---

## Run a real conversion

The pieces exist; what is missing is money and a person on the other side. The exact order of
operations — funds it needs, the two gated deploys, the invoice run, and the values to keep for the
submission — is in [docs/mainnet-run.md](docs/mainnet-run.md). In order:

1. **Wallet.** Put a Celo address in `AGENT_ADDRESS` and fund it. `CHAIN_MODE=rpc` refuses to start
   without `AGENT_ADDRESS`, `RECIPIENT_ADDRESS`, `FREELANCER_NAME` and `FREELANCER_COUNTRY`, and refuses an `AGENT_ADDRESS` that does not
   match `AGENT_PRIVATE_KEY` — a quote must never name a deposit address we cannot spend from, and a
   payout must never go to a demo address:
   - CELO for gas — https://app.faucetdrops.io/faucet/celo-agentic-hackathons-celo-3585 (code `PM2M4C`,
     0.25 CELO) or https://faucet.celo.org/celo-sepolia
   - USD₮ — https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654 (code `QXO4ND`, 0.10 USD₮)
   - Or from Base USDC in one step: send USDC on Base to the agent's address, then `npm run fund:celo -- --yes` bridges 1 CELO to the agent and 1.1 USD₮ plus gas to `BUYER_ADDRESS` through Relay (dry run first; see docs/mainnet-run.md). `npm run preflight` then says whether the run can start.
2. **External recipient.** One real person, outside the team, who agrees to be named, with their own
   Celo wallet that this project has never funded. Set `RECIPIENT_ADDRESS`, `FREELANCER_NAME`,
   `FREELANCER_COUNTRY`.
3. **Size.** Textile FX enforces a **1 USD₮ minimum** on firm quotes (`minSellAmount 1000000` from
   `/v2/rfq/levels`), and that floor is $1 of notional — so the real conversion is 1 USD₮, not the
   0.05 USD₮ the demo uses. Buyers can pay the agent in any amount; the corridor conversion is what
   has the floor.
4. **Register the agent first.** Configure the public HTTPS agent endpoint in `PUBLIC_URL`, the local signer, `NETWORK=celo-mainnet` and the event attribution tag. With `CHAIN_MODE=sim`, run `npm run erc8004:register` for the read-only preflight, then `npm run erc8004:register -- --yes` to mint. Both read `PUBLIC_URL` back first, so the server must already be answering there (start it with `ALLOW_LIVE_MAINNET=0`, which serves the documents but takes no live quotes). Retain the transaction, configure the confirmed `AGENT_ID`, and run `npm run erc8004:set-uri -- --yes` once so the stored document names that id. Complete the organizer's wallet and attribution setup before tracked use.
5. **Deploy the registry.** Run `npm run contract:compile`, then `npm run deploy:registry` to inspect the signer and gas balance. Run `npm run deploy:registry -- --yes` once and save the confirmed `REGISTRY_ADDRESS`. Keep private keys in the operator's local environment.
6. **Pay the invoice.** Start a single server using a persistent live data directory, `CHAIN_MODE=rpc`, `FX_SOURCE=textile-preview` and `ALLOW_LIVE_MAINNET=1`. Use a separate buyer wallet funded with at least 1 USD₮ and gas. Create a quote and open its payment link in a Celo-compatible browser wallet. Check the exact USD₮, mainnet, agent deposit and external payout wallet before approving. The buyer's key stays in the wallet. The server requests a firm FX quote after verifying the deposit. The conversion must return at least the quoted payout; DalloPay's fee absorbs a firm quote that comes in under the preview, and the receipt records the amount actually received. A price that falls below the payout still prevents settlement; an accepted deposit requires reconciliation in that case.
7. **Keep the evidence.** Reopening the payment link in the same browser recovers the submitted hash. Another browser can paste the original hash under “Already sent the payment?” Check the settlement's swap, payout and anchor hashes and the independent recipient's payout on the explorer before using them in the Loops House entry. A wallet UI or a simulated receipt alone does not demonstrate a mainnet payout.

---

## Layout

```
contracts/ReceiptRegistry.sol      tag-enforcing receipt anchor (ownerless)
contract-test/                     Hardhat tests for the contract (10)
src/networks.ts                    Celo networks, tokens, ERC-8004 registries — every address sourced
src/tag.ts                         ERC-8021 encode/decode/verify (SDK + independent parser)
src/chain.ts                       ChainReader/Writer; SimChain (deterministic) and RpcChain (viem)
src/quote.ts                       seller quote, terms hash, expiry
src/verify.ts                      on-chain payment verification and its rejection codes
src/settlement.ts                  verify → swap → payout → receipt → anchor
src/receipt.ts                     canonical JSON + keccak256
src/fx/textile.ts                  Textile FX v2 RFQ client
src/fx/rates.ts                    rate providers (indicative table, live preview)
src/fx/swap.ts                     simulated corridor + live Textile swap
src/agentCard.ts                   A2A card + ERC-8004 registration document
src/server.ts                      HTTP API, agent card routes, static UI
public/index.html, pay.html        dashboard and payment link
docs/                              screenshots, receipt, tag proof, chain checks, FX preview
```

---

## License

MIT. Bundled UI fonts are subsets of Liberation Sans/Mono under the SIL OFL 1.1
(`public/fonts/LICENSE.txt`).
