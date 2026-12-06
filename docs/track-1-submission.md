# DalloPay Corridor Agent

## One-line pitch

A freelancer can invoice in Celo USD₮, specify a payout in Indonesian rupiah stablecoins (IDRX), and check the entire payment against one receipt.

## Project description

A client wants to pay in dollars, while the Indonesian freelancer doing the work wants rupiah. DalloPay gives them one payment link with the amount due, the recipient wallet, the exchange-rate source, the fee and the expected IDRX payout. The client can review those terms before paying.

The agent checks the incoming transfer against the invoice, including its exact amount, asset, destination and attribution tag. The settlement workflow connects the payment, FX conversion, payout and receipt anchor. A reviewer can recompute the receipt hash and match each transaction to the same invoice.

On 2026-12-06 the full corridor ran once on Celo mainnet: a 1 USD₮ invoice was paid from a MetaMask wallet, converted on Textile FX to 18,481.29 IDRX, 18,435.09 IDRX were paid out, and the receipt was anchored in the agent's ReceiptRegistry. Every one of those transactions carries `celo_544ef6831a4a`. The payout went to the builder's own wallet (a team self-test); a payout to an independent, named freelancer has not been made yet. The agent is registered on mainnet as ERC-8004 agent **10281**.

The interactive demo on the dashboard still uses a simulated ledger, so judges can run the flow without funds or wallet permissions.

## Where judges can look

- [Public source](https://github.com/Xx1132/dallopay-celo-corridor-agent)
- [Mainnet receipt (re-hashes to `0xc14f494a…fac7`)](mainnet-receipt.json)
- [Recorded Textile FX preview](textile-preview.json)
- [Illustrative settlement receipt from the simulated ledger](demo-receipt.json)
- [ERC-8021 attribution encoding and decoding](tag-proof.json)
- From the hosted dashboard, create a 0.05 USD₮ quote, open the payment link, run the simulated payment and select **Re-hash & verify**.

## Mainnet evidence (Celo 42220, 2026-12-06)

Every hash below was read back from forno.celo.org: status `success`, and `celo_544ef6831a4a`
decoded from the calldata (the repository's decoder and the Celo SDK agree).

| What | Value | Block · UTC |
| --- | --- | --- |
| Agent wallet | `0x4D6CDa87aA40456122381FD85Ba69c62f7BDAF58` | |
| ReceiptRegistry deploy | [`0xf1b11312Fb587c1D15f6ed946eF785d80057Af33`](https://celoscan.io/address/0xf1b11312Fb587c1D15f6ed946eF785d80057Af33), tx [`0x1e89fb62…9a6a`](https://celoscan.io/tx/0x1e89fb626f3863f5f03ecb378c148baee809616428171a62c0fec3ee67389a6a) | 84652472 · 10:33:50 |
| ERC-8004 identity | `agentId 10281` in `0x8004A169…a432`, register tx [`0xda03028e…b17e`](https://celoscan.io/tx/0xda03028efdf974fb89e22d97d1e2c88c63f762340e17efc9698a0388f6d0b17e); `ownerOf(10281)` = agent wallet | 84652496 · 10:34:14 |
| ERC-8004 document | `setAgentURI(10281)` tx [`0x5a552902…669c`](https://celoscan.io/tx/0x5a5529026dc4f9b505c68db01cc523c678090d123dda678df49f352451c1669c): services on `https://dallopay-celo-agent.nanna5934.workers.dev`, `registrations: [{agentId: 10281}]` | 84652522 · 10:34:40 |
| Invoice | quote `q_75650b9e0c17`, terms hash `0x600d8085…e602`, 1 USD₮ → 18,435.09 IDRX, fee 46.20 IDRX | |
| Deposit (tagged USD₮ transfer) | [`0x461b1e63…a57f`](https://celoscan.io/tx/0x461b1e639e9b127be9d0be6c5a792c4e5a54491907b27ef9ba79cd8d7502a57f) from buyer `0xF5dB5d6b…7B3B` (MetaMask) | 84653463 · 10:50:21 |
| Token approval for the swap | [`0xf685fbbb…d1d2`](https://celoscan.io/tx/0xf685fbbb692e1980f8c391190569021393d48e0349c12ded8dc614e3177ad1d2) | 84653474 · 10:50:32 |
| Textile FX conversion | [`0x1cfcd8a6…47ee`](https://celoscan.io/tx/0x1cfcd8a66fdf36875d294979a62bd2b3133a5645947e05bb6c1b61ede40847ee), RFQ `rfq_nwSso1V708msDVFu`: 1 USD₮ → 18,481.29 IDRX | 84653476 · 10:50:34 |
| IDRX payout | [`0x75118f75…8606`](https://celoscan.io/tx/0x75118f7596be3135b3076a422b43a73679c0b5fd0c68b03c8d8ffa698d418606): 18,435.09 IDRX to `0x3a3C03bb…eDF1` (0 IDRX before, 18,435.09 after) | 84654136 · 11:01:34 |
| Receipt anchor | [`0x1c22641d…50d6`](https://celoscan.io/tx/0x1c22641d3e38fb3dd4ed6852fa41ace954f12c7e06e23c29f8d48752600d50d6), receipt hash `0xc14f494aebabd865a60bb9bd75b5dde1bb2759194c98f36e05ea8a21d365fac7` | 84654138 · 11:01:36 |

The payout recipient `0x3a3C03bb…eDF1` is the builder's own wallet: this run is a team self-test,
not a payment to an independent freelancer. The settlement first stopped before the payout because
a balance read right after the swap answered from a lagging node; no payout had been signed. After
the fix in `6d811ab` the same payment hash finished it once, from the payout step (11 minutes
between the swap and the payout).

## Earlier testnet evidence (Celo Sepolia, 2026-12-05)

| What | Network | Value | Checked on chain |
| --- | --- | --- | --- |
| ReceiptRegistry | Celo Sepolia (11142220) | [`0xf1b11312Fb587c1D15f6ed946eF785d80057Af33`](https://sepolia.celoscan.io/address/0xf1b11312Fb587c1D15f6ed946eF785d80057Af33), deploy tx [`0xc99459248b…65aa`](https://sepolia.celoscan.io/tx/0xc99459248b69080f19e1a7a31cc5a50a31a4f8daa87cab8c7cb5752ed13f65aa) | status success, `attributionCode() = celo_544ef6831a4a`, tag in calldata |
| ERC-8004 identity | Celo Sepolia (11142220) | `agentId 1233`, register tx [`0x408fad7c11…83e8`](https://sepolia.celoscan.io/tx/0x408fad7c11360c1b660534d6dd799eb5f36a76713dbd7fdb909e5445ffe983e8) | status success, `ownerOf(1233)` = agent wallet, tag in calldata |
| ERC-8004 document re-pointed | Celo Sepolia (11142220) | `setAgentURI` tx [`0x0207f21329…3fd39`](https://sepolia.celoscan.io/tx/0x0207f213290d96e954f15ff1047e95136cfca3f9bf541c37b88a18f407a3fd39) | status success, tag in calldata; `tokenURI(1233)` names `https://dallopay-celo-agent.nanna5934.workers.dev` and `registrations: [{agentId: 1233}]` |
The payment → Textile FX → IDRX payout flow cannot run on Celo Sepolia: Textile FX has no corridor
there and IDRX has no testnet deployment.

## Still open before submitting to the Stablecoin Corridors track

1. An independent, named recipient: the mainnet payout so far went to the builder's own wallet. With a real freelancer's permission, run one more invoice to their wallet and describe the job it paid for.
2. Screenshots of the mainnet settlement timeline and receipt (the two in `docs/screenshots` are from the simulated ledger).
3. The Loops House form: agent wallet, payout wallet, ERC-8004 agent ID 10281, the swap and payout links above, the live app URL `https://dallopay-celo-agent.nanna5934.workers.dev` (it answers only while the operator's PC runs the agent), and the video.

[Official Stablecoin Corridors requirements and deadline](https://www.loops.house/agents-open-for-business)
