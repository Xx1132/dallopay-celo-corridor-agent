/**
 * Deploy ReceiptRegistry to the configured Celo network.
 *
 *   npm run contract:compile
 *   NETWORK=celo-sepolia AGENT_PRIVATE_KEY=0x… npm run deploy:registry -- --yes
 *
 * It spends real gas, so it refuses to run without `--yes` and it simulates the deployment first.
 * The constructor takes the attribution code the contract will require in calldata; deploy with the
 * hackathon code so an untagged anchor reverts on chain.
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, type Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import { viemChain } from "../src/chain.js";
import { attributionSuffix } from "../src/tag.js";

const cfg = loadConfig();
const yes = process.argv.includes("--yes");

if (!cfg.agentPrivateKey) {
  console.error("AGENT_PRIVATE_KEY is required (a funded Celo wallet). See .env.example.");
  process.exit(1);
}

const artifactPath = "artifacts/contracts/ReceiptRegistry.sol/ReceiptRegistry.json";
let artifact: { abi: Abi; bytecode: `0x${string}` };
try {
  artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
} catch {
  console.error(`missing ${artifactPath} — run \`npm run contract:compile\` first`);
  process.exit(1);
}

const account = privateKeyToAccount(cfg.agentPrivateKey);
const chain = viemChain(cfg.network);
const publicClient = createPublicClient({ chain, transport: http(cfg.network.rpcUrl) });
const wallet = createWalletClient({ account, chain, transport: http(cfg.network.rpcUrl), dataSuffix: attributionSuffix(cfg.attributionTag) });

if (await publicClient.getChainId() !== cfg.network.chainId) throw new Error("RPC chain does not match NETWORK");
if (yes && cfg.registryAddress) throw new Error("REGISTRY_ADDRESS already configured; verify the existing deployment");
const balance = await publicClient.getBalance({ address: account.address });
console.log(`network     ${cfg.network.label} (${cfg.network.chainId})`);
console.log(`deployer    ${account.address}`);
console.log(`balance     ${balance} wei CELO`);
console.log(`tag         ${cfg.attributionTag} (passed to the constructor)`);

if (!yes) {
  console.log("\nDry run. Re-run with --yes to deploy (this spends gas).");
  process.exit(0);
}
if (balance === 0n) {
  console.error("Deployer has no CELO for gas. Fund it from https://faucet.celo.org/celo-sepolia first.");
  process.exit(1);
}

const hash = await wallet.deployContract({
  abi: artifact.abi,
  bytecode: artifact.bytecode,
  args: [cfg.attributionTag],
});
console.log(`\ndeploy tx   ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`Deployment failed: ${hash}`);
console.log(`registry    ${receipt.contractAddress}`);
console.log(`status      ${receipt.status}`);
console.log(`\nAdd to .env:\nREGISTRY_ADDRESS=${receipt.contractAddress}`);
