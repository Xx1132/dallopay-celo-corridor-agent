/**
 * `npm run quote -- --usd=1 [--local=IDRX] [--payer]` — a real Textile FX *firm* quote, or a clear
 * statement of why one was not requested.
 *
 * A firm quote reserves maker inventory for the taker wallet, so it needs:
 *   - a taker wallet that holds the sell token (proof of funds is checked by Textile), and
 *   - a `takerProof` signature from that wallet (unless a partner API key is configured).
 *
 * This CLI checks both conditions first. On a wallet that holds nothing it prints the condition and
 * stops — it will not pretend to have a quote. When the wallet is funded, `--execute` also sends the
 * swap; without `--execute` it stops after printing the quote and its calldata.
 */
import { createWalletClient, http, erc20Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../config.js";
import { validateFirmQuote } from "../fx/swap.js";
import { TextileClient } from "../fx/textile.js";
import { signTakerControl } from "../fx/proof.js";
import { viemChain } from "../chain.js";
import { parseAmount, formatAmount } from "../money.js";
import { attributionSuffix, verifyAttribution } from "../tag.js";

const arg = (name: string, fallback?: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const flag = (name: string) => process.argv.includes(`--${name}`);

const cfg = loadConfig();
const local = cfg.network.local[arg("local", "IDRX")!];
if (!local) {
  console.error(`${arg("local", "IDRX")} is not configured for ${cfg.network.key}`);
  process.exit(1);
}
if (!cfg.network.textile.corridor) {
  console.error(`Textile FX has no corridor on ${cfg.network.label} (chain ${cfg.network.chainId}). Use NETWORK=celo-mainnet.`);
  process.exit(1);
}
if (!cfg.agentPrivateKey) {
  console.error("AGENT_PRIVATE_KEY is required: a firm quote is bound to a taker wallet.");
  process.exit(1);
}

const account = privateKeyToAccount(cfg.agentPrivateKey);
const client = new TextileClient({ baseUrl: cfg.textileApiBase, apiKey: process.env.TEXTILE_API_KEY });
const usd = arg("usd", "1")!;
const amountRaw = parseAmount(usd, cfg.network.usdt.decimals);

const publicClient = (await import("viem")).createPublicClient({ chain: viemChain(cfg.network), transport: http(cfg.network.rpcUrl) });
const [balance, allowance] = await Promise.all([
  publicClient.readContract({ address: cfg.network.usdt.address, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }),
  cfg.network.textile.reactor
    ? publicClient.readContract({ address: cfg.network.usdt.address, abi: erc20Abi, functionName: "allowance", args: [account.address, cfg.network.textile.reactor] })
    : Promise.resolve(0n),
]);

console.log(`taker       ${account.address}`);
console.log(`sell        ${usd} USD₮ (${amountRaw} raw)`);
console.log(`balance     ${formatAmount(balance, cfg.network.usdt.decimals)} USD₮`);
console.log(`allowance   ${allowance} raw to ${cfg.network.textile.reactor ?? "(no reactor)"}`);

if (balance < amountRaw) {
  console.log(`\nNot requesting firm quote: the taker wallet holds less than the requested size. Textile FX checks proof of funds and would answer 4xx.`);
  console.log(`Fund it from the hackathon USD₮ faucet first: https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654 (code QXO4ND, 0.10 USD₮ per request)`);
  process.exit(0);
}

const quote = await client.requestFirm({
  chainId: cfg.network.chainId,
  sellToken: cfg.network.usdt.address,
  buyToken: local.address,
  sellAmount: amountRaw,
  taker: account.address,
  makeProof: () => signTakerControl(account, cfg.network.chainId),
});

console.log(`\nrfqId       ${quote.rfqId}`);
console.log(`buyAmount   ${quote.quote.buyAmount} raw ${local.symbol}`);
console.log(`takerPays   ${quote.quote.takerPays} raw`);
console.log(`expiresAt   ${quote.quote.expiresAt}`);
console.log(`swap to     ${quote.transactions.swap.to}`);

const taggedSwap = `${quote.transactions.swap.data}${attributionSuffix(cfg.attributionTag).slice(2)}` as `0x${string}`;
const tag = verifyAttribution(taggedSwap, cfg.attributionTag);
console.log(`tag in swap ${tag.ok ? "verified" : `NOT verified (${tag.reason})`}`);

if (!flag("execute")) {
  console.log(`\nQuote not executed. Re-run with --execute to approve and send the swap, or POST it to the agent's own /pay flow.`);
  process.exit(0);
}

const validate = () => validateFirmQuote(quote, cfg.network.chainId, account.address, amountRaw, 1n, Date.now());
if (await publicClient.getChainId() !== cfg.network.chainId) throw new Error("RPC network mismatch");
validate();
const wallet = createWalletClient({
  account,
  chain: viemChain(cfg.network),
  transport: http(cfg.network.rpcUrl),
  dataSuffix: attributionSuffix(cfg.attributionTag),
});
if (allowance < quote.quote.takerPays) {
  if (allowance > 0n) {
    const reset = await wallet.writeContract({ address: cfg.network.usdt.address, abi: erc20Abi, functionName: "approve", args: [cfg.network.textile.reactor!, 0n] });
    if ((await publicClient.waitForTransactionReceipt({ hash: reset })).status !== "success") throw new Error(`Allowance reset reverted: ${reset}`);
  }
  const approve = await wallet.writeContract({
    address: cfg.network.usdt.address,
    abi: erc20Abi,
    functionName: "approve",
    args: [cfg.network.textile.reactor!, quote.quote.takerPays],
  });
  if ((await publicClient.waitForTransactionReceipt({ hash: approve })).status !== "success") throw new Error(`Approval reverted: ${approve}`);
  console.log(`approve     ${approve}`);
}
validate();
const swapHash = await wallet.sendTransaction({
  to: quote.transactions.swap.to as `0x${string}`,
  data: quote.transactions.swap.data as `0x${string}`,
  value: BigInt(quote.transactions.swap.value || "0"),
  chain: viemChain(cfg.network),
});
console.log(`swap        ${swapHash}`);
await client.submit(quote.rfqId, quote.claimToken, swapHash);
const receipt = await publicClient.waitForTransactionReceipt({ hash: swapHash });
console.log(`Mined in block ${receipt.blockNumber}: ${receipt.status}`);
if (receipt.status !== "success") process.exitCode = 1;
