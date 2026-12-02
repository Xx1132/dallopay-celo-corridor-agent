# DalloPay Corridor Agent

## Short description

A freelancer invoices in USD₮ and receives IDRX in their own wallet. One verifiable receipt ties the incoming Celo payment, currency conversion and payout to the same invoice.

## Project description

A client and freelancer can agree on a dollar price while the freelancer needs local currency. DalloPay gives the client a payment link showing the exact USD₮ amount and gives the freelancer a quote showing the IDRX payout, recipient and fee before payment.

The agent checks the incoming transfer against the invoice, including its amount, destination and attribution code. The live adapter requests a firm USD₮/IDRX quote from Textile FX, checks the resulting transfers and pays the freelancer. The agent hashes the completed receipt and can anchor that hash in the Celo ReceiptRegistry. A reviewer can independently recompute the hash. Each settlement leg carries the project's ERC-8021 attribution tag.

## What a reviewer can verify today

The simulation exercises the full invoice-to-receipt flow. The repository includes payment matching and replay tests, contract tests, a recorded read-only Celo mainnet check and a Textile FX preview. The public example uses a simulated ledger. Mainnet ERC-8004 registration, contract deployment and a confirmed payout to an independent recipient still require signed transactions.

- [Source code and live-run instructions](https://github.com/Xx1132/dallopay-celo-corridor-agent)
- [Simulated settlement and receipt](https://github.com/Xx1132/dallopay-celo-corridor-agent/blob/main/docs/demo-receipt.json)
- [Recorded Textile FX preview](https://github.com/Xx1132/dallopay-celo-corridor-agent/blob/main/docs/textile-preview.json)

## Final entry evidence

After the live run, replace the status paragraph above with the observed USD₮ paid, IDRX received, UTC timestamp and explorer links. Include the public agent URL, ERC-8004 agent ID, agent wallet, registration transaction, receipt registry address and the deposit, swap, payout and anchor transaction links. Include an approval transaction if the swap required one. Name the independent recipient only with their permission. Use the actual net payout from the receipt.
