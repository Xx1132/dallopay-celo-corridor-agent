import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { verifyTypedData } from "viem";
import {
  BASE_USDC, CELO_USDT, NATIVE,
  checkQuote, parseUnitsStrict, quoteRequest, typedDataOf, waitForFill,
  type Leg, type RelayQuote,
} from "../src/funding.js";

/**
 * The funding script signs one thing per leg: a Base USDC ReceiveWithAuthorization that Relay's
 * solver submits. These tests pin what is checked before that signature, using the shape of a live
 * Relay quote captured on 2026-12-06 (addresses replaced with test ones).
 */

const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const; // Hardhat test key #1
const AGENT = privateKeyToAccount(KEY).address;
const BUYER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as const;
const NOW = Date.parse("2026-12-06T00:00:00Z");
const REQUEST = `0x${"17".repeat(32)}`;

const usdtLeg: Leg = { label: "buyer payment", recipient: BUYER, destinationCurrency: CELO_USDT, amountOut: 1_100_000n, topupGasUsd: 50_000n };

function liveShapedQuote(overrides: { value?: Record<string, unknown>; details?: Record<string, unknown>; steps?: RelayQuote["steps"] } = {}): RelayQuote {
  return {
    requestId: REQUEST,
    steps: overrides.steps ?? [{
      id: "authorize1",
      kind: "signature",
      requestId: REQUEST,
      items: [{
        status: "incomplete",
        data: {
          sign: {
            signatureKind: "eip712",
            types: {
              ReceiveWithAuthorization: [
                { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
                { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
              ],
            },
            domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: BASE_USDC.toLowerCase() },
            primaryType: "ReceiveWithAuthorization",
            value: {
              from: AGENT, to: "0xccc88a9d1b4ed6b0eaba998850414b24f1c315be", value: "1229194", validAfter: 0,
              validBefore: NOW / 1000 + 3600, nonce: `0x${"3e".repeat(32)}`, ...overrides.value,
            },
          },
          post: { endpoint: "/execute/permits", method: "POST", body: { kind: "eip3009", requestId: REQUEST, api: "swap" } },
        },
        check: { endpoint: `/intents/status?requestId=${REQUEST}`, method: "GET" },
      }],
    }],
    details: {
      sender: AGENT,
      recipient: BUYER,
      currencyIn: { amount: "1229194", amountUsd: "1.228913", currency: { address: BASE_USDC.toLowerCase(), chainId: 8453, symbol: "USDC" } },
      currencyOut: { amount: "1100000", minimumAmount: "1100000", amountUsd: "1.098900", currency: { address: CELO_USDT.toLowerCase(), chainId: 42220, symbol: "USDT" } },
      currencyGasTopup: { amount: "1110518834399431414", amountUsd: "0.049999" },
      timeEstimate: 1.5,
      ...overrides.details,
    },
  };
}

describe("Relay funding route", () => {
  test("asks for an exact output, paid with a Base USDC permit, with the gas top-up only when wanted", () => {
    const body = quoteRequest(AGENT, usdtLeg);
    assert.equal(body.tradeType, "EXACT_OUTPUT");
    assert.equal(body.usePermit, true);
    assert.equal(body.originCurrency, BASE_USDC);
    assert.equal(body.amount, "1100000");
    assert.equal(body.topupGasAmount, "50000");
    const gas = quoteRequest(AGENT, { label: "agent gas", recipient: AGENT, destinationCurrency: NATIVE, amountOut: 10n ** 18n });
    assert.equal(gas.topupGas, undefined);
  });

  test("accepts the live quote shape and reports what it costs", () => {
    const s = checkQuote(liveShapedQuote(), AGENT, usdtLeg, { maxUsdcIn: 5_000_000n, now: NOW });
    assert.equal(s.requestId, REQUEST);
    assert.equal(s.usdcIn, 1_229_194n);
    assert.equal(s.amountOut, 1_100_000n);
    assert.equal(s.gasTopup, 1_110_518_834_399_431_414n);
    assert.ok(Math.abs(s.costUsd - 0.080014) < 1e-6);
  });

  test("refuses a quote that is not exactly the leg or the agent's own Base USDC authorization", () => {
    const refuse = (quote: RelayQuote, pattern: RegExp, cap = 5_000_000n) =>
      assert.throws(() => checkQuote(quote, AGENT, usdtLeg, { maxUsdcIn: cap, now: NOW }), pattern);
    refuse(liveShapedQuote({ details: { recipient: AGENT } }), /quote pays/);
    refuse(liveShapedQuote({ value: { from: BUYER } }), /moves funds from/);
    refuse(liveShapedQuote({ value: { value: "9999999" } }), /authorization moves 9999999/);
    refuse(liveShapedQuote({ value: { validBefore: NOW / 1000 + 3 * 86_400 } }), /validity window/);
    refuse(liveShapedQuote({ details: { currencyOut: { amount: "1099999", minimumAmount: "1099999", currency: { address: CELO_USDT, chainId: 42220 } } } }), /less than the requested/);
    refuse(liveShapedQuote({ details: { currencyGasTopup: null } }), /dropped the requested CELO gas top-up/);
    refuse(liveShapedQuote(), /above the cap/, 1_000_000n);
    const twoSteps = liveShapedQuote();
    twoSteps.steps = [{ id: "approve", kind: "transaction", items: [{ data: { to: BASE_USDC } }] }, ...twoSteps.steps];
    refuse(twoSteps, /expected one signature step/);
    const otherToken = liveShapedQuote();
    otherToken.steps[0].items[0].data.sign!.domain.verifyingContract = CELO_USDT;
    refuse(otherToken, /not for Base USDC/);
  });

  test("the typed data signs and verifies as the agent's ReceiveWithAuthorization", async () => {
    const quote = liveShapedQuote();
    const typed = typedDataOf(quote);
    assert.equal("EIP712Domain" in typed.types, false);
    assert.equal(typed.message.value, 1_229_194n);
    const account = privateKeyToAccount(KEY);
    const signature = await account.signTypedData(typed as any);
    assert.equal(await verifyTypedData({ ...(typed as any), address: AGENT, signature }), true);
  });

  test("waits through pending and failure until success with a destination hash, or a refund", async () => {
    const answers = [
      { status: "waiting" },
      { status: "failure" },
      { status: "pending", inTxHashes: ["0xin"] },
      { status: "success", inTxHashes: ["0xin"], txHashes: [] },
      { status: "success", inTxHashes: ["0xin"], txHashes: ["0xout"] },
    ];
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => answers.shift() });
    const seen: string[] = [];
    const fill = await waitForFill(fetchImpl, REQUEST, { sleep: async () => {}, onStatus: (s) => seen.push(s.status) });
    assert.equal(fill.status, "success");
    assert.deepEqual(fill.txHashes, ["0xout"]);
    assert.deepEqual(seen, ["waiting", "failure", "pending", "success", "success"]);

    const refund = await waitForFill(async () => ({ ok: true, status: 200, json: async () => ({ status: "refund", inTxHashes: ["0xin"] }) }), REQUEST, { sleep: async () => {} });
    assert.equal(refund.status, "refund");

    const stuck = await waitForFill(async () => ({ ok: true, status: 200, json: async () => ({ status: "pending" }) }), REQUEST, { sleep: async () => {}, timeoutMs: 20 });
    assert.match(stuck.status, /^timeout \(last: pending\)$/);
  });

  test("parses amounts without rounding", () => {
    assert.equal(parseUnitsStrict("1.1", 6), 1_100_000n);
    assert.equal(parseUnitsStrict("1", 18), 10n ** 18n);
    assert.equal(parseUnitsStrict("0.05", 6), 50_000n);
    assert.throws(() => parseUnitsStrict("1.0000001", 6), /more than 6 decimals/);
    assert.throws(() => parseUnitsStrict("-1", 6), /not an amount/);
  });
});
