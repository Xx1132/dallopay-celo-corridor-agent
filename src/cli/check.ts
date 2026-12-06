/**
 * `npm run check` — what this build can prove about the outside world, without spending anything.
 *
 * Read-only, no keys required:
 *   - the configured Celo RPC answers, and on which chain id / block
 *   - the USD₮ token address really is a 6-decimal token with the symbol we assume
 *   - the ERC-8004 identity/reputation registries have code at the documented addresses
 *   - Textile FX has a live corridor on that chain, and what it would pay for the demo size
 *   - the attribution suffix is well formed in a real transfer's calldata (built, never sent)
 *   - the faucets are reachable (we do not solve captchas or request funds here)
 *
 * Output is written to docs/chain-check.json and quoted in the README's "Verified" table.
 *
 * `--live` (npm run preflight) adds the run-readiness checks in ./preflight.ts — local server,
 * public origin, wallet balances, registry and ERC-8004 state, Textile at 1 USD₮ — skips the faucet
 * lines, and writes its record to data/preflight/ instead of docs/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createPublicClient, http, erc20Abi, encodeFunctionData, getAddress, type PublicClient } from "viem";
import { loadConfig } from "../config.js";
import { getNetwork } from "../networks.js";
import { TextileClient } from "../fx/textile.js";
import { attributionSuffix, decodeAttribution } from "../tag.js";
import { viemChain } from "../chain.js";
import { preflightChecks } from "./preflight.js";

const live = process.argv.includes("--live");

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  evidence?: unknown;
  /** Reported but not required: a failure here does not fail the command. */
  informational?: boolean;
}

const checks: Check[] = [];
const record = (check: Check) => {
  checks.push(check);
  const label = check.ok ? "PASS" : check.informational ? "INFO" : "FAIL";
  console.log(`${label}  ${check.name} — ${check.detail}`);
};

const cfg = loadConfig();
const net = cfg.network;
const publicClient = createPublicClient({ chain: viemChain(net), transport: http(net.rpcUrl) });

console.log(`\nDalloPay Corridor Agent — chain check`);
console.log(`network ${net.label} (${net.chainId}) · rpc ${net.rpcUrl} · tag ${cfg.attributionTag}\n`);

try {
  const [chainId, block] = await Promise.all([publicClient.getChainId(), publicClient.getBlockNumber()]);
  record({
    name: "rpc",
    ok: chainId === net.chainId,
    detail: `chainId ${chainId}, head block ${block}`,
    evidence: { chainId, blockNumber: block.toString() },
  });
} catch (err) {
  record({ name: "rpc", ok: false, detail: `RPC unreachable: ${(err as Error).message}` });
}

try {
  const [symbol, decimals] = await Promise.all([
    publicClient.readContract({ address: net.usdt.address, abi: erc20Abi, functionName: "symbol" }),
    publicClient.readContract({ address: net.usdt.address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  record({
    name: "usdt token",
    ok: decimals === net.usdt.decimals,
    detail: `${net.usdt.address} is "${symbol}" with ${decimals} decimals`,
    evidence: { symbol, decimals },
  });
} catch (err) {
  record({ name: "usdt token", ok: false, detail: `could not read token: ${(err as Error).message}` });
}

for (const [key, address] of Object.entries(net.erc8004)) {
  try {
    const code = await publicClient.getCode({ address });
    const hasCode = typeof code === "string" && code !== "0x";
    record({
      name: `erc-8004 ${key}`,
      ok: hasCode,
      detail: `${address} ${hasCode ? "has contract code" : "has NO code"}`,
      evidence: { address, bytecodeSize: hasCode ? (code!.length - 2) / 2 : 0 },
    });
  } catch (err) {
    record({ name: `erc-8004 ${key}`, ok: false, detail: (err as Error).message });
  }
}

try {
  const usdt = cfg.network.usdt;
  const balances: Record<string, string> = {};
  balances.celo = (await publicClient.getBalance({ address: cfg.agentAddress })).toString();
  balances.usdt = (
    await publicClient.readContract({ address: usdt.address, abi: erc20Abi, functionName: "balanceOf", args: [cfg.agentAddress] })
  ).toString();
  record({
    name: "agent wallet",
    ok: true,
    detail: `${cfg.agentAddress} holds ${balances.usdt} (raw) USD₮ and ${balances.celo} wei CELO`,
    evidence: balances,
  });
} catch (err) {
  record({ name: "agent wallet", ok: false, detail: (err as Error).message });
}

// Textile FX: levels + a preview for the demo size, both public and read-only.
const textile = new TextileClient({ baseUrl: cfg.textileApiBase });
let textilePreview: unknown = null;
try {
  const levels = (await textile.levels(net.chainId)) as any;
  const pairs = levels?.data?.pairs ?? [];
  const corridor = pairs.find(
    (p: any) =>
      String(p.sellToken).toLowerCase() === net.usdt.address.toLowerCase() &&
      net.local.IDRX &&
      String(p.buyToken).toLowerCase() === net.local.IDRX.address.toLowerCase()
  );
  record({
    name: "textile corridor",
    ok: Boolean(corridor),
    detail: corridor
      ? `USD₮→IDRX corridor live on ${net.chainId}; minSellAmount ${corridor.minSellAmount} raw (${Number(corridor.minSellAmount) / 10 ** net.usdt.decimals} USD₮), ${corridor.levels?.length ?? 0} maker levels`
      : `no USD₮→IDRX pair returned for chain ${net.chainId}`,
    evidence: corridor ?? null,
    // Textile FX has no testnet corridor; on a testnet this line is a note, not a failure.
    informational: net.isTestnet,
  });
} catch (err) {
  record({ name: "textile corridor", ok: false, detail: (err as Error).message, informational: net.isTestnet });
}

if (net.local.IDRX) {
  try {
    const preview = await textile.preview({
      chainId: net.chainId,
      sellToken: net.usdt.address,
      buyToken: net.local.IDRX.address,
      sellAmount: 50000n, // 0.05 USD₮
    });
    textilePreview = preview.raw;
    record({
      name: "textile preview",
      ok: preview.status === "preview",
      detail: `0.05 USD₮ previews at ${preview.buyAmount} raw IDRX, takerPays ${preview.takerPays}, fee ${preview.feeAmount}`,
      evidence: { status: preview.status, buyAmount: preview.buyAmount?.toString(), feeAmount: preview.feeAmount?.toString() },
    });
  } catch (err) {
    record({ name: "textile preview", ok: false, detail: (err as Error).message });
  }
}

// Attribution: build a real transfer calldata for USD₮ and decode the suffix we appended.
try {
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [getAddress(cfg.freelancer.wallet), 50000n],
  });
  const suffix = attributionSuffix(cfg.attributionTag);
  const tagged = `${data}${suffix.slice(2)}` as `0x${string}`;
  const decoded = decodeAttribution(tagged);
  record({
    name: "attribution suffix",
    ok: decoded.present && decoded.crossChecked && decoded.codes.includes(cfg.attributionTag),
    detail: `suffix ${suffix} (${(suffix.length - 2) / 2} bytes) decodes to [${decoded.codes.join(", ")}], SDK cross-check ${decoded.crossChecked}`,
    evidence: { suffix, codes: decoded.codes, offset: decoded.offset, crossChecked: decoded.crossChecked },
  });
} catch (err) {
  record({ name: "attribution suffix", ok: false, detail: (err as Error).message });
}

if (live) await preflightChecks(cfg, publicClient as PublicClient, textile, record);

// Faucets: reachable? We do not request funds or solve captchas here.
for (const [name, url] of live ? [] : [
  ["faucetdrops celo", "https://app.faucetdrops.io/faucet/celo-agentic-hackathons-celo-3585"],
  ["faucetdrops usdt", "https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654"],
  ["celo sepolia faucet", "https://faucet.celo.org/celo-sepolia"],
] as const) {
  try {
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) });
    record({ name, ok: res.ok || res.status < 500, detail: `HTTP ${res.status} (no funds requested; captcha not attempted)`, informational: true });
  } catch (err) {
    record({ name, ok: false, detail: `unreachable: ${(err as Error).message}`, informational: true });
  }
}

const summary = {
  checkedAt: new Date().toISOString(),
  network: { name: net.label, chainId: net.chainId, rpc: net.rpcUrl, explorer: net.explorerBase },
  agentAddress: cfg.agentAddress,
  registryAddress: cfg.registryAddress ?? null,
  attributionTag: cfg.attributionTag,
  checks,
  textilePreview,
  faucets: [
    { name: "CELO (hackathon)", url: "https://app.faucetdrops.io/faucet/celo-agentic-hackathons-celo-3585", code: "PM2M4C", amount: "0.25 CELO per request" },
    { name: "USD₮ (hackathon)", url: "https://app.faucetdrops.io/faucet/celo-agentic-hackathons-usdt-c654", code: "QXO4ND", amount: "0.10 USD₮ per request" },
    { name: "CELO Sepolia", url: "https://faucet.celo.org/celo-sepolia", amount: "1 CELO (3 with GitHub login)" },
  ],
};

const body = JSON.stringify(summary, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
let written: string;
if (live) {
  // Balances and the local server are this machine's state, not repository evidence.
  mkdirSync("data/preflight", { recursive: true });
  written = `data/preflight/${net.key}-${summary.checkedAt.replace(/[:.]/g, "-")}.json`;
  writeFileSync(written, body);
} else {
  mkdirSync("docs", { recursive: true });
  written = `docs/chain-check-${net.key}.json`;
  writeFileSync(written, body);
  if (net.key === "celo-mainnet") writeFileSync("docs/chain-check.json", body);
}
const failed = checks.filter((c) => !c.ok);
const required = failed.filter((c) => !c.informational);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed — wrote ${written}`);
if (live) console.log(required.length ? "NOT READY for the live run." : "READY: every required check passed.");
if (required.length) console.log(`required check(s) failed: ${required.map((c) => c.name).join(", ")}`);
// A failed required check fails the command, so a script or CI step cannot read it as a pass.
process.exitCode = required.length ? 1 : 0;
