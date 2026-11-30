import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { verifyPayment } from "../src/verify.js";
import { createQuoteFor } from "../src/service.js";
import { testContext } from "./helpers.js";
import { attributionSuffix } from "../src/tag.js";
import { parseAmount } from "../src/money.js";
import { encodeFunctionData, erc20Abi } from "viem";

/**
 * The rejection paths matter more than the happy path: a corridor agent that pays out on a wrong
 * amount or a look-alike token is worse than one that fails loudly.
 */

async function setup(minConfirmations = 1) {
  const ctx = await testContext({ minConfirmations });
  const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX" });
  const buyer = ctx.cfg.buyerAddress;
  const amount = BigInt(quote.payment.amount_raw);
  ctx.sim!.fund(quote.payment.token.address, buyer, amount * 10n);

  const verify = (txHash: string, q = quote, used: string[] = [], settled: string[] = []) =>
    verifyPayment({
      chain: ctx.chain,
      quote: q,
      txHash,
      usedTxHashes: new Set(used.map((h) => h.toLowerCase())),
      settledQuoteIds: new Set(settled.map((h) => h.toLowerCase())),
      minConfirmations,
    });

  return { ctx, quote, buyer, verify };
}

describe("payment verification", () => {
  test("accepts exactly the quoted payment and records what it observed", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const result = await verify(hash);
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.code, "OK");
    assert.equal(result.observed?.payer, buyer);
    assert.equal(result.observed?.to, quote.payment.deposit_address);
    assert.equal(result.observed?.amount_raw, quote.payment.amount_raw);
    assert.deepEqual(result.observed?.attribution_codes, [quote.attribution_tag]);
    assert.match(result.checks.join(" | "), /amount is exactly 0\.05/);
  });

  test("rejects an underpayment and says by how much", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw) - 1n,
      from: buyer,
    });
    const result = await verify(hash);
    assert.equal(result.ok, false);
    assert.equal(result.code, "AMOUNT_MISMATCH");
    assert.match(result.detail, /short by 0\.000001/);
  });

  test("rejects an overpayment instead of silently accepting it", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw) + 1n,
      from: buyer,
    });
    const result = await verify(hash);
    assert.equal(result.code, "AMOUNT_MISMATCH");
    assert.match(result.detail, /over by/);
  });

  test("rejects a payment sent to the wrong address", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: "0x000000000000000000000000000000000000bEEF",
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const result = await verify(hash);
    assert.equal(result.code, "RECIPIENT_MISMATCH");
    assert.match(result.detail, /expects the agent deposit address/);
  });

  test("rejects a payment in a different token", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const otherToken = "0x1111111111111111111111111111111111111111" as const;
    ctx.sim!.registerToken({ symbol: "FAKE", address: otherToken, decimals: 6, verified: false });
    ctx.sim!.fund(otherToken, buyer, BigInt(quote.payment.amount_raw));
    const { hash } = await ctx.sim!.transferErc20({
      token: otherToken,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const result = await verify(hash);
    assert.equal(result.code, "TOKEN_MISMATCH");
  });

  test("rejects a payment without the attribution suffix", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
      tagged: false,
    });
    const result = await verify(hash);
    assert.equal(result.code, "MISSING_ATTRIBUTION_TAG");
    assert.equal(result.tag?.present, false);
  });

  test("rejects a payment tagged with another code", async () => {
    const { ctx, quote, buyer } = await setup();
    // A well-formed transfer carrying a *different* ERC-8021 code than the quote expects.
    const call = encodeFunctionData({
      abi: erc20Abi,
      functionName: "transfer",
      args: [quote.payment.deposit_address, BigInt(quote.payment.amount_raw)],
    });
    const wrongTagged = `${call}${attributionSuffix("celo_bbbbbbbbbbbb").slice(2)}` as `0x${string}`;
    const { hash } = await ctx.sim!.sendRaw({ from: buyer, to: quote.payment.token.address, data: wrongTagged });
    const result = await verifyPayment({
      chain: ctx.chain,
      quote,
      txHash: hash,
      usedTxHashes: new Set(),
      settledQuoteIds: new Set(),
      minConfirmations: 1,
    });
    assert.equal(result.code, "WRONG_ATTRIBUTION_TAG");
    assert.match(result.detail, /celo_544ef6831a4a/);
  });

  test("rejects a payer that is not the one the quote named", async () => {
    const ctx = await testContext();
    const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX", payer: ctx.cfg.agentAddress });
    const buyer = ctx.cfg.buyerAddress;
    ctx.sim!.fund(quote.payment.token.address, buyer, BigInt(quote.payment.amount_raw));
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const result = await verifyPayment({
      chain: ctx.chain,
      quote,
      txHash: hash,
      usedTxHashes: new Set(),
      settledQuoteIds: new Set(),
      minConfirmations: 1,
    });
    assert.equal(result.code, "PAYER_MISMATCH");
  });

  test("waits for the configured number of confirmations", async () => {
    const { ctx, quote, buyer, verify } = await setup(3);
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const first = await verify(hash);
    assert.equal(first.code, "INSUFFICIENT_CONFIRMATIONS");

    // three more blocks (two more transfers on the simulated ledger)
    for (let i = 0; i < 2; i++) {
      await ctx.sim!.transferErc20({
        token: quote.payment.token.address,
        to: ctx.cfg.agentAddress,
        amount: 1n,
        from: buyer,
      });
    }
    const second = await verify(hash);
    assert.equal(second.ok, true, second.detail);
  });

  test("rejects a quote past its window", async () => {
    const { ctx, quote, buyer } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const result = await verifyPayment({
      chain: ctx.chain,
      quote,
      txHash: hash,
      usedTxHashes: new Set(),
      settledQuoteIds: new Set(),
      minConfirmations: 1,
      now: new Date(quote.expires_at).getTime() + 1000,
    });
    assert.equal(result.code, "QUOTE_EXPIRED");
  });

  test("rejects a reused transaction hash and an already settled quote", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const reused = await verify(hash, quote, [hash]);
    assert.equal(reused.code, "TX_ALREADY_USED");
    const settled = await verify(hash, quote, [], [quote.quote_id]);
    assert.equal(settled.code, "QUOTE_ALREADY_SETTLED");
  });

  test("distinguishes unknown, pending and non-transfer transactions", async () => {
    const { ctx, quote, verify } = await setup();
    const unknown = await verify(`0x${"ab".repeat(32)}`);
    assert.equal(unknown.code, "TX_NOT_FOUND");

    const raw = await ctx.sim!.sendRaw({
      to: quote.payment.token.address,
      data: (attributionSuffix(quote.attribution_tag) as string) as `0x${string}`,
    });
    const notTransfer = await verify(raw.hash);
    assert.equal(notTransfer.code, "NOT_A_TRANSFER");
  });

  test("rejects a quote whose stored terms no longer hash to its own hash", async () => {
    const { ctx, quote, buyer, verify } = await setup();
    const { hash } = await ctx.sim!.transferErc20({
      token: quote.payment.token.address,
      to: quote.payment.deposit_address,
      amount: BigInt(quote.payment.amount_raw),
      from: buyer,
    });
    const tampered = structuredClone(quote);
    tampered.payment.amount_raw = parseAmount("0.5", 6).toString();
    const result = await verify(hash, tampered);
    assert.equal(result.code, "TERMS_TAMPERED");
  });
});
