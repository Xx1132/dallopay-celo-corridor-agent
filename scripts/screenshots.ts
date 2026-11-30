/**
 * `npm run screenshots` — capture the two images the README shows.
 *
 *   01-payment-link.png       the payment request a buyer agent receives (/pay/:id)
 *   02-settlement-receipt.png the dashboard after settlement: timeline, receipt hash, anchor
 *
 * It runs the real app on the simulated ledger, drives the same HTTP endpoints a buyer would, and
 * photographs the rendered page — no mock markup, no retouching.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { createApp, createContext } from "../src/server.js";
import { createQuoteFor, payQuoteAsDemoBuyer } from "../src/service.js";
import { settleQuotePayment } from "../src/settlement.js";

const outDir = join(process.cwd(), "docs", "screenshots");
mkdirSync(outDir, { recursive: true });
rmSync("data/screenshots", { recursive: true, force: true });

const ctx = await createContext({ dataDir: "data/screenshots" });
const port = Number(process.env.SHOT_PORT ?? 8799);
const server = createApp(ctx).listen(port);
const base = `http://127.0.0.1:${port}`;
await new Promise((r) => server.once("listening", r));

const quote = await createQuoteFor(ctx, { amountUsd: "0.05", localToken: "IDRX", freelancer: { name: "Putri", country: "Indonesia" } });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 860 }, deviceScaleFactor: 2 });

// 1. the payment link, as the buyer agent sees it
await page.goto(`${base}/pay/${quote.id}`, { waitUntil: "networkidle" });
await page.waitForSelector("#deposit:not(:empty)");
await page.waitForTimeout(500);
const shot1 = join(outDir, "01-payment-link.png");
await page.screenshot({ path: shot1, fullPage: false });
console.log(`saved ${shot1}`);

// 2. run the corridor, then photograph the settled dashboard
const payment = await payQuoteAsDemoBuyer(ctx, quote);
await settleQuotePayment(ctx, { quoteId: quote.id, txHash: payment.txHash });

await page.goto(base, { waitUntil: "networkidle" });
await page.waitForSelector("#receipt-card pre.receipt");
await page.setViewportSize({ width: 1440, height: 940 });
await page.waitForTimeout(700);
const shot2 = join(outDir, "02-settlement-receipt.png");
await page.screenshot({ path: shot2, fullPage: true });
console.log(`saved ${shot2}`);

await browser.close();
server.close();
console.log(`\nquote ${quote.id} · payment ${payment.txHash}`);
