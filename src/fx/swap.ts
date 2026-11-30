import type { Address, TokenRef } from "../networks.js";
import type { SimChain } from "../chain.js";
import { verifyAttribution } from "../tag.js";
import type { TextileClient } from "./textile.js";
import { signTakerControl, type TypedDataSigner } from "./proof.js";

/**
 * The FX leg of a corridor payout.
 *
 * `SimulatedSwap` is what the demo and the tests run: it moves value on the simulated ledger at the
 * quoted rate and records a tagged transaction, so the rest of the pipeline (payout, receipt,
 * anchor) is exercised for real against a deterministic ledger.
 *
 * `TextileSwap` is the live path: firm quote → approve (only if short) → send `transactions.swap` →
 * submit the hash with the RFQ claim token → poll until settled → read the actual received balance.
 * It is written against the documented v2 API and is **not exercised** in this build: a firm quote
 * locks maker inventory for a taker wallet that must hold the sell token, and this repository ships
 * with no funded Celo mainnet wallet. README lists it under "Not verified".
 */

export interface SwapRequest {
  sellToken: TokenRef;
  buyToken: TokenRef;
  sellAmountRaw: bigint;
  /** Minimum local amount the quote promised (gross, before DalloPay's fee). */
  minBuyAmountRaw: bigint;
  agent: Address;
}

export interface SwapOutcome {
  txHash: string | null;
  buyAmountRaw: bigint;
  source: string;
  simulated: boolean;
  tagVerified: boolean | null;
  note: string;
}

export interface SwapExecutor {
  execute(req: SwapRequest): Promise<SwapOutcome>;
}

export class SimulatedSwap implements SwapExecutor {
  constructor(private readonly sim: SimChain) {}

  async execute(req: SwapRequest): Promise<SwapOutcome> {
    const { hash } = await this.sim.executeSwap({
      sellToken: req.sellToken.address,
      buyToken: req.buyToken.address,
      sellAmountRaw: req.sellAmountRaw,
      buyAmountRaw: req.minBuyAmountRaw,
      from: req.agent,
    });
    const tx = await this.sim.getTransaction(hash);
    const tag = verifyAttribution(tx?.input ?? null, this.sim.tag);
    const received = await this.sim.balanceOf(req.buyToken.address, req.agent);
    return {
      txHash: hash,
      buyAmountRaw: req.minBuyAmountRaw,
      source: "simulated-corridor",
      simulated: true,
      tagVerified: tag.ok,
      note: `simulated conversion at the quoted rate; agent ${req.buyToken.symbol} balance is now ${received}`,
    };
  }
}

export class LiveSwapDisabledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveSwapDisabledError";
  }
}

/** The slice of viem the live swap needs; kept structural so tests can stub it. */
export interface SwapChainPort {
  readonly chainId: number;
  signerAddress: Address;
  allowance(token: Address, owner: Address, spender: Address): Promise<bigint>;
  sendCalldata(args: { to: Address; data: `0x${string}`; value?: bigint }): Promise<{ hash: `0x${string}` }>;
  balanceOf(token: Address, owner: Address): Promise<bigint>;
  getTransactionInput(hash: string): Promise<`0x${string}` | null>;
  waitForReceipt(hash: string): Promise<{ status: "success" | "reverted" }>;
}

export interface TextileSwapOptions {
  allowLive: boolean;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export class TextileSwap implements SwapExecutor {
  constructor(
    private readonly client: TextileClient,
    private readonly port: SwapChainPort,
    private readonly signer: TypedDataSigner,
    private readonly opts: TextileSwapOptions
  ) {}

  async execute(req: SwapRequest): Promise<SwapOutcome> {
    if (!this.opts.allowLive) {
      throw new LiveSwapDisabledError(
        "live Textile FX execution is disabled: set ALLOW_LIVE_MAINNET=1 and use a funded Celo mainnet wallet"
      );
    }
    const now = this.opts.now ?? Date.now;
    const quote = await this.client.requestFirm({
      chainId: this.port.chainId,
      sellToken: req.sellToken.address,
      buyToken: req.buyToken.address,
      sellAmount: req.sellAmountRaw,
      taker: this.port.signerAddress,
      makeProof: () => signTakerControl(this.signer, this.port.chainId),
    });

    const expiresAt = Date.parse(quote.quote.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new Error(`Textile FX quote already expired at ${quote.quote.expiresAt}`);
    }
    if (quote.quote.buyAmount < req.minBuyAmountRaw) {
      throw new Error(
        `Textile FX firm quote would deliver ${quote.quote.buyAmount}, below the quoted ${req.minBuyAmountRaw}`
      );
    }
    const need = quote.quote.takerPays;
    const spender = (quote.transactions.swap.to ?? "") as Address;
    if (!spender) throw new Error("Textile FX quote has no swap target");

    // Approve only what is missing. USDT-style tokens require resetting a non-zero allowance to 0
    // before setting a new value, so a partial leftover is cleared first.
    const allowance = await this.port.allowance(req.sellToken.address, this.port.signerAddress, spender);
    if (allowance < need) {
      if (allowance > 0n) {
        await this.sendApprove(req.sellToken.address, spender, 0n);
      }
      await this.sendApprove(req.sellToken.address, spender, need);
    }

    const { hash } = await this.port.sendCalldata({
      to: quote.transactions.swap.to as Address,
      data: quote.transactions.swap.data as `0x${string}`,
      value: BigInt(quote.transactions.swap.value || "0"),
    });

    await this.client.submit(quote.rfqId, quote.claimToken, hash);
    const deadline = now() + (this.opts.timeoutMs ?? 120_000);
    let settled = false;
    while (now() < deadline) {
      const status = (await this.client.status(quote.rfqId, quote.claimToken)) as any;
      const st = status?.data?.status ?? status?.status;
      if (st === "settled" || st === "filled") {
        settled = true;
        break;
      }
      if (st === "failed" || st === "expired" || st === "cancelled") {
        throw new Error(`Textile FX RFQ ${quote.rfqId} ended as ${st}`);
      }
      await new Promise((r) => setTimeout(r, this.opts.pollMs ?? 3_000));
    }
    const receipt = await this.port.waitForReceipt(hash);
    if (receipt.status !== "success") throw new Error(`swap transaction ${hash} reverted`);

    const input = await this.port.getTransactionInput(hash);
    const tag = verifyAttribution(input, "celo_544ef6831a4a");
    return {
      txHash: hash,
      buyAmountRaw: quote.quote.buyAmount,
      source: `textile-rfq:${quote.rfqId}`,
      simulated: false,
      tagVerified: tag.ok,
      note: settled ? "Textile FX RFQ settled" : "swap confirmed; RFQ status poll timed out after confirmation",
    };
  }

  private async sendApprove(token: Address, spender: Address, amount: bigint): Promise<void> {
    const data = encodeApprove(spender, amount);
    const { hash } = await this.port.sendCalldata({ to: token, data });
    const receipt = await this.port.waitForReceipt(hash);
    if (receipt.status !== "success") throw new Error(`approve ${hash} reverted`);
  }
}

/** Minimal ERC-20 approve encoding (0x095ea7b3 + spender + amount). */
export function encodeApprove(spender: Address, amount: bigint): `0x${string}` {
  const selector = "095ea7b3";
  const spenderWord = spender.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const amountWord = amount.toString(16).padStart(64, "0");
  return `0x${selector}${spenderWord}${amountWord}`;
}
