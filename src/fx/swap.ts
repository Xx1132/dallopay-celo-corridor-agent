import { CELO_MAINNET, type Address, type TokenRef } from "../networks.js";
import type { ChainTxReceipt, SimChain } from "../chain.js";
import { verifyAttribution } from "../tag.js";
import { netTransfers } from "../transferEvidence.js";
import type { TextileClient, TextileFirmQuote } from "./textile.js";
import { signTakerControl, type TypedDataSigner } from "./proof.js";

/**
 * The FX leg of a corridor payout.
 *
 * `SimulatedSwap` is what the demo and the tests run: it moves value on the simulated ledger at the
 * quoted rate and records a tagged transaction, so the rest of the pipeline (payout, receipt,
 * anchor) is exercised for real against a deterministic ledger.
 *
 * `TextileSwap` is the live path: firm quote → approve (only if short) → send `transactions.swap` →
 * submit the hash with the RFQ claim token → verify both transfers in the mined receipt.
 * It is written against the documented v2 API and is **not exercised** in this build: a firm quote
 * locks maker inventory for a taker wallet that must hold the sell token, and this repository ships
 * with no funded Celo mainnet wallet. README lists it under "Not verified".
 */

export interface SwapRequest {
  sellToken: TokenRef;
  buyToken: TokenRef;
  sellAmountRaw: bigint;
  /**
   * The least local token the conversion may return: the quote's net payout. Anything above it
   * is DalloPay's fee, so a firm quote that came in a little under the preview still pays the
   * freelancer exactly what the quote promised; the fee absorbs the difference.
   */
  minBuyAmountRaw: bigint;
  /** What the quote previewed (gross, before DalloPay's fee). The simulated ledger converts at this. */
  quotedBuyAmountRaw?: bigint;
  agent: Address;
  onSwapBroadcast?: (hash: string) => void;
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
    const buyAmountRaw = req.quotedBuyAmountRaw ?? req.minBuyAmountRaw;
    const { hash } = await this.sim.executeSwap({
      sellToken: req.sellToken.address,
      buyToken: req.buyToken.address,
      sellAmountRaw: req.sellAmountRaw,
      buyAmountRaw,
      from: req.agent,
    });
    const tx = await this.sim.getTransaction(hash);
    const tag = verifyAttribution(tx?.input ?? null, this.sim.tag);
    const received = await this.sim.balanceOf(req.buyToken.address, req.agent);
    return {
      txHash: hash,
      buyAmountRaw,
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
  getTransactionReceipt(hash: string): Promise<ChainTxReceipt | null>;
  getTransactionInput(hash: string): Promise<`0x${string}` | null>;
  waitForReceipt(hash: string): Promise<{ status: "success" | "reverted" }>;
}

export interface TextileSwapOptions {
  allowLive: boolean;
  now?: () => number;
}

/** Validate the signed-wallet spend envelope against the local Celo configuration. */
export function validateFirmQuote(offer: TextileFirmQuote, chainId: number, taker: Address, sellCap: bigint, minBuy: bigint, now: number): void {
  const { quote, transactions } = offer;
  const swap = transactions.swap;
  const reactor = CELO_MAINNET.textile.reactor!.toLowerCase();
  if (chainId !== CELO_MAINNET.chainId || swap.chainId !== chainId ||
      quote.reactor?.toLowerCase() !== reactor || swap.to?.toLowerCase() !== reactor ||
      quote.taker?.toLowerCase() !== taker.toLowerCase()) {
    throw new Error("Firm quote does not match the Celo reactor, taker, or chain");
  }
  if (offer.status !== "quoted" || typeof quote.takerPays !== "bigint" || quote.takerPays <= 0n ||
      quote.takerPays > sellCap || quote.sellAmount !== sellCap || typeof quote.buyAmount !== "bigint" ||
      quote.buyAmount <= 0n || quote.buyAmount < minBuy) {
    throw new Error("Firm quote is outside the accepted token amounts");
  }
  if (!/^0x([0-9a-f]{2}){4,}$/i.test(swap.data) || BigInt(swap.value) !== 0n) {
    throw new Error("Malformed swap data or unexpected CELO value");
  }
  const expiresAt = Date.parse(quote.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error("The firm quote has expired");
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

    const validate = () => validateFirmQuote(quote, this.port.chainId, this.port.signerAddress, req.sellAmountRaw, req.minBuyAmountRaw, now());
    validate();
    const need = quote.quote.takerPays;
    const spender = CELO_MAINNET.textile.reactor!;

    // Approve only what is missing. USDT-style tokens require resetting a non-zero allowance to 0
    // before setting a new value, so a partial leftover is cleared first.
    const allowance = await this.port.allowance(req.sellToken.address, this.port.signerAddress, spender);
    if (allowance < need) {
      if (allowance > 0n) {
        await this.sendApprove(req.sellToken.address, spender, 0n);
      }
      await this.sendApprove(req.sellToken.address, spender, need);
    }

    validate();
    const { hash } = await this.port.sendCalldata({
      to: spender,
      data: quote.transactions.swap.data as `0x${string}`,
      value: BigInt(quote.transactions.swap.value || "0"),
    });

    req.onSwapBroadcast?.(hash);
    // Preserve mined evidence even when the RFQ reporting endpoint is temporarily unavailable.
    let reported = true;
    try {
      await this.client.submit(quote.rfqId, quote.claimToken, hash);
    } catch {
      reported = false;
    }
    await this.port.waitForReceipt(hash);
    const receipt = await this.port.getTransactionReceipt(hash);
    if (!receipt || receipt.status !== "success") throw new Error(`No successful receipt for swap ${hash}`);
    const received = netTransfers(receipt.logs, req.buyToken.address, req.agent);
    const spent = -netTransfers(receipt.logs, req.sellToken.address, req.agent);
    if (received < req.minBuyAmountRaw || spent !== need) {
      throw new Error(`Observed token settlement differs from the accepted terms in ${hash}`);
    }

    const input = await this.port.getTransactionInput(hash);
    const tag = verifyAttribution(input, "celo_544ef6831a4a");
    return {
      txHash: hash,
      buyAmountRaw: received,
      source: `textile-rfq:${quote.rfqId}`,
      simulated: false,
      tagVerified: tag.ok,
      note: reported ? "Swap transfers verified in the receipt; hash reported to Textile" : "Swap transfers verified in the receipt; reporting to Textile needs retry",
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
