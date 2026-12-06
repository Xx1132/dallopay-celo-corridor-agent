import { randomBytes } from "node:crypto";
import type { AppConfig } from "./config.js";
import { ChainWriteError, decodeErc20Transfer, type ChainClient, type SimChain } from "./chain.js";
import { hasTransfer, netTransfers } from "./transferEvidence.js";
import { formatAmount } from "./money.js";
import { isExpired, type Quote } from "./quote.js";
import { receiptHash, type CorridorReceipt } from "./receipt.js";
import type { Settlement, SettlementStep, Store } from "./store.js";
import type { SwapExecutor, SwapOutcome } from "./fx/swap.js";
import { verifyAttribution } from "./tag.js";
import { verifyPayment, type PaymentVerification } from "./verify.js";

/**
 * Corridor settlement: payment verified → FX → payout to the freelancer → receipt → anchor.
 *
 * Ordering rules that matter:
 * - The payment hash is consumed in the store *before* anything is sent. Two concurrent callers
 *   presenting the same transaction cannot both pass verification, because the second one sees the
 *   hash already used.
 * - The payout leaves only after verification passed; the amount is the quote's net, never a value
 *   recomputed from a live rate. The quote is the contract.
 * - The payout transaction is read back from the chain and decoded (recipient, amount, tag) before
 *   the receipt is built, so the receipt records what happened, not what we asked for.
 * - A failed anchor does not undo a paid settlement: the money moved, so the settlement stays
 *   `settled` and the anchor step is marked failed. The opposite — hiding a payout because a proof
 *   failed — would misstate what the freelancer actually received.
 */

export class SettlementError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus: number,
    readonly settlement?: Settlement
  ) {
    super(message);
    this.name = "SettlementError";
  }
}

const HTTP: Record<string, number> = {
  QUOTE_NOT_FOUND: 404,
  QUOTE_ALREADY_SETTLED: 409,
  TX_ALREADY_USED: 409,
  TERMS_TAMPERED: 409,
  QUOTE_EXPIRED: 410,
  TX_NOT_FOUND: 404,
  TX_PENDING: 409,
  QUOTE_PAYMENT_MISMATCH: 422,
  TX_REVERTED: 409,
  INSUFFICIENT_CONFIRMATIONS: 409,
  TOKEN_MISMATCH: 422,
  RECIPIENT_MISMATCH: 422,
  AMOUNT_MISMATCH: 422,
  PAYER_MISMATCH: 422,
  NOT_A_TRANSFER: 422,
  TRANSFER_EVENT_MISMATCH: 422,
  MISSING_ATTRIBUTION_TAG: 422,
  WRONG_ATTRIBUTION_TAG: 422,
  SWAP_FAILED: 502,
  INSUFFICIENT_FLOAT: 503,
  PAYOUT_FAILED: 502,
  PAYOUT_VERIFICATION_FAILED: 502,
};

export interface SettlementContext {
  cfg: AppConfig;
  store: Store;
  chain: ChainClient;
  sim?: SimChain;
  swap: SwapExecutor;
  now?: () => number;
  /**
   * How long to wait for the swap's credit to show in a balance read (rpc only). A read right after
   * the mined swap can come from a node a block behind: on 2026-12-06 forno answered 0 IDRX after the
   * swap that had credited 18,481.29 IDRX, and the payout stopped on INSUFFICIENT_FLOAT.
   */
  floatWait?: { tries: number; ms: number };
}

const FLOAT_WAIT = { tries: 10, ms: 2000 };

async function readFloat(ctx: SettlementContext, token: `0x${string}`, needed: bigint): Promise<bigint> {
  let float = await ctx.chain.balanceOf(token, ctx.cfg.agentAddress);
  const wait = ctx.floatWait ?? (ctx.chain.kind === "rpc" ? FLOAT_WAIT : { tries: 0, ms: 0 });
  for (let i = 0; float < needed && i < wait.tries; i++) {
    await new Promise(resolve => setTimeout(resolve, wait.ms));
    float = await ctx.chain.balanceOf(token, ctx.cfg.agentAddress);
  }
  return float;
}

/**
 * A settlement that stopped on INSUFFICIENT_FLOAT after a mined swap: the payment is consumed, the
 * swap is done, and no payout transaction exists (the stop happens before any payout is signed).
 * Presenting the same payment hash again finishes it from the payout step. Anything else that used
 * the hash — a payout that was broadcast, a receipt, another error — is never resumed.
 */
function stoppedBeforePayout(store: Store, quoteId: string, paymentTx: string): Settlement | null {
  for (const s of store.listSettlements()) {
    if (s.quote_id !== quoteId || s.status !== "rejected" || s.error?.code !== "INSUFFICIENT_FLOAT") continue;
    if (s.verification?.code !== "OK" || s.receipt || s.receipt_hash || s.anchor) continue;
    const payment = s.steps.find(x => x.id === "payment" && x.status === "done");
    const swap = s.steps.find(x => x.id === "swap" && x.status === "done");
    const payouts = s.steps.filter(x => x.id === "payout");
    if (payment?.tx_hash?.toLowerCase() !== paymentTx.toLowerCase() || !swap?.tx_hash) continue;
    if (payouts.length !== 1 || payouts[0].status !== "failed" || payouts[0].tx_hash) continue;
    return s;
  }
  return null;
}

async function resumeAfterSwap(ctx: SettlementContext, quote: Quote, settlement: Settlement): Promise<Settlement> {
  const now = () => ctx.now?.() ?? Date.now();
  const swapStep = settlement.steps.find(x => x.id === "swap" && x.status === "done")!;
  const swapTx = swapStep.tx_hash!;
  // What the swap returned is read from its mined receipt, not from the stored text.
  const swapReceipt = await ctx.chain.getTransactionReceipt(swapTx);
  const received = swapReceipt?.status === "success" ? netTransfers(swapReceipt.logs, quote.payout.token.address, ctx.cfg.agentAddress) : 0n;
  if (received < BigInt(quote.payout.amount_raw)) {
    throw new SettlementError("INSUFFICIENT_FLOAT", `swap ${swapTx} credited ${formatAmount(received, quote.payout.token.decimals)} ${quote.payout.token.symbol}, below the payout`, HTTP.INSUFFICIENT_FLOAT, settlement);
  }
  const swapOutcome: SwapOutcome = {
    txHash: swapTx,
    buyAmountRaw: received,
    source: swapStep.detail.match(/textile-rfq:[\w-]+/)?.[0] ?? "textile-rfq",
    simulated: false,
    tagVerified: swapStep.detail.includes("tag verified") ? true : null,
    note: "resumed from the payout step",
  };
  settlement.steps = settlement.steps.filter(x => x.id !== "payout");
  settlement.status = "pending";
  settlement.error = null;
  settlement.updated_at = new Date(now()).toISOString();
  ctx.store.saveSettlement(settlement);
  const payment = settlement.steps.find(x => x.id === "payment")!;
  // The stored observation is the verified payment as it was recorded ({ ...observed }).
  const observed = settlement.verification!.observed as unknown as NonNullable<PaymentVerification["observed"]>;
  return payAndAnchor(ctx, quote, settlement, observed, payment.tx_hash!, swapOutcome);
}

function step(s: Omit<SettlementStep, "at">, at: string): SettlementStep {
  return { ...s, at };
}

function newSettlement(quote: Quote, at: string): Settlement {
  return {
    id: `s_${randomBytes(6).toString("hex")}`,
    quote_id: quote.id,
    quote_ref: quote.quote_id,
    status: "pending",
    created_at: at,
    updated_at: at,
    steps: [
      step({ id: "quote", label: "Seller quote agreed", status: "done", tx_hash: null, detail: `${quote.payment.amount_display} ${quote.payment.token.symbol} → ${quote.payout.amount_display} ${quote.payout.token.symbol} to ${quote.payout.freelancer_name}` }, at),
    ],
    receipt: null,
    receipt_hash: null,
    anchor: null,
    verification: null,
    error: null,
  };
}

function reject(ctx: SettlementContext, settlement: Settlement, verification: PaymentVerification): SettlementError {
  const at = new Date(ctx.now?.() ?? Date.now()).toISOString();
  settlement.status = "rejected";
  settlement.updated_at = at;
  settlement.verification = {
    code: verification.code,
    detail: verification.detail,
    checks: verification.checks,
    observed: verification.observed ? { ...verification.observed } : undefined,
  };
  settlement.error = { code: verification.code, message: verification.detail };
  settlement.steps.push(
    step({ id: "payment", label: "Payment rejected", status: "failed", tx_hash: null, detail: `${verification.code}: ${verification.detail}` }, at)
  );
  ctx.store.saveSettlement(settlement);
  return new SettlementError(verification.code, verification.detail, HTTP[verification.code] ?? 422, settlement);
}

export interface SettleInput {
  quoteId: string;
  txHash: string;
}

export async function settleQuotePayment(ctx: SettlementContext, input: SettleInput): Promise<Settlement> {
  const now = () => ctx.now?.() ?? Date.now();
  const at = new Date(now()).toISOString();
  const quote = ctx.store.getQuote(input.quoteId);
  if (!quote) {
    throw new SettlementError("QUOTE_NOT_FOUND", `no quote ${input.quoteId}`, 404);
  }
  if (quote.status === "settled") {
    throw new SettlementError("QUOTE_ALREADY_SETTLED", `quote ${quote.id} is already settled`, 409);
  }
  if (ctx.store.isPaymentTxUsed(input.txHash)) {
    const stopped = stoppedBeforePayout(ctx.store, quote.id, input.txHash);
    if (stopped) return resumeAfterSwap(ctx, quote, stopped);
  }

  const settlement = newSettlement(quote, at);

  const verification = await verifyPayment({
    chain: ctx.chain,
    quote,
    txHash: input.txHash,
    usedTxHashes: new Set(ctx.store.listUsedPaymentTx()),
    settledQuoteIds: ctx.store.quoteIdsSettled(),
    minConfirmations: ctx.cfg.minConfirmations,
    now: now(),
  });

  if (!verification.ok) {
    if (["TX_PENDING", "TX_NOT_FOUND", "INSUFFICIENT_CONFIRMATIONS"].includes(verification.code) && ctx.chain.kind === "rpc") {
      throw new SettlementError(verification.code, verification.detail, HTTP[verification.code]);
    }
    throw reject(ctx, settlement, verification);
  }

  // Consume the payment hash before any value moves: a replay now fails on TX_ALREADY_USED even if
  // two requests are in flight at the same time.
  if (ctx.store.isPaymentTxUsed(input.txHash)) throw new SettlementError("TX_ALREADY_USED", "Payment already processed", 409, ctx.store.activeSettlement(quote.id) ?? undefined);
  const existing = ctx.store.activeSettlement(quote.id);
  if (existing) throw new SettlementError("QUOTE_ALREADY_SETTLED", "A payment has already been accepted for this quote", 409, existing);

  const observed = verification.observed!;
  settlement.verification = {
    code: "OK",
    detail: verification.detail,
    checks: verification.checks,
    observed: { ...observed },
  };
  settlement.steps.push(
    step(
      {
        id: "payment",
        label: "Payment verified on-chain",
        status: "done",
        tx_hash: input.txHash,
        detail: `${observed.amount_display} ${quote.payment.token.symbol} from ${observed.payer} · tag ${quote.attribution_tag} present · ${observed.confirmations} confirmation(s)`,
      },
      at
    )
  );
  ctx.store.claimPayment(input.txHash, settlement);

  const grossRaw = BigInt(quote.payout.amount_raw) + BigInt(quote.fx.fee_amount_raw);
  let swapOutcome;
  let broadcastSwapHash: string | null = null;
  try {
    swapOutcome = await ctx.swap.execute({
      sellToken: { symbol: quote.payment.token.symbol, address: quote.payment.token.address, decimals: quote.payment.token.decimals, verified: true },
      buyToken: { symbol: quote.payout.token.symbol, address: quote.payout.token.address, decimals: quote.payout.token.decimals, verified: true },
      sellAmountRaw: BigInt(quote.payment.amount_raw),
      // The floor is the payout, not the gross preview: the firm quote at payment time can come in
      // a few units under the preview taken when the quote was created. Requiring the full gross
      // would leave the buyer's USD₮ with the agent for any adverse move; requiring the net pays
      // the freelancer exactly as quoted and lets the fee absorb the difference. The receipt
      // records what the conversion actually returned (`received_amount_raw`).
      minBuyAmountRaw: BigInt(quote.payout.amount_raw),
      quotedBuyAmountRaw: grossRaw,
      agent: ctx.cfg.agentAddress,
      onSwapBroadcast(hash) {
        broadcastSwapHash = hash;
        settlement.steps.push(step({ id: "swap", label: "FX conversion broadcast", status: "pending", tx_hash: hash, detail: "Awaiting the mined conversion" }, new Date(now()).toISOString()));
        ctx.store.saveSettlement(settlement);
      },
    });
  } catch (err) {
    const message = (err as Error).message;
    settlement.status = "rejected";
    settlement.updated_at = new Date(now()).toISOString();
    settlement.error = { code: "SWAP_FAILED", message };
    settlement.steps = settlement.steps.filter(s => s.id !== "swap");
    settlement.steps.push(
      step({ id: "swap", label: "FX conversion requires review", status: "failed", tx_hash: broadcastSwapHash, detail: message }, settlement.updated_at)
    );
    ctx.store.saveSettlement(settlement);
    throw new SettlementError("SWAP_FAILED", message, HTTP.SWAP_FAILED, settlement);
  }

  settlement.steps = settlement.steps.filter(s => s.id !== "swap");
  settlement.steps.push(
    step(
      {
        id: "swap",
        label: swapOutcome.simulated ? "FX conversion (simulated corridor)" : "FX conversion on Textile FX",
        status: "done",
        tx_hash: swapOutcome.txHash,
        detail: `${quote.fx.effective_rate} · gross ${formatAmount(grossRaw, quote.payout.token.decimals)} ${quote.payout.token.symbol} · ${swapOutcome.source}${swapOutcome.tagVerified ? " · tag verified" : ""} · ${swapOutcome.note}`,
      },
      new Date(now()).toISOString()
    )
  );
  ctx.store.saveSettlement(settlement);
  return payAndAnchor(ctx, quote, settlement, observed, input.txHash, swapOutcome);
}

async function payAndAnchor(
  ctx: SettlementContext,
  quote: Quote,
  settlement: Settlement,
  observed: NonNullable<PaymentVerification["observed"]>,
  paymentTx: string,
  swapOutcome: SwapOutcome
): Promise<Settlement> {
  const now = () => ctx.now?.() ?? Date.now();
  // Payout: exactly the quoted net amount, to the quoted wallet.
  const payoutAmount = BigInt(quote.payout.amount_raw);
  const float = await readFloat(ctx, quote.payout.token.address, payoutAmount);
  if (float < payoutAmount) {
    const message = `agent holds ${formatAmount(float, quote.payout.token.decimals)} ${quote.payout.token.symbol}, needs ${quote.payout.amount_display} for the payout`;
    settlement.status = "rejected";
    settlement.updated_at = new Date(now()).toISOString();
    settlement.error = { code: "INSUFFICIENT_FLOAT", message };
    settlement.steps.push(
      step({ id: "payout", label: "Payout not sent", status: "failed", tx_hash: null, detail: message }, settlement.updated_at)
    );
    ctx.store.saveSettlement(settlement);
    throw new SettlementError("INSUFFICIENT_FLOAT", message, HTTP.INSUFFICIENT_FLOAT, settlement);
  }

  // The payout hash is written to disk as soon as it exists. If the process stops during the
  // confirmation wait, the record still names the transfer that may already have paid the freelancer.
  let payoutHash: `0x${string}`;
  let broadcastPayoutHash: `0x${string}` | null = null;
  try {
    const res = await ctx.chain.transferErc20({
      token: quote.payout.token.address,
      to: quote.payout.to,
      amount: payoutAmount,
      from: ctx.cfg.agentAddress,
      onBroadcast(hash) {
        broadcastPayoutHash = hash;
        settlement.steps.push(step({ id: "payout", label: "Payout broadcast", status: "pending", tx_hash: hash, detail: "Awaiting the mined payout. Reconcile this hash before any manual payout." }, new Date(now()).toISOString()));
        ctx.store.saveSettlement(settlement);
      },
    });
    payoutHash = res.hash;
  } catch (err) {
    const message = (err as Error).message;
    settlement.status = "rejected";
    settlement.updated_at = new Date(now()).toISOString();
    settlement.error = { code: "PAYOUT_FAILED", message };
    settlement.steps = settlement.steps.filter(s => s.id !== "payout");
    settlement.steps.push(
      step({ id: "payout", label: "Payout requires review", status: "failed", tx_hash: (err instanceof ChainWriteError ? err.txHash : undefined) ?? broadcastPayoutHash, detail: message }, settlement.updated_at)
    );
    ctx.store.saveSettlement(settlement);
    throw new SettlementError("PAYOUT_FAILED", message, HTTP.PAYOUT_FAILED, settlement);
  }
  settlement.steps = settlement.steps.filter(s => s.id !== "payout");

  // Read the payout back: recipient, amount and tag, from the chain.
  const payoutTx = await ctx.chain.getTransaction(payoutHash);
  const payoutTransfer = payoutTx ? decodeErc20Transfer(payoutTx.input) : null;
  const payoutTag = payoutTx ? verifyAttribution(payoutTx.input, quote.attribution_tag) : null;
  const payoutReceipt = await ctx.chain.getTransactionReceipt(payoutHash);
  const payoutOk =
    payoutReceipt?.status === "success" &&
    hasTransfer(payoutReceipt.logs, quote.payout.token.address, ctx.cfg.agentAddress, quote.payout.to, payoutAmount) &&
    payoutTransfer !== null &&
    payoutTx !== null &&
    payoutTransfer.to.toLowerCase() === quote.payout.to.toLowerCase() &&
    payoutTransfer.amount === payoutAmount &&
    payoutTx.to?.toLowerCase() === quote.payout.token.address.toLowerCase() &&
    (payoutTag?.ok ?? false);

  if (!payoutOk) {
    const message = `payout ${payoutHash} does not match the quote (to/amount/token/tag): ${JSON.stringify({
      to: payoutTransfer?.to ?? null,
      amount: payoutTransfer?.amount.toString() ?? null,
      tag: payoutTag?.reason ?? null,
    })}`;
    settlement.status = "rejected";
    settlement.updated_at = new Date(now()).toISOString();
    settlement.error = { code: "PAYOUT_VERIFICATION_FAILED", message };
    settlement.steps.push(
      step({ id: "payout", label: "Payout could not be verified", status: "failed", tx_hash: payoutHash, detail: message }, settlement.updated_at)
    );
    ctx.store.saveSettlement(settlement);
    throw new SettlementError("PAYOUT_VERIFICATION_FAILED", message, HTTP.PAYOUT_VERIFICATION_FAILED, settlement);
  }

  settlement.steps.push(
    step(
      {
        id: "payout",
        label: "Paid to the freelancer's own wallet",
        status: "done",
        tx_hash: payoutHash,
        detail: `${quote.payout.amount_display} ${quote.payout.token.symbol} → ${quote.payout.to} · tag verified`,
      },
      new Date(now()).toISOString()
    )
  );

  const receipt = buildReceipt(
    ctx.cfg,
    quote,
    observed,
    paymentTx,
    swapOutcome.txHash,
    swapOutcome.simulated,
    swapOutcome.source,
    swapOutcome.tagVerified,
    swapOutcome.buyAmountRaw,
    payoutHash
  );
  const hash = receiptHash(receipt);
  settlement.receipt = receipt;
  settlement.receipt_hash = hash;
  settlement.steps.push(
    step(
      {
        id: "receipt",
        label: "Receipt built",
        status: "done",
        tx_hash: null,
        detail: `keccak256 over the canonical JSON = ${hash}`,
      },
      new Date(now()).toISOString()
    )
  );
  ctx.store.saveSettlement(settlement);

  // Anchor. Failure here leaves the settlement settled and the anchor marked failed.
  try {
    const anchor = await ctx.chain.anchorReceipt({
      receiptHash: hash,
      quoteId: quote.quote_id,
      payer: observed.payer as `0x${string}`,
      payTo: quote.payout.to,
      usdAmountRaw: BigInt(quote.payment.amount_raw),
      payoutAmountRaw: payoutAmount,
      flowId: settlement.id,
    });
    const anchorTx = await ctx.chain.getTransaction(anchor.hash);
    const anchorTag = verifyAttribution(anchorTx?.input ?? null, quote.attribution_tag);
    settlement.anchor = {
      registry: (ctx.sim?.registryAddress ?? ctx.cfg.registryAddress ?? "").toString(),
      tx_hash: anchor.hash,
      anchored: true,
      code: quote.attribution_tag,
      tag_verified: anchorTag.ok,
    };
    settlement.steps.push(
      step(
        {
          id: "anchor",
          label: "Receipt anchored",
          status: "done",
          tx_hash: anchor.hash,
          detail: `ReceiptRegistry.anchorReceipt · tag ${anchorTag.ok ? "verified in calldata" : "NOT verified"} · quote locked against a second receipt`,
        },
        new Date(now()).toISOString()
      )
    );
  } catch (err) {
    settlement.anchor = {
      registry: (ctx.sim?.registryAddress ?? ctx.cfg.registryAddress ?? "").toString(),
      tx_hash: err instanceof ChainWriteError ? err.txHash ?? null : null,
      anchored: false,
      code: quote.attribution_tag,
      tag_verified: null,
    };
    settlement.steps.push(
      step(
        {
          id: "anchor",
          label: "Receipt not anchored",
          status: "failed",
          tx_hash: settlement.anchor.tx_hash,
          detail: (err as Error).message,
        },
        new Date(now()).toISOString()
      )
    );
  }

  settlement.status = "settled";
  settlement.updated_at = new Date(now()).toISOString();
  ctx.store.saveSettlement(settlement);

  quote.status = "settled";
  ctx.store.saveQuote(quote);
  return settlement;
}

function buildReceipt(
  cfg: AppConfig,
  quote: Quote,
  observed: NonNullable<PaymentVerification["observed"]>,
  paymentTx: string,
  swapTx: string | null,
  swapSimulated: boolean,
  swapSource: string,
  swapTagVerified: boolean | null,
  actualBuyAmount: bigint,
  payoutHash: string
): CorridorReceipt {
  return {
    version: "dallopay.corridor-receipt/1",
    quote_id: quote.id,
    quote_hash: quote.quote_id,
    network: {
      name: cfg.network.label,
      chain_id: cfg.network.chainId,
      mode: swapSimulated ? "simulated" : "onchain",
    },
    agent: { name: cfg.agentName, wallet: cfg.agentAddress },
    freelancer: {
      name: quote.payout.freelancer_name,
      country: quote.payout.freelancer_country,
      wallet: quote.payout.to,
    },
    payment: {
      token: { symbol: quote.payment.token.symbol, address: quote.payment.token.address, decimals: quote.payment.token.decimals },
      amount_raw: observed.amount_raw,
      amount_display: observed.amount_display,
      payer: observed.payer,
      pay_to: observed.to,
      tx_hash: paymentTx,
      block_number: observed.block_number,
      tag_verified: true,
      attribution_codes: observed.attribution_codes,
    },
    fx: {
      source: `${swapSource} (${quote.fx.source})`,
      sell_token: quote.fx.sell_token,
      buy_token: quote.fx.buy_token,
      rate_ray: quote.fx.rate_ray ?? "",
      gross_amount_raw: (BigInt(quote.payout.amount_raw) + BigInt(quote.fx.fee_amount_raw)).toString(),
      fee_bps: quote.fx.fee_bps,
      fee_amount_raw: quote.fx.fee_amount_raw,
      net_amount_raw: quote.payout.amount_raw,
      received_amount_raw: actualBuyAmount.toString(),
      executed: true,
      simulated: swapSimulated,
      tx_hash: swapTx,
      tag_verified: swapTagVerified,
    },
    payout: {
      token: { symbol: quote.payout.token.symbol, address: quote.payout.token.address, decimals: quote.payout.token.decimals },
      amount_raw: quote.payout.amount_raw,
      amount_display: quote.payout.amount_display,
      from: cfg.agentAddress,
      to: quote.payout.to,
      tx_hash: payoutHash,
      tag_verified: true,
    },
    attribution: {
      tag: quote.attribution_tag,
      verified_in: { payment: true, swap: swapTagVerified, payout: true },
    },
    created_at: new Date().toISOString(),
  };
}
