/** Only the injected wallet holds the buyer's keys. Refetch the invoice after account or chain prompts. */
export async function sendWalletPayment(provider, getInvoice) {
  if (!provider?.request) throw new Error("Open this link in a Celo-compatible wallet browser.");
  const first = await getInvoice();
  if (!first.walletTransaction) throw new Error("This quote is unavailable for a live payment.");
  const expectedChain = first.walletTransaction.chainId;
  await provider.request({ method: "eth_requestAccounts" });
  if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(expectedChain)) {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: expectedChain }] });
  }
  const invoice = await getInvoice();
  const tx = invoice.walletTransaction;
  if (!tx || invoice.quote.terms_hash !== first.quote.terms_hash ||
      tx.chainId !== expectedChain || Date.parse(invoice.quote.expires_at) <= Date.now()) {
    throw new Error("The quote changed or expired. Refresh the payment link.");
  }
  const [from] = await provider.request({ method: "eth_accounts" });
  if (!/^0x[0-9a-f]{40}$/i.test(from ?? "") ||
      (invoice.quote.payer && invoice.quote.payer.toLowerCase() !== from.toLowerCase())) {
    throw new Error("Select the buyer wallet named in the quote.");
  }
  if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(expectedChain)) {
    throw new Error("Select the Celo network shown on the payment request.");
  }
  if ([invoice.quote.payment.deposit_address, invoice.quote.payout.to].some(a => a.toLowerCase() === from.toLowerCase())) {
    throw new Error("Use a buyer wallet separate from the agent and recipient.");
  }
  return provider.request({ method: "eth_sendTransaction", params: [{ ...tx, from }] });
}
