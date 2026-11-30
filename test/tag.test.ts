import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, erc20Abi } from "viem";
import {
  ATTRIBUTION_MARKER,
  attributionSuffix,
  decodeAttribution,
  stripAttribution,
  verifyAttribution,
} from "../src/tag.js";

const TAG = "celo_544ef6831a4a";
const TO = "0x1111111111111111111111111111111111111111" as const;

function transferCall(): `0x${string}` {
  return encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [TO, 50_000n] });
}

describe("ERC-8021 attribution suffix", () => {
  test("encodes [codes][length][schema 0][marker]", () => {
    const suffix = attributionSuffix(TAG);
    const bytes = suffix.slice(2);
    assert.equal(Buffer.from(TAG, "utf8").toString("hex"), bytes.slice(0, TAG.length * 2));
    assert.equal(parseInt(bytes.slice(TAG.length * 2, TAG.length * 2 + 2), 16), Buffer.from(TAG).length);
    assert.equal(bytes.slice(TAG.length * 2 + 2, TAG.length * 2 + 4), "00");
    assert.equal(`0x${bytes.slice(-32)}`, ATTRIBUTION_MARKER);
    assert.equal((suffix.length - 2) / 2, TAG.length + 2 + 16);
  });

  test("decodes a tagged ERC-20 transfer and agrees with the official SDK", () => {
    const call = transferCall();
    const tagged = `${call}${attributionSuffix(TAG).slice(2)}` as `0x${string}`;
    const decoded = decodeAttribution(tagged);
    assert.equal(decoded.present, true);
    assert.equal(decoded.schemaId, 0);
    assert.deepEqual(decoded.codes, [TAG]);
    assert.equal(decoded.crossChecked, true);
    assert.deepEqual(decoded.sdkCodes, [TAG]);
    assert.equal(decoded.offset, (call.length - 2) / 2);
  });

  test("carries several codes in one suffix", () => {
    const tagged = `${transferCall()}${attributionSuffix(["dallopay_corridor", TAG]).slice(2)}` as `0x${string}`;
    const decoded = decodeAttribution(tagged);
    assert.deepEqual(decoded.codes, ["dallopay_corridor", TAG]);
    assert.equal(decoded.crossChecked, true);
  });

  test("verifyAttribution accepts the required code and rejects others", () => {
    const tagged = `${transferCall()}${attributionSuffix(TAG).slice(2)}` as `0x${string}`;
    assert.equal(verifyAttribution(tagged, TAG).ok, true);
    const wrong = verifyAttribution(tagged, "celo_aaaaaaaaaaaa");
    assert.equal(wrong.ok, false);
    assert.match(wrong.reason ?? "", /celo_544ef6831a4a/);
  });

  test("an untagged transfer is reported as untagged, not as a parse error", () => {
    const decoded = decodeAttribution(transferCall());
    assert.equal(decoded.present, false);
    assert.deepEqual(decoded.codes, []);
    assert.match(decoded.reason ?? "", /no ERC-8021 marker/);
  });

  test("rejects a suffix with a broken marker or an unknown schema", () => {
    const suffix = attributionSuffix(TAG).slice(2);
    const broken = `${transferCall()}${suffix.slice(0, -2)}00` as `0x${string}`;
    assert.equal(decodeAttribution(broken).present, false);

    const schema1 = `${suffix.slice(0, -34)}01${suffix.slice(-32)}`;
    const decoded = decodeAttribution(`${transferCall()}${schema1}` as `0x${string}`);
    assert.equal(decoded.present, false);
    assert.match(decoded.reason ?? "", /schema/);
  });

  test("rejects a suffix whose code field is longer than the calldata", () => {
    // 4 bytes of codes but a length byte of 0xff: the field cannot fit in 22 bytes of calldata.
    const bad = `0x${'41'.repeat(4)}ff00${'8021'.repeat(8)}` as `0x${string}`;
    const decoded = decodeAttribution(bad);
    assert.equal(decoded.present, false);
    assert.match(decoded.reason ?? "", /overruns/);
  });

  test("handles null, empty and non-hex input without throwing", () => {
    for (const input of [null, undefined, "", "0x", "not-hex", "0xzz"]) {
      const decoded = decodeAttribution(input as string);
      assert.equal(decoded.present, false);
    }
  });

  test("stripAttribution returns the exact original calldata", () => {
    const call = transferCall();
    const tagged = `${call}${attributionSuffix(TAG).slice(2)}` as `0x${string}`;
    assert.equal(stripAttribution(tagged), call);
    assert.equal(stripAttribution(call), call);
  });
});
