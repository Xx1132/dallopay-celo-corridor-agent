import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, type AppConfig } from "../src/config.js";
import { getNetwork } from "../src/networks.js";
import { buildAgentCard, buildErc8004Registration, decodeRegistrationDataUri, registrationDataUri } from "../src/agentCard.js";
import { checkPublicOrigin, originShape, temporaryTunnelHost } from "../src/publicOrigin.js";

/**
 * The ERC-8004 registration outlives the process that served it, so registering and re-pointing the
 * agent first check that PUBLIC_URL is a stable HTTPS origin that answers as this agent.
 */

const AGENT = "0x4D6CDa87aA40456122381FD85Ba69c62f7BDAF58" as const;

function config(publicUrl: string, network: "celo-mainnet" | "celo-sepolia" = "celo-mainnet"): AppConfig {
  return loadConfig({ chainMode: "sim", network: getNetwork(network), networkName: network, agentAddress: AGENT, publicUrl });
}

/** A fetch that answers like the real server for `cfg`, with optional per-path replacements. */
function serving(cfg: AppConfig, replace: Record<string, unknown> = {}) {
  const docs: Record<string, unknown> = {
    "/health": { ok: true, mode: "rpc", network: { chainId: cfg.network.chainId }, agent: cfg.agentAddress },
    "/.well-known/agent-card.json": buildAgentCard(cfg),
    "/agent/registration.json": buildErc8004Registration(cfg),
    ...replace,
  };
  const asked: string[] = [];
  const fetchImpl = async (url: string) => {
    const path = new URL(url).pathname;
    asked.push(path);
    const body = docs[path];
    if (body instanceof Error) throw body;
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, asked };
}

describe("public origin for the ERC-8004 registration", () => {
  test("names temporary tunnel hosts and leaves owned hostnames alone", () => {
    assert.equal(temporaryTunnelHost("https://timely-generates-filters-communist.trycloudflare.com"), "trycloudflare.com");
    assert.equal(temporaryTunnelHost("https://abc.loca.lt/"), "loca.lt");
    assert.equal(temporaryTunnelHost("https://agent.example.com"), null);
    assert.equal(temporaryTunnelHost("https://trycloudflare.com.example.com"), null);
    assert.equal(temporaryTunnelHost("not a url"), null);
  });

  test("rejects origins that are not public HTTPS roots", () => {
    assert.match(originShape("http://agent.example.com").unusable.join(), /https/);
    assert.match(originShape("https://localhost:8787").unusable.join(), /this machine/);
    assert.match(originShape("https://agent.example.com/app").unusable.join(), /origin only/);
    assert.deepEqual(originShape("https://agent.example.com").unusable, []);
  });

  test("passes an owned origin that answers as this agent", async () => {
    const cfg = config("https://agent.example.com");
    const { fetchImpl, asked } = serving(cfg);
    const report = await checkPublicOrigin(cfg, fetchImpl);
    assert.deepEqual(report.problems, []);
    assert.equal(report.ok, true);
    assert.equal(report.temporary, null);
    assert.deepEqual(asked, ["/health", "/.well-known/agent-card.json", "/agent/registration.json"]);
  });

  test("a temporary tunnel that answers correctly is reported as temporary, and nothing else", async () => {
    const cfg = config("https://timely-generates-filters-communist.trycloudflare.com", "celo-sepolia");
    const report = await checkPublicOrigin(cfg, serving(cfg).fetchImpl);
    assert.equal(report.ok, false);
    assert.equal(report.temporary, "trycloudflare.com");
    assert.equal(report.problems.length, 1);
    assert.match(report.problems[0], /changes whenever the tunnel restarts/);
  });

  test("an origin serving another agent, chain or origin is refused", async () => {
    const cfg = config("https://agent.example.com");
    const other = { ...cfg, publicUrl: "https://old.example.net", agentAddress: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const };
    const report = await checkPublicOrigin(cfg, serving(cfg, {
      "/health": { ok: true, mode: "sim", network: { chainId: 11142220 }, agent: other.agentAddress },
      "/.well-known/agent-card.json": buildAgentCard(other),
      "/agent/registration.json": buildErc8004Registration(other),
    }).fetchImpl);
    assert.equal(report.ok, false);
    const text = report.problems.join("\n");
    assert.match(text, /chainId 11142220/);
    assert.match(text, /reports agent/);
    assert.match(text, /advertises https:\/\/old\.example\.net\/a2a/);
    assert.match(text, /payTo/);
    assert.match(text, /other origins: https:\/\/old\.example\.net/);
  });

  test("an origin that does not answer is refused without throwing", async () => {
    const cfg = config("https://agent.example.com");
    const report = await checkPublicOrigin(cfg, serving(cfg, { "/health": new Error("connect ECONNREFUSED") }).fetchImpl);
    assert.equal(report.ok, false);
    assert.match(report.problems.join("\n"), /GET \/health failed: connect ECONNREFUSED/);
  });

  test("the on-chain document round-trips and names the agent id once it is known", () => {
    const cfg = config("https://agent.example.com");
    const minted = decodeRegistrationDataUri(registrationDataUri(cfg));
    assert.deepEqual(minted?.registrations, []);
    const updated = decodeRegistrationDataUri(registrationDataUri(cfg, 1233));
    assert.deepEqual(updated?.registrations, [{ agentId: 1233, agentRegistry: `eip155:42220:${cfg.network.erc8004.identityRegistry}` }]);
    assert.deepEqual(updated?.services.map((s) => s.endpoint), ["https://agent.example.com", "https://agent.example.com/.well-known/agent-card.json"]);
    assert.equal(decodeRegistrationDataUri("https://agent.example.com/agent/registration.json"), null);
  });
});
