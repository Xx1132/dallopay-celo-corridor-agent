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

## Before submitting to the Stablecoin Corridors track

1. Add the verified public HTTPS demo link after checking the dashboard and agent card from a separate browser.
2. Record the ERC-8004 agent ID and Celo mainnet registration transaction.
3. Add a Celo explorer link for the tagged Textile FX conversion and a link for the IDRX payout to an independent recipient. Check the token, credited wallet, amount and attribution code. The sample name in the demo is fictional.
4. With the recipient’s permission, identify the person or business and describe the actual job the payout completed. Include the invoice reference and verified receipt. Update the project description to reflect only completed steps. Include the actual USD₮ paid, net IDRX credited, UTC time, agent wallet, registry address, and links for the deposit and anchor. Record the token approval separately if the swap required one.

[Official Stablecoin Corridors requirements and deadline](https://www.loops.house/agents-open-for-business)
