/**
 * Textile FX v2 RFQ client.
 *
 * Endpoints (docs.textilecredit.com/api/v2/rfq):
 *   GET  /rfq/levels?chainId=…            public maker levels
 *   POST /rfq/preview                     indicative price, no auth, no taker
 *   POST /rfq/request                     firm quote; needs `taker` (+ takerProof unless an API key)
 *   POST /rfq/{id}/submit                 report the broadcast swap tx (X-Rfq-Claim)
 *   GET  /rfq/{id}                        track it to settlement (X-Rfq-Claim)
 *
 * The client is written against that contract and is exercised in two ways in this repo:
 *  - `test/textile.test.ts` runs every call against a local HTTP stub that replays the documented
 *    shapes, so request bodies, headers and parsing are covered without the network;
 *  - `npm run fx:preview` calls the live `preview` endpoint on Celo mainnet (read-only, no wallet,
 *    no funds) and writes the answer to docs/textile-preview.json.
 *
 * A firm quote is deliberately *not* requested against production: it locks maker inventory for a
 * `taker` wallet that must actually hold the sell token, and this build has no funded mainnet
 * wallet. That step is the user's to authorise (see README, "Run a real conversion").
 */

export interface TextilePreviewResult {
  status: "preview" | "no_quote";
  sellAmount: bigint | null;
  buyAmount: bigint | null;
  feeAmount: bigint | null;
  takerPays: bigint | null;
  rateRay: bigint | null;
  availableSellAmount: bigint | null;
  reason: string | null;
  raw: unknown;
}

export interface TextileQuoteBody {
  sellAmount: bigint;
  buyAmount: bigint;
  feeAmount: bigint;
  takerPays: bigint;
  rateRay: bigint;
  expiresAt: string;
  orderDeadline: string | null;
  reactor: string | null;
  taker: string | null;
}

export interface TextileFirmQuote {
  rfqId: string;
  claimToken: string;
  status: string;
  quote: TextileQuoteBody;
  transactions: {
    approval: { to: string; data: string; value: string; chainId: number } | null;
    swap: { to: string; data: string; value: string; chainId: number };
  };
  raw: unknown;
}

export interface TakerProof {
  nonce: `0x${string}`;
  issuedAt: number;
  signature: `0x${string}`;
}

export class TextileError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = "TextileError";
  }
}

export interface TextileClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  apiKey?: string;
}

function toBig(value: unknown): bigint | null {
  if (value === undefined || value === null) return null;
  try {
    return BigInt(String(value));
  } catch {
    return null;
  }
}

export class TextileClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;

  constructor(opts: TextileClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://api.textilecredit.com/v2").replace(/\/$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 75_000;
    this.apiKey = opts.apiKey;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", ...extra };
    if (this.apiKey) h.Authorization = `Bearer ${this.apiKey}`;
    return h;
  }

  private async call<T>(path: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers: this.headers((init.headers as Record<string, string>) ?? {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new TextileError(
        `Textile FX request failed: ${(err as Error).message}`,
        0,
        "network_error",
        undefined
      );
    }
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text };
    }
    if (!res.ok) {
      const err = body?.error ?? {};
      throw new TextileError(
        `Textile FX ${path} → HTTP ${res.status} ${err.code ?? err.reason ?? ""}`.trim(),
        res.status,
        String(err.code ?? err.reason ?? `http_${res.status}`),
        body
      );
    }
    return body as T;
  }

  /** Maker levels for a chain — public, no auth. */
  async levels(chainId: number): Promise<unknown> {
    return this.call(`/rfq/levels?chainId=${chainId}`, { method: "GET" });
  }

  /** Indicative price. No wallet, no signature, no reserved liquidity. */
  async preview(input: {
    chainId: number;
    sellToken: string;
    buyToken: string;
    sellAmount?: bigint;
    buyAmount?: bigint;
  }): Promise<TextilePreviewResult> {
    const body: Record<string, unknown> = {
      chainId: input.chainId,
      sellToken: input.sellToken,
      buyToken: input.buyToken,
    };
    if (input.sellAmount !== undefined) body.sellAmount = input.sellAmount.toString();
    if (input.buyAmount !== undefined) body.buyAmount = input.buyAmount.toString();
    if (input.sellAmount === undefined && input.buyAmount === undefined) {
      throw new Error("preview needs exactly one of sellAmount or buyAmount");
    }

    const res = await this.call<{ data: any }>("/rfq/preview", { method: "POST", body: JSON.stringify(body) });
    const d = res.data ?? {};
    return {
      status: d.status === "preview" ? "preview" : "no_quote",
      sellAmount: toBig(d.sellAmount),
      buyAmount: toBig(d.buyAmount),
      feeAmount: toBig(d.feeAmount),
      takerPays: toBig(d.takerPays),
      rateRay: toBig(d.rateRay),
      availableSellAmount: toBig(d.availableSellAmount),
      reason: d.reason ?? d.reasons?.[0] ?? null,
      raw: res,
    };
  }

  /**
   * Firm quote. Needs a `taker` wallet; without an API key the first call also needs a
   * `takerProof` signing TakerControl. The server may answer 401 proof_of_control_required, so the
   * caller passes a proof factory and we retry once — the documented flow.
   */
  async requestFirm(input: {
    chainId: number;
    sellToken: string;
    buyToken: string;
    sellAmount?: bigint;
    buyAmount?: bigint;
    taker: string;
    makeProof?: () => Promise<TakerProof>;
  }): Promise<TextileFirmQuote> {
    const body: Record<string, unknown> = {
      chainId: input.chainId,
      sellToken: input.sellToken,
      buyToken: input.buyToken,
      taker: input.taker,
    };
    if (input.sellAmount !== undefined) body.sellAmount = input.sellAmount.toString();
    if (input.buyAmount !== undefined) body.buyAmount = input.buyAmount.toString();

    const send = (extra: Record<string, unknown> = {}) =>
      this.call<{ data: any }>("/rfq/request", { method: "POST", body: JSON.stringify({ ...body, ...extra }) });

    let res: { data: any };
    try {
      res = await send();
    } catch (err) {
      const te = err as TextileError;
      const reason = (te.details as any)?.error?.details?.reason;
      if (te.status === 401 && reason === "proof_of_control_required" && input.makeProof) {
        res = await send({ takerProof: await input.makeProof() });
      } else {
        throw err;
      }
    }

    const d = res.data ?? {};
    const q = d.quote ?? {};
    const tx = d.transactions ?? {};
    if (!d.rfqId || !d.claimToken || !q.sellAmount || !tx.swap) {
      throw new TextileError("Textile FX returned a quote without rfqId/claimToken/transactions.swap", 200, "malformed_quote", res);
    }
    return {
      rfqId: d.rfqId,
      claimToken: d.claimToken,
      status: d.status ?? "quoted",
      quote: {
        sellAmount: toBig(q.sellAmount)!,
        buyAmount: toBig(q.buyAmount)!,
        feeAmount: toBig(q.feeAmount) ?? 0n,
        takerPays: toBig(q.takerPays)!,
        rateRay: toBig(q.rateRay) ?? 0n,
        expiresAt: String(q.expiresAt ?? ""),
        orderDeadline: q.orderDeadline ? String(q.orderDeadline) : null,
        reactor: q.reactor ?? null,
        taker: q.taker ?? null,
      },
      transactions: {
        approval: tx.approval ?? null,
        swap: tx.swap,
      },
      raw: res,
    };
  }

  /** Report the broadcast swap transaction. Needs the RFQ's claim token. */
  async submit(rfqId: string, claimToken: string, txHash: string): Promise<unknown> {
    return this.call(`/rfq/${encodeURIComponent(rfqId)}/submit`, {
      method: "POST",
      headers: { "X-Rfq-Claim": claimToken },
      body: JSON.stringify({ txHash }),
    });
  }

  /** Poll a quote/RFQ to settlement. */
  async status(rfqId: string, claimToken: string): Promise<unknown> {
    return this.call(`/rfq/${encodeURIComponent(rfqId)}`, {
      method: "GET",
      headers: { "X-Rfq-Claim": claimToken },
    });
  }
}
