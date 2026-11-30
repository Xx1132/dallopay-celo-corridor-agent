/**
 * ReceiptRegistry contract tests.
 *
 * They run on Hardhat's in-process EVM and talk to it through `hre.network.provider` with viem's
 * ABI encoding, so the suite needs no plugin and exercises exactly the ABI/bytecode that
 * scripts/deploy.ts puts on Celo.
 *
 * The ERC-8021 suffix is built here by a third, independent implementation (ten lines below) so the
 * test does not inherit the encoder's mistakes: TS encoder and Solidity parser are checked against
 * a spec transcription, not against each other.
 */
const { expect } = require("chai");
const hre = require("hardhat");
const {
  encodeDeployData,
  encodeFunctionData,
  decodeFunctionResult,
  decodeEventLog,
  encodeErrorResult,
  encodeAbiParameters,
  parseAbiParameters,
  keccak256,
  toHex,
  zeroHash,
  zeroAddress,
} = require("viem");

const artifact = require("../artifacts/contracts/ReceiptRegistry.sol/ReceiptRegistry.json");
const ABI = artifact.abi;

const TAG = "celo_544ef6831a4a";

/** ERC-8021 schema 0: [codes utf-8][len][0x00][0x8021 x8] */
function erc8021Suffix(codes) {
  const field = Array.isArray(codes) ? codes.join(",") : codes;
  const fieldHex = Buffer.from(field, "utf8").toString("hex");
  const len = Buffer.from(field, "utf8").length.toString(16).padStart(2, "0");
  return "0x" + fieldHex + len + "00" + "8021".repeat(8);
}

const HASH_A = keccak256(toHex("dallopay.corridor-receipt/1:A"));
const HASH_B = keccak256(toHex("dallopay.corridor-receipt/1:B"));
const QUOTE_A = keccak256(toHex("quote:A"));
const QUOTE_B = keccak256(toHex("quote:B"));

const rpc = (method, params) => hre.network.provider.request({ method, params });

async function deploy(code = TAG) {
  const accounts = await rpc("eth_accounts");
  const data = encodeDeployData({ abi: ABI, bytecode: artifact.bytecode, args: [code] });
  const hash = await rpc("eth_sendTransaction", [{ from: accounts[0], data }]);
  const receipt = await rpc("eth_getTransactionReceipt", [hash]);
  return { address: receipt.contractAddress, accounts };
}

async function read(address, functionName, args = []) {
  const data = encodeFunctionData({ abi: ABI, functionName, args });
  const res = await rpc("eth_call", [{ to: address, data }, "latest"]);
  return decodeFunctionResult({ abi: ABI, functionName, data: res });
}

/** Send a call, optionally with an ERC-8021 suffix appended (as a wallet client would). */
async function write(address, from, functionName, args = [], suffix = null) {
  let data = encodeFunctionData({ abi: ABI, functionName, args });
  if (suffix) data = data + suffix.slice(2);
  const hash = await rpc("eth_sendTransaction", [{ from, to: address, data }]);
  const receipt = await rpc("eth_getTransactionReceipt", [hash]);
  return { hash, receipt };
}

function revertData(err) {
  if (!err) return "";
  if (typeof err.data === "string") return err.data;
  if (err.data && typeof err.data.data === "string") return err.data.data;
  const m = String(err.message || "").match(/0x[0-9a-fA-F]{8,}/);
  return m ? m[0] : "";
}

async function expectRevert(fn, errorName, args = []) {
  const expected = encodeErrorResult({ abi: ABI, errorName, args });
  const selector = expected.slice(0, 10);
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  expect(err, `expected revert ${errorName}`).to.not.equal(null);
  const data = revertData(err);
  expect(data.slice(0, 10).toLowerCase(), `revert selector should be ${errorName}`).to.equal(
    selector.toLowerCase()
  );
  if (args.length) expect(data.toLowerCase()).to.equal(expected.toLowerCase());
}

const ANCHOR_ARGS = (hash, quote, payer, payTo) => [hash, quote, payer, payTo, 50000n, 92196n, "flow-1"];

describe("ReceiptRegistry", () => {
  it("stores the attribution code it was deployed with and rejects an empty one", async () => {
    const { address } = await deploy();
    expect(await read(address, "attributionCode")).to.equal(TAG);
    await expectRevert(() => deploy(""), "EmptyAttributionCode");
  });

  it("anchors a tagged receipt and stores the terms", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;

    const { receipt } = await write(
      address,
      anchorer,
      "anchorReceipt",
      ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo),
      erc8021Suffix(TAG)
    );
    expect(receipt.status).to.equal("0x1");

    const log = decodeEventLog({ abi: ABI, data: receipt.logs[0].data, topics: receipt.logs[0].topics });
    expect(log.eventName).to.equal("ReceiptAnchored");
    expect(log.args.receiptHash).to.equal(HASH_A);
    expect(log.args.quoteId).to.equal(QUOTE_A);
    expect(log.args.payTo.toLowerCase()).to.equal(payTo.toLowerCase());
    expect(log.args.payer.toLowerCase()).to.equal(payer.toLowerCase());
    expect(log.args.usdAmountRaw).to.equal(50000n);
    expect(log.args.payoutAmountRaw).to.equal(92196n);
    expect(log.args.flowId).to.equal("flow-1");
    expect(log.args.codes).to.equal(TAG);
    expect(Number(log.args.anchoredAt)).to.be.greaterThan(0);

    expect(await read(address, "isAnchored", [HASH_A])).to.equal(true);
    expect(await read(address, "isQuoteSettled", [QUOTE_A])).to.equal(true);
    expect(await read(address, "totalAnchored")).to.equal(1n);

    const r = await read(address, "getReceipt", [HASH_A]);
    expect(r.receiptHash).to.equal(HASH_A);
    expect(r.quoteId).to.equal(QUOTE_A);
    expect(r.anchoredBy.toLowerCase()).to.equal(anchorer.toLowerCase());
  });

  it("refuses an anchoring transaction with no attribution suffix", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;

    await expectRevert(
      () => write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo)),
      "MissingAttributionTag",
      [TAG, ""]
    );
    expect(await read(address, "isAnchored", [HASH_A])).to.equal(false);
    expect(await read(address, "totalAnchored")).to.equal(0n);
  });

  it("refuses a suffix that carries a different code", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;

    await expectRevert(
      () =>
        write(
          address,
          anchorer,
          "anchorReceipt",
          ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo),
          erc8021Suffix("celo_aaaaaaaaaaaa")
        ),
      "MissingAttributionTag",
      [TAG, "celo_aaaaaaaaaaaa"]
    );
  });

  it("accepts a multi-code suffix when the required code is one of them", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;

    const { receipt } = await write(
      address,
      anchorer,
      "anchorReceipt",
      ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo),
      erc8021Suffix(["dallopay_corridor", TAG])
    );
    expect(receipt.status).to.equal("0x1");
    const log = decodeEventLog({ abi: ABI, data: receipt.logs[0].data, topics: receipt.logs[0].topics });
    expect(log.args.codes).to.equal(`dallopay_corridor,${TAG}`);
  });

  it("keeps the duplicate checks: one receipt hash once, one quote one receipt", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;
    const suffix = erc8021Suffix(TAG);

    await write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo), suffix);

    // same receipt hash again
    await expectRevert(
      () => write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_A, QUOTE_B, payer, payTo), suffix),
      "DuplicateReceipt",
      [HASH_A]
    );
    // a second receipt for a quote that is already settled
    await expectRevert(
      () => write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_B, QUOTE_A, payer, payTo), suffix),
      "DuplicateQuote",
      [QUOTE_A]
    );
    // a different quote with a fresh hash still anchors
    await write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_B, QUOTE_B, payer, payTo), suffix);

    expect(await read(address, "totalAnchored")).to.equal(2n);
  });

  it("rejects zero hashes, zero addresses, zero amounts and an empty flow id", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;
    const suffix = erc8021Suffix(TAG);
    const call = (args) => () => write(address, anchorer, "anchorReceipt", args, suffix);

    await expectRevert(call([zeroHash, QUOTE_A, payer, payTo, 1n, 1n, "f"]), "ZeroHash");
    await expectRevert(call([HASH_A, zeroHash, payer, payTo, 1n, 1n, "f"]), "ZeroHash");
    await expectRevert(call([HASH_A, QUOTE_A, zeroAddress, payTo, 1n, 1n, "f"]), "ZeroAddress");
    await expectRevert(call([HASH_A, QUOTE_A, payer, zeroAddress, 1n, 1n, "f"]), "ZeroAddress");
    await expectRevert(call([HASH_A, QUOTE_A, payer, payTo, 0n, 1n, "f"]), "ZeroAmount");
    await expectRevert(call([HASH_A, QUOTE_A, payer, payTo, 1n, 0n, "f"]), "ZeroAmount");
    await expectRevert(call([HASH_A, QUOTE_A, payer, payTo, 1n, 1n, ""]), "EmptyFlowId");
  });

  it("verifyReceipt matches hash + terms", async () => {
    const { address, accounts } = await deploy();
    const [anchorer, payer, payTo] = accounts;
    await write(address, anchorer, "anchorReceipt", ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo), erc8021Suffix(TAG));

    const ok = [HASH_A, QUOTE_A, payer, payTo, 50000n, 92196n];
    expect(await read(address, "verifyReceipt", ok)).to.equal(true);
    expect(await read(address, "verifyReceipt", [HASH_A, QUOTE_A, payer, payTo, 50000n, 92195n])).to.equal(false);
    expect(await read(address, "verifyReceipt", [HASH_A, QUOTE_A, payTo, payer, 50000n, 92196n])).to.equal(false);
    expect(await read(address, "verifyReceipt", [HASH_A, QUOTE_B, payer, payTo, 50000n, 92196n])).to.equal(false);
    expect(await read(address, "verifyReceipt", [HASH_B, QUOTE_A, payer, payTo, 50000n, 92196n])).to.equal(false);
  });

  it("is permissionless: any caller may anchor", async () => {
    const { address, accounts } = await deploy();
    const [a, payer, payTo, other] = accounts;
    await write(address, a, "anchorReceipt", ANCHOR_ARGS(HASH_A, QUOTE_A, payer, payTo), erc8021Suffix(TAG));
    await write(address, other, "anchorReceipt", ANCHOR_ARGS(HASH_B, QUOTE_B, payer, payTo), erc8021Suffix(TAG));

    expect(await read(address, "totalAnchored")).to.equal(2n);
    const b = await read(address, "getReceipt", [HASH_B]);
    expect(b.anchoredBy.toLowerCase()).to.equal(other.toLowerCase());
  });

  it("decodes a tagged calldata blob through decodeAttribution", async () => {
    const { address } = await deploy();
    const inner = encodeFunctionData({
      abi: ABI,
      functionName: "anchorReceipt",
      args: ANCHOR_ARGS(HASH_A, QUOTE_A, zeroAddress, zeroAddress),
    });
    const tagged = inner + erc8021Suffix(TAG).slice(2);
    const arg = encodeAbiParameters(parseAbiParameters("bytes"), [tagged]);

    const data = encodeFunctionData({ abi: ABI, functionName: "decodeAttribution", args: [tagged] });
    const res = await rpc("eth_call", [{ to: address, data }, "latest"]);
    const [present, codes] = decodeFunctionResult({ abi: ABI, functionName: "decodeAttribution", data: res });
    expect(present).to.equal(true);
    expect(codes).to.equal(TAG);
    expect(arg.length).to.be.greaterThan(0);

    // untagged data is reported as not present
    const data2 = encodeFunctionData({ abi: ABI, functionName: "decodeAttribution", args: [inner] });
    const res2 = await rpc("eth_call", [{ to: address, data: data2 }, "latest"]);
    const [present2, codes2] = decodeFunctionResult({ abi: ABI, functionName: "decodeAttribution", data: res2 });
    expect(present2).to.equal(false);
    expect(codes2).to.equal("");
  });
});
