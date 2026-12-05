/**
 * Replace the agent's ERC-8004 registration document on chain.
 *
 *   AGENT_ID=<id> npm run erc8004:set-uri            # dry run: compares, simulates, sends nothing
 *   AGENT_ID=<id> npm run erc8004:set-uri -- --yes   # sends setAgentURI(agentId, newURI)
 *
 * When to run it
 * - Once right after `erc8004:register`: the document minted there cannot name its own agentId
 *   (the id exists only after the mint), so this writes the same document with `registrations`
 *   filled in, matching what /agent/registration.json serves once AGENT_ID is set.
 * - Whenever PUBLIC_URL changes, so the web and A2A services point at the origin that answers.
 *
 * Checks before anything is sent: the RPC chain, that the signer owns the agent id, that PUBLIC_URL
 * is a stable HTTPS origin answering as this agent (see src/publicOrigin.ts), and an eth_call
 * simulation of the exact transaction. If the stored document already equals the new one, it stops.
 * After sending, it reads tokenURI back and compares it byte for byte.
 *
 * Flags: --yes sends the transaction (gas). --allow-temporary-url accepts a temporary tunnel name on
 * a testnet only.
 */
import { createPublicClient, createWalletClient, http, erc721Abi, type Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { decodeRegistrationDataUri, registrationDataUri } from "../src/agentCard.js";
import { viemChain } from "../src/chain.js";
import { attributionSuffix } from "../src/tag.js";
import { requirePublicOrigin } from "./lib/originGate.js";

const IDENTITY_URI_ABI = [
  {
    type: "function",
    name: "setAgentURI",
    stateMutability: "nonpayable",
    inputs: [
      { name: "agentId", type: "uint256" },
      { name: "newURI", type: "string" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "tokenURI",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "string" }],
  },
] as const satisfies Abi;

const cfg = loadConfig();
const yes = process.argv.includes("--yes");
const allowTemporary = process.argv.includes("--allow-temporary-url");
const rawId = process.env.AGENT_ID?.trim() ?? "";
if (!/^\d+$/.test(rawId)) {
  console.error("AGENT_ID is required: the id printed by `npm run erc8004:register`.");
  process.exit(1);
}
if (!cfg.agentPrivateKey) {
  console.error("AGENT_PRIVATE_KEY is required: only the wallet that owns the agent id can replace its document.");
  process.exit(1);
}
const agentId = BigInt(rawId);
if (agentId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("AGENT_ID is out of range");

const registry = cfg.network.erc8004.identityRegistry;
const account = privateKeyToAccount(cfg.agentPrivateKey);
if (account.address.toLowerCase() !== cfg.agentAddress.toLowerCase()) {
  throw new Error("AGENT_PRIVATE_KEY does not belong to AGENT_ADDRESS");
}
const chain = viemChain(cfg.network);
const publicClient = createPublicClient({ chain, transport: http(cfg.network.rpcUrl) });
const wallet = createWalletClient({ account, chain, transport: http(cfg.network.rpcUrl), dataSuffix: attributionSuffix(cfg.attributionTag) });

const next = registrationDataUri(cfg, Number(agentId));
const nextDoc = decodeRegistrationDataUri(next)!;

console.log(`network     ${cfg.network.label} (${cfg.network.chainId})`);
console.log(`registry    ${registry}`);
console.log(`agentId     ${agentId}`);
console.log(`signer      ${account.address}`);

if ((await publicClient.getChainId()) !== cfg.network.chainId) throw new Error("RPC chain does not match NETWORK");
const owner = await publicClient.readContract({ address: registry, abi: erc721Abi, functionName: "ownerOf", args: [agentId] });
if (owner.toLowerCase() !== account.address.toLowerCase()) {
  throw new Error(`agent ${agentId} is owned by ${owner}, not by the signer ${account.address}`);
}
console.log(`owner       ${owner} (signer)`);

const current = await publicClient.readContract({ address: registry, abi: IDENTITY_URI_ABI, functionName: "tokenURI", args: [agentId] });
const currentDoc = decodeRegistrationDataUri(current);
console.log(`current     ${current.length} bytes · services ${currentDoc ? currentDoc.services.map((s) => s.endpoint).join(", ") : "(not a data: JSON URI)"}` +
  ` · registrations ${currentDoc ? currentDoc.registrations.length : "?"}`);
console.log(`new         ${next.length} bytes · services ${nextDoc.services.map((s) => s.endpoint).join(", ")} · registrations ${nextDoc.registrations.length}`);

if (current === next) {
  console.log("\nThe registry already holds this document. Nothing to send.");
  process.exit(0);
}

await requirePublicOrigin(cfg, { yes, allowTemporary });

// Simulate the exact call from the owner before spending anything.
const { request } = await publicClient.simulateContract({
  account,
  address: registry,
  abi: IDENTITY_URI_ABI,
  functionName: "setAgentURI",
  args: [agentId, next],
});
const gas = await publicClient.estimateContractGas({ account, address: registry, abi: IDENTITY_URI_ABI, functionName: "setAgentURI", args: [agentId, next] });
console.log(`simulation  setAgentURI succeeds · gas estimate ${gas}`);

if (!yes) {
  console.log("\nDry run. Re-run with --yes to send setAgentURI (this spends gas).");
  process.exit(0);
}

const hash = await wallet.writeContract(request);
console.log(`\nsetAgentURI tx ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success") throw new Error(`setAgentURI reverted: ${hash}`);
const stored = await publicClient.readContract({
  address: registry,
  abi: IDENTITY_URI_ABI,
  functionName: "tokenURI",
  args: [agentId],
  blockNumber: receipt.blockNumber,
});
if (stored !== next) throw new Error(`tokenURI after ${hash} differs from the document that was sent`);
console.log(`status      success · block ${receipt.blockNumber} · tokenURI now equals the new document`);
console.log(`explorer    ${cfg.network.explorerBase}/tx/${hash}`);
