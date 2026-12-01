import { encodeEventTopics, erc20Abi, toHex } from "viem";
import type { ChainLog } from "./chain.js";
import type { Address } from "./networks.js";

export function hasTransfer(logs: ChainLog[], token: Address, from: Address, to: Address, amount: bigint): boolean {
  const topics = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } });
  const value = toHex(amount, { size: 32 });
  return logs.some(log =>
    log.address.toLowerCase() === token.toLowerCase() && log.data.toLowerCase() === value &&
    log.topics.length === topics.length && topics.every((topic, i) => topic === log.topics[i].toLowerCase())
  );
}

/** Net units transferred to this account by this token in one mined transaction. */
export function netTransfers(logs: ChainLog[], token: Address, account: Address): bigint {
  const [signature, accountTopic] = encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: account } });
  let balanceChange = 0n;
  for (const log of logs) {
    if (log.address.toLowerCase() !== token.toLowerCase() || log.topics.length !== 3 ||
        log.topics[0].toLowerCase() !== signature || !/^0x[0-9a-f]{64}$/i.test(log.data)) continue;
    if (log.topics[1].toLowerCase() === accountTopic) balanceChange -= BigInt(log.data);
    if (log.topics[2].toLowerCase() === accountTopic) balanceChange += BigInt(log.data);
  }
  return balanceChange;
}
