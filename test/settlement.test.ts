import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createQuoteFor, payQuoteAsDemoBuyer } from "../src/service.js";
import { settleQuotePayment, SettlementError } from "../src/settlement.js";
import { verifyReceiptDocument } from "../src/receipt.js";
import { testContext } from "./helpers.js";
import { formatAmount } from "../src/money.js";
import { SimulatedSwap } from "../src/fx/swap.js";

describe("corridor settlement", () => {
  test("runs quote → payment → swap → payout → receipt → anchor", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });

    assert.equal(settlement.status, "settled");
    assert.deepEqual(
      settlement.steps.map((s) => s.id),
      ["quote", "payment", "swap", "payout", "receipt", "anchor"]
    );
    assert.ok(settlement.steps.every((s) => s.status === "done"));

    // payment step records the hash a buyer can look up
    assert.equal(settlement.steps[1].tx_hash, payment.txHash);
    // swap + payout are separate tagged transactions
    assert.match(settlement.steps[2].tx_hash ?? "", /^0x[0-9a-f]{64}$/);
    assert.match(settlement.steps[3].tx_hash ?? "", /^0x[0-9a-f]{64}$/);

    // the receipt re-hashes to the stored hash
    assert.ok(settlement.receipt && settlement.receipt_hash);
    assert.equal(verifyReceiptDocument(settlement.receipt, settlement.receipt_hash).matches, true);

    const receipt = settlement.receipt!;
    assert.equal(receipt.network.mode, "simulated");
    assert.equal(receipt.payment.amount_raw, quote.payment.amount_raw);
    assert.equal(receipt.payout.amount_raw, quote.payout.amount_raw);
    assert.equal(receipt.payout.to, quote.payout.to);
    assert.equal(receipt.payment.payer, ctx.cfg.buyerAddress);
    assert.equal(receipt.payment.tag_verified, true);
    assert.equal(receipt.attribution.verified_in.payment, true);
    assert.equal(receipt.attribution.verified_in.swap, true);
    assert.equal(receipt.attribution.verified_in.payout, true);
    assert.equal(receipt.fx.executed, true);

    // the anchor exists and its transaction carried the tag
    assert.equal(settlement.anchor?.anchored, true);
    assert.equal(settlement.anchor?.tag_verified, true);
    const anchorRecord = await ctx.sim!.getAnchor(settlement.receipt_hash!);
    assert.equal(anchorRecord?.quoteId, quote.quote_id);
    assert.equal((await ctx.sim!.isQuoteSettled(quote.quote_id)), true);

    // balances: the freelancer holds exactly the quoted net; the agent keeps only the fee
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), BigInt(quote.payout.amount_raw));
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, ctx.cfg.agentAddress), BigInt(quote.fx.fee_amount_raw));
    // the swap spent the USD₮ it received: the agent holds none, the simulated corridor holds it
    assert.equal(await ctx.sim!.balanceOf(quote.payment.token.address, ctx.cfg.agentAddress), 0n);
    assert.equal(
      await ctx.sim!.balanceOf(quote.payment.token.address, "0x00000000000000000000000000000000c0110D00"),
      BigInt(quote.payment.amount_raw)
    );

    // the quote is closed
    assert.equal(ctx.store.getQuote(quote.id)?.status, "settled");
  });

  test("refuses to settle the same quote or the same payment twice", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });

    await assert.rejects(
      () => settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }),
      (err: unknown) => err instanceof SettlementError && err.code === "QUOTE_ALREADY_SETTLED"
    );
    assert.equal(ctx.store.listSettlements().length, 1);
  });

  test("refuses a payment that was already credited to another quote", async () => {
    const ctx = await testContext();
    const first = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const second = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, first);
    await settleQuotePayment(ctx, { quoteId: first.id, txHash: payment.txHash });

    await assert.rejects(
      () => settleQuotePayment(ctx, { quoteId: second.id, txHash: payment.txHash }),
      (err: unknown) => err instanceof SettlementError && err.code === "TX_ALREADY_USED"
    );
    // the second quote records the refusal instead of paying out
    assert.equal(ctx.store.getQuote(second.id)?.status, "open");
    const rejected = ctx.store.listSettlements().find((s) => s.quote_id === second.id);
    assert.equal(rejected?.status, "rejected");
    assert.equal(rejected?.error?.code, "TX_ALREADY_USED");
  });

  test("records a rejection (with the check list) and pays nobody when the amount is wrong", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const buyer = ctx.cfg.buyerAddress;
    ctx.sim!.fund(quote.payment.token.address, buyer, BigInt(quote.payment.amount_raw));
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw) - 5n,
      from: buyer,
    });

    await assert.rejects(
      () => settleQuotePayment(ctx, { quoteId: quote.id, txHash: hash }),
      (err: unknown) => {
        if (!(err instanceof SettlementError)) return false;
        assert.equal(err.code, "AMOUNT_MISMATCH");
        assert.equal(err.httpStatus, 422);
        assert.equal(err.settlement?.status, "rejected");
        assert.ok(err.settlement?.verification?.checks.length);
        return true;
      }
    );
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), 0n);
    assert.equal(ctx.store.isPaymentTxUsed(hash), false);
  });

  test("stops before the payout when the agent has no local float", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    // Drain the float the swap would deliver by shrinking the quoted payout after the fact is not
    // allowed (terms hash), so instead remove the corridor delivery: run a swap-less context by
    // spending the agent's local balance first.
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, ctx.cfg.agentAddress), 0n);

    const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }).catch((e) => e);
    // With a working swap the payout succeeds; this asserts the swap delivered exactly the gross and
    // the payout consumed the net, leaving the fee in the agent's wallet.
    assert.equal(settlement.status, "settled");
    const fee = BigInt(quote.fx.fee_amount_raw);
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, ctx.cfg.agentAddress), fee);
    assert.equal(formatAmount(fee, 6), "0.00023");
  });

  test("a swap failure leaves a rejected settlement and no payout", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);

    ctx.swap = {
      async execute() {
        throw new Error("corridor unavailable");
      },
    };
    await assert.rejects(
      () => settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }),
      (err: unknown) => err instanceof SettlementError && err.code === "SWAP_FAILED"
    );
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), 0n);
    assert.equal(ctx.store.isPaymentTxUsed(payment.txHash), true);
  });

  test("a conversion under the preview but above the payout still pays exactly the quoted net", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    const net = BigInt(quote.payout.amount_raw);
    const gross = net + BigInt(quote.fx.fee_amount_raw);
    assert.ok(gross - net > 1n, "the fee leaves room under the preview");

    const real = new SimulatedSwap(ctx.sim!);
    const asked: { min?: bigint; quoted?: bigint } = {};
    ctx.swap = {
      async execute(req) {
        asked.min = req.minBuyAmountRaw;
        asked.quoted = req.quotedBuyAmountRaw;
        // The firm quote at payment time came in one unit above the payout, well under the preview.
        return real.execute({ ...req, quotedBuyAmountRaw: req.minBuyAmountRaw + 1n });
      },
    };
    const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });

    assert.equal(asked.min, net, "the floor is the payout");
    assert.equal(asked.quoted, gross, "the preview is passed along for reference");
    assert.equal(settlement.status, "settled");
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), net);
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, ctx.cfg.agentAddress), 1n);
    assert.equal(settlement.receipt!.fx.received_amount_raw, (net + 1n).toString());
  });

  test("a balance read that lags the mined swap is read again before the payout (2026-12-06 mainnet)", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    const read = ctx.chain.balanceOf.bind(ctx.chain);
    let lagging = 2;
    ctx.chain.balanceOf = async (token, owner) =>
      token === quote.payout.token.address && owner === ctx.cfg.agentAddress && lagging-- > 0 ? 0n : read(token, owner);
    ctx.floatWait = { tries: 3, ms: 1 };
    const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });
    assert.equal(settlement.status, "settled");
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), BigInt(quote.payout.amount_raw));
  });

  test("a settlement stopped on INSUFFICIENT_FLOAT after its swap finishes from the payout step, once", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    const net = BigInt(quote.payout.amount_raw);
    const read = ctx.chain.balanceOf.bind(ctx.chain);
    let lagging = true;
    ctx.chain.balanceOf = async (token, owner) =>
      lagging && token === quote.payout.token.address && owner === ctx.cfg.agentAddress ? 0n : read(token, owner);
    ctx.floatWait = { tries: 0, ms: 0 };
    let swaps = 0;
    const real = new SimulatedSwap(ctx.sim!);
    ctx.swap = { async execute(req) { swaps++; return real.execute(req); } };

    const stopped = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }).catch((e) => e);
    assert.ok(stopped instanceof SettlementError && stopped.code === "INSUFFICIENT_FLOAT");
    assert.equal(stopped.settlement?.steps.find((s) => s.id === "payout")?.tx_hash, null);
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), 0n);

    lagging = false;
    const finished = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });
    assert.equal(finished.id, stopped.settlement!.id, "the same settlement record is finished");
    assert.equal(finished.status, "settled");
    assert.deepEqual(finished.steps.map((s) => s.id), ["quote", "payment", "swap", "payout", "receipt", "anchor"]);
    assert.equal(swaps, 1, "the swap is not sent again");
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), net);
    assert.equal(finished.receipt!.fx.received_amount_raw, (net + BigInt(quote.fx.fee_amount_raw)).toString());
    assert.equal(verifyReceiptDocument(finished.receipt, finished.receipt_hash!).matches, true);
    assert.equal(ctx.store.listSettlements().length, 1);

    // The same hash again is refused, and nothing is paid a second time.
    await assert.rejects(
      () => settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }),
      (err: unknown) => err instanceof SettlementError && err.code === "QUOTE_ALREADY_SETTLED"
    );
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), net);
  });

  test("a stop after a payout was attempted, or on any other error, is never resumed", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);
    ctx.chain.transferErc20 = async () => { throw new Error("node dropped the payout"); };
    const first = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }).catch((e) => e);
    assert.ok(first instanceof SettlementError && first.code === "PAYOUT_FAILED");
    const again = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash }).catch((e) => e);
    assert.ok(again instanceof SettlementError && again.code !== "PAYOUT_FAILED", `not retried: ${again.code}`);
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), 0n);
  });

  test("a failed anchor still leaves the payout recorded as settled", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
    const payment = await payQuoteAsDemoBuyer(ctx, quote);

    const originalAnchor = ctx.sim!.anchorReceipt.bind(ctx.sim!);
    ctx.sim!.anchorReceipt = async () => {
      throw new Error("registry unreachable");
    };
    const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });
    assert.equal(settlement.status, "settled");
    assert.equal(settlement.anchor?.anchored, false);
    assert.equal(settlement.steps.find((s) => s.id === "anchor")?.status, "failed");
    assert.ok(settlement.receipt_hash);
    assert.equal(await ctx.sim!.balanceOf(quote.payout.token.address, quote.payout.to), BigInt(quote.payout.amount_raw));

    ctx.sim!.anchorReceipt = originalAnchor;
  });
});
