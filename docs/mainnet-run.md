# Mainnet run — the 40 minutes that turn this repository into a Track 1 entry

Everything in this repository is tested on the simulated ledger. The Stablecoin Corridors track is
scored only on **Celo mainnet** evidence: one tagged Textile FX conversion, and a local stablecoin
payout to a wallet outside the team. This page is the exact order to produce that evidence, the
funds it needs, and the values to keep.

> The agent never spends money on its own. Every step below that costs gas is gated behind
> `--yes`, and the corridor refuses to start in `rpc` mode without a real `AGENT_ADDRESS` and
> `RECIPIENT_ADDRESS`.

## 0. What it costs and what it needs

| Item | Amount | Why |
| --- | --- | --- |
| USD₮ for the corridor | **≥ 1 USD₮** (plus the 25 bps fee) | Textile FX enforces `minSellAmount 1 000 000` = 1 USD₮ on a firm quote; 0.05 USD₮ only previews |
| USD₮ for the buyer wallet | the quote's gross amount (≥ 1 USD₮) | the buyer pays the invoice from a second wallet |
| CELO for the agent | ~0.8 CELO (keep 1) | approve (if the allowance is short), swap, payout, anchor, the registry deploy, the registration and its `set-uri` below. Measured on 2026-12-05: about 2.73 M gas for all but `set-uri` (≈0.25 M more) at ~200 gwei; on Celo Sepolia the deploy used 1,063,108 gas and the registration 892,380 |
| CELO for the buyer | ~0.02 CELO | one tagged ERC-20 transfer |
| External recipient | a real person or business outside the team, with their own Celo wallet that this project has never funded, who agrees to be named | required by the track |

Faucets announced for the hackathon (as of 2026-12-01, first-come):

- CELO — https://app.faucetdrops.io/faucet/celo-agentic-hackathons-celo-3585 · code `PM2M4C` · 0.25 CELO per claim
- USD₮ — https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654 · code `QXO4ND` · 0.10 USD₮ per claim (first-come, so recheck the page before relying on it)
- Celo Sepolia (rehearsal) — https://faucet.celo.org/celo-sepolia

At 0.10 USD₮ per claim the corridor size above the Textile floor takes about eleven claims on one
address, or a small purchase. Decide which before starting: this is the only part of the run that
may take a day or two to arrange, and it is the reason to start before the deadline weekend.

## 1. A public HTTPS endpoint first (ERC-8004 refuses localhost)

The registration names `PUBLIC_URL` as the agent's web and A2A endpoints and stays on chain until
the owner replaces it, so the origin has to be one that still answers next week.
`npm run erc8004:register -- --yes` (and `erc8004:set-uri -- --yes`) fetch `/health`, the agent card
and `/agent/registration.json` from `PUBLIC_URL` first, and send nothing unless:

- it is an HTTPS origin (no path) on a public name, not `localhost`;
- it is **not a temporary tunnel name** — `*.trycloudflare.com` quick tunnels, `loca.lt`,
  `localhost.run` and similar get a new name every time the tunnel restarts (a testnet rehearsal can
  pass `--allow-temporary-url`; mainnet cannot);
- `/health` reports this chain id and `AGENT_ADDRESS`, and the agent card and registration document
  advertise the same origin.

Routes, documented in [https.md](https.md):

- **Render** — the [Blueprint dashboard](https://dashboard.render.com/blueprint/new?repo=https://github.com/Xx1132/dallopay-celo-corridor-agent) deploys `render.yaml` as a free web service and supplies `RENDER_EXTERNAL_URL`.
- **Named Cloudflare Tunnel from the signing machine** — on a hostname in a zone you control:
  `HOST=127.0.0.1`, `PORT=8787`, `PUBLIC_URL=https://<tunnel-host>`, one Node process, durable
  `DATA_DIR`. A quick tunnel (`cloudflared tunnel --url …`) is not enough: its name is temporary.

Serve the documents before registering: start the server with `ALLOW_LIVE_MAINNET=0` (it answers
`/health` and the documents but takes no live quotes), run the dry run, read its `origin` lines,
then register.

## 2. Configure `.env`

```bash
cp .env.example .env
```

```
NETWORK=celo-mainnet
CHAIN_MODE=rpc
AGENT_PRIVATE_KEY=0x…            # fresh wallet, never committed
AGENT_ADDRESS=0x…                # must match the key
RECIPIENT_ADDRESS=0x…            # the external person's own wallet
FREELANCER_NAME=<their name>
FREELANCER_COUNTRY=<their country>
BUYER_ADDRESS=0x…                # optional: bind quotes to one buyer wallet
PUBLIC_URL=https://<the HTTPS origin from step 1>
ATTRIBUTION_TAG=celo_544ef6831a4a
FX_SOURCE=textile-preview
ALLOW_LIVE_MAINNET=1
FEE_BPS=25
MIN_CONFIRMATIONS=2
DATA_DIR=data/celo-mainnet-live   # keep it; the receipt page reads it
```

```bash
npm ci
npm run typecheck && npm test && npm run contract:compile
NETWORK=celo-mainnet npm run check          # RPC, USD₮, registries, corridor, faucets — read only
```

`npm run check` prints the agent wallet's USD₮ and CELO balance and rewrites
`docs/chain-check-celo-mainnet.json` with the result. It exits with status 1 when a required check
fails (the faucet lines are informational). Do not continue until the agent shows ≥ 1 USD₮
and CELO. The buyer's balance is not covered by the check (it only knows `AGENT_ADDRESS`), so look at
that wallet directly.

## 3. Deploy the receipt registry (one gas payment)

```bash
NETWORK=celo-mainnet npm run deploy:registry            # dry run: prints deployer, balance, tag
NETWORK=celo-mainnet npm run deploy:registry -- --yes   # deploys ReceiptRegistry(celo_544ef6831a4a)
```

Save the address as `REGISTRY_ADDRESS` in `.env`. The constructor takes the attribution code, so an
anchoring transaction without the tag reverts on chain.

## 4. Register the ERC-8004 identity (two gas payments)

With the server answering at `PUBLIC_URL` (step 1):

```bash
NETWORK=celo-mainnet npm run erc8004:register           # preflight: registry code, owner, agentURI, origin
NETWORK=celo-mainnet npm run erc8004:register -- --yes  # mints the identity NFT, prints agentId + tx
```

Save `AGENT_ID` in `.env` so `/agent/registration.json` publishes `registrations: [{agentId, agentRegistry}]`.
The document stored at mint time cannot contain its own id, so write the same document again with
the id filled in:

```bash
NETWORK=celo-mainnet npm run erc8004:set-uri            # compares the stored document, simulates setAgentURI
NETWORK=celo-mainnet npm run erc8004:set-uri -- --yes   # sends it and reads tokenURI back
```

Run `erc8004:set-uri` again whenever `PUBLIC_URL` changes. Look the agent up on https://8004scan.io
once it is minted.

## 5. The corridor itself — invoice → tagged swap → payout → receipt → anchor

Start the server on the signing machine (or as the Render service) with the `.env` above:

```bash
npm start
```

1. Open `PUBLIC_URL` (or `http://localhost:8787` behind the tunnel).
2. Create a quote for **at least 1 USD₮** with `localToken=IDRX`. The dashboard shows the terms hash,
   the deposit address (= `AGENT_ADDRESS`), the exact USD₮ amount, the payout wallet
   (= `RECIPIENT_ADDRESS`) and the expected IDRX.
3. Open the payment link in a Celo-compatible browser wallet **that holds the buyer's key** — the
   agent's key never goes into a browser. Check network 42220, the exact amount and the deposit
   address before approving.
4. The server verifies the payment, requests a firm Textile quote bound to the agent wallet,
   approves the reactor if the allowance is short, sends the swap, waits for settlement, transfers
   the IDRX to `RECIPIENT_ADDRESS`, builds the receipt and anchors it.
5. The settlement page lists every hash. Reopen the link or paste the payment hash under "Already
   sent the payment?" to recover the same settlement after a restart.

If a step fails, the settlement names the failing step and keeps the hashes it already has. Nothing
retries a payout on its own.

## 6. The values to keep (this is the submission)

| Value | Where it comes from | Goes into |
| --- | --- | --- |
| Quote id + terms hash | dashboard / `/api/settlements/<id>` | submission description |
| Payment tx (tagged USD₮ transfer) | settlement step `payment` | submission + README table |
| Approve tx, if one was needed | settlement step or Celoscan, from the agent wallet | README table (record it separately) |
| Swap tx (tagged Textile FX conversion) | settlement step `swap` | Track 1 evidence |
| Payout tx (IDRX to the external wallet) | settlement step `payout` | Track 1 evidence |
| Anchor tx + registry address | settlement step `anchor` | README |
| Receipt hash + `receipt.json` | settlement page, "Re-hash & verify" | submission |
| ERC-8004 `agentId` + mint tx | step 4 | submission + Loops "ERC-8004 agent ID" |
| Recipient name, country, the job paid | the person themselves | submission "Named user" |

Explorer links: `https://celoscan.io/tx/<hash>` (mainnet). Confirm each one shows the tag by decoding
the calldata (the dashboard's tag badge does this; `npm run tag:proof` shows the format).

## 7. Where each value is written

- `README.md` → "Verified / Not verified" table: flip the mainnet rows from *Not verified* to
  *Verified* with the hashes, and correct the ERC-8004 / registry rows.
- `docs/track-1-submission.md` → replace the "Before submitting" list with the four pieces of evidence
  and update the description so it claims only what ran.
- Loops House entry (https://www.loops.house/agents-open-for-business → Submit):
  - Agent wallet: `AGENT_ADDRESS`
  - Payout wallet on Celo: the wallet that should receive prizes
  - ERC-8004 agent ID: the id from step 4
  - Stablecoin Corridors track box: wallet, corridor, and the swap + payout hashes
  - Named user: the external recipient, and the work the payout completed
  - Screenshots: the settlement timeline and the receipt (the two in `docs/screenshots` are the
    simulated ledger — replace them with mainnet ones once step 5 ran)
  - Live app URL: the HTTPS origin from step 1
  - Video: a 2½ minute screen recording following the script in the submission package

## 8. Honest failure modes

- **Firm quote refused (`no_quote`, `insufficient liquidity`)** — the size is below the corridor
  floor or the maker has no inventory for that pair; the preview endpoint shows the floor. Retry at
  1 USD₮, at most twice (four quote slots).
- **429 from Textile** — the RFQ API rate-limits; honour `Retry-After`.
- **Quote expires before the swap lands** — `quote.expiresAt` is checked before sending; request a
  new quote rather than sending stale calldata.
- **`INSUFFICIENT_FLOAT`** — the agent holds less local token than the payout after the swap; the
  settlement stops before paying and names the shortfall.
- **Anchor fails** — the settlement stays `settled` with `anchor.anchored=false`; the payout already
  happened and is reported as it is.
- **Payment accepted but the swap fails** (`SWAP_FAILED`) — the deposit is on chain and the quote is
  consumed; reconcile by hand from the settlement record before trying again. The firm quote only
  has to cover the quoted payout: the fee absorbs a firm quote below the preview taken when the
  quote was created, so this happens only when the price moved by more than the fee.
