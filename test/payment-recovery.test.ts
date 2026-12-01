import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { testContext } from "./helpers.js";
import { createQuoteFor, payQuoteAsDemoBuyer } from "../src/service.js";
import { settleQuotePayment } from "../src/settlement.js";
import { Store } from "../src/store.js";
import { CELO_MAINNET } from "../src/networks.js";
import { validateFirmQuote } from "../src/fx/swap.js";
import type { TextileFirmQuote } from "../src/fx/textile.js";
import { netTransfers } from "../src/transferEvidence.js";

test("simultaneous reconciliation consumes one payment and reopens with its settlement", async () => {
  const ctx = await testContext();
  const quote = await createQuoteFor(ctx, { amountUsd: "1" });
  const payment = await payQuoteAsDemoBuyer(ctx, quote);
  const input = { quoteId: quote.id, txHash: payment.txHash };
  const results = await Promise.allSettled([settleQuotePayment(ctx, input), settleQuotePayment(ctx, input)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const reopened = new Store(ctx.cfg.dataDir);
  assert.equal(reopened.activeSettlement(quote.id)?.status, "settled");
  assert.ok(reopened.isPaymentTxUsed(payment.txHash));
  assert.equal(await ctx.chain.balanceOf(quote.payout.token.address, quote.payout.to), BigInt(quote.payout.amount_raw));
});

test("unreadable settlement state stops startup before a new payment can be taken", async () => {
  const ctx = await testContext();
  writeFileSync(join(ctx.cfg.dataDir, "state.json"), "{}");
  assert.throws(() => new Store(ctx.cfg.dataDir), /Invalid settlement state/);
});

test("net transfer evidence counts only matching tokens and wallets", async () => {
  const ctx = await testContext();
  const quote = await createQuoteFor(ctx, { amountUsd: "1" });
  const payment = await payQuoteAsDemoBuyer(ctx, quote);
  const { logs } = (await ctx.chain.getTransactionReceipt(payment.txHash))!;
  assert.equal(netTransfers(logs, quote.payment.token.address, quote.payment.deposit_address), BigInt(quote.payment.amount_raw));
  assert.equal(netTransfers(logs, quote.payment.token.address, ctx.cfg.buyerAddress), -BigInt(quote.payment.amount_raw));
  assert.equal(netTransfers(logs, quote.payout.token.address, quote.payout.to), 0n);
});

test("firm FX quote is bounded by the requested spend and pinned to its chain and reactor", () => {
  const taker = "0x1111111111111111111111111111111111111111";
  const reactor = CELO_MAINNET.textile.reactor!;
  const now = Date.now();
  const offer: TextileFirmQuote = {
    status: "quoted", rfqId: "example", claimToken: "example", raw: {},
    quote: { sellAmount: 1_000_000n, buyAmount: 12_345n, feeAmount: 0n, takerPays: 1_000_000n, rateRay: 1n, expiresAt: new Date(now + 15_000).toISOString(), orderDeadline: null, reactor, taker },
    transactions: { approval: null, swap: { chainId: 42220, to: reactor, data: "0x12345678", value: "0" } }
  };
  const check = () => validateFirmQuote(offer, 42220, taker, 1_000_000n, 12_300n, now);
  check();
  offer.quote.takerPays++;
  assert.throws(check, /amount/);
  offer.quote.takerPays--;
  offer.transactions.swap.to = taker;
  assert.throws(check, /reactor/);
});
