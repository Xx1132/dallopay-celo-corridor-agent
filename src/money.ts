import { formatUnits, parseUnits } from "viem";

/** Parse a decimal string ("0.05") into raw units for the given decimals. */
export function parseAmount(value: string, decimals: number): bigint {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`invalid amount ${JSON.stringify(value)} — expected a positive decimal string`);
  }
  return parseUnits(trimmed, decimals);
}

/** Render raw units as a decimal string, trimming trailing zeros. */
export function formatAmount(raw: bigint, decimals: number): string {
  const s = formatUnits(raw, decimals);
  if (!s.includes(".")) return s;
  return s.replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * Multiply a raw amount by a ray (1e27) rate, rounding down.
 * This is the same integer maths a DEX/quote engine uses, so both sides of a quote can
 * reproduce the number from (sellAmount, rateRay) alone.
 */
export function applyRateRay(amountRaw: bigint, rateRay: bigint): bigint {
  const RAY = 10n ** 27n;
  return (amountRaw * rateRay) / RAY;
}

export function bpsOf(amountRaw: bigint, bps: number): bigint {
  return (amountRaw * BigInt(bps)) / 10_000n;
}
