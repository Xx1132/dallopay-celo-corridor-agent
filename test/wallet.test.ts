import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeErc20Transfer } from "../src/chain.js";
import { decodeAttribution } from "../src/tag.js";
import { walletPayment } from "../src/walletPayment.js";
import { CELO_MAINNET } from "../src/networks.js";
import { createQuoteFor } from "../src/service.js";
import { testContext } from "./helpers.js";

const walletModule = new URL("../public/wallet.js", import.meta.url).href;
const { sendWalletPayment } = await import(walletModule);

async function checkoutFixture() {
  const ctx = await testContext({ network: CELO_MAINNET });
  const quote = await createQuoteFor(ctx, { amountUsd: "1", payer: ctx.cfg.buyerAddress });
  const tx = walletPayment(quote);
  const methods: string[] = [];
  const sent: unknown[] = [];
  let chain = "0x1";
  const wallet = { request: async ({method, params}: {method: string; params?: unknown[]}) => {
    methods.push(method);
    if (method === "wallet_switchEthereumChain") { chain = tx.chainId; return; }
    if (method === "eth_chainId") return chain;
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ctx.cfg.buyerAddress];
    if (method === "eth_sendTransaction") { sent.push(params![0]); return `0x${"ab".repeat(32)}`; }
    throw new Error(method);
  }};
  return { ctx, quote, tx, wallet, methods, sent };
}

test("browser wallet switches chain, rechecks invoice and sends one exact quote-bound USD₮ transfer", async () => {
  const {ctx, quote, tx, wallet, sent, methods} = await checkoutFixture();
  let reads = 0;
  await sendWalletPayment(wallet, async () => { reads++; return { quote, walletTransaction: tx }; });
  assert.equal(reads, 2);
  assert.equal(methods.at(-1), "eth_sendTransaction");
  assert.ok(methods.includes("wallet_switchEthereumChain"));
  assert.deepEqual(sent, [{...tx, from: ctx.cfg.buyerAddress}]);
  assert.deepEqual(decodeErc20Transfer(tx.data), {to: ctx.cfg.agentAddress, amount: 1_000_000n});
  assert.deepEqual(decodeAttribution(tx.data).codes, [quote.attribution_tag]);
  assert.equal(tx.data.slice(2 + 68 * 2, 2 + 100 * 2), quote.terms_hash.slice(2));
});

test("a wallet that has never seen Celo is given the network, then switched, then asked to pay", async () => {
  const { ctx, quote, tx, sent } = await checkoutFixture();
  const methods: string[] = [];
  const added: unknown[] = [];
  let chain = "0x1";
  let knowsCelo = false;
  const wallet = { request: async ({method, params}: {method: string; params?: unknown[]}) => {
    methods.push(method);
    if (method === "wallet_switchEthereumChain") {
      if (!knowsCelo) throw Object.assign(new Error('Unrecognized chain ID "0xa4ec". Try adding the chain using wallet_addEthereumChain first.'), { code: 4902 });
      chain = tx.chainId; return;
    }
    if (method === "wallet_addEthereumChain") { added.push(params![0]); knowsCelo = true; return null; }
    if (method === "eth_chainId") return chain;
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ctx.cfg.buyerAddress];
    if (method === "eth_sendTransaction") { sent.push(params![0]); return `0x${"ab".repeat(32)}`; }
    throw new Error(method);
  }};
  await sendWalletPayment(wallet, async () => ({ quote, walletTransaction: tx }));
  assert.deepEqual(methods.filter(m => m.startsWith("wallet_")), ["wallet_switchEthereumChain", "wallet_addEthereumChain", "wallet_switchEthereumChain"]);
  assert.deepEqual(added, [{ chainId: "0xa4ec", chainName: "Celo Mainnet", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
    rpcUrls: ["https://forno.celo.org"], blockExplorerUrls: ["https://celoscan.io"] }]);
  assert.equal(sent.length, 1);
  // A refusal (4001) is the person's answer: no network is added and nothing is sent.
  const refusing = { request: async ({method}: {method: string}) => {
    if (method === "wallet_switchEthereumChain") throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    if (method === "eth_chainId") return "0x1";
    if (method === "eth_requestAccounts") return [ctx.cfg.buyerAddress];
    throw new Error(method);
  }};
  await assert.rejects(sendWalletPayment(refusing, async () => ({ quote, walletTransaction: tx })), /rejected/);
  assert.equal(sent.length, 1);
});

test("a send refused with 4100 asks for the account grant once, then sends the same transaction once", async () => {
  const { ctx, quote, tx, sent } = await checkoutFixture();
  const methods: string[] = [];
  let granted = false;
  const wallet = { request: async ({method, params}: {method: string; params?: unknown[]}) => {
    methods.push(method);
    if (method === "eth_chainId") return tx.chainId;
    if (method === "eth_accounts" || method === "eth_requestAccounts") return [ctx.cfg.buyerAddress];
    if (method === "wallet_requestPermissions") { granted = true; return [{ parentCapability: "eth_accounts" }]; }
    if (method === "eth_sendTransaction") {
      if (!granted) throw Object.assign(new Error("The requested account and/or method has not been authorized by the user."), { code: 4100 });
      sent.push(params![0]); return `0x${"cd".repeat(32)}`;
    }
    throw new Error(method);
  }};
  assert.equal(await sendWalletPayment(wallet, async () => ({ quote, walletTransaction: tx })), `0x${"cd".repeat(32)}`);
  assert.equal(methods.filter(m => m === "wallet_requestPermissions").length, 1);
  assert.equal(methods.filter(m => m === "eth_sendTransaction").length, 2);
  assert.deepEqual(sent, [{...tx, from: ctx.cfg.buyerAddress}]);
});

test("wallet does not submit a simulated/disabled, expired, changed or wrong-payer invoice", async () => {
  const { quote, tx, wallet, sent } = await checkoutFixture();
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote, walletTransaction: null })), /unavailable/);
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote: {...quote, expires_at: new Date(0).toISOString()}, walletTransaction: tx })), /expired/);
  const invoices = [{quote, walletTransaction: tx}, {quote: {...quote, terms_hash:"0x00"}, walletTransaction: tx}];
  await assert.rejects(sendWalletPayment(wallet, async () => invoices.shift()), /changed/);
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote: {...quote, payer: quote.payout.to}, walletTransaction: tx })), /buyer wallet/);
  assert.deepEqual(sent, []);
});
