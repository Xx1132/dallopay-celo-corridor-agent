import "dotenv/config";
import { type Address } from "./networks.js";
import { getNetwork, type NetworkInfo } from "./networks.js";
import { DEFAULT_ATTRIBUTION_TAG } from "./tag.js";

export type ChainMode = "sim" | "rpc";
export type FxSource = "indicative" | "textile-preview";

export interface FreelancerInfo {
  name: string;
  country: string;
  wallet: Address;
}

export interface AppConfig {
  networkName: NetworkInfo["key"];
  network: NetworkInfo;
  chainMode: ChainMode;
  /** Sim mode only: pretend the ledger is Celo Sepolia's chain so the UI badge is honest. */
  attributionTag: string;
  agentAddress: Address;
  agentPrivateKey?: `0x${string}`;
  registryAddress?: Address;
  freelancer: FreelancerInfo;
  buyerAddress: Address;
  publicUrl: string;
  fxSource: FxSource;
  feeBps: number;
  quoteTtlSeconds: number;
  minConfirmations: number;
  dataDir: string;
  textileApiBase: string;
  agentName: string;
  agentVersion: string;
}

function envAddress(name: string): Address | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`${name} must be a 0x-prefixed 20-byte address`);
  return raw as Address;
}

/**
 * Demo identities used by the simulated ledger only (no keys: the sim does not sign anything).
 * They are the well-known Hardhat test addresses, empty on every real network, so a screenshot can
 * never be mistaken for a real wallet. A real run needs AGENT_ADDRESS / RECIPIENT_ADDRESS.
 */
const DEMO_ADDRESSES = {
  agent: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address,
  buyer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address,
  freelancer: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address,
};

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const networkName = (process.env.NETWORK?.trim() || "celo-sepolia") as NetworkInfo["key"];
  const baseNetwork = getNetwork(networkName);
  // RPC_URL lets an operator point at their own node without editing the network table.
  const network: NetworkInfo = process.env.RPC_URL?.trim()
    ? { ...baseNetwork, rpcUrl: process.env.RPC_URL.trim() }
    : baseNetwork;
  const chainMode = (process.env.CHAIN_MODE?.trim() || "sim") as ChainMode;
  if (chainMode !== "sim" && chainMode !== "rpc") {
    throw new Error(`CHAIN_MODE must be "sim" or "rpc", got ${JSON.stringify(process.env.CHAIN_MODE)}`);
  }
  const agentPrivateKey = (() => {
    const raw = process.env.AGENT_PRIVATE_KEY?.trim();
    if (!raw) return undefined;
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error("AGENT_PRIVATE_KEY must be a 0x-prefixed 32-byte key");
    return raw as `0x${string}`;
  })();

  const cfg: AppConfig = {
    networkName: network.key,
    network,
    chainMode,
    attributionTag: process.env.ATTRIBUTION_TAG?.trim() || DEFAULT_ATTRIBUTION_TAG,
    agentAddress: envAddress("AGENT_ADDRESS") || DEMO_ADDRESSES.agent,
    agentPrivateKey,
    registryAddress: envAddress("REGISTRY_ADDRESS"),
    freelancer: {
      name: process.env.FREELANCER_NAME?.trim() || "Putri",
      country: process.env.FREELANCER_COUNTRY?.trim() || "Indonesia",
      wallet: envAddress("RECIPIENT_ADDRESS") || DEMO_ADDRESSES.freelancer,
    },
    buyerAddress: envAddress("BUYER_ADDRESS") || DEMO_ADDRESSES.buyer,
    publicUrl: (process.env.PUBLIC_URL?.trim() || "http://localhost:8787").replace(/\/$/, ""),
    fxSource: (process.env.FX_SOURCE?.trim() || "indicative") as FxSource,
    feeBps: Number(process.env.FEE_BPS ?? 25),
    quoteTtlSeconds: Number(process.env.QUOTE_TTL_SECONDS ?? 900),
    minConfirmations: Number(process.env.MIN_CONFIRMATIONS ?? (chainMode === "sim" ? 1 : 2)),
    dataDir: process.env.DATA_DIR?.trim() || (chainMode === "rpc" ? `data/${network.key}-live` : "data"),
    textileApiBase: process.env.TEXTILE_API_BASE?.trim() || "https://api.textilecredit.com/v2",
    agentName: "DalloPay Corridor Agent",
    agentVersion: "0.1.0",
  };
  if (!Number.isInteger(cfg.feeBps) || cfg.feeBps < 0 || cfg.feeBps > 1000) {
    throw new Error("FEE_BPS must be an integer between 0 and 1000");
  }
  // A live run must never fall back to the demo identities: paying a real payment to a Hardhat test
  // address, or quoting a deposit address that is not ours, loses the money.
  if (cfg.chainMode === "rpc") {
    if (!process.env.AGENT_ADDRESS?.trim()) {
      throw new Error("CHAIN_MODE=rpc needs AGENT_ADDRESS — the wallet buys pay and the payout comes from");
    }
    if (!process.env.RECIPIENT_ADDRESS?.trim()) {
      throw new Error("CHAIN_MODE=rpc needs RECIPIENT_ADDRESS — the freelancer's own wallet, not the demo address");
    }
    // Every quote and receipt names the recipient. Falling back to the demo name would put a
    // fictional person on a mainnet receipt next to a real wallet.
    if (!process.env.FREELANCER_NAME?.trim() || !process.env.FREELANCER_COUNTRY?.trim()) {
      throw new Error("CHAIN_MODE=rpc needs FREELANCER_NAME and FREELANCER_COUNTRY — the recipient's own name and country, not the demo identity");
    }
  }
  return { ...cfg, ...overrides };
}

export function isSimulated(cfg: AppConfig): boolean {
  return cfg.chainMode === "sim";
}

/** Explorer link for a transaction, or null in sim mode (there is nothing to link to). */
export function txExplorerUrl(cfg: AppConfig, hash: string): string | null {
  if (cfg.chainMode === "sim") return null;
  return `${cfg.network.explorerBase}/tx/${hash}`;
}
