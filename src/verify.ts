import { decodeErc20Transfer, type ChainReader } from "./chain.js";
import { walletPayment } from "./walletPayment.js";
import { hasTransfer } from "./transferEvidence.js";
import { formatAmount } from "./money.js";
import { isExpired, verifyQuoteTerms, type Quote } from "./quote.js";
import { verifyAttribution, type TagVerification } from "./tag.js";

/**
 * Payment verification: the step that decides whether the agent may pay out.
 *
 * A buyer agent pays a seller quote by sending an ERC-20 transfer whose calldata carries the
 * attribution suffix. Before a single local stablecoin leaves the agent's wallet, everything the
 * quote promised is checked against what the chain actually recorded:
 *
 *   token address  → the money must arrive in the quoted asset, not a look-alike
 *   recipient      → it must land on the agent's deposit address, not somewhere else
 *   amount         → exactly the quoted amount; underpayment is a shortfall, overpayment is a
 *                    terms breach we cannot refund (there is no customer support desk here)
 *   payer          → if the quote named one, only that wallet may pay
 *   attribution    → the transfer must carry the hackathon tag, verified byte-for-byte
 *   confirmations  → finality before we act
 *   replay         → this tx hash and this quote must not have been used before
 *   quote window   → a payment verified after expiry is refused; ask for a fresh quote
 *
 * Every failure has a code, and every code is returned to the caller unchanged. Nothing here
 * silently "fixes" a mismatch.
 */

export type VerifyCode =
  | "OK"
  | "TERMS_TAMPERED"
  | "QUOTE_ALREADY_SETTLED"
  | "TX_ALREADY_USED"
  | "TX_NOT_FOUND"
  | "QUOTE_PAYMENT_MISMATCH"
  | "TX_PENDING"
  | "TX_REVERTED"
  | "TOKEN_MISMATCH"
  | "TRANSFER_EVENT_MISMATCH"
  | "NOT_A_TRANSFER"
  | "RECIPIENT_MISMATCH"
  | "AMOUNT_MISMATCH"
  | "PAYER_MISMATCH"
  | "MISSING_ATTRIBUTION_TAG"
  | "WRONG_ATTRIBUTION_TAG"
  | "INSUFFICIENT_CONFIRMATIONS"
  | "QUOTE_EXPIRED";

export interface ObservedPayment {
  token: string;
  to: string;
  amount_raw: string;
  amount_display: string;
  payer: string;
  block_number: string;
  confirmations: string;
  attribution_codes: string[];
}

export interface PaymentVerification {
  ok: boolean;
  code: VerifyCode;
  detail: string;
  /** Human-readable record of every check that ran, in order — shown in the UI and the receipt. */
  checks: string[];
  observed: ObservedPayment | null;
  tag: TagVerification | null;
}

export interface VerifyOptions {
  chain: ChainReader;
  quote: Quote;
  txHash: string;
  usedTxHashes: Set<string>;
  settledQuoteIds: Set<string>;
  minConfirmations: number;
  now?: number;
}

export async function verifyPayment(opts: VerifyOptions): Promise<PaymentVerification> {
  const { chain, quote, txHash } = opts;
  const checks: string[] = [];
  const fail = (code: VerifyCode, detail: string, extra: Partial<PaymentVerification> = {}): PaymentVerification => ({
    ok: false,
    code,
    detail,
    checks,
    observed: extra.observed ?? null,
    tag: extra.tag ?? null,
  });

  checks.push("quote terms hash recomputed");
  if (!verifyQuoteTerms(quote)) {
    return fail("TERMS_TAMPERED", "the stored quote does not hash to its own terms_hash");
  }

  if (opts.settledQuoteIds.has(quote.quote_id.toLowerCase())) {
    return fail("QUOTE_ALREADY_SETTLED", `quote ${quote.id} already produced a settlement`);
  }
  checks.push("quote not settled before");

  if (opts.usedTxHashes.has(txHash.toLowerCase())) {
    return fail("TX_ALREADY_USED", `transaction ${txHash} was already credited to another quote`);
  }
  checks.push("payment tx unused");

  const tx = await chain.getTransaction(txHash);
  if (!tx) return fail("TX_NOT_FOUND", `no transaction ${txHash} on chain ${chain.chainId}`);
  const receipt = await chain.getTransactionReceipt(txHash);
  if (!receipt) return fail("TX_PENDING", `transaction ${txHash} is not mined yet`);
  if (receipt.status !== "success") return fail("TX_REVERTED", `transaction ${txHash} reverted`);
  checks.push(`tx found in block ${receipt.blockNumber}, status success`);

  if (!tx.to || tx.to.toLowerCase() !== quote.payment.token.address.toLowerCase()) {
    return fail(
      "TOKEN_MISMATCH",
      `transaction targets ${tx.to ?? "contract creation"}, quote expects ${quote.payment.token.symbol} at ${quote.payment.token.address}`
    );
  }
  checks.push(`token address matches ${quote.payment.token.symbol} (${quote.payment.token.address})`);

  const transfer = decodeErc20Transfer(tx.input);
  if (!transfer) return fail("NOT_A_TRANSFER", "calldata is not an ERC-20 transfer(address,uint256)");
  checks.push("calldata decodes as ERC-20 transfer");

  if (transfer.to.toLowerCase() !== quote.payment.deposit_address.toLowerCase()) {
    return fail(
      "RECIPIENT_MISMATCH",
      `payment went to ${transfer.to}, quote expects the agent deposit address ${quote.payment.deposit_address}`
    );
  }
  checks.push(`recipient matches deposit address ${quote.payment.deposit_address}`);

  const expected = BigInt(quote.payment.amount_raw);
  const decimals = quote.payment.token.decimals;
  if (transfer.amount !== expected) {
    const relation = transfer.amount < expected ? "short by" : "over by";
    return fail(
      "AMOUNT_MISMATCH",
      `payment is ${formatAmount(transfer.amount, decimals)} ${quote.payment.token.symbol}, ${relation} ${formatAmount(transfer.amount > expected ? transfer.amount - expected : expected - transfer.amount, decimals)}; quote requires exactly ${quote.payment.amount_display}`
    );
  }
  checks.push(`amount is exactly ${quote.payment.amount_display} ${quote.payment.token.symbol}`);

  if (quote.payer && quote.payer.toLowerCase() !== tx.from.toLowerCase()) {
    return fail("PAYER_MISMATCH", `quote names payer ${quote.payer}, but ${tx.from} signed the payment`);
  }
  checks.push(quote.payer ? `payer matches bound payer ${quote.payer}` : "no payer bound to this quote");

  const tag = verifyAttribution(tx.input, quote.attribution_tag);
  if (!tag.ok) {
    const code: VerifyCode = tag.present ? "WRONG_ATTRIBUTION_TAG" : "MISSING_ATTRIBUTION_TAG";
    return fail(code, tag.reason ?? "attribution tag missing", {
      tag,
      observed: {
        token: tx.to,
        to: transfer.to,
        amount_raw: transfer.amount.toString(),
        amount_display: formatAmount(transfer.amount, decimals),
        payer: tx.from,
        block_number: receipt.blockNumber,
        confirmations: "0",
        attribution_codes: tag.codes,
      },
    });
  }
  checks.push(`ERC-8021 suffix carries ${quote.attribution_tag} (decoder + SDK agree)`);

  if (chain.kind === "rpc" && (quote.chain.simulated || chain.chainId !== quote.chain.chain_id ||
      tx.input.toLowerCase() !== walletPayment(quote).data.toLowerCase())) {
    return fail("QUOTE_PAYMENT_MISMATCH", "Payment must carry the terms hash of this live quote on its own network");
  }

  const head = await chain.getBlockNumber();
  const confirmations = head - BigInt(receipt.blockNumber) + 1n;
  if (confirmations < BigInt(opts.minConfirmations)) {
    return fail(
      "INSUFFICIENT_CONFIRMATIONS",
      `payment has ${confirmations} confirmation(s), ${opts.minConfirmations} required`
    );
  }
  checks.push(`${confirmations} confirmation(s)`);

  if (!hasTransfer(receipt.logs, quote.payment.token.address, tx.from, quote.payment.deposit_address, expected)) {
    return fail("TRANSFER_EVENT_MISMATCH", "The token did not emit a matching Transfer event");
  }
  checks.push("token Transfer event confirms the deposit");
  let paymentTime = opts.now ?? Date.now();
  if (chain.kind === "rpc") {
    const blockTime = await chain.getBlockTimestamp?.(BigInt(receipt.blockNumber));
    if (blockTime === undefined) return fail("TX_PENDING", "Waiting for the payment block timestamp");
    // Celo timestamps have second precision. A payment in the creation second is valid.
    if (blockTime < Math.floor(Date.parse(quote.created_at) / 1000) * 1000) {
      return fail("QUOTE_PAYMENT_MISMATCH", "The payment predates this quote");
    }
    paymentTime = blockTime;
  }
  if (isExpired(quote, paymentTime)) {
    return fail("QUOTE_EXPIRED", `quote expired at ${quote.expires_at}`);
  }
  checks.push(`payment inside the quote window (expires ${quote.expires_at})`);

  return {
    ok: true,
    code: "OK",
    detail: `payment verified: ${formatAmount(transfer.amount, decimals)} ${quote.payment.token.symbol} from ${tx.from} to ${transfer.to}`,
    checks,
    observed: {
      token: tx.to,
      to: transfer.to,
      amount_raw: transfer.amount.toString(),
      amount_display: formatAmount(transfer.amount, decimals),
      payer: tx.from,
      block_number: receipt.blockNumber,
      confirmations: confirmations.toString(),
      attribution_codes: tag.codes,
    },
    tag,
  };
}
