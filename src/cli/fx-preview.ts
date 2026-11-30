/**
 * `npm run fx:preview -- --usd=0.05 [--local=IDRX]` — live Textile FX preview, read-only.
 *
 * No wallet, no API key, no reserved liquidity: this is the same call the quote engine makes when
 * FX_SOURCE=textile-preview. Written to docs/textile-preview.json so the numbers in the README can
 * be traced to a captured response.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { TextileClient } from "../fx/textile.js";
import { parseAmount, formatAmount } from "../money.js";

const arg = (name: string, fallback?: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

const cfg = loadConfig();
const symbol = arg("local", "IDRX")!;
const local = cfg.network.local[symbol];
if (!local) {
  console.error(`${symbol} is not configured for ${cfg.network.key}. Textile FX corridors exist on Celo mainnet only — run with NETWORK=celo-mainnet.`);
  process.exit(1);
}
const usd = arg("usd", "0.05")!;
const amountRaw = parseAmount(usd, cfg.network.usdt.decimals);

const client = new TextileClient({ baseUrl: cfg.textileApiBase });
console.log(`Textile FX preview · ${cfg.network.label} (${cfg.network.chainId}) · ${usd} USD₮ → ${symbol}`);

const preview = await client.preview({
  chainId: cfg.network.chainId,
  sellToken: cfg.network.usdt.address,
  buyToken: local.address,
  sellAmount: amountRaw,
});

if (preview.status !== "preview" || preview.buyAmount === null) {
  console.log(`no_quote${preview.reason ? `: ${preview.reason}` : ""}`);
} else {
  console.log(`  sell        ${formatAmount(amountRaw, cfg.network.usdt.decimals)} USD₮ (${amountRaw} raw)`);
  console.log(`  receive     ${formatAmount(preview.buyAmount, local.decimals)} ${local.symbol} (${preview.buyAmount} raw)`);
  console.log(`  takerPays   ${preview.takerPays} raw`);
  console.log(`  fee         ${preview.feeAmount} raw`);
  console.log(`  rateRay     ${preview.rateRay}`);
  console.log(`  available   ${preview.availableSellAmount} raw`);
}

mkdirSync("docs", { recursive: true });
writeFileSync(
  "docs/textile-preview.json",
  JSON.stringify(
    {
      requestedAt: new Date().toISOString(),
      network: { name: cfg.network.label, chainId: cfg.network.chainId },
      request: {
        chainId: cfg.network.chainId,
        sellToken: cfg.network.usdt.address,
        buyToken: local.address,
        sellAmount: amountRaw.toString(),
      },
      response: preview.raw,
    },
    null,
    2
  )
);
console.log("\nwrote docs/textile-preview.json");
