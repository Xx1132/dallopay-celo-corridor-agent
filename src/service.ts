import type { AppConfig } from "./config.js";
import type { ChainClient, SimChain } from "./chain.js";
import type { RateProvider } from "./fx/rates.js";
import type { Store } from "./store.js";
import { createQuote, type Quote } from "./quote.js";
import { parseAmount } from "./money.js";
import type { Address } from "./networks.js";

/**
 * The two entry points the server and the CLI share, so a demo run and an HTTP run are the same
 * code path: quote creation always goes through the configured rate provider, and the demo buyer
 * always pays with a tagged ERC-20 transfer to the quote's deposit address.
 */

export interface QuoteServiceCtx {
  cfg: AppConfig;
  rates: RateProvider;
  store: Store;
  sim?: SimChain;
}

export interface CreateQuoteRequest {
  amountUsd: string | number;
  localToken?: string;
  freelancer?: { name?: string; country?: string; wallet?: Address };
  payer?: Address;
  ttlSeconds?: number;
}

function resolveLocal(cfg: AppConfig, symbol: string) {
  const configured = cfg.network.local[symbol];
  if (configured) return configured;
  // On the simulated testnet ledger the local token is minted by the ledger itself.
  return {
    symbol,
    address: "0x000000000000000000000000000000000d0d0D01" as Address,
    decimals: 6,
    verified: false,
    note: "demo token minted by the simulated ledger",
  };
}

export async function createQuoteFor(ctx: QuoteServiceCtx, req: CreateQuoteRequest): Promise<Quote> {
  const symbol = req.localToken ?? "IDRX";
  const local = resolveLocal(ctx.cfg, symbol);
  const usdt = ctx.cfg.network.usdt;
  const amountRaw = parseAmount(String(req.amountUsd), usdt.decimals);
  const fx = await ctx.rates.quote({
    chainId: ctx.cfg.network.chainId,
    usdt,
    local,
    sellAmountRaw: amountRaw,
  });
  const quote = createQuote(ctx.cfg, {
    amountUsd: String(req.amountUsd),
    local,
    freelancer: req.freelancer?.wallet
      ? {
          name: req.freelancer.name ?? ctx.cfg.freelancer.name,
          country: req.freelancer.country ?? ctx.cfg.freelancer.country,
          wallet: req.freelancer.wallet,
        }
      : undefined,
    payer: req.payer,
    ttlSeconds: req.ttlSeconds,
    fx,
  });
  return ctx.store.saveQuote(quote);
}

/**
 * Demo buyer agent: mints the quoted USD₮ to the demo wallet and pays the quote with the same
 * tagged ERC-20 transfer a real buyer would send. Simulated ledger only.
 */
export async function payQuoteAsDemoBuyer(
  ctx: { cfg: AppConfig; sim?: SimChain; chain: ChainClient },
  quote: Quote
): Promise<{ txHash: `0x${string}`; buyer: Address }> {
  if (!ctx.sim) throw new Error("demo buyer only exists on the simulated ledger");
  const buyer = ctx.cfg.buyerAddress;
  const amount = BigInt(quote.payment.amount_raw);
  ctx.sim.fund(quote.payment.token.address, buyer, amount);
  const { hash } = await ctx.sim.transferErc20({
    token: quote.payment.token.address,
    to: quote.payment.deposit_address,
    amount,
    from: buyer,
  });
  return { txHash: hash, buyer };
}
