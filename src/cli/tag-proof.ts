/**
 * `npm run tag:proof` — show, byte for byte, how the attribution tag rides in calldata.
 *
 * Builds a real ERC-20 `transfer` to the configured freelancer wallet in the configured USD₮
 * (nothing is signed or broadcast), appends the ERC-8021 suffix with the official Celo SDK, then
 * decodes it back with our own parser and prints the layout. This is the same construction the
 * settlement pipeline uses for every transaction, including the registry anchor — where the
 * contract itself re-parses `msg.data` and refuses to store anything untagged.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { encodeFunctionData, erc20Abi } from "viem";
import { loadConfig } from "../config.js";
import { ATTRIBUTION_MARKER, attributionSuffix, decodeAttribution, verifyAttribution } from "../tag.js";
import { formatAmount } from "../money.js";

const cfg = loadConfig();
const amount = 50000n; // 0.05 USD₮ at 6 decimals
const to = cfg.freelancer.wallet;

const call = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });
const suffix = attributionSuffix(cfg.attributionTag);
const tagged = `${call}${suffix.slice(2)}` as `0x${string}`;
const decoded = decodeAttribution(tagged);
const verified = verifyAttribution(tagged, cfg.attributionTag);

console.log(`\nAttribution tag proof · ${cfg.network.label} (${cfg.network.chainId})`);
console.log(`token   ${cfg.network.usdt.symbol} ${cfg.network.usdt.address}`);
console.log(`to      ${to}`);
console.log(`amount  ${formatAmount(amount, cfg.network.usdt.decimals)}\n`);

console.log(`ERC-20 transfer calldata      ${call}`);
console.log(`  selector                    ${call.slice(0, 10)}  transfer(address,uint256)`);
console.log(`  length                      ${(call.length - 2) / 2} bytes`);
console.log(`\nERC-8021 suffix (@celo/attribution-tags)`);
console.log(`  hex                         ${suffix}`);
console.log(`  length                      ${(suffix.length - 2) / 2} bytes`);
const codeBytes = (suffix.length - 2) / 2 - 18;
console.log(`  structure                   [codes "${cfg.attributionTag}" (${codeBytes} bytes)] [length 0x${codeBytes.toString(16).padStart(2, "0")}] [schema 0x00] [marker ${ATTRIBUTION_MARKER}]`);
console.log(`\nTagged calldata               ${tagged}`);
console.log(`  byte offset of suffix       ${decoded.offset} (calldata is ${(tagged.length - 2) / 2} bytes)`);
console.log(`\nOur parser                    present=${decoded.present} schema=${decoded.schemaId} codes=[${decoded.codes.join(", ")}]`);
console.log(`Official SDK cross-check      ${decoded.crossChecked ? "agrees" : "DISAGREES"} (${decoded.sdkCodes?.join(", ") ?? "null"})`);
console.log(`verifyAttribution()           ${verified.ok ? "OK" : `FAILED: ${verified.reason}`}`);

mkdirSync("docs", { recursive: true });
writeFileSync(
  "docs/tag-proof.json",
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      network: { name: cfg.network.label, chainId: cfg.network.chainId },
      token: cfg.network.usdt.address,
      to,
      amountRaw: amount.toString(),
      calldata: call,
      suffix,
      suffixBytes: (suffix.length - 2) / 2,
      taggedCalldata: tagged,
      suffixOffset: decoded.offset,
      codes: decoded.codes,
      sdkCrossChecked: decoded.crossChecked,
      verified: verified.ok,
      note: "Built and decoded locally. Nothing was signed or broadcast.",
    },
    null,
    2
  )
);
console.log("\nwrote docs/tag-proof.json\n");
