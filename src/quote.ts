import { randomBytes } from "node:crypto";
import { keccak256, toHex } from "viem";
import type { AppConfig } from "./config.js";
import type { RateQuote } from "./fx/rates.js";
import { RateError } from "./fx/rates.js";
import { formatAmount, parseAmount, bpsOf } from "./money.js";
import type { Address, TokenRef } from "./networks.js";
import { canonicalJson } from "./receipt.js";

/**
 * A seller quote.
 *
 * The seller (this agent) is asked to pay a named freelancer a local stablecoin amount, for a
 * client who pays in USD₮. The quote freezes, for its lifetime:
 *   - how much USD₮ must arrive, at which token address, at which deposit address,
 *   - which local token leaves, from which address, to which freelancer wallet,
 *   - the FX source and the exact gross/net numbers,
 * so a buyer agent can check every one of them on-chain and refuse anything that differs.
 *
 * `terms_hash` is keccak256 over those terms. Anyone holding the quote can recompute it and see
 * that the terms they were shown are the terms that were signed into the receipt.
 */

export interface TokenTerms {
  symbol: string;
  address: Address;
  decimals: number;
}

export interface Quote {
  id: string;
  quote_id: `0x${string}`;
  status: "open" | "settled" | "rejected";
  created_at: string;
  expires_at: string;
  chain: { name: string; chain_id: number; simulated: boolean };
  payment: {
    token: TokenTerms;
    amount_raw: string;
    amount_display: string;
    deposit_address: Address;
  };
  payout: {
    token: TokenTerms;
    amount_raw: string;
    amount_display: string;
    to: Address;
    freelancer_name: string;
    freelancer_country: string;
  };
  fx: {
    source: RateQuote["source"];
    sell_token: string;
    buy_token: string;
    rate_ray: string | null;
    effective_rate: string;
    as_of: string;
    note: string;
    fee_bps: number;
    fee_amount_raw: string;
  };
  payer: Address | null;
  attribution_tag: string;
  terms_hash: `0x${string}`;
  payment_url: string;
  minimums: { corridor_floor_raw: string | null; note: string };
}

export interface CreateQuoteInput {
  amountUsd: string;
  freelancer?: { name: string; country: string; wallet: Address };
  /** Resolved local token for this network (or the demo token on the simulated ledger). */
  local: TokenRef;
  payer?: Address;
  ttlSeconds?: number;
  fx: RateQuote;
}

function tokenTerms(t: TokenRef): TokenTerms {
  return { symbol: t.symbol, address: t.address, decimals: t.decimals };
}

/** The exact object the terms hash commits to. */
export function quoteTerms(q: Quote): Record<string, unknown> {
  return {
    version: "dallopay.corridor-quote/1",
    quote_id: q.quote_id,
    chain_id: q.chain.chain_id,
    payment: {
      token: q.payment.token.address,
      amount_raw: q.payment.amount_raw,
      deposit_address: q.payment.deposit_address,
    },
    payout: {
      token: q.payout.token.address,
      net_amount_raw: q.payout.amount_raw,
      to: q.payout.to,
    },
    fx: {
      source: q.fx.source,
      sell_token: q.fx.sell_token,
      buy_token: q.fx.buy_token,
      fee_bps: q.fx.fee_bps,
      fee_amount_raw: q.fx.fee_amount_raw,
    },
    payer: q.payer,
    expires_at: q.expires_at,
    attribution_tag: q.attribution_tag,
  };
}

export function termsHash(q: Quote): `0x${string}` {
  return keccak256(toHex(canonicalJson(quoteTerms(q))));
}

export function createQuote(cfg: AppConfig, input: CreateQuoteInput): Quote {
  const local = input.local;
  const usdt = cfg.network.usdt;
  const sellAmountRaw = parseAmount(input.amountUsd, usdt.decimals);
  if (sellAmountRaw <= 0n) throw new Error("amountUsd must be positive");

  const feeAmountRaw = bpsOf(input.fx.buyAmountRaw, cfg.feeBps);
  const netLocalRaw = input.fx.buyAmountRaw - feeAmountRaw;
  if (netLocalRaw <= 0n) throw new Error("quote nets to zero after fees");

  const id = `q_${randomBytes(6).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? cfg.quoteTtlSeconds) * 1000).toISOString();
  const freelancer = input.freelancer ?? cfg.freelancer;

  const quoteId = keccak256(
    toHex(
      canonicalJson({
        id,
        created_at: createdAt,
        deposit: cfg.agentAddress,
        amount_raw: sellAmountRaw.toString(),
        to: freelancer.wallet,
        chain: cfg.network.chainId,
      })
    )
  );

  const quote: Quote = {
    id,
    quote_id: quoteId,
    status: "open",
    created_at: createdAt,
    expires_at: expiresAt,
    chain: { name: cfg.network.label, chain_id: cfg.network.chainId, simulated: cfg.chainMode === "sim" },
    payment: {
      token: tokenTerms(usdt),
      amount_raw: sellAmountRaw.toString(),
      amount_display: formatAmount(sellAmountRaw, usdt.decimals),
      deposit_address: cfg.agentAddress,
    },
    payout: {
      token: tokenTerms(local),
      amount_raw: netLocalRaw.toString(),
      amount_display: formatAmount(netLocalRaw, local.decimals),
      to: freelancer.wallet,
      freelancer_name: freelancer.name,
      freelancer_country: freelancer.country,
    },
    fx: {
      source: input.fx.source,
      sell_token: usdt.address,
      buy_token: local.address,
      rate_ray: input.fx.rateRay,
      effective_rate: input.fx.effectiveRate,
      as_of: input.fx.asOf,
      note: input.fx.note,
      fee_bps: cfg.feeBps,
      fee_amount_raw: feeAmountRaw.toString(),
    },
    payer: input.payer ?? null,
    attribution_tag: cfg.attributionTag,
    terms_hash: `0x${"0".repeat(64)}`,
    payment_url: `${cfg.publicUrl}/pay/${id}`,
    minimums: {
      corridor_floor_raw: "1000000",
      note: "Textile FX enforces a $1 notional floor on firm quotes (levels: minSellAmount 1000000). A preview below it still prices, but a firm request below it is refused.",
    },
  };
  quote.terms_hash = termsHash(quote);
  return quote;
}

export function verifyQuoteTerms(q: Quote): boolean {
  return termsHash(q).toLowerCase() === q.terms_hash.toLowerCase();
}

export function isExpired(q: Quote, now = Date.now()): boolean {
  return new Date(q.expires_at).getTime() <= now;
}
