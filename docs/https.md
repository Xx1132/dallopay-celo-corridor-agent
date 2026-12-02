# HTTPS deployment

## Public simulation

[Deploy the demo on Render](https://dashboard.render.com/blueprint/new?repo=https://github.com/Xx1132/dallopay-celo-corridor-agent)

Choose the branch containing `render.yaml`, select the free service and apply the blueprint. Render assigns an HTTPS origin. The start command uses that origin in payment links and the agent card. The service runs the simulated Celo Sepolia ledger with sample identities. Leave signing keys and wallet configuration out of this service. Simulated invoices reset whenever the instance restarts.

Open the assigned URL, create an invoice, open its payment link, choose the demo buyer, then verify the receipt. Open `/health` to see `"mode":"sim"` and chain ID `11142220`. At `/.well-known/agent-card.json`, the A2A URL should use the assigned HTTPS origin. Use this link as the simulation demo in a submission.

## Mainnet agent on the operator's Windows PC

Keep the signer and the persistent live data directory on the operator's machine. Use a stable hostname under a domain you control for the live agent's metadata. Keep the Render simulation on its separate URL.

1. In the Cloudflare dashboard, create a named Cloudflare Tunnel. Install its connector on the PC using the dashboard's Windows instructions. Create an Access self-hosted application on the intended hostname and allow the operator's account. Keep a narrower public exception for the read-only agent card, registration document and health paths if judges need anonymous access. Configure access before routing traffic.
2. Publish the tunnel hostname to `http://127.0.0.1:8787`. In the operator's local `.env`, set `HOST=127.0.0.1`, `PORT=8787` and `PUBLIC_URL=https://<your-tunnel-hostname>`. Keep the host awake and run a single Node process against its own durable `DATA_DIR`. Keep the tunnel token and wallet keys on the operator's machine.
3. Start in simulation to test the hostname and access policy. From a signed-out browser verify the discovery document is readable and state-changing routes require operator authentication. Stop the test process before using the real signer. Follow [Run a real conversion](../README.md#run-a-real-conversion) for registration, deployment and payment. Start the live process with a separate persistent data directory.
4. Verify `/health` on the operator's host reports `rpc` and chain ID `42220` after the funded configuration is complete. In the checkout use a separate buyer wallet funded with at least 1 USD₮ plus gas. Save the independent recipient's payout link and receipt before submitting. This public-origin configuration alone does not register or fund a mainnet agent.

[Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/) · [Render free service lifecycle](https://render.com/docs/free)
