# DalloPay Corridor Agent

## One-line pitch

A freelancer can invoice in Celo USD₮, specify a payout in Indonesian rupiah stablecoins (IDRX), and check the entire payment against one receipt.

## Project description

A client wants to pay in dollars, while the Indonesian freelancer doing the work wants rupiah. DalloPay gives them one payment link with the amount due, the recipient wallet, the exchange-rate source, the fee and the expected IDRX payout. The client can review those terms before paying.

The agent checks the incoming transfer against the invoice, including its exact amount, asset, destination and attribution tag. The settlement workflow connects the payment, FX conversion, payout and receipt anchor. A reviewer can recompute the receipt hash and match each transaction to the same invoice.

The interactive demo uses a simulated ledger. It shows the complete invoice and receipt flow without funds or wallet permissions. A separate read-only Textile FX preview recorded the mainnet USD₮/IDRX corridor. A tagged mainnet conversion, an independent recipient payout and an on-chain ERC-8004 identity still need evidence.

## Where judges can look

- [Public source](https://github.com/Xx1132/dallopay-celo-corridor-agent)
- [Recorded Textile FX preview](textile-preview.json)
- [Illustrative settlement receipt from the simulated ledger](demo-receipt.json)
- [ERC-8021 attribution encoding and decoding](tag-proof.json)
- From the hosted dashboard, create a 0.05 USD₮ quote, open the payment link, run the simulated payment and select **Re-hash & verify**.

## Evidence recorded so far (2026-12-05)

Only Celo Sepolia testnet transactions have been sent. They do not count as Track 1 evidence, which
needs Celo mainnet.

| What | Network | Value | Checked on chain |
| --- | --- | --- | --- |
| Agent wallet | both | `0x4D6CDa87aA40456122381FD85Ba69c62f7BDAF58` | key and address match |
| ReceiptRegistry | Celo Sepolia (11142220) | [`0xf1b11312Fb587c1D15f6ed946eF785d80057Af33`](https://sepolia.celoscan.io/address/0xf1b11312Fb587c1D15f6ed946eF785d80057Af33), deploy tx [`0xc99459248b…65aa`](https://sepolia.celoscan.io/tx/0xc99459248b69080f19e1a7a31cc5a50a31a4f8daa87cab8c7cb5752ed13f65aa) | status success, `attributionCode() = celo_544ef6831a4a`, tag in calldata |
| ERC-8004 identity | Celo Sepolia (11142220) | `agentId 1233`, register tx [`0x408fad7c11…83e8`](https://sepolia.celoscan.io/tx/0x408fad7c11360c1b660534d6dd799eb5f36a76713dbd7fdb909e5445ffe983e8) | status success, `ownerOf(1233)` = agent wallet, tag in calldata |
| ERC-8004 document re-pointed | Celo Sepolia (11142220) | `setAgentURI` tx [`0x0207f21329…3fd39`](https://sepolia.celoscan.io/tx/0x0207f213290d96e954f15ff1047e95136cfca3f9bf541c37b88a18f407a3fd39) | status success, tag in calldata; `tokenURI(1233)` names `https://dallopay-celo-agent.nanna5934.workers.dev` and `registrations: [{agentId: 1233}]` |
| Mainnet corridor (payment, swap, payout, anchor) | Celo mainnet (42220) | not run | at block 84573933 the agent and buyer wallets held 0 CELO and 0 USD₮ |

The payment → Textile FX → IDRX payout flow cannot run on Celo Sepolia: Textile FX has no corridor
there and IDRX has no testnet deployment. It has run only on the simulated ledger.

## Before submitting to the Stablecoin Corridors track

1. Add the verified public HTTPS demo link after checking the dashboard and agent card from a separate browser.
2. Record the ERC-8004 agent ID and Celo mainnet registration transaction.
3. Add a Celo explorer link for the tagged Textile FX conversion and a link for the IDRX payout to an independent recipient. Check the token, credited wallet, amount and attribution code. The sample name in the demo is fictional.
4. With the recipient’s permission, identify the person or business and describe the actual job the payout completed. Include the invoice reference and verified receipt. Update the project description to reflect only completed steps. Include the actual USD₮ paid, net IDRX credited, UTC time, agent wallet, registry address, and links for the deposit and anchor. Record the token approval separately if the swap required one.

[Official Stablecoin Corridors requirements and deadline](https://www.loops.house/agents-open-for-business)
