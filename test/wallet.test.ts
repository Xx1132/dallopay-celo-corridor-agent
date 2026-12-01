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

test("wallet does not submit a simulated/disabled, expired, changed or wrong-payer invoice", async () => {
  const { quote, tx, wallet, sent } = await checkoutFixture();
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote, walletTransaction: null })), /unavailable/);
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote: {...quote, expires_at: new Date(0).toISOString()}, walletTransaction: tx })), /expired/);
  const invoices = [{quote, walletTransaction: tx}, {quote: {...quote, terms_hash:"0x00"}, walletTransaction: tx}];
  await assert.rejects(sendWalletPayment(wallet, async () => invoices.shift()), /changed/);
  await assert.rejects(sendWalletPayment(wallet, async () => ({ quote: {...quote, payer: quote.payout.to}, walletTransaction: tx })), /buyer wallet/);
  assert.deepEqual(sent, []);
});
