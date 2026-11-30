import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { canonicalJson, receiptHash, verifyReceiptDocument, type CorridorReceipt } from "../src/receipt.js";

function receipt(overrides: Partial<CorridorReceipt> = {}): CorridorReceipt {
  return {
    version: "dallopay.corridor-receipt/1",
    quote_id: "q_test",
    quote_hash: `0x${"11".repeat(32)}`,
    network: { name: "Celo Sepolia", chain_id: 11142220, mode: "simulated" },
    agent: { name: "DalloPay Corridor Agent", wallet: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" },
    freelancer: { name: "Putri", country: "Indonesia", wallet: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" },
    payment: {
      token: { symbol: "USD₮", address: "0xd077A400968890Eacc75cdc901F0356c943e4fDb", decimals: 6 },
      amount_raw: "50000",
      amount_display: "0.05",
      payer: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      pay_to: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      tx_hash: `0x${"22".repeat(32)}`,
      block_number: "1000001",
      tag_verified: true,
      attribution_codes: ["celo_544ef6831a4a"],
    },
    fx: {
      source: "simulated-corridor (indicative-table)",
      sell_token: "0xd077A400968890Eacc75cdc901F0356c943e4fDb",
      buy_token: "0x000000000000000000000000000000000d0d0D01",
      rate_ray: "",
      gross_amount_raw: "92196",
      fee_bps: 25,
      fee_amount_raw: "230",
      net_amount_raw: "91966",
      executed: true,
      simulated: true,
      tx_hash: `0x${"33".repeat(32)}`,
      tag_verified: true,
    },
    payout: {
      token: { symbol: "IDRX", address: "0x000000000000000000000000000000000d0d0D01", decimals: 6 },
      amount_raw: "91966",
      amount_display: "0.091966",
      from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      to: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
      tx_hash: `0x${"44".repeat(32)}`,
      tag_verified: true,
    },
    attribution: { tag: "celo_544ef6831a4a", verified_in: { payment: true, swap: true, payout: true } },
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("canonical receipt", () => {
  test("canonical JSON sorts keys at every level and drops whitespace", () => {
    const json = canonicalJson({ b: 1, a: { d: [3, 1], c: "x" } });
    assert.equal(json, '{"a":{"c":"x","d":[3,1]},"b":1}');
    assert.equal(canonicalJson({ a: 1 }), canonicalJson({ a: 1 }));
    assert.equal(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }).replace("2", "1"));
  });

  test("key order in the object does not change the hash", () => {
    const a = receipt();
    const shuffled = Object.fromEntries(Object.entries(a).reverse()) as unknown as CorridorReceipt;
    assert.equal(receiptHash(a), receiptHash(shuffled));
  });

  test("any field change changes the hash", () => {
    const base = receiptHash(receipt());
    const changedAmount = receiptHash(receipt({ quote_id: "q_other" }));
    assert.notEqual(base, changedAmount);

    const tampered = receipt();
    tampered.payout.amount_raw = "999999";
    assert.notEqual(receiptHash(tampered), base);
  });

  test("verifyReceiptDocument re-hashes a stored document and compares", () => {
    const doc = JSON.parse(JSON.stringify(receipt()));
    const hash = receiptHash(doc);
    const ok = verifyReceiptDocument(doc, hash);
    assert.equal(ok.matches, true);
    assert.equal(ok.recomputedHash, hash);

    doc.payout.to = "0x000000000000000000000000000000000000dEaD";
    const bad = verifyReceiptDocument(doc, hash);
    assert.equal(bad.matches, false);
  });

  test("bigint inputs are serialised as decimal strings, not objects", () => {
    assert.equal(canonicalJson({ v: 10n }), '{"v":"10"}');
  });
});
