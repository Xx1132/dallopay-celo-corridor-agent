/**
 * `npm run agent:metadata` — write the two documents an ERC-8004 agent publishes.
 *
 *   out/agent-card.json             A2A agent card  (served at /.well-known/agent-card.json)
 *   out/erc8004-registration.json   ERC-8004 registration file (served at /agent/registration.json)
 *
 * AGENT_ID is only used once the identity is actually registered on Celo; before that the
 * registration file lists no registrations rather than claiming an id that does not exist.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { buildAgentCard, buildErc8004Registration } from "../agentCard.js";

const cfg = loadConfig();
const agentId = process.env.AGENT_ID ? Number(process.env.AGENT_ID) : undefined;
const card = buildAgentCard(cfg);
const registration = buildErc8004Registration(cfg, agentId);

mkdirSync("out", { recursive: true });
writeFileSync("out/agent-card.json", JSON.stringify(card, null, 2));
writeFileSync("out/erc8004-registration.json", JSON.stringify(registration, null, 2));

console.log(`agent card            out/agent-card.json`);
console.log(`  protocolVersion     ${card.protocolVersion}`);
console.log(`  url                 ${card.url}`);
console.log(`  skills              ${card.skills.map((s) => s.id).join(", ")}`);
console.log(`  payment             ${card.payment.scheme} ${card.payment.asset} on ${card.payment.network}`);
console.log(`ERC-8004 registration out/erc8004-registration.json`);
console.log(`  services            ${registration.services.map((s) => s.name).join(", ")}`);
console.log(`  registrations       ${registration.registrations.length === 0 ? "none yet (set AGENT_ID after registering)" : JSON.stringify(registration.registrations)}`);
console.log(`  x402Support         ${registration.x402Support}`);
