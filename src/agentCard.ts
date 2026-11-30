import type { AppConfig } from "./config.js";
import { CELO_MAINNET } from "./networks.js";

/**
 * The two documents an ERC-8004 / A2A agent is expected to publish.
 *
 * - `/.well-known/agent-card.json` — A2A agent card (protocol 0.3.0): who the agent is, where it
 *   lives, and what it can be asked to do.
 * - `/agent/registration.json` — the ERC-8004 registration file (`#registration-v1`): services,
 *   x402 support, trust models, and the on-chain registrations that let a caller check the file and
 *   the identity registry agree.
 *
 * `registrations` is only filled in when AGENT_ID is set, because the ID exists only after the
 * registry transaction is mined. Publishing a file that claims an ID before it exists is exactly
 * the kind of thing a judge would (rightly) check, so the field stays empty until then.
 */

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples: string[];
  inputModes: string[];
  outputModes: string[];
}

export interface AgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  preferredTransport: string;
  version: string;
  provider: { organization: string; url: string };
  documentationUrl: string;
  capabilities: { streaming: boolean; pushNotifications: boolean; stateTransitionHistory: boolean };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  extensions: Array<{ uri: string; description: string; required: boolean }>;
  x402Support: boolean;
  payment: { network: string; asset: string; payTo: string; scheme: string };
  attribution: { tag: string; standard: string };
}

export interface Erc8004Registration {
  type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
  name: string;
  description: string;
  image: string;
  services: Array<{ name: string; endpoint: string; version?: string }>;
  x402Support: boolean;
  active: boolean;
  supportedTrust: string[];
  registrations: Array<{ agentId: number; agentRegistry: string }>;
  attribution: { tag: string };
  network: { chainId: number; name: string };
}

const SKILLS: AgentSkill[] = [
  {
    id: "quote_corridor_payout",
    name: "Quote a cross-currency payout",
    description:
      "Given a freelancer (name, country, wallet), an amount in USD₮ and a local stablecoin, returns a quote that freezes the payment amount, the deposit address, the FX rate source, DalloPay's fee and the exact net amount that will be paid out.",
    tags: ["payments", "fx", "stablecoin", "quote"],
    examples: [
      'POST /api/quotes {"amountUsd":"0.05","localToken":"IDRX","freelancer":{"name":"Putri","country":"Indonesia","wallet":"0x…"}}',
    ],
    inputModes: ["application/json"],
    outputModes: ["application/json"],
  },
  {
    id: "verify_payment",
    name: "Verify an on-chain payment against a quote",
    description:
      "Checks a payment transaction against the quote it claims to settle: token address, deposit address, exact amount, bound payer, ERC-8021 attribution tag, confirmations, replay and quote window. Rejects with a specific code instead of adjusting the terms.",
    tags: ["verification", "receipts", "replay-protection"],
    examples: ['POST /api/quotes/q_1a2b3c/pay {"txHash":"0x…"}'],
    inputModes: ["application/json"],
    outputModes: ["application/json"],
  },
  {
    id: "verify_receipt",
    name: "Re-hash and verify a corridor receipt",
    description:
      "Recomputes keccak256 over the canonical receipt JSON and compares it with the hash anchored in ReceiptRegistry on Celo. Anyone holding a receipt can check it without trusting the agent.",
    tags: ["receipts", "audit", "celo"],
    examples: ['POST /api/receipts/verify {"receipt":{…},"hash":"0x…"}'],
    inputModes: ["application/json"],
    outputModes: ["application/json"],
  },
];

function caip2(chainId: number): string {
  return `eip155:${chainId}`;
}

export function buildAgentCard(cfg: AppConfig): AgentCard {
  const base = cfg.publicUrl;
  return {
    protocolVersion: "0.3.0",
    name: cfg.agentName,
    description:
      "A settlement agent for freelancers who are paid in dollars and live in local currency: it takes a USD₮ payment on Celo, converts it on the FX rail quoted in the payment terms, pays the local stablecoin to the freelancer's own wallet, and anchors a receipt that lists every transaction.",
    url: base,
    preferredTransport: "JSONRPC",
    version: cfg.agentVersion,
    provider: { organization: "DalloPay", url: "https://dallopay.com" },
    documentationUrl: `${base}/agent`,
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: SKILLS,
    extensions: [
      {
        uri: "https://x402.org/schemes/exact",
        description:
          "Accepts exact-scheme x402 style payments: a quote names the asset, amount and payTo address, and the buyer pays with a plain ERC-20 transfer carrying the hackathon attribution tag.",
        required: false,
      },
    ],
    x402Support: true,
    payment: {
      network: caip2(cfg.network.chainId),
      asset: cfg.network.usdt.address,
      payTo: cfg.agentAddress,
      scheme: "exact",
    },
    attribution: { tag: cfg.attributionTag, standard: "ERC-8021" },
  };
}

export function buildErc8004Registration(cfg: AppConfig, agentId?: number): Erc8004Registration {
  const base = cfg.publicUrl;
  const registry = agentId !== undefined ? CELO_MAINNET.erc8004.identityRegistry : undefined;
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: cfg.agentName,
    description:
      "Cross-currency payout agent: USD₮ payment in, local stablecoin paid out to the freelancer's own wallet on Celo, one anchored receipt for every leg.",
    image: `${base}/logo.svg`,
    services: [
      { name: "web", endpoint: base },
      { name: "A2A", endpoint: `${base}/.well-known/agent-card.json`, version: "0.3.0" },
    ],
    x402Support: true,
    active: true,
    supportedTrust: ["reputation"],
    registrations:
      agentId !== undefined && registry
        ? [{ agentId, agentRegistry: `${caip2(CELO_MAINNET.chainId)}:${registry}` }]
        : [],
    attribution: { tag: cfg.attributionTag },
    network: { chainId: cfg.network.chainId, name: cfg.network.label },
  };
}
