import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createQuote } from "../src/quote.js";
import { isExpired, quoteTerms, termsHash, verifyQuoteTerms } from "../src/quote.js";
import { IndicativeRates, RateError } from "../src/fx/rates.js";
import { bpsOf, formatAmount, parseAmount } from "../src/money.js";
import { loadConfig } from "../src/config.js";
import { CELO_MAINNET, CELO_SEPOLIA } from "../src/networks.js";
import { canonicalJson } from "../src/receipt.js";

const cfg = loadConfig({ chainMode: "sim", networkName: "celo-sepolia", network: CELO_SEPOLIA, dataDir: "data/test" });
const mainnetCfg = loadConfig({ chainMode: "sim", networkName: "celo-mainnet", network: CELO_MAINNET, dataDir: "data/test" });

async function quote(c = cfg, amountUsd = "0.05", local = "IDRX") {
  const localToken = c.network.local[local] ?? {
    symbol: local,
    address: "0x000000000000000000000000000000000d0d0D01" as const,
    decimals: 6,
    verified: false,
  };
  const rates = new IndicativeRates();
  const fx = await rates.quote({
    chainId: c.network.chainId,
    usdt: c.network.usdt,
    local: localToken,
    sellAmountRaw: parseAmount(amountUsd, c.network.usdt.decimals),
  });
  return createQuote(c, { amountUsd, local: localToken, fx });
}

describe("money", () => {
  test("parses and formats amounts at the token's decimals", () => {
    assert.equal(parseAmount("0.05", 6), 50_000n);
    assert.equal(parseAmount("1", 6), 1_000_000n);
    assert.equal(formatAmount(50_000n, 6), "0.05");
    assert.equal(formatAmount(1_000_000n, 6), "1");
    assert.equal(formatAmount(91_966n, 6), "0.091966");
  });

  test("refuses malformed amounts", () => {
    for (const bad of ["-1", "abc", "1.2.3", "", "1e6"]) {
      assert.throws(() => parseAmount(bad, 6));
    }
  });

  test("bps maths rounds down", () => {
    assert.equal(bpsOf(92_196n, 25), 230n); // 0.25% of 92196 = 230.49
    assert.equal(bpsOf(10_000n, 0), 0n);
  });
});

describe("seller quote", () => {
  test("freezes payment, payout, fee and rate for the quote window", async () => {
    const q = await quote();
    assert.equal(q.payment.amount_raw, "50000");
    assert.equal(q.payment.amount_display, "0.05");
    assert.equal(q.payment.token.address, CELO_SEPOLIA.usdt.address);
    assert.equal(q.payout.amount_display, "0.091965"); // 0.0919655 rounded down after 25 bps
    assert.equal(q.fx.fee_amount_raw, "230");
    assert.equal(q.payment.deposit_address, cfg.agentAddress);
    assert.equal(q.payout.to, cfg.freelancer.wallet);
    assert.equal(q.chain.simulated, true);
    assert.equal(q.payment_url, `${cfg.publicUrl}/pay/${q.id}`);
    assert.match(q.terms_hash, /^0x[0-9a-f]{64}$/);
  });

  test("the terms hash covers the numbers and detects tampering", async () => {
    const q = await quote();
    assert.equal(verifyQuoteTerms(q), true);
    assert.equal(termsHash(q), q.terms_hash);

    const tampered = structuredClone(q);
    tampered.payout.amount_raw = "999999";
    assert.equal(verifyQuoteTerms(tampered), false);

    const repriced = structuredClone(q);
    repriced.fx.fee_bps = 0;
    assert.equal(verifyQuoteTerms(repriced), false);

    const redirected = structuredClone(q);
    redirected.payout.to = "0x000000000000000000000000000000000000dEaD";
    assert.equal(verifyQuoteTerms(redirected), false);
  });

  test("terms hash is insensitive to the order of keys in the canonical object", async () => {
    const q = await quote();
    const terms = quoteTerms(q);
    const reordered = Object.fromEntries(Object.entries(terms).reverse());
    assert.equal(canonicalJson(terms), canonicalJson(reordered));
  });

  test("a bound payer becomes part of the terms", async () => {
    const rates = new IndicativeRates();
    const local = cfg.network.local.IDRX ?? {
      symbol: "IDRX",
      address: "0x000000000000000000000000000000000d0d0D01" as const,
      decimals: 6,
      verified: false,
    };
    const fx = await rates.quote({ chainId: cfg.network.chainId, usdt: cfg.network.usdt, local, sellAmountRaw: 50_000n });
    const bound = createQuote(cfg, { amountUsd: "0.05", local, payer: cfg.buyerAddress, fx });
    assert.equal(bound.payer, cfg.buyerAddress);
    assert.equal(verifyQuoteTerms(bound), true);

    const loosened = structuredClone(bound);
    loosened.payer = null;
    assert.equal(verifyQuoteTerms(loosened), false);
  });

  test("expiry is the configured window", async () => {
    const q = await quote();
    const ttl = new Date(q.expires_at).getTime() - new Date(q.created_at).getTime();
    assert.equal(ttl, cfg.quoteTtlSeconds * 1000);
    assert.equal(isExpired(q), false);
    assert.equal(isExpired(q, new Date(q.expires_at).getTime() + 1), true);
  });

  test("indicative rates follow the observed corridor price", async () => {
    const q = await quote(mainnetCfg, "1");
    // 1 USD₮ → 18,439.02 IDRX at 2 decimals, minus 25 bps
    assert.equal(q.fx.source, "indicative-table");
    assert.match(q.fx.effective_rate, /1 USD₮ = 18,439\.02/);
    assert.equal(q.payout.amount_raw, String(1_843_902 - 4609));
  });

  test("an unsupported local token is refused rather than guessed", async () => {
    const rates = new IndicativeRates();
    await assert.rejects(
      () =>
        rates.quote({
          chainId: mainnetCfg.network.chainId,
          usdt: mainnetCfg.network.usdt,
          local: CELO_MAINNET.local.wBRL!,
          sellAmountRaw: 1_000_000n,
        }),
      (err: unknown) => err instanceof RateError && err.code === "unsupported_token"
    );
  });
});
