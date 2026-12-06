/**
 * With several wallet extensions, window.ethereum is whichever injected last (Phantom often takes it, and Phantom
 * does not carry Celo). Ask every wallet to announce itself (EIP-6963) and prefer MetaMask; otherwise a wallet that
 * is not Phantom; otherwise window.ethereum.
 */
export async function pickWallet(win = globalThis.window, waitMs = 250) {
  const announced = [];
  if (win?.addEventListener) {
    const take = event => { if (event?.detail?.provider) announced.push(event.detail); };
    win.addEventListener("eip6963:announceProvider", take);
    win.dispatchEvent(new Event("eip6963:requestProvider"));
    await new Promise(resolve => setTimeout(resolve, waitMs));
    win.removeEventListener("eip6963:announceProvider", take);
  }
  const rdns = detail => String(detail.info?.rdns ?? "").toLowerCase();
  const chosen = announced.find(d => rdns(d) === "io.metamask") ?? announced.find(d => rdns(d).startsWith("io.metamask")) ??
    announced.find(d => !rdns(d).includes("phantom"));
  return chosen?.provider ?? win?.ethereum;
}

/** Networks a wallet may not know yet: offered with wallet_addEthereumChain when the switch is refused as unknown. */
const CELO_CHAINS = {
  "0xa4ec": { chainId: "0xa4ec", chainName: "Celo Mainnet", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
    rpcUrls: ["https://forno.celo.org"], blockExplorerUrls: ["https://celoscan.io"] },
  "0xaa044c": { chainId: "0xaa044c", chainName: "Celo Sepolia", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
    rpcUrls: ["https://forno.celo-sepolia.celo-testnet.org"], blockExplorerUrls: ["https://celo-sepolia.blockscout.com"] },
};

/** MetaMask answers 4902 (sometimes wrapped, sometimes only in the message) for a chain it has not been given. */
function unknownChain(error) {
  const code = error?.code ?? error?.data?.originalError?.code;
  return code === 4902 || /unrecognized chain|add(ing)? the chain|wallet_addEthereumChain/i.test(String(error?.message ?? ""));
}

async function selectChain(provider, chainId) {
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    const known = CELO_CHAINS[`0x${BigInt(chainId).toString(16)}`];
    if (!known || !unknownChain(error)) throw error;
    await provider.request({ method: "wallet_addEthereumChain", params: [known] }).catch(e => { throw labelled("wallet_addEthereumChain", e); });
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] }).catch(e => { throw labelled("wallet_switchEthereumChain", e); });
  }
}

/** Only the injected wallet holds the buyer's keys. Refetch the invoice after account or chain prompts. */
export async function sendWalletPayment(provider, getInvoice) {
  if (!provider?.request) throw new Error("Open this link in a Celo-compatible wallet browser.");
  const first = await getInvoice();
  if (!first.walletTransaction) throw new Error("This quote is unavailable for a live payment.");
  const expectedChain = first.walletTransaction.chainId;
  await provider.request({ method: "eth_requestAccounts" });
  if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(expectedChain)) {
    await selectChain(provider, expectedChain);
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
  try {
    return await provider.request({ method: "eth_sendTransaction", params: [{ ...tx, from }] });
  } catch (error) {
    // 4100 is refused before any prompt: MetaMask grants a site its accounts per network, and a network added in
    // this visit may not be in the grant. Ask once for the grant on the current (Celo) network, then send the same
    // transaction from the same account. Nothing was sent by the refused request.
    if ((error?.code ?? error?.data?.originalError?.code) !== 4100) throw labelled("eth_sendTransaction", error);
    await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
    const [again] = await provider.request({ method: "eth_accounts" });
    if (String(again ?? "").toLowerCase() !== from.toLowerCase()) throw new Error("Select the buyer wallet named in the quote.");
    if (BigInt(await provider.request({ method: "eth_chainId" })) !== BigInt(expectedChain)) {
      throw new Error("Select the Celo network shown on the payment request.");
    }
    try {
      return await provider.request({ method: "eth_sendTransaction", params: [{ ...tx, from }] });
    } catch (retry) {
      throw labelled("eth_sendTransaction", retry);
    }
  }
}

/** Keep the wallet's code (4001 is a decline) and say which request the wallet refused. */
function labelled(method, error) {
  const out = new Error(`${method}: ${error?.message ?? error}`);
  out.code = error?.code;
  return out;
}
