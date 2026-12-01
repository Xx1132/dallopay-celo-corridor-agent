import { keccak256, toHex } from "viem";
import type { Address } from "./networks.js";

/**
 * The receipt is the product.
 *
 * A corridor payout touches three or four transactions (payment, FX swap, payout, optional
 * registry anchor). The receipt is one canonical JSON document that lists all of them, so a
 * freelancer, a client or a judge can re-hash it and compare the value anchored on Celo.
 *
 * Rules that keep the hash meaningful:
 * - `canonicalJson` sorts object keys at every level and drops whitespace. Writer and verifier both
 *   use this one function; there is no second serializer anywhere in the repo.
 * - The anchor transaction hash is *not* part of the receipt: the anchor commits to the receipt,
 *   so putting its own hash inside would be circular. It lives on the settlement record instead.
 * - Simulated fields are marked (`network.mode`, `fx.simulated`) so a demo receipt can never be
 *   mistaken for an on-chain one.
 */

export interface TokenAmount {
  symbol: string;
  address: Address | string;
  decimals: number;
  amount_raw: string;
  amount_display: string;
}

export interface CorridorReceipt {
  version: "dallopay.corridor-receipt/1";
  quote_id: string;
  quote_hash: `0x${string}`;
  network: {
    name: string;
    chain_id: number;
    mode: "simulated" | "onchain";
  };
  agent: { name: string; wallet: Address | string };
  freelancer: { name: string; country: string; wallet: Address | string };
  payment: {
    token: { symbol: string; address: string; decimals: number };
    amount_raw: string;
    amount_display: string;
    payer: Address | string;
    pay_to: Address | string;
    tx_hash: string;
    block_number: string;
    tag_verified: boolean;
    attribution_codes: string[];
  };
  fx: {
    source: string;
    sell_token: string;
    buy_token: string;
    rate_ray: string;
    gross_amount_raw: string;
    received_amount_raw?: string;
    fee_bps: number;
    fee_amount_raw: string;
    net_amount_raw: string;
    executed: boolean;
    simulated: boolean;
    tx_hash: string | null;
    tag_verified: boolean | null;
  };
  payout: {
    token: { symbol: string; address: string; decimals: number };
    amount_raw: string;
    amount_display: string;
    from: Address | string;
    to: Address | string;
    tx_hash: string;
    tag_verified: boolean;
  };
  attribution: {
    tag: string;
    verified_in: { payment: boolean; swap: boolean | null; payout: boolean };
  };
  created_at: string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify(value.toString());
    if (value === undefined) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function receiptHash(receipt: CorridorReceipt | Record<string, unknown>): `0x${string}` {
  return keccak256(toHex(canonicalJson(receipt)));
}

export interface ReceiptVerification {
  recomputedHash: `0x${string}`;
  expectedHash: `0x${string}`;
  matches: boolean;
  canonical: string;
}

export function verifyReceiptDocument(doc: unknown, expectedHash: `0x${string}`): ReceiptVerification {
  const recomputedHash = receiptHash(doc as Record<string, unknown>);
  return {
    recomputedHash,
    expectedHash,
    matches: recomputedHash.toLowerCase() === expectedHash.toLowerCase(),
    canonical: canonicalJson(doc),
  };
}
