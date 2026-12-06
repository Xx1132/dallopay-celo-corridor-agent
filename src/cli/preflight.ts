/**
 * `npm run preflight` (= `npm run check -- --live`): is this machine ready to take the live run?
 *
 * Added to the read-only chain check, all required:
 *   - the agent server answers on HOST:PORT for this chain and wallet
 *   - PUBLIC_URL (the stable Worker → tunnel origin) reaches that same server (src/publicOrigin.ts)
 *   - the agent holds enough CELO for its remaining steps, the buyer holds ≥ 1 USD₮ and gas
 *   - REGISTRY_ADDRESS and AGENT_ID, once set, are this agent's on this chain
 *   - Textile FX previews the corridor at its 1 USD₮ firm minimum
 * The recipient's IDRX balance and block are printed as the "before" value for the payout evidence.
 * Nothing is signed or sent; no firm quote is requested (that would lock maker inventory).
 */
import { erc20Abi, erc721Abi, formatUnits, type PublicClient } from "viem";
import type { AppConfig } from "../config.js";
import { checkPublicOrigin } from "../publicOrigin.js";
import { RECEIPT_REGISTRY_ABI } from "../registry.js";
import { decodeRegistrationDataUri } from "../agentCard.js";
import { AGENT_GAS, BUYER_GAS } from "../funding.js";
import type { TextileClient } from "../fx/textile.js";

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail: string;
  evidence?: unknown;
  informational?: boolean;
}

const TOKEN_URI_ABI = [
  { type: "function", name: "tokenURI", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "string" }] },
] as const;

/** The agent's gas still to spend, leaving out the steps whose results are already configured. */
export function remainingAgentGas(opts: { registryDeployed: boolean; registered: boolean }): bigint {
  return (opts.registryDeployed ? 0n : AGENT_GAS.deployRegistry) +
    (opts.registered ? 0n : AGENT_GAS.register + AGENT_GAS.setAgentUri) +
    AGENT_GAS.corridor;
}

export async function preflightChecks(
  cfg: AppConfig,
  client: PublicClient,
  textile: TextileClient,
  record: (check: PreflightCheck) => void,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const net = cfg.network;
  const block = await client.getBlockNumber();
  const gasPrice = await client.getGasPrice();
  const celo = (wei: bigint) => `${formatUnits(wei, 18)} CELO`;
  const usdt = (raw: bigint) => `${formatUnits(raw, net.usdt.decimals)} USD₮`;
  const balanceOf = (token: `0x${string}`, who: `0x${string}`) =>
    client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: block });

  // Local server on this machine.
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT ?? 8787);
  try {
    const res = await fetchImpl(`http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/health`, { signal: AbortSignal.timeout(5_000) });
    const health = (await res.json()) as any;
    const same = health?.network?.chainId === net.chainId && String(health?.agent ?? "").toLowerCase() === cfg.agentAddress.toLowerCase();
    record({
      name: "local server",
      ok: res.ok && same,
      detail: `${host}:${port} answers mode ${health?.mode}, chainId ${health?.network?.chainId}, agent ${health?.agent}${same ? "" : " — not this configuration"}`,
      evidence: health,
    });
  } catch (err) {
    record({ name: "local server", ok: false, detail: `nothing answers on ${host}:${port} (${(err as Error).message}). Start it: npm start` });
  }

  // Public origin: Worker → tunnel → the same server.
  const origin = await checkPublicOrigin(cfg, fetchImpl as any);
  record({
    name: "public origin",
    ok: origin.ok,
    detail: origin.ok ? `${cfg.publicUrl} answers as this agent` : origin.problems.join(" | "),
    evidence: { publicUrl: cfg.publicUrl, observed: origin.observed },
  });

  // Registry and ERC-8004 identity, when configured.
  let registryDeployed = false;
  if (cfg.registryAddress) {
    try {
      const [code, tag] = await Promise.all([
        client.getCode({ address: cfg.registryAddress, blockNumber: block }),
        client.readContract({ address: cfg.registryAddress, abi: RECEIPT_REGISTRY_ABI, functionName: "attributionCode", blockNumber: block }),
      ]);
      registryDeployed = Boolean(code && code !== "0x") && tag === cfg.attributionTag;
      record({ name: "receipt registry", ok: registryDeployed, detail: `${cfg.registryAddress} · attributionCode ${tag}` });
    } catch (err) {
      record({ name: "receipt registry", ok: false, detail: `${cfg.registryAddress}: ${(err as Error).message}` });
    }
  } else {
    record({ name: "receipt registry", ok: false, informational: true, detail: "REGISTRY_ADDRESS not set yet: npm run deploy:registry" });
  }

  const agentId = process.env.AGENT_ID?.trim();
  let registered = false;
  if (agentId && /^\d+$/.test(agentId)) {
    try {
      const registry = net.erc8004.identityRegistry;
      const [owner, uri] = await Promise.all([
        client.readContract({ address: registry, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(agentId)], blockNumber: block }),
        client.readContract({ address: registry, abi: TOKEN_URI_ABI, functionName: "tokenURI", args: [BigInt(agentId)], blockNumber: block }),
      ]);
      const doc = decodeRegistrationDataUri(uri);
      const endpoints = doc?.services.map((s) => s.endpoint) ?? [];
      const owned = owner.toLowerCase() === cfg.agentAddress.toLowerCase();
      const pointed = endpoints.length > 0 && endpoints.every((e) => e === cfg.publicUrl || e.startsWith(`${cfg.publicUrl}/`));
      const named = Boolean(doc?.registrations.some((r) => String(r.agentId) === agentId));
      registered = owned;
      record({
        name: "erc-8004 agent",
        ok: owned && pointed && named,
        detail: `agentId ${agentId} · owner ${owned ? "is the agent" : owner} · services ${pointed ? "on PUBLIC_URL" : endpoints.join(", ") || "unreadable"} · ` +
          `${named ? "document names its id" : "document lacks its id: npm run erc8004:set-uri -- --yes"}`,
      });
    } catch (err) {
      record({ name: "erc-8004 agent", ok: false, detail: `agentId ${agentId}: ${(err as Error).message}` });
    }
  } else {
    record({ name: "erc-8004 agent", ok: false, informational: true, detail: "AGENT_ID not set yet: npm run erc8004:register" });
  }

  // Wallets.
  const agentNeed = remainingAgentGas({ registryDeployed, registered }) * gasPrice;
  const [agentCelo, agentUsdt] = await Promise.all([client.getBalance({ address: cfg.agentAddress, blockNumber: block }), balanceOf(net.usdt.address, cfg.agentAddress)]);
  record({
    name: "agent gas",
    ok: agentCelo >= agentNeed,
    detail: `${cfg.agentAddress} holds ${celo(agentCelo)} (and ${usdt(agentUsdt)}); its remaining steps need ≈ ${celo(agentNeed)} at ${Number(gasPrice) / 1e9} gwei`,
    evidence: { block: block.toString(), celo: agentCelo.toString(), need: agentNeed.toString() },
  });

  const buyer = process.env.BUYER_ADDRESS?.trim() as `0x${string}` | undefined;
  if (buyer) {
    const [buyerCelo, buyerUsdt] = await Promise.all([client.getBalance({ address: buyer, blockNumber: block }), balanceOf(net.usdt.address, buyer)]);
    const gasNeed = BUYER_GAS * gasPrice;
    const minUsdt = 10n ** BigInt(net.usdt.decimals);
    record({
      name: "buyer wallet",
      ok: buyerUsdt >= minUsdt && buyerCelo >= gasNeed,
      detail: `${buyer} holds ${usdt(buyerUsdt)} (needs ≥ 1) and ${celo(buyerCelo)} (needs ≈ ${celo(gasNeed)})`,
      evidence: { block: block.toString(), usdt: buyerUsdt.toString(), celo: buyerCelo.toString() },
    });
  } else {
    record({ name: "buyer wallet", ok: false, detail: "BUYER_ADDRESS is not set: quotes would accept any payer, and its balance cannot be checked" });
  }

  const idrx = net.local.IDRX;
  if (idrx) {
    try {
      const before = await balanceOf(idrx.address, cfg.freelancer.wallet);
      record({
        name: "recipient before payout",
        ok: true,
        detail: `${cfg.freelancer.wallet} holds ${formatUnits(before, idrx.decimals)} IDRX at block ${block} (keep this as the "before" value)`,
        evidence: { block: block.toString(), idrx: before.toString() },
      });
    } catch (err) {
      record({ name: "recipient before payout", ok: false, detail: (err as Error).message });
    }
  }

  // Textile at the firm minimum, preview only.
  if (idrx && net.textile.corridor) {
    try {
      const preview = await textile.preview({ chainId: net.chainId, sellToken: net.usdt.address, buyToken: idrx.address, sellAmount: 10n ** BigInt(net.usdt.decimals) });
      record({
        name: "textile preview 1 USD₮",
        ok: preview.status === "preview" && (preview.buyAmount ?? 0n) > 0n,
        detail: `1 USD₮ previews at ${preview.buyAmount === null ? "?" : formatUnits(preview.buyAmount, idrx.decimals)} IDRX (fee ${preview.feeAmount ?? "?"} raw)`,
      });
    } catch (err) {
      record({ name: "textile preview 1 USD₮", ok: false, detail: (err as Error).message });
    }
  }
}
