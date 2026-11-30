import express, { type Express, type Request, type Response } from "express";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig, type AppConfig } from "./config.js";
import { createChain, type ChainClient, type SimChain } from "./chain.js";
import { Store, type Settlement } from "./store.js";
import { buildAgentCard, buildErc8004Registration } from "./agentCard.js";
import { IndicativeRates, RateError, TextilePreviewRates, type RateProvider } from "./fx/rates.js";
import { TextileClient } from "./fx/textile.js";
import { SimulatedSwap, TextileSwap, type SwapExecutor } from "./fx/swap.js";
import { createQuote, isExpired, type Quote } from "./quote.js";
import { verifyReceiptDocument } from "./receipt.js";
import { settleQuotePayment, SettlementError, type SettlementContext } from "./settlement.js";
import { createQuoteFor, payQuoteAsDemoBuyer } from "./service.js";
import type { Address } from "./networks.js";
import { formatAmount } from "./money.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface AppContext extends SettlementContext {
  cfg: AppConfig;
  store: Store;
  chain: ChainClient;
  sim?: SimChain;
  rates: RateProvider;
  swap: SwapExecutor;
  textile: TextileClient;
}

export async function createContext(overrides: Partial<AppConfig> = {}): Promise<AppContext> {
  const cfg = loadConfig(overrides);
  const store = new Store(cfg.dataDir);
  const localToken = cfg.network.local.IDRX ?? {
    symbol: "IDRX",
    address: "0x000000000000000000000000000000000d0d0D01" as Address,
    decimals: 6,
    verified: false,
    note: "demo token minted by the simulated ledger",
  };
  const { chain, sim } = createChain(cfg, { usdt: cfg.network.usdt.address, local: localToken });
  if (sim) sim.registerToken(localToken);

  const textile = new TextileClient({ baseUrl: cfg.textileApiBase });
  const rates: RateProvider =
    cfg.fxSource === "textile-preview" && cfg.network.textile.corridor
      ? new TextilePreviewRates(textile)
      : new IndicativeRates();

  let swap: SwapExecutor;
  if (sim) {
    swap = new SimulatedSwap(sim);
  } else {
    const rpc = chain as unknown as import("./chain.js").RpcChain;
    const signer = privateKeyToAccount(cfg.agentPrivateKey!);
    swap = new TextileSwap(textile, rpc, signer, { allowLive: process.env.ALLOW_LIVE_MAINNET === "1" });
  }

  return { cfg, store, chain, sim, rates, swap, textile };
}

function quoteView(q: Quote) {
  return { ...q, expired: q.status === "open" && isExpired(q) };
}

function settlementView(s: Settlement) {
  return { ...s, explorer: null };
}

export function createApp(ctx: AppContext): Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.static(join(ROOT, "public"), { extensions: ["html"] }));

  const { cfg } = ctx;

  const asyncRoute =
    (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) => {
      fn(req, res).catch((err) => {
        if (err instanceof SettlementError) {
          res.status(err.httpStatus).json({ error: { code: err.code, message: err.message }, settlement: err.settlement ?? null });
          return;
        }
        if (err instanceof RateError) {
          res.status(err.code === "no_quote" ? 409 : 422).json({ error: { code: err.code.toUpperCase(), message: err.message } });
          return;
        }
        res.status(500).json({ error: { code: "INTERNAL", message: (err as Error).message } });
      });
    };

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      mode: cfg.chainMode,
      network: { name: cfg.network.label, chainId: cfg.network.chainId, testnet: cfg.network.isTestnet },
      attributionTag: cfg.attributionTag,
      agent: cfg.agentAddress,
    });
  });

  app.get("/.well-known/agent-card.json", (_req, res) => {
    res.type("application/json").send(JSON.stringify(buildAgentCard(cfg), null, 2));
  });

  app.get("/agent/registration.json", (_req, res) => {
    const agentId = process.env.AGENT_ID ? Number(process.env.AGENT_ID) : undefined;
    res.type("application/json").send(JSON.stringify(buildErc8004Registration(cfg, agentId), null, 2));
  });

  app.get("/agent", (_req, res) => {
    res.json({
      name: cfg.agentName,
      version: cfg.agentVersion,
      mode: cfg.chainMode === "sim" ? "Celo Testnet · Demo (simulated ledger)" : `${cfg.network.label} (live RPC)`,
      attributionTag: cfg.attributionTag,
      documents: {
        agentCard: "/.well-known/agent-card.json",
        erc8004Registration: "/agent/registration.json",
      },
      endpoints: {
        createQuote: "POST /api/quotes {amountUsd, localToken?, freelancer?, payer?}",
        listQuotes: "GET /api/quotes",
        paymentLink: "GET /pay/:quoteId",
        settle: "POST /api/quotes/:quoteId/pay {txHash}",
        settlements: "GET /api/settlements/:id",
        verifyReceipt: "POST /api/receipts/verify {receipt, hash}",
        state: "GET /api/state",
      },
      notes: [
        "No API key. A buyer pays with a plain ERC-20 transfer to the quote's deposit address, carrying the ERC-8021 attribution tag.",
        cfg.chainMode === "sim"
          ? "This instance runs on a simulated ledger: hashes and balances are deterministic and nothing touches a network."
          : "This instance is connected to a live Celo RPC; transactions spend real funds.",
      ],
    });
  });

  app.post(
    "/api/quotes",
    asyncRoute(async (req, res) => {
      const { amountUsd, localToken, freelancer, payer } = req.body ?? {};
      if (typeof amountUsd !== "string" && typeof amountUsd !== "number") {
        res.status(400).json({ error: { code: "BAD_REQUEST", message: "amountUsd (string) is required" } });
        return;
      }
      if (payer && !/^0x[0-9a-fA-F]{40}$/.test(String(payer))) {
        res.status(400).json({ error: { code: "BAD_REQUEST", message: "payer must be a 20-byte address" } });
        return;
      }
      const quote = await createQuoteFor(ctx, {
        amountUsd,
        localToken,
        freelancer,
        payer: payer as Address | undefined,
      });
      res.status(201).json({ quote: quoteView(quote) });
    })
  );

  app.get("/api/quotes", (_req, res) => {
    res.json({ quotes: ctx.store.listQuotes().map(quoteView) });
  });

  app.get("/api/quotes/:id", (req, res) => {
    const quote = ctx.store.getQuote(req.params.id);
    if (!quote) {
      res.status(404).json({ error: { code: "QUOTE_NOT_FOUND", message: `no quote ${req.params.id}` } });
      return;
    }
    const settlement = ctx.store.findSettlementByQuote(quote.id);
    res.json({ quote: quoteView(quote), settlement: settlement ? settlementView(settlement) : null });
  });

  app.post(
    "/api/quotes/:id/pay",
    asyncRoute(async (req, res) => {
      const { txHash } = req.body ?? {};
      if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        res.status(400).json({ error: { code: "BAD_REQUEST", message: "txHash (32-byte hex) is required" } });
        return;
      }
      const settlement = await settleQuotePayment(ctx, { quoteId: req.params.id, txHash });
      res.status(200).json({ settlement: settlementView(settlement) });
    })
  );

  /**
   * Demo buyer. Simulated ledger only: it mints the quoted USD₮ to the demo buyer wallet, pays the
   * quote with a tagged transfer, and settles it — the same two steps a real buyer agent performs
   * with its own wallet, minus the wallet.
   */
  app.post(
    "/api/quotes/:id/demo-pay",
    asyncRoute(async (req, res) => {
      if (!ctx.sim) {
        res.status(409).json({ error: { code: "SIM_ONLY", message: "demo-pay only exists on the simulated ledger; send a real payment and POST /pay instead" } });
        return;
      }
      const quote = ctx.store.getQuote(req.params.id);
      if (!quote) {
        res.status(404).json({ error: { code: "QUOTE_NOT_FOUND", message: `no quote ${req.params.id}` } });
        return;
      }
      if (quote.status === "settled") {
        const existing = ctx.store.findSettlementByQuote(quote.id);
        res.status(200).json({ settlement: existing ? settlementView(existing) : null, replayed: true });
        return;
      }
      const buyer = cfg.buyerAddress;
      const { txHash: hash } = await payQuoteAsDemoBuyer(ctx, quote);
      try {
        const settlement = await settleQuotePayment(ctx, { quoteId: quote.id, txHash: hash });
        res.status(200).json({ paymentTx: hash, buyer, settlement: settlementView(settlement) });
      } catch (err) {
        if (err instanceof SettlementError) {
          res.status(err.httpStatus).json({
            paymentTx: hash,
            buyer,
            error: { code: err.code, message: err.message },
            settlement: err.settlement ? settlementView(err.settlement) : null,
          });
          return;
        }
        throw err;
      }
    })
  );

  app.get("/api/settlements", (_req, res) => {
    res.json({ settlements: ctx.store.listSettlements().map(settlementView) });
  });

  app.get("/api/settlements/:id", (req, res) => {
    const s = ctx.store.getSettlement(req.params.id);
    if (!s) {
      res.status(404).json({ error: { code: "SETTLEMENT_NOT_FOUND", message: `no settlement ${req.params.id}` } });
      return;
    }
    res.json({ settlement: settlementView(s) });
  });

  app.post("/api/receipts/verify", (req, res) => {
    const { receipt, hash } = req.body ?? {};
    if (!receipt || typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      res.status(400).json({ error: { code: "BAD_REQUEST", message: "receipt object and 32-byte hash are required" } });
      return;
    }
    const v = verifyReceiptDocument(receipt, hash as `0x${string}`);
    res.json({ matches: v.matches, recomputedHash: v.recomputedHash, expectedHash: v.expectedHash });
  });

  app.get("/api/state", async (_req, res) => {
    const quotes = ctx.store.listQuotes();
    const latestQuote = quotes[0] ?? null;
    const settlements = ctx.store.listSettlements();
    const balances: Record<string, string> = {};
    if (ctx.sim) {
      const localToken = ctx.cfg.network.local.IDRX ?? { address: "0x000000000000000000000000000000000d0d0D01" as Address, decimals: 6, symbol: "IDRX" };
      balances.agentUsdt = formatAmount(await ctx.sim.balanceOf(ctx.cfg.network.usdt.address, cfg.agentAddress), ctx.cfg.network.usdt.decimals);
      balances.agentLocal = formatAmount(await ctx.sim.balanceOf(localToken.address, ctx.cfg.agentAddress), localToken.decimals);
      if (latestQuote) {
        balances.freelancerLocal = formatAmount(
          await ctx.sim.balanceOf(latestQuote.payout.token.address, latestQuote.payout.to),
          latestQuote.payout.token.decimals
        );
      }
    }
    res.json({
      agent: {
        name: cfg.agentName,
        version: cfg.agentVersion,
        wallet: cfg.agentAddress,
        registry: ctx.sim?.registryAddress ?? cfg.registryAddress ?? null,
        agentId: process.env.AGENT_ID ?? null,
        publicUrl: cfg.publicUrl,
      },
      mode: cfg.chainMode,
      badge: cfg.chainMode === "sim" ? "Celo Testnet · Demo" : `${cfg.network.label} · Live`,
      network: { name: cfg.network.label, chainId: cfg.network.chainId, explorerBase: cfg.network.explorerBase, testnet: cfg.network.isTestnet },
      attributionTag: cfg.attributionTag,
      fx: { source: ctx.rates.source, feeBps: cfg.feeBps },
      quote: latestQuote ? quoteView(latestQuote) : null,
      settlements: settlements.map(settlementView),
      balances,
      transactions: ctx.sim ? ctx.sim.listTransactions() : [],
    });
  });

  app.get("/", (_req, res) => {
    res.sendFile(join(ROOT, "public", "index.html"));
  });

  app.get("/pay/:id", (_req, res) => {
    res.sendFile(join(ROOT, "public", "pay.html"));
  });

  return app;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const ctx = await createContext();
  const app = createApp(ctx);
  const port = Number(process.env.PORT ?? 8787);
  app.listen(port, () => {
    console.log(`DalloPay Corridor Agent on http://localhost:${port} (${ctx.cfg.chainMode}, ${ctx.cfg.network.label})`);
  });
}
