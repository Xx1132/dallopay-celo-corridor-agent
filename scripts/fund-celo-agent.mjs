/**
 * Fund the Celo mainnet wallets for the corridor run from Base USDC, through Relay.
 *
 *   npm run fund:celo                 # dry run (default): balances, live quotes, the plan. Sends nothing.
 *   npm run fund:celo -- --yes        # signs and submits each leg, waits for the fill, reads balances back
 *
 * Before --yes: send Base USDC to the agent's address ON BASE (same 0x… as on Celo). The dry run
 * prints how much. The agent needs no ETH on Base: each leg is one EIP-3009 authorization that
 * Relay's solver submits (see src/funding.ts for why this route).
 *
 * Legs (amounts are what the recipient receives on Celo; each is an EXACT_OUTPUT quote):
 *   agent  CELO  --agent-celo 1            gas for the registry deploy, ERC-8004 register + set-uri,
 *                                          and the corridor (approve, swap, payout, anchor)
 *   buyer  USD₮  --buyer-usdt 1.1          the wallet that pays the 1 USD₮ invoice (BUYER_ADDRESS)
 *         +CELO  --buyer-gas-usd 0.05      gas for that one transfer, as a CELO top-up on the same fill
 * Options:
 *   --usdt-to agent|buyer|0x…   where the USD₮ goes (default: buyer). The agent itself never needs
 *                               USD₮: the buyer's payment is what it converts.
 *   --skip-agent / --skip-buyer leave out a leg
 *   --max-usdc 5                refuse any plan that needs more Base USDC than this in total
 *   --wait-min 15               with --yes, wait this long for the USDC to reach the agent on Base
 *
 * Safety: nothing is signed without --yes. Before signing, each quote is fetched again and checked
 * (src/funding.ts checkQuote): recipient, tokens, chains, the exact output, and that the only
 * signature is a Base USDC ReceiveWithAuthorization from the agent for the quoted input. A leg that
 * Relay refunds or does not fill within 10 minutes stops the run. The log is written to
 * data/funding/<time>.json.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { createPublicClient, http, erc20Abi, formatUnits, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AGENT_GAS, BASE_USDC, BUYER_GAS, CELO_USDT, NATIVE,
  checkQuote, parseUnitsStrict, quoteRequest, relayQuote, submitPermit, typedDataOf, waitForFill,
} from "../src/funding.ts";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const option = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const yes = flag("yes");
const fail = (message) => {
  console.error(`\n${message}`);
  process.exit(1);
};

const address = (name) => {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) fail(`${name} is not a 20-byte address`);
  return getAddress(raw);
};
const agent = address("AGENT_ADDRESS");
if (!agent) fail("AGENT_ADDRESS is required in .env (the wallet that receives the CELO and signs on Base).");
const buyer = address("BUYER_ADDRESS");

const resolve = (who) => {
  if (who === "agent") return agent;
  if (who === "buyer") return buyer;
  if (/^0x[0-9a-fA-F]{40}$/.test(who)) return getAddress(who);
  fail(`--usdt-to must be agent, buyer or an address (got ${who})`);
};

const legs = [];
if (!flag("skip-agent")) {
  legs.push({ label: "agent gas", recipient: agent, destinationCurrency: NATIVE, amountOut: parseUnitsStrict(option("agent-celo", "1"), 18), symbol: "CELO", decimals: 18 });
}
if (!flag("skip-buyer")) {
  const usdtTo = resolve(option("usdt-to", "buyer"));
  if (!usdtTo) {
    console.log("BUYER_ADDRESS is not set: skipping the USD₮ leg (set it, or pass --usdt-to agent|0x…).");
  } else {
    const gasUsd = parseUnitsStrict(option("buyer-gas-usd", "0.05"), 6);
    legs.push({
      label: usdtTo === agent ? "USD₮ to the agent" : "buyer payment",
      recipient: usdtTo,
      destinationCurrency: CELO_USDT,
      amountOut: parseUnitsStrict(option("buyer-usdt", "1.1"), 6),
      topupGasUsd: gasUsd > 0n ? gasUsd : undefined,
      symbol: "USD₮",
      decimals: 6,
    });
  }
}
if (!legs.length) fail("Nothing to do: every leg was skipped.");
const maxUsdc = parseUnitsStrict(option("max-usdc", "5"), 6);

const base = createPublicClient({ transport: http(process.env.BASE_RPC_URL?.trim() || "https://mainnet.base.org") });
const celo = createPublicClient({ transport: http(process.env.RPC_URL?.trim() || "https://forno.celo.org") });
if ((await base.getChainId()) !== 8453) fail("Base RPC is not chain 8453");
if ((await celo.getChainId()) !== 42220) fail("Celo RPC is not chain 42220");

let account = null;
const key = process.env.AGENT_PRIVATE_KEY?.trim();
if (key) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) fail("AGENT_PRIVATE_KEY is malformed");
  account = privateKeyToAccount(key);
  if (account.address !== agent) fail("AGENT_PRIVATE_KEY does not belong to AGENT_ADDRESS");
}
if (yes && !account) fail("--yes needs AGENT_PRIVATE_KEY in .env: the agent signs the Base USDC authorization.");

async function celoBalances(who, block) {
  const [native, usdt] = await Promise.all([
    celo.getBalance({ address: who, blockNumber: block }),
    celo.readContract({ address: CELO_USDT, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: block }),
  ]);
  return { native, usdt };
}
const show = (b) => `${formatUnits(b.native, 18)} CELO, ${formatUnits(b.usdt, 6)} USD₮`;

const [baseBlock, celoBlock, gasPrice] = await Promise.all([base.getBlockNumber(), celo.getBlockNumber(), celo.getGasPrice()]);
const baseUsdc = await base.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent], blockNumber: baseBlock });
const who = [...new Set(legs.map((l) => l.recipient))];
const before = Object.fromEntries(await Promise.all(who.map(async (w) => [w, await celoBalances(w, celoBlock)])));

console.log(`Relay funding · ${yes ? "LIVE (--yes)" : "dry run"} · Base block ${baseBlock} · Celo block ${celoBlock}`);
console.log(`agent ${agent}: ${formatUnits(baseUsdc, 6)} USDC on Base`);
for (const w of who) console.log(`${w === agent ? "agent" : w === buyer ? "buyer" : "recipient"} ${w} on Celo: ${show(before[w])}`);
const agentNeed = (AGENT_GAS.deployRegistry + AGENT_GAS.register + AGENT_GAS.setAgentUri + AGENT_GAS.corridor) * gasPrice;
console.log(`Celo gas price ${Number(gasPrice) / 1e9} gwei: the agent's remaining steps need ≈ ${formatUnits(agentNeed, 18)} CELO, the buyer's payment ≈ ${formatUnits(BUYER_GAS * gasPrice, 18)} CELO`);

// Quote every leg once to print the plan.
const now = () => Date.now();
const planned = [];
for (const leg of legs) {
  const quote = await relayQuote(fetch, quoteRequest(agent, leg));
  const s = checkQuote(quote, agent, leg, { maxUsdcIn: maxUsdc, now: now() });
  planned.push({ leg, summary: s });
  console.log(
    `\n[${leg.label}] → ${leg.recipient}\n` +
      `  receives   ${formatUnits(leg.amountOut, leg.decimals)} ${leg.symbol}${s.gasTopup ? ` + ${formatUnits(s.gasTopup, 18)} CELO gas top-up` : ""}\n` +
      `  costs      ${formatUnits(s.usdcIn, 6)} USDC on Base · Relay cost ≈ $${s.costUsd.toFixed(4)} · fill ≈ ${s.timeEstimateSeconds ?? "?"} s`
  );
}
const total = planned.reduce((sum, p) => sum + p.summary.usdcIn, 0n);
if (total > maxUsdc) fail(`The plan needs ${formatUnits(total, 6)} USDC, above --max-usdc ${formatUnits(maxUsdc, 6)}.`);
// Quotes move between now and the signature: ask for 3% more than today's total, rounded up to a cent.
const ask = ((total * 103n) / 100n + 9_999n) / 10_000n * 10_000n;
console.log(`\ntotal       ${formatUnits(total, 6)} USDC on Base (agent holds ${formatUnits(baseUsdc, 6)})`);
if (baseUsdc < total) {
  console.log(`\nNEXT: send at least ${formatUnits(ask, 6)} USDC on the Base network to ${agent} (the agent's own address on Base).`);
  console.log("      From the DalloPay wallet: Send → USDC · Base → paste that address. No ETH is needed there.");
}
if (!yes) {
  console.log("\nDry run: nothing was signed or sent. Re-run with --yes once the agent holds the USDC on Base.");
  process.exit(0);
}
if (baseUsdc < total) {
  // Run --yes right after sending: wait for the USDC to land on Base instead of stopping.
  const waitMs = Number(option("wait-min", "15")) * 60_000;
  const until = Date.now() + waitMs;
  console.log(`\nWaiting up to ${waitMs / 60_000} min for ${formatUnits(total, 6)} USDC to reach ${agent} on Base. Nothing is signed meanwhile.`);
  let held = baseUsdc;
  while (held < total && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 6_000));
    held = await base.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent] }).catch(() => held);
    process.stdout.write(`  agent holds ${formatUnits(held, 6)} USDC on Base\n`);
  }
  if (held < total) fail(`The agent holds ${formatUnits(held, 6)} USDC on Base, the plan needs ${formatUnits(total, 6)}. Nothing was signed.`);
}

// Live: re-quote each leg, check it, sign, submit, wait for the fill.
const log = { startedAt: new Date().toISOString(), agent, legs: [] };
let spent = 0n;
for (const { leg } of planned) {
  const quote = await relayQuote(fetch, quoteRequest(agent, leg));
  const s = checkQuote(quote, agent, leg, { maxUsdcIn: maxUsdc - spent, now: now() });
  const funds = await base.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent] });
  if (funds < s.usdcIn) fail(`[${leg.label}] needs ${formatUnits(s.usdcIn, 6)} USDC, the agent now holds ${formatUnits(funds, 6)} on Base. Stopped before signing.`);
  console.log(`\n[${leg.label}] signing a Base USDC authorization for ${formatUnits(s.usdcIn, 6)} USDC · request ${s.requestId}`);
  const signature = await account.signTypedData(typedDataOf(quote));
  await submitPermit(fetch, quote, signature);
  const fill = await waitForFill(fetch, s.requestId, { onStatus: (st) => process.stdout.write(`  status ${st.status}\n`) });
  log.legs.push({ label: leg.label, recipient: leg.recipient, requestId: s.requestId, usdcIn: s.usdcIn.toString(), amountOut: leg.amountOut.toString(), gasTopup: s.gasTopup.toString(), fill });
  if (fill.status !== "success") {
    writeLog(log);
    fail(`[${leg.label}] ended as ${fill.status}${fill.failReason ? ` (${fill.failReason})` : ""}. Check https://relay.link/transaction/${s.requestId} before trying again.`);
  }
  spent += s.usdcIn;
  console.log(`  filled: Base ${fill.inTxHashes.join(", ") || "?"} → Celo ${fill.txHashes.map((h) => `https://celoscan.io/tx/${h}`).join(", ")}`);
}

// Read the recipients back from Celo and compare with what each leg promised.
const after = Object.fromEntries(await Promise.all(who.map(async (w) => [w, await celoBalances(w, await celo.getBlockNumber())])));
let short = false;
for (const w of who) {
  const gotNative = after[w].native - before[w].native;
  const gotUsdt = after[w].usdt - before[w].usdt;
  const wantNative = planned.filter((p) => p.leg.recipient === w).reduce((sum, p) => sum + (p.leg.destinationCurrency === NATIVE ? p.leg.amountOut : 0n), 0n);
  const wantUsdt = planned.filter((p) => p.leg.recipient === w).reduce((sum, p) => sum + (p.leg.destinationCurrency === CELO_USDT ? p.leg.amountOut : 0n), 0n);
  const ok = gotNative >= wantNative && gotUsdt >= wantUsdt;
  short ||= !ok;
  console.log(`${w}: ${show(before[w])} → ${show(after[w])} ${ok ? "(as planned)" : "(LESS than planned: check the fills above)"}`);
}
log.finishedAt = new Date().toISOString();
writeLog(log);
if (short) process.exit(1);
console.log("\nDone. Next: npm run preflight (see docs/mainnet-run.md).");

function writeLog(entry) {
  mkdirSync("data/funding", { recursive: true });
  const file = `data/funding/${entry.startedAt.replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify(entry, null, 2));
  console.log(`log ${file}`);
}
