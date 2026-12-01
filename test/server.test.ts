import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createApp } from "../src/server.js";
import { testContext } from "./helpers.js";
import type { AppContext } from "../src/server.js";

/**
 * HTTP surface: the agent card and ERC-8004 document shapes are checked field by field because a
 * judge (and a registry crawler) reads them literally; the quote/pay routes are checked through the
 * same paths a buyer agent would call.
 */

let ctx: AppContext;
let server: Server;
let base: string;

before(async () => {
  ctx = await testContext();
  server = createApp(ctx).listen(0);
  await new Promise((r) => server.once("listening", r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(() => {
  server.close();
});

const get = (path: string) => fetch(`${base}${path}`);
const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("HTTP surface", () => {
  test("health reports the mode, network and tag", async () => {
    const res = await get("/health");
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.mode, "sim");
    assert.equal(body.network.chainId, 11142220);
    assert.equal(body.attributionTag, "celo_544ef6831a4a");
    assert.equal(body.agent, ctx.cfg.agentAddress);
  });

  test("the A2A agent card is served at the well-known path and is internally consistent", async () => {
    const res = await get("/.well-known/agent-card.json");
    const card = await res.json();
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(card.protocolVersion, "0.3.0");
    assert.equal(card.name, "DalloPay Corridor Agent");
    assert.equal(card.url, `${ctx.cfg.publicUrl}/a2a`);
    assert.equal(card.provider.organization, "DalloPay");
    assert.equal(card.preferredTransport, "JSONRPC");
    assert.deepEqual(
      card.skills.map((s: { id: string }) => s.id),
      ["quote_corridor_payout", "verify_payment", "verify_receipt"]
    );
    for (const skill of card.skills) {
      assert.ok(skill.description.length > 20);
      assert.ok(skill.examples.length > 0);
      assert.deepEqual(skill.inputModes, ["application/json"]);
    }
    assert.equal(card.x402Support, false);
    assert.equal(card.payment.network, "eip155:11142220");
    assert.equal(card.payment.asset, ctx.cfg.network.usdt.address);
    assert.equal(card.payment.payTo, ctx.cfg.agentAddress);
    assert.equal(card.attribution.tag, "celo_544ef6831a4a");
    assert.equal(card.attribution.standard, "ERC-8021");
  });

  test("the advertised A2A JSON-RPC endpoint handles a structured quote and rejects unknown skills", async () => {
    const ask = (skill: string) => post("/a2a", {
      jsonrpc: "2.0", id: 3, method: "message/send",
      params: { message: { messageId: "buyer-1", kind: "message", role: "user", parts: [
        { kind: "data", data: { skill, amountUsd: "0.05" } },
      ] } },
    });
    const quoteReply = await (await ask("quote_corridor_payout")).json();
    assert.equal(quoteReply.id, 3);
    assert.equal(quoteReply.result.role, "agent");
    assert.equal(quoteReply.result.parts[0].data.quote.payment.amount_raw, "50000");
    const error = await (await ask("unknown")).json();
    assert.equal(error.error.code, -32602);
  });

  test("the ERC-8004 registration file validates against #registration-v1", async () => {
    const res = await get("/agent/registration.json");
    const reg = await res.json();
    assert.equal(res.status, 200);
    assert.equal(reg.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
    assert.equal(reg.name, "DalloPay Corridor Agent");
    assert.equal(reg.active, true);
    assert.equal(reg.x402Support, false);
    assert.deepEqual(reg.supportedTrust, ["reputation"]);
    assert.deepEqual(
      reg.services.map((s: { name: string }) => s.name),
      ["web", "A2A"]
    );
    for (const service of reg.services) {
      assert.match(service.endpoint, /^https?:\/\//, "endpoints must be absolute URLs");
    }
    // No AGENT_ID configured in tests → the file must not claim a registration that does not exist.
    assert.deepEqual(reg.registrations, []);
  });

  test("creating a quote returns terms a buyer can verify", async () => {
    const res = await post("/api/quotes", { amountUsd: "0.05", localToken: "IDRX" });
    const { quote } = await res.json();
    assert.equal(res.status, 201);
    assert.equal(quote.payment.amount_raw, "50000");
    assert.equal(quote.status, "open");
    assert.match(quote.terms_hash, /^0x[0-9a-f]{64}$/);
    assert.equal(quote.payment_url, `${ctx.cfg.publicUrl}/pay/${quote.id}`);

    const again = await (await get(`/api/quotes/${quote.id}`)).json();
    assert.equal(again.quote.terms_hash, quote.terms_hash);
    assert.equal(again.walletTransaction, null, "demo must never expose a wallet transaction");
  });

  test("a malformed quote request is refused with a readable error", async () => {
    const bad = await post("/api/quotes", { amountUsd: "abc" });
    assert.equal(bad.status, 500);
    const body = await bad.json();
    assert.match(body.error.message, /invalid amount/);

    const missing = await post("/api/quotes", {});
    assert.equal(missing.status, 400);

    const badPayer = await post("/api/quotes", { amountUsd: "0.05", payer: "0x123" });
    assert.equal(badPayer.status, 400);
  });

  test("demo pay settles the quote and exposes the receipt", async () => {
    const created = await (await post("/api/quotes", { amountUsd: "0.05", localToken: "IDRX" })).json();
    const res = await post(`/api/quotes/${created.quote.id}/demo-pay`, {});
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.settlement.status, "settled");
    assert.ok(body.settlement.receipt_hash);
    assert.equal(body.settlement.anchor.anchored, true);

    const receiptCheck = await post("/api/receipts/verify", {
      receipt: body.settlement.receipt,
      hash: body.settlement.receipt_hash,
    });
    assert.equal((await receiptCheck.json()).matches, true);

    const tampered = structuredClone(body.settlement.receipt);
    tampered.payout.amount_raw = "1";
    const tamperedCheck = await post("/api/receipts/verify", { receipt: tampered, hash: body.settlement.receipt_hash });
    assert.equal((await tamperedCheck.json()).matches, false);

    // a second demo-pay on a settled quote is a no-op that reports the existing settlement
    const replay = await post(`/api/quotes/${created.quote.id}/demo-pay`, {});
    assert.equal((await replay.json()).replayed, true);
  });

  test("paying with an unknown transaction is a 404 with the verification code", async () => {
    const created = await (await post("/api/quotes", { amountUsd: "0.05", localToken: "IDRX" })).json();
    const res = await post(`/api/quotes/${created.quote.id}/pay`, { txHash: `0x${"12".repeat(32)}` });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error.code, "TX_NOT_FOUND");
    assert.equal(body.settlement.status, "rejected");

    const badHash = await post(`/api/quotes/${created.quote.id}/pay`, { txHash: "0x1234" });
    assert.equal(badHash.status, 400);
  });

  test("state exposes what the dashboard renders, including the demo badge", async () => {
    const state = await (await get("/api/state")).json();
    assert.equal(state.badge, "Celo Testnet · Demo");
    assert.equal(state.mode, "sim");
    assert.equal(state.attributionTag, "celo_544ef6831a4a");
    assert.ok(state.quote);
    assert.ok(Array.isArray(state.settlements));
    assert.ok(Array.isArray(state.transactions));
    assert.match(state.agent.registry, /^0x[0-9a-fA-F]{40}$/);
  });

  test("the agent index lists the endpoints without needing any key", async () => {
    const body = await (await get("/agent")).json();
    assert.match(body.mode, /Demo/);
    assert.equal(body.documents.agentCard, "/.well-known/agent-card.json");
    assert.ok(body.endpoints.createQuote.startsWith("POST /api/quotes"));
    assert.ok(body.notes.length >= 1);
  });
});
