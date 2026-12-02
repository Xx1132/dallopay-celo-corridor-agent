import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { erc721Abi, zeroAddress } from "viem";
import { RECEIPT_REGISTRY_ABI } from "./registry.js";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig, type AppConfig } from "./config.js";
import { createChain, type ChainClient, type SimChain } from "./chain.js";
import { Store, type Settlement } from "./store.js";
import { buildAgentCard, buildErc8004Registration } from "./agentCard.js";
import { IndicativeRates, RateError, TextilePreviewRates, type RateProvider } from "./fx/rates.js";
import { TextileClient } from "./fx/textile.js";
import { SimulatedSwap, TextileSwap, type SwapExecutor } from "./fx/swap.js";
import { isExpired, verifyQuoteTerms, type Quote } from "./quote.js";
import { verifyReceiptDocument } from "./receipt.js";
import { settleQuotePayment, SettlementError, type SettlementContext } from "./settlement.js";
import { createQuoteFor, payQuoteAsDemoBuyer } from "./service.js";
import { walletPayment } from "./walletPayment.js";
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

  const textile = new TextileClient({ baseUrl: cfg.textileApiBase, apiKey: process.env.TEXTILE_API_KEY });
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
    if (cfg.network.textile.corridor && process.env.ALLOW_LIVE_MAINNET === "1") {
      if (!/^\d+$/.test(process.env.AGENT_ID || "")) throw new Error("Configure AGENT_ID after registering the agent on this network");
      if ([cfg.agentAddress.toLowerCase(), zeroAddress].includes(cfg.freelancer.wallet.toLowerCase())) {
        throw new Error("The recipient must have a separate wallet");
      }
      const [id, tag, gas, owner] = await Promise.all([
        rpc.publicClient.getChainId(),
        rpc.publicClient.readContract({ address: cfg.registryAddress!, abi: RECEIPT_REGISTRY_ABI, functionName: "attributionCode" }),
        rpc.getBalance(cfg.agentAddress),
        rpc.publicClient.readContract({ address: cfg.network.erc8004.identityRegistry, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(process.env.AGENT_ID!)] }),
      ]);
      if (id !== cfg.network.chainId || tag !== cfg.attributionTag || gas === 0n || owner.toLowerCase() !== cfg.agentAddress.toLowerCase()) {
        throw new Error("Verify RPC chain, registry attribution code, ERC-8004 owner and agent gas funds");
      }
      for (const token of [cfg.network.usdt, localToken]) {
        const meta = await chain.readTokenMeta(token.address);
        if (meta?.decimals !== token.decimals) throw new Error("Unexpected token decimals for " + token.symbol);
      }
    }
    swap = new TextileSwap(textile, rpc, signer, { allowLive: process.env.ALLOW_LIVE_MAINNET === "1" });
  }

  return { cfg, store, chain, sim, rates, swap, textile };
}

function quoteView(q: Quote) {
  return { ...q, expired: q.status === "open" && isExpired(q) };
}

function liveEnabled(ctx: AppContext) {
  return ctx.cfg.chainMode === "rpc" && ctx.cfg.network.textile.corridor && ctx.rates.source === "textile-preview" && process.env.ALLOW_LIVE_MAINNET === "1";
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

  // Dispatch the advertised synchronous A2A skills to the exact same guarded HTTP handlers.
  app.post("/a2a", (req, res, next) => {
    const { jsonrpc, id, method, params } = req.body ?? {};
    const fail = (code: number, message: string) => res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
    if (jsonrpc !== "2.0" || !["number", "string"].includes(typeof id)) { fail(-32600, "Invalid JSON-RPC request"); return; }
    if (method !== "message/send") { fail(-32601, "Only message/send is available"); return; }
    const message = params?.message;
    const parts = message?.parts;
    if (message?.kind !== "message" || message.role !== "user" || typeof message.messageId !== "string" ||
        !Array.isArray(parts) || parts.length !== 1 || parts[0]?.kind !== "data" || !parts[0].data) {
      fail(-32602, "Send one data part with the skill ID and arguments"); return;
    }
    const { skill, quoteId, ...args } = parts[0].data;
    if (skill === "quote_corridor_payout") req.url = "/api/quotes";
    else if (skill === "verify_receipt") req.url = "/api/receipts/verify";
    else if (skill === "verify_payment" && /^q_[a-f0-9]{12}$/.test(quoteId)) req.url = `/api/quotes/${quoteId}/pay`;
    else { fail(-32602, "Unknown skill or invalid quote ID"); return; }
    req.body = args;
    const send = res.json.bind(res);
    res.json = (data) => {
      res.status(200);
      if (data.error) return send({ jsonrpc: "2.0", id, error: { code: -32000, message: data.error.message, data: data.error } });
      return send({ jsonrpc: "2.0", id, result: { kind: "message", role: "agent", messageId: randomUUID(), parts: [{ kind: "data", data }] } });
    };
    next();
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
      if (!ctx.sim) {
        if (!liveEnabled(ctx)) {
          res.status(409).json({ error: { code: "LIVE_DISABLED", message: "Live checkout requires the enabled mainnet corridor and a Textile preview." } });
          return;
        }
        if ((localToken && localToken !== "IDRX") || (freelancer?.wallet && String(freelancer.wallet).toLowerCase() !== cfg.freelancer.wallet.toLowerCase())) {
          res.status(422).json({ error: { code: "INVALID_CORRIDOR", message: "Use the configured recipient and IDRX corridor." } });
          return;
        }
        if (!/^\d+(\.\d{1,6})?$/.test(String(amountUsd)) || !Number.isFinite(Number(amountUsd)) || Number(amountUsd) < 1) {
          res.status(422).json({ error: { code: "BELOW_MINIMUM", message: "Enter at least 1 USD₮ with up to six decimal places." } });
          return;
        }
      }
      const quote = await createQuoteFor(ctx, {
        amountUsd,
        localToken,
        freelancer: ctx.sim ? freelancer : undefined,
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
    const canPay = liveEnabled(ctx) && !quote.chain.simulated && quote.chain.chain_id === cfg.network.chainId &&
      quote.fx.source === "textile-preview" && quote.status === "open" && !isExpired(quote) && verifyQuoteTerms(quote) &&
      BigInt(quote.payment.amount_raw) >= 1_000_000n && quote.payment.deposit_address.toLowerCase() === cfg.agentAddress.toLowerCase() &&
      quote.payout.to.toLowerCase() === cfg.freelancer.wallet.toLowerCase() && !ctx.store.activeSettlement(quote.id);
    res.json({ quote: quoteView(quote), settlement: settlement ? settlementView(settlement) : null, walletTransaction: canPay ? walletPayment(quote) : null });
  });

  app.post(
    "/api/quotes/:id/pay",
    asyncRoute(async (req, res) => {
      const { txHash } = req.body ?? {};
      if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        res.status(400).json({ error: { code: "BAD_REQUEST", message: "txHash (32-byte hex) is required" } });
        return;
      }
      if (!ctx.sim && !liveEnabled(ctx)) {
        res.status(409).json({ error: { code: "LIVE_DISABLED", message: "The mainnet settlement corridor is disabled." } });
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
      liveEnabled: liveEnabled(ctx),
      freelancer: { name: cfg.freelancer.name, country: cfg.freelancer.country },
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
  const host = process.env.HOST?.trim();
  const ready = () => console.log(`DalloPay Corridor Agent on port ${port} (${ctx.cfg.chainMode}, ${ctx.cfg.network.label})`);
  if (host) app.listen(port, host, ready);
  else app.listen(port, ready);
}
