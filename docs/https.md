# HTTPS deployment

## Public simulation

[Deploy the demo on Render](https://dashboard.render.com/blueprint/new?repo=https://github.com/Xx1132/dallopay-celo-corridor-agent)

Choose the branch containing `render.yaml`, select the free service and apply the blueprint. Render assigns an HTTPS origin. The start command uses that origin in payment links and the agent card. The service runs the simulated Celo Sepolia ledger with sample identities. Leave signing keys and wallet configuration out of this service. Simulated invoices reset whenever the instance restarts.

Open the assigned URL, create an invoice, open its payment link, choose the demo buyer, then verify the receipt. Open `/health` to see `"mode":"sim"` and chain ID `11142220`. At `/.well-known/agent-card.json`, the A2A URL should use the assigned HTTPS origin. Use this link as the simulation demo in a submission.

## Mainnet agent on the operator's Windows PC

Keep the signer and the persistent live data directory on the operator's machine. Use a stable hostname under a domain you control for the live agent's metadata. Keep the Render simulation on its separate URL.

Two things learned on 2026-12-05 that decide the hostname:

- A quick tunnel (`cloudflared tunnel --url http://127.0.0.1:8787`) gets a new `*.trycloudflare.com` name every time it starts, and is rate-limited. The registration would outlive it, so `erc8004:register` and `erc8004:set-uri` refuse such a name on mainnet (`--allow-temporary-url` accepts it on a testnet only).
- If the zone already routes `*.<zone>` to a Worker as a wildcard custom domain (for example for preview URLs), a tunnel CNAME under that zone is answered by the Worker, not the tunnel: the request returns the Worker's 404 with `x-preview-user-error: true`. Check with `curl -sI https://<tunnel-host>/health` before configuring `PUBLIC_URL`, and use a hostname the wildcard does not cover.

1. In the Cloudflare dashboard, create a named Cloudflare Tunnel. Install its connector on the PC using the dashboard's Windows instructions. Create an Access self-hosted application on the intended hostname and allow the operator's account. Keep a narrower public exception for the read-only agent card, registration document and health paths if judges need anonymous access. Configure access before routing traffic.
2. Publish the tunnel hostname to `http://127.0.0.1:8787`. In the operator's local `.env`, set `HOST=127.0.0.1`, `PORT=8787` and `PUBLIC_URL=https://<your-tunnel-hostname>`. Keep the host awake and run a single Node process against its own durable `DATA_DIR`. Keep the tunnel token and wallet keys on the operator's machine.
3. Start in simulation to test the hostname and access policy. From a signed-out browser verify the discovery document is readable and state-changing routes require operator authentication. Stop the test process before using the real signer. Follow [Run a real conversion](../README.md#run-a-real-conversion) for registration, deployment and payment. Start the live process with a separate persistent data directory.
4. Verify `/health` on the operator's host reports `rpc` and chain ID `42220` after the funded configuration is complete. In the checkout use a separate buyer wallet funded with at least 1 USD₮ plus gas. Save the independent recipient's payout link and receipt before submitting. This public-origin configuration alone does not register or fund a mainnet agent.

### A stable origin without a hostname of your own: a Worker in front of the tunnel

This is what the agent uses since 2026-12-05: `https://dallopay-celo-agent.nanna5934.workers.dev`.
A Worker on the account's `workers.dev` subdomain forwards every request through
[Workers VPC](https://developers.cloudflare.com/workers-vpc/) (open beta, free on all Workers plans
while in beta) to a named tunnel whose connector runs on the PC. The `workers.dev` name never
changes, no zone DNS is involved, and the Worker holds no keys or state
(`deploy/cloudflare-worker/`).

```bash
cloudflared tunnel create dallopay-celo-agent              # once; writes ~/.cloudflared/<tunnel-id>.json
cloudflared tunnel --protocol quic run <tunnel-id>         # on the PC; Workers VPC needs QUIC (UDP 7844 out) and cloudflared ≥ 2025.7.0
npx wrangler vpc service create dallopay-celo-agent --type http --tunnel-id <tunnel-id> --ipv4 127.0.0.1 --http-port 8787
# put the printed service id into deploy/cloudflare-worker/wrangler.jsonc, then
npx wrangler deploy --config deploy/cloudflare-worker/wrangler.jsonc
```

The tunnel needs no ingress rules or public hostname for this: the VPC service names the target
(`127.0.0.1:8787` as seen from the connector). Set `PUBLIC_URL` to the Worker's URL and start the
agent. When the PC, the connector or the agent is down, the Worker answers
`503 {"error":{"code":"AGENT_OFFLINE"}}`; the registration keeps pointing at the same origin and
works again as soon as both are back. One origin serves whichever network the agent process runs
on, so a testnet registration that names it shows the mainnet agent once that one is running.

Checked on 2026-12-05 through the Worker: `/health`, the agent card, the registration document,
`/logo.svg` and `/` answered 200 from the agent on the PC; `POST /a2a` (`verify_receipt`) returned
the agent's JSON-RPC result; `POST /api/quotes` returned the agent's `LIVE_DISABLED`.

[Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/) · [Render free service lifecycle](https://render.com/docs/free)
