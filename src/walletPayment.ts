import { concatHex, encodeFunctionData, erc20Abi } from "viem";
import type { Quote } from "./quote.js";
import { attributionSuffix } from "./tag.js";

/** The quote hash between the ABI arguments and the ERC-8021 suffix binds a deposit to one invoice. */
export function walletPayment(quote: Quote) {
  const transfer = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [quote.payment.deposit_address, BigInt(quote.payment.amount_raw)],
  });
  return {
    chainId: `0x${quote.chain.chain_id.toString(16)}`,
    to: quote.payment.token.address,
    value: "0x0",
    data: concatHex([transfer, quote.terms_hash, attributionSuffix(quote.attribution_tag)]),
  };
}
