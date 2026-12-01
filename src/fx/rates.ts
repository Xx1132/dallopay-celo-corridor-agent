import { formatAmount } from "../money.js";
import type { TokenRef } from "../networks.js";
import { TextileClient, TextileError } from "./textile.js";

/**
 * Where a quote's FX number comes from.
 *
 * A seller quote is a promise to pay a specific amount of a local stablecoin, so the rate source is
 * part of the terms and is stored on the quote and inside the receipt (`fx.source`).
 *
 * Two providers ship here:
 *  - `IndicativeRates` — a fixed table captured from the live Textile FX preview. Offline, and
 *    explicitly labelled "indicative": it is the price we saw, not a dealable price.
 *  - `TextilePreviewRates` — asks the live Textile FX preview for this exact size (no wallet, no
 *    reserved liquidity). Used when FX_SOURCE=textile-preview and the network has a corridor.
 *
 * A firm, executable quote (POST /rfq/request) is a separate, deliberate step: it locks maker
 * inventory for a funded taker wallet. `TextileClient.requestFirm` implements it; the settlement
 * pipeline calls it only in live mode, which this build does not run (README: "Run a real
 * conversion").
 */

export class RateError extends Error {
  constructor(
    message: string,
    readonly code: "no_quote" | "unsupported_token" | "rate_source_unavailable"
  ) {
    super(message);
    this.name = "RateError";
  }
}

export interface RateRequest {
  chainId: number;
  usdt: TokenRef;
  local: TokenRef;
  sellAmountRaw: bigint;
}

export interface RateQuote {
  /** Stored verbatim on the quote and in the receipt. */
  source: "indicative-table" | "textile-preview";
  buyAmountRaw: bigint;
  /** Price as returned by the source (1e27 ray), when it gives one. Provenance only. */
  rateRay: string | null;
  /** Human-readable "1 USD₮ = x IDRX", computed from the two raw amounts. */
  effectiveRate: string;
  asOf: string;
  note: string;
}

export interface RateProvider {
  readonly source: RateQuote["source"];
  quote(req: RateRequest): Promise<RateQuote>;
}

function effectiveRate(sellRaw: bigint, sellDec: number, buyRaw: bigint, buyDec: number): string {
  const sell = Number(formatAmount(sellRaw, sellDec));
  const buy = Number(formatAmount(buyRaw, buyDec));
  if (!sell) return "n/a";
  return `1 ${"USD₮"} = ${(buy / sell).toLocaleString("en-US", { maximumFractionDigits: 6 })}`;
}

/** Units of each local stablecoin per 1 USD₮, as observed on the live Textile FX preview. */
const OBSERVED_LEVELS: Record<string, { unitsPerUsd: string; observedAt: string; size: string; result: string }> = {
  IDRX: {
    unitsPerUsd: "18439.02",
    observedAt: "2026-12-01T09:21:00Z",
    size: "1 USD₮",
    result: "18439.02 IDRX",
  },
};

export class IndicativeRates implements RateProvider {
  readonly source = "indicative-table" as const;

  async quote(req: RateRequest): Promise<RateQuote> {
    const row = OBSERVED_LEVELS[req.local.symbol];
    if (!row) {
      throw new RateError(
        `no indicative rate for ${req.local.symbol}: the bundled table only covers ${Object.keys(OBSERVED_LEVELS).join(", ")}`,
        "unsupported_token"
      );
    }
    // buyAmount is derived with integer maths from the observed price so both sides can reproduce it.
    // The bundled demo token retains its six-decimal illustrative fixture.
    const unitsPerUsd = req.local.verified ? row.unitsPerUsd : "1.843902";
    const [whole, frac = ""] = unitsPerUsd.split(".");
    const scale = 10n ** BigInt(frac.length);
    const unitsPerUsdScaled = BigInt(whole) * scale + BigInt(frac);
    const buyAmountRaw = (req.sellAmountRaw * unitsPerUsdScaled * 10n ** BigInt(req.local.decimals)) / (scale * 10n ** BigInt(req.usdt.decimals));
    return {
      source: this.source,
      buyAmountRaw,
      rateRay: null,
      effectiveRate: effectiveRate(req.sellAmountRaw, req.usdt.decimals, buyAmountRaw, req.local.decimals),
      asOf: row.observedAt,
      note: !req.local.verified ? "Illustrative rate for the simulated token" : `indicative: ${row.size} → ${row.result} was the last live Textile FX preview we captured; not a dealable quote`,
    };
  }
}

export class TextilePreviewRates implements RateProvider {
  readonly source = "textile-preview" as const;
  constructor(private readonly client: TextileClient) {}

  async quote(req: RateRequest): Promise<RateQuote> {
    let res;
    try {
      res = await this.client.preview({
        chainId: req.chainId,
        sellToken: req.usdt.address,
        buyToken: req.local.address,
        sellAmount: req.sellAmountRaw,
      });
    } catch (err) {
      if (err instanceof TextileError) {
        throw new RateError(`Textile FX preview failed: ${err.message}`, "rate_source_unavailable");
      }
      throw err;
    }
    if (res.status !== "preview" || !res.buyAmount) {
      throw new RateError(`Textile FX returned no_quote${res.reason ? `: ${res.reason}` : ""}`, "no_quote");
    }
    return {
      source: this.source,
      buyAmountRaw: res.buyAmount,
      rateRay: res.rateRay !== null ? res.rateRay.toString() : null,
      effectiveRate: effectiveRate(req.sellAmountRaw, req.usdt.decimals, res.buyAmount, req.local.decimals),
      asOf: new Date().toISOString(),
      note: "indicative price from the live Textile FX preview (/v2/rfq/preview); previews are not promises",
    };
  }
}
