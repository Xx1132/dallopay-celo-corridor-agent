/**
 * Funding the Celo wallets from Base USDC through Relay (https://relay.link).
 *
 * Why this route (checked on 2026-12-06 with live quotes):
 * - Relay quotes Base USDC → Celo USD₮ and Base USDC → native CELO, with an optional CELO gas
 *   top-up on the USD₮ leg, about 1.5 s fill time and a ~$0.02 flat fee plus swap cost.
 * - With `usePermit`, the only thing the agent signs is an EIP-3009 `ReceiveWithAuthorization` for
 *   Base USDC. Relay's solver submits it, so the agent wallet needs no ETH on Base. The DalloPay
 *   wallet (a smart account whose key cannot be exported) only has to send Base USDC to the agent's
 *   address on Base, which it already supports.
 * - LI.FI (through Squid) returned slightly more USD₮ for the same input, but its route charges a
 *   gas-receiver fee in Base ETH (`included: false`) and refuses native CELO as the target.
 *
 * Everything here is pure or takes `fetch` as a parameter, so it is tested without a network.
 */

export const RELAY_API = "https://api.relay.link";
export const BASE_CHAIN_ID = 8453;
export const CELO_CHAIN_ID = 42220;
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const CELO_USDT = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e" as const;
export const NATIVE = "0x0000000000000000000000000000000000000000" as const;

/** Gas the agent still spends, measured on Celo Sepolia (deploy, register, set-uri) or estimated (corridor). */
export const AGENT_GAS = {
  deployRegistry: 1_063_108n,
  register: 892_380n,
  setAgentUri: 267_568n,
  /** approve (if the allowance is short), swap, payout and anchor for one settlement. */
  corridor: 775_844n,
} as const;
/** One tagged USD₮ transfer from the buyer. */
export const BUYER_GAS = 62_802n;

export type Address = `0x${string}`;

export interface Leg {
  /** Short name printed in the plan. */
  label: string;
  recipient: Address;
  destinationCurrency: Address;
  /** Exact amount the recipient must receive, in the destination token's smallest unit. */
  amountOut: bigint;
  /** Optional native CELO top-up on a token leg, in USD with 6 decimals (Relay's unit). */
  topupGasUsd?: bigint;
}

export function quoteRequest(sender: Address, leg: Leg): Record<string, unknown> {
  return {
    user: sender,
    recipient: leg.recipient,
    originChainId: BASE_CHAIN_ID,
    destinationChainId: CELO_CHAIN_ID,
    originCurrency: BASE_USDC,
    destinationCurrency: leg.destinationCurrency,
    amount: leg.amountOut.toString(),
    tradeType: "EXACT_OUTPUT",
    usePermit: true,
    ...(leg.topupGasUsd ? { topupGas: true, topupGasAmount: leg.topupGasUsd.toString() } : {}),
  };
}

export interface RelayQuote {
  requestId?: string;
  steps: Array<{
    id: string;
    kind: string;
    requestId?: string;
    items: Array<{
      status?: string;
      data: {
        sign?: { signatureKind: string; domain: any; types: Record<string, Array<{ name: string; type: string }>>; primaryType: string; value: Record<string, any> };
        post?: { endpoint: string; method: string; body: Record<string, unknown> };
        to?: string;
      };
      check?: { endpoint: string; method: string };
    }>;
  }>;
  fees?: Record<string, { amountFormatted?: string; amountUsd?: string; currency?: { symbol?: string } }>;
  details?: {
    sender?: string;
    recipient?: string;
    currencyIn?: { amount: string; amountFormatted?: string; amountUsd?: string; currency?: { address?: string; chainId?: number; symbol?: string } };
    currencyOut?: { amount: string; amountFormatted?: string; amountUsd?: string; minimumAmount?: string; currency?: { address?: string; chainId?: number; symbol?: string } };
    currencyGasTopup?: { amount: string; amountFormatted?: string; amountUsd?: string } | null;
    timeEstimate?: number;
  };
}

export interface QuoteSummary {
  requestId: string;
  usdcIn: bigint;
  amountOut: bigint;
  minimumOut: bigint;
  gasTopup: bigint;
  /** Input minus everything delivered, in USD as Relay prices it (fees, swap cost, top-up spread). */
  costUsd: number;
  timeEstimateSeconds: number | null;
}

const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Check that a quote is exactly the leg that was asked for and that the one thing the agent will
 * sign is a Base USDC `ReceiveWithAuthorization` from the agent for the quoted input. Throws with a
 * specific reason; returns the numbers to print otherwise.
 */
export function checkQuote(quote: RelayQuote, sender: Address, leg: Leg, opts: { maxUsdcIn: bigint; now: number }): QuoteSummary {
  const d = quote.details;
  if (!d?.currencyIn || !d.currencyOut) throw new Error("quote has no amounts");
  if (!same(d.recipient, leg.recipient)) throw new Error(`quote pays ${d.recipient}, expected ${leg.recipient}`);
  if (d.sender && !same(d.sender, sender)) throw new Error(`quote is for sender ${d.sender}, expected ${sender}`);
  if (!same(d.currencyIn.currency?.address, BASE_USDC) || d.currencyIn.currency?.chainId !== BASE_CHAIN_ID) {
    throw new Error("quote does not spend Base USDC");
  }
  if (!same(d.currencyOut.currency?.address, leg.destinationCurrency) || d.currencyOut.currency?.chainId !== CELO_CHAIN_ID) {
    throw new Error("quote does not deliver the requested Celo token");
  }
  const usdcIn = BigInt(d.currencyIn.amount);
  const amountOut = BigInt(d.currencyOut.amount);
  const minimumOut = BigInt(d.currencyOut.minimumAmount ?? d.currencyOut.amount);
  if (amountOut < leg.amountOut || minimumOut < leg.amountOut) {
    throw new Error(`quote delivers ${amountOut} (minimum ${minimumOut}), less than the requested ${leg.amountOut}`);
  }
  if (usdcIn > opts.maxUsdcIn) throw new Error(`quote needs ${usdcIn} raw USDC, above the cap ${opts.maxUsdcIn}`);
  const gasTopup = d.currencyGasTopup?.amount ? BigInt(d.currencyGasTopup.amount) : 0n;
  if (leg.topupGasUsd && gasTopup === 0n) throw new Error("quote dropped the requested CELO gas top-up");

  if (quote.steps.length !== 1) throw new Error(`expected one signature step, got ${quote.steps.length} steps (${quote.steps.map((s) => s.id).join(", ")})`);
  const step = quote.steps[0];
  if (step.kind !== "signature" || step.items.length !== 1) throw new Error(`expected a single signature, got a ${step.kind} step`);
  const sign = step.items[0].data.sign;
  const post = step.items[0].data.post;
  if (!sign || !post) throw new Error("signature step has no sign or post data");
  if (sign.signatureKind !== "eip712") throw new Error(`unexpected signature kind ${sign.signatureKind}`);
  if (sign.primaryType !== "ReceiveWithAuthorization") throw new Error(`unexpected typed data ${sign.primaryType}`);
  if (Number(sign.domain?.chainId) !== BASE_CHAIN_ID || !same(sign.domain?.verifyingContract, BASE_USDC)) {
    throw new Error("the authorization is not for Base USDC");
  }
  if (!same(sign.value.from, sender)) throw new Error(`the authorization moves funds from ${sign.value.from}, not the agent`);
  if (BigInt(sign.value.value) !== usdcIn) throw new Error(`the authorization moves ${sign.value.value}, the quote says ${usdcIn}`);
  const validBefore = Number(sign.value.validBefore);
  if (!Number.isFinite(validBefore) || validBefore <= opts.now / 1000 || validBefore > opts.now / 1000 + 86_400) {
    throw new Error("the authorization's validity window is not within the next 24 hours");
  }
  if (post.method !== "POST" || !post.endpoint.startsWith("/execute/permits")) throw new Error(`unexpected submission endpoint ${post.endpoint}`);
  const requestId = String(post.body?.requestId ?? step.requestId ?? quote.requestId ?? "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new Error("quote has no request id");

  const inUsd = Number(d.currencyIn.amountUsd ?? NaN);
  const outUsd = Number(d.currencyOut.amountUsd ?? NaN) + Number(d.currencyGasTopup?.amountUsd ?? 0);
  return {
    requestId,
    usdcIn,
    amountOut,
    minimumOut,
    gasTopup,
    costUsd: Number.isFinite(inUsd) && Number.isFinite(outUsd) ? inUsd - outUsd : NaN,
    timeEstimateSeconds: typeof d.timeEstimate === "number" ? d.timeEstimate : null,
  };
}

/**
 * The EIP-712 payload viem's `signTypedData` takes, from a checked quote. Relay sends integers as
 * strings or JSON numbers; they become bigints so the hash is over the same values Relay checks.
 */
export function typedDataOf(quote: RelayQuote) {
  const sign = quote.steps[0].items[0].data.sign!;
  const { EIP712Domain: _domainType, ...types } = sign.types;
  const fields = types[sign.primaryType] ?? [];
  const message: Record<string, unknown> = { ...sign.value };
  for (const { name, type } of fields) {
    if (/^u?int\d*$/.test(type) && message[name] !== undefined) message[name] = BigInt(message[name] as string | number);
  }
  const domain = { ...sign.domain, chainId: Number(sign.domain.chainId) };
  return { domain, types, primaryType: sign.primaryType, message };
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<any>;
}>;

export async function relayQuote(fetchImpl: FetchLike, body: Record<string, unknown>): Promise<RelayQuote> {
  const res = await fetchImpl(`${RELAY_API}/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Relay quote refused (HTTP ${res.status}): ${json?.message ?? JSON.stringify(json).slice(0, 200)}`);
  return json as RelayQuote;
}

export async function submitPermit(fetchImpl: FetchLike, quote: RelayQuote, signature: string): Promise<any> {
  const post = quote.steps[0].items[0].data.post!;
  const res = await fetchImpl(`${RELAY_API}${post.endpoint}?signature=${encodeURIComponent(signature)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(post.body),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Relay refused the signed authorization (HTTP ${res.status}): ${json?.message ?? JSON.stringify(json).slice(0, 200)}`);
  if (Array.isArray(json?.steps) && json.steps.length) {
    throw new Error("Relay asked for further transaction steps after the authorization; stopping rather than sending them");
  }
  return json;
}

export interface FillStatus {
  status: string;
  inTxHashes: string[];
  txHashes: string[];
  failReason?: string;
  refundFailReason?: string;
}

/**
 * Poll the intent until it is final. Only `success` with a destination hash, or `refund`, ends it;
 * `failure` is kept polling unless Relay says the refund itself failed (Relay's documented rule).
 */
export async function waitForFill(
  fetchImpl: FetchLike,
  requestId: string,
  opts: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; onStatus?: (s: FillStatus) => void } = {}
): Promise<FillStatus> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
  let last: FillStatus = { status: "unknown", inTxHashes: [], txHashes: [] };
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(`${RELAY_API}/intents/status/v3?requestId=${requestId}`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) {
        const j = await res.json();
        last = {
          status: String(j.status ?? "unknown"),
          inTxHashes: j.inTxHashes ?? [],
          txHashes: j.txHashes ?? [],
          failReason: j.failReason,
          refundFailReason: j.refundFailReason,
        };
        opts.onStatus?.(last);
        if (last.status === "success" && last.txHashes.length) return last;
        if (last.status === "refund") return last;
        if (last.status === "failure" && last.refundFailReason) return last;
      }
    } catch {
      // A dropped poll is not a result: keep asking until the deadline.
    }
    await sleep(opts.intervalMs ?? 3_000);
  }
  return { ...last, status: last.status === "success" ? "success" : `timeout (last: ${last.status})` };
}

/** Parse a decimal amount ("1.1") into the token's smallest unit, refusing more decimals than it has. */
export function parseUnitsStrict(text: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`not an amount: ${JSON.stringify(text)}`);
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) throw new Error(`${text} has more than ${decimals} decimals`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}
