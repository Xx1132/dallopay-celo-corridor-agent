/**
 * `npm run demo` — the whole corridor, end to end, on the simulated ledger.
 *
 * quote → buyer pays USD₮ (tagged) → verify → convert → pay the freelancer's wallet → receipt →
 * anchor. Prints every hash and writes the receipt to docs/demo-receipt.json so the repository
 * carries a concrete example that matches the committed screenshots.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createContext } from "../server.js";
import { createQuoteFor, payQuoteAsDemoBuyer } from "../service.js";
import { settleQuotePayment } from "../settlement.js";
import { verifyReceiptDocument } from "../receipt.js";
import { formatAmount } from "../money.js";

const ctx = await createContext({ dataDir: process.env.DATA_DIR ?? "data" });
if (!ctx.sim) {
  console.error("demo needs CHAIN_MODE=sim (the simulated ledger). Run `npm run check` for a live RPC check instead.");
  process.exit(1);
}

const amount = process.argv.find((a) => a.startsWith("--usd="))?.split("=")[1] ?? "0.05";
console.log(`\nDalloPay Corridor Agent — demo on the simulated ${ctx.cfg.network.label} ledger (chain ${ctx.cfg.network.chainId})`);
console.log(`attribution tag: ${ctx.cfg.attributionTag} · fx source: ${ctx.rates.source}\n`);

const quote = await createQuoteFor(ctx, { amountUsd: amount, localToken: "IDRX" });
console.log(`1. quote ${quote.id}`);
console.log(`   ${quote.payment.amount_display} ${quote.payment.token.symbol} → ${quote.payout.amount_display} ${quote.payout.token.symbol}`);
console.log(`   ${quote.fx.effective_rate} (${quote.fx.source}) · fee ${quote.fx.fee_bps} bps`);
console.log(`   deposit ${quote.payment.deposit_address} · pay ${quote.payout.to}`);
console.log(`   terms hash ${quote.terms_hash}`);

const payment = await payQuoteAsDemoBuyer(ctx, quote);
console.log(`\n2. buyer ${payment.buyer} paid`);
console.log(`   tx ${payment.txHash}`);

const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });
console.log(`\n3. settlement ${settlement.id} → ${settlement.status}`);
for (const step of settlement.steps) {
  console.log(`   [${step.status}] ${step.label}${step.tx_hash ? ` · ${step.tx_hash}` : ""}`);
  console.log(`           ${step.detail}`);
}

if (settlement.receipt && settlement.receipt_hash) {
  const verification = verifyReceiptDocument(settlement.receipt, settlement.receipt_hash);
  console.log(`\n4. receipt hash ${settlement.receipt_hash}`);
  console.log(`   re-hashed locally: ${verification.matches ? "matches" : "DOES NOT MATCH"}`);
  console.log(`   freelancer now holds ${formatAmount(await ctx.sim.balanceOf(settlement.receipt.payout.token.address as `0x${string}`, settlement.receipt.payout.to as `0x${string}`), settlement.receipt.payout.token.decimals)} ${settlement.receipt.payout.token.symbol}`);
  console.log(`   anchor ${settlement.anchor?.anchored ? `anchored in ${settlement.anchor.registry} · tx ${settlement.anchor.tx_hash} · tag verified ${settlement.anchor.tag_verified}` : "not anchored"}`);
  mkdirSync("docs", { recursive: true });
  writeFileSync(
    "docs/demo-receipt.json",
    JSON.stringify({ settlement, verification: { matches: verification.matches, recomputedHash: verification.recomputedHash } }, null, 2)
  );
  console.log("\n   wrote docs/demo-receipt.json");
}

console.log("");
