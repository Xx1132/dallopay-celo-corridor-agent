/**
 * Register this agent in the ERC-8004 Identity Registry on Celo.
 *
 *   AGENT_PRIVATE_KEY=0x… AGENT_ID= npm run erc8004:register -- --yes
 *
 * What happens
 * 1. The registration file (the same JSON served at /agent/registration.json) is embedded as a
 *    `data:` URI, so the registry points at a document that cannot 404.
 * 2. `register(string agentURI)` mints the agent's ERC-721 identity to the calling wallet.
 * 3. The agent id is read back from the Registered event on the receipt, because the value
 *    `register()` returns is `_lastId` at simulation time and can be stale if someone else
 *    registered in the same block (docs.celo.org/build-on-celo/build-with-ai/8004).
 * 4. Set AGENT_ID in .env afterwards so /agent/registration.json publishes the `registrations`
 *    entry, then run `npm run erc8004:set-uri -- --yes` once so the on-chain document carries the
 *    same id. Run set-uri again whenever PUBLIC_URL changes.
 *
 * Before minting it reaches PUBLIC_URL and refuses a temporary tunnel name or an origin that does
 * not answer as this agent (src/publicOrigin.ts): the registration outlives the process that
 * served it. On a testnet, --allow-temporary-url accepts a temporary name that answers correctly.
 *
 * This spends gas, so it requires --yes. Nothing here is run by the automated tests.
 */
import { createPublicClient, createWalletClient, http, decodeEventLog, keccak256, toHex, type Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { buildErc8004Registration, registrationDataUri } from "../src/agentCard.js";
import { viemChain } from "../src/chain.js";
import { attributionSuffix } from "../src/tag.js";
import { requirePublicOrigin } from "./lib/originGate.js";

const IDENTITY_REGISTRY_ABI = [
  {
    type: "function",
    name: "register",
    stateMutability: "nonpayable",
    inputs: [{ name: "agentURI", type: "string" }],
    outputs: [{ name: "agentId", type: "uint256" }],
  },
  { type: "event", name: "Registered", inputs: [
    { name: "agentId", type: "uint256", indexed: true },
    { name: "agentURI", type: "string", indexed: false },
    { name: "owner", type: "address", indexed: true },
  ] },
] as const satisfies Abi;

const cfg = loadConfig();
const yes = process.argv.includes("--yes");
const allowTemporary = process.argv.includes("--allow-temporary-url");
if (!cfg.agentPrivateKey) {
  console.error("AGENT_PRIVATE_KEY is required: the identity NFT is minted to that wallet, and that wallet becomes the agent's payment address.");
  process.exit(1);
}

// Celo mainnet is where the hackathon counts; the Sepolia registry is for rehearsal.
const registry = cfg.network.erc8004.identityRegistry;
const account = privateKeyToAccount(cfg.agentPrivateKey);
const chain = viemChain(cfg.network);
const publicClient = createPublicClient({ chain, transport: http(cfg.network.rpcUrl) });
const wallet = createWalletClient({ account, chain, transport: http(cfg.network.rpcUrl), dataSuffix: attributionSuffix(cfg.attributionTag) });

const registration = buildErc8004Registration(cfg);
const uri = registrationDataUri(cfg);

console.log(`network     ${cfg.network.label} (${cfg.network.chainId})`);
console.log(`registry    ${registry}`);
console.log(`owner       ${account.address}`);
console.log(`agentURI    ${uri.length} bytes (data: URI built from buildErc8004Registration)`);
console.log(`services    ${registration.services.map((s) => `${s.name}:${s.endpoint}`).join(", ")}`);

if (await publicClient.getChainId() !== cfg.network.chainId) throw new Error("RPC chain does not match NETWORK");
if (yes && process.env.AGENT_ID?.trim()) throw new Error("AGENT_ID already configured; verify the existing registration");
const code = await publicClient.getCode({ address: registry });
if (!code || code === "0x") {
  console.error(`no contract code at ${registry} on ${cfg.network.label} — check the address in src/networks.ts`);
  process.exit(1);
}
console.log(`registry    code present (${(code.length - 2) / 2} bytes)`);
await requirePublicOrigin(cfg, { yes, allowTemporary });

if (!yes) {
  console.log("\nDry run. Re-run with --yes to register (this spends gas and mints the identity NFT).");
  process.exit(0);
}

const hash = await wallet.writeContract({ address: registry, abi: IDENTITY_REGISTRY_ABI, functionName: "register", args: [uri] });
console.log(`\nregister tx ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });

if (receipt.status !== "success") throw new Error(`Registration reverted: ${hash}`);
const expectedTopic = keccak256(toHex("Registered(uint256,string,address)"));
let agentId: bigint | null = null;
for (const log of receipt.logs) {
  if (log.address.toLowerCase() !== registry.toLowerCase() || log.topics[0] !== expectedTopic) continue;
  const decoded = decodeEventLog({ abi: IDENTITY_REGISTRY_ABI, data: log.data, topics: log.topics });
  if (decoded.eventName === "Registered" && decoded.args.owner.toLowerCase() === account.address.toLowerCase()) agentId = decoded.args.agentId as bigint;
}
console.log(`status      ${receipt.status}`);
if (agentId !== null) {
  console.log(`agentId     ${agentId}`);
  console.log(`\nAdd to .env:\nAGENT_ID=${agentId}`);
  console.log("Then run `npm run erc8004:set-uri -- --yes` once: it writes the same document with `registrations` naming this id.");
  console.log(`Then check https://8004scan.io for the identity and set the wallet in the Loops House entry.`);
} else {
  throw new Error(`No matching Registered event in ${hash}. Reconcile this receipt before retrying.`);
}
