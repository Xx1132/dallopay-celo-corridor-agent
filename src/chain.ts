import {
  createPublicClient,
  createWalletClient,
  http,
  encodeFunctionData,
  decodeFunctionData,
  encodeEventTopics,
  encodeAbiParameters,
  erc20Abi,
  keccak256,
  toHex,
  type Chain,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Address, NetworkInfo, TokenRef } from "./networks.js";
import { RECEIPT_REGISTRY_ABI } from "./registry.js";
import { attributionSuffix, decodeAttribution, verifyAttribution } from "./tag.js";
import type { AppConfig } from "./config.js";

/**
 * One interface, two ledgers.
 *
 * - `RpcChain` talks to a real Celo node with viem. The attribution suffix is attached at the
 *   *client* (`createWalletClient({ dataSuffix })`), which is the pattern the Celo docs recommend:
 *   every writeContract call on that client is tagged, so a future call site cannot forget it.
 * - `SimChain` is a deterministic in-memory ledger used by the demo, the tests and the screenshots.
 *   It implements ERC-20 balances, the ERC-8021 suffix, and a mirror of ReceiptRegistry's rules so
 *   the whole corridor can run end to end with no keys and no funds. Receipts produced on it say
 *   `network.mode = "simulated"`; the UI says "Celo Testnet · Demo".
 *
 * Both implement the same reader/writer shapes, so verification code has no branch on "are we
 * real": it verifies calldata, balances and receipts the same way either way.
 */

export interface ChainTx {
  hash: `0x${string}`;
  from: Address;
  to: Address | null;
  input: `0x${string}`;
  value: string;
  blockNumber: string;
}

export interface ChainLog {
  address: Address;
  topics: readonly `0x${string}`[];
  data: `0x${string}`;
}

export interface ChainTxReceipt {
  status: "success" | "reverted";
  blockNumber: string;
  logs: ChainLog[];
}

export interface ChainReader {
  readonly kind: "sim" | "rpc";
  readonly chainId: number;
  getTransaction(hash: string): Promise<ChainTx | null>;
  getTransactionReceipt(hash: string): Promise<ChainTxReceipt | null>;
  getBlockNumber(): Promise<bigint>;
  getBlockTimestamp?(blockNumber: bigint): Promise<number>;
  balanceOf(token: Address, owner: Address): Promise<bigint>;
  readTokenMeta(token: Address): Promise<{ symbol: string; decimals: number } | null>;
}

export interface AnchorArgs {
  receiptHash: `0x${string}`;
  quoteId: `0x${string}`;
  payer: Address;
  payTo: Address;
  usdAmountRaw: bigint;
  payoutAmountRaw: bigint;
  flowId: string;
}

export interface ChainWriter {
  readonly signerAddress: Address;
  /** `onBroadcast` runs once the transaction hash exists, before the confirmation wait. */
  transferErc20(args: { token: Address; to: Address; amount: bigint; from?: Address; onBroadcast?: (hash: `0x${string}`) => void }): Promise<{ hash: `0x${string}` }>;
  anchorReceipt(args: AnchorArgs): Promise<{ hash: `0x${string}` }>;
}

export class ChainWriteError extends Error {
  constructor(message: string, readonly code: string, readonly txHash?: `0x${string}`) {
    super(message);
    this.name = "ChainWriteError";
  }
}

/* ------------------------------------------------------------------------------------------------
 * Simulated ledger
 * ---------------------------------------------------------------------------------------------- */

export const SIM_REGISTRY_ADDRESS = "0x5B38Da6a701c568545dCfcB03FcB875f56beddC4" as Address;
/** Where the simulated corridor sends the USD₮ it buys: a bookkeeping address, not a person. */
export const SIM_CORRIDOR_ADDRESS = "0x00000000000000000000000000000000c0110D00" as Address;

interface SimTx extends ChainTx {
  status: "success" | "reverted";
  logs: ChainLog[];
  label?: string;
}

export interface SimAnchorRecord {
  receiptHash: `0x${string}`;
  quoteId: `0x${string}`;
  payer: Address;
  payTo: Address;
  usdAmountRaw: bigint;
  payoutAmountRaw: bigint;
  flowId: string;
  anchoredAt: number;
  anchoredBy: Address;
  codes: string[];
}

export class SimChain implements ChainReader, ChainWriter {
  readonly kind = "sim" as const;
  readonly registryAddress = SIM_REGISTRY_ADDRESS;
  readonly signerAddress: Address;

  private block = 1_000_000n;
  private nonce = 0;
  private readonly balances = new Map<string, Map<string, bigint>>();
  private readonly tokens = new Map<string, TokenRef>();
  private readonly txs = new Map<string, SimTx>();
  private readonly anchors = new Map<string, SimAnchorRecord>();
  private readonly settledQuotes = new Set<string>();

  constructor(
    readonly chainId: number,
    readonly tag: string,
    tokens: TokenRef[],
    agentAddress: Address
  ) {
    for (const t of tokens) this.registerToken(t);
    this.signerAddress = agentAddress;
  }

  registerToken(token: TokenRef): void {
    this.tokens.set(token.address.toLowerCase(), token);
    if (!this.balances.has(token.address.toLowerCase())) this.balances.set(token.address.toLowerCase(), new Map());
  }

  /** Mint on the simulated ledger (demo faucet). */
  fund(token: Address, owner: Address, amount: bigint): void {
    const book = this.book(token, owner);
    book.set(owner.toLowerCase(), (book.get(owner.toLowerCase()) ?? 0n) + amount);
  }

  private book(token: Address, _owner: Address): Map<string, bigint> {
    const key = token.toLowerCase();
    let b = this.balances.get(key);
    if (!b) {
      b = new Map();
      this.balances.set(key, b);
    }
    return b;
  }

  private tokenMeta(token: Address): { symbol: string; decimals: number } {
    const t = this.tokens.get(token.toLowerCase());
    if (!t) throw new ChainWriteError(`sim: unknown token ${token}`, "UNKNOWN_TOKEN");
    return { symbol: t.symbol, decimals: t.decimals };
  }

  private record(from: Address, to: Address, input: `0x${string}`, label?: string): SimTx {
    this.nonce += 1;
    this.block += 1n;
    const hash = keccak256(
      toHex(`dallopay-sim|${this.chainId}|${this.nonce}|${from}|${to}|${input}|${this.block}`)
    );
    const tx: SimTx = {
      hash,
      from,
      to,
      input,
      value: "0",
      blockNumber: this.block.toString(),
      status: "success",
      logs: [],
      label,
    };
    this.txs.set(hash.toLowerCase(), tx);
    return tx;
  }

  private transferLog(token: Address, from: Address, to: Address, amount: bigint): ChainLog {
    return {
      address: token,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: { from, to },
      }) as readonly `0x${string}`[],
      data: encodeAbiParameters([{ type: "uint256" }], [amount]),
    };
  }

  async transferErc20(args: {
    token: Address;
    to: Address;
    amount: bigint;
    from?: Address;
    onBroadcast?: (hash: `0x${string}`) => void;
    /** Tests only: send the transfer without the ERC-8021 suffix to prove it gets rejected. */
    tagged?: boolean;
  }): Promise<{ hash: `0x${string}` }> {
    const from = args.from ?? this.signerAddress;
    if (args.amount <= 0n) throw new ChainWriteError("sim: transfer amount must be positive", "ZERO_AMOUNT");
    this.tokenMeta(args.token);
    const book = this.book(args.token, from);
    const balance = book.get(from.toLowerCase()) ?? 0n;
    if (balance < args.amount) {
      throw new ChainWriteError(
        `sim: insufficient ${this.tokenMeta(args.token).symbol} balance for ${from} (${balance} < ${args.amount})`,
        "INSUFFICIENT_BALANCE"
      );
    }
    // calldata: real ERC-20 transfer encoding + the ERC-8021 suffix, exactly like a wallet client
    const call = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [args.to, args.amount] });
    const input = (args.tagged === false ? call : call + attributionSuffix(this.tag).slice(2)) as `0x${string}`;

    const tx = this.record(from, args.token, input, "transfer");
    book.set(from.toLowerCase(), balance - args.amount);
    const toBook = this.book(args.token, args.to);
    toBook.set(args.to.toLowerCase(), (toBook.get(args.to.toLowerCase()) ?? 0n) + args.amount);
    tx.logs.push(this.transferLog(args.token, from, args.to, args.amount));
    args.onBroadcast?.(tx.hash);
    return { hash: tx.hash };
  }

  /** Simulated corridor swap: USD₮ leaves the agent for the corridor, local token arrives. */
  async executeSwap(args: {
    sellToken: Address;
    buyToken: Address;
    sellAmountRaw: bigint;
    buyAmountRaw: bigint;
    from?: Address;
  }): Promise<{ hash: `0x${string}` }> {
    const from = args.from ?? this.signerAddress;
    const sellBook = this.book(args.sellToken, from);
    const balance = sellBook.get(from.toLowerCase()) ?? 0n;
    if (balance < args.sellAmountRaw) {
      throw new ChainWriteError(`sim: corridor swap needs ${args.sellAmountRaw}, wallet holds ${balance}`, "INSUFFICIENT_BALANCE");
    }
    // The swap call: the corridor is a contract, so the calldata is a call to it that carries the tag.
    const input = (encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "swap",
          inputs: [
            { name: "sellToken", type: "address" },
            { name: "buyToken", type: "address" },
            { name: "sellAmount", type: "uint256" },
            { name: "minBuyAmount", type: "uint256" },
          ],
          outputs: [],
          stateMutability: "nonpayable",
        },
      ] as const,
      functionName: "swap",
      args: [args.sellToken, args.buyToken, args.sellAmountRaw, args.buyAmountRaw],
    }) + attributionSuffix(this.tag).slice(2)) as `0x${string}`;

    const tx = this.record(from, SIM_CORRIDOR_ADDRESS, input, "swap");
    sellBook.set(from.toLowerCase(), balance - args.sellAmountRaw);
    const corridorBook = this.book(args.sellToken, SIM_CORRIDOR_ADDRESS);
    corridorBook.set(
      SIM_CORRIDOR_ADDRESS.toLowerCase(),
      (corridorBook.get(SIM_CORRIDOR_ADDRESS.toLowerCase()) ?? 0n) + args.sellAmountRaw
    );
    const buyBook = this.book(args.buyToken, from);
    buyBook.set(from.toLowerCase(), (buyBook.get(from.toLowerCase()) ?? 0n) + args.buyAmountRaw);
    tx.logs.push(this.transferLog(args.sellToken, from, SIM_CORRIDOR_ADDRESS, args.sellAmountRaw));
    // The credit is logged too, as the mainnet swap logs the maker's IDRX transfer to the agent.
    tx.logs.push(this.transferLog(args.buyToken, SIM_CORRIDOR_ADDRESS, from, args.buyAmountRaw));
    return { hash: tx.hash };
  }

  async anchorReceipt(args: AnchorArgs): Promise<{ hash: `0x${string}` }> {
    // Mirror of ReceiptRegistry's checks. The Solidity side is tested in contract-test/.
    if (args.receiptHash === `0x${"0".repeat(64)}`) throw new ChainWriteError("ZeroHash", "ZeroHash");
    if (args.quoteId === `0x${"0".repeat(64)}`) throw new ChainWriteError("ZeroHash", "ZeroHash");
    if (args.usdAmountRaw <= 0n || args.payoutAmountRaw <= 0n) throw new ChainWriteError("ZeroAmount", "ZeroAmount");
    if (!args.flowId) throw new ChainWriteError("EmptyFlowId", "EmptyFlowId");
    if (this.anchors.has(args.receiptHash.toLowerCase())) throw new ChainWriteError("DuplicateReceipt", "DuplicateReceipt");
    if (this.settledQuotes.has(args.quoteId.toLowerCase())) throw new ChainWriteError("DuplicateQuote", "DuplicateQuote");

    const input = (encodeFunctionData({
      abi: RECEIPT_REGISTRY_ABI,
      functionName: "anchorReceipt",
      args: [
        args.receiptHash,
        args.quoteId,
        args.payer,
        args.payTo,
        args.usdAmountRaw,
        args.payoutAmountRaw,
        args.flowId,
      ],
    }) + attributionSuffix(this.tag).slice(2)) as `0x${string}`;

    const check = verifyAttribution(input, this.tag);
    if (!check.ok) throw new ChainWriteError(`MissingAttributionTag: ${check.reason}`, "MissingAttributionTag");

    const tx = this.record(this.signerAddress, this.registryAddress, input, "anchor");
    const record: SimAnchorRecord = {
      ...args,
      anchoredAt: Math.floor(Date.now() / 1000),
      anchoredBy: this.signerAddress,
      codes: check.codes,
    };
    this.anchors.set(args.receiptHash.toLowerCase(), record);
    this.settledQuotes.add(args.quoteId.toLowerCase());
    return { hash: tx.hash };
  }

  /** Tests only: record arbitrary calldata (no state change) so rejection paths can be exercised. */
  async sendRaw(args: { from?: Address; to: Address; data: `0x${string}` }): Promise<{ hash: `0x${string}` }> {
    const tx = this.record(args.from ?? this.signerAddress, args.to, args.data, "raw");
    return { hash: tx.hash };
  }

  async getTransaction(hash: string): Promise<ChainTx | null> {
    const tx = this.txs.get(hash.toLowerCase());
    if (!tx) return null;
    const { status, logs, label, ...rest } = tx;
    return rest;
  }

  async getTransactionReceipt(hash: string): Promise<ChainTxReceipt | null> {
    const tx = this.txs.get(hash.toLowerCase());
    if (!tx) return null;
    return { status: tx.status, blockNumber: tx.blockNumber, logs: tx.logs };
  }

  async getBlockNumber(): Promise<bigint> {
    return this.block;
  }

  async balanceOf(token: Address, owner: Address): Promise<bigint> {
    return this.book(token, owner).get(owner.toLowerCase()) ?? 0n;
  }

  async readTokenMeta(token: Address): Promise<{ symbol: string; decimals: number } | null> {
    const t = this.tokens.get(token.toLowerCase());
    return t ? { symbol: t.symbol, decimals: t.decimals } : null;
  }

  async getAnchor(receiptHash: string): Promise<SimAnchorRecord | null> {
    return this.anchors.get(receiptHash.toLowerCase()) ?? null;
  }

  async isQuoteSettled(quoteId: string): Promise<boolean> {
    return this.settledQuotes.has(quoteId.toLowerCase());
  }

  /** All simulated transactions, newest last — used by the dashboard timeline. */
  listTransactions(): Array<ChainTx & { label?: string }> {
    return [...this.txs.values()].map(({ status, logs, ...rest }) => rest);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Real Celo node
 * ---------------------------------------------------------------------------------------------- */

export function viemChain(network: NetworkInfo): Chain {
  return {
    id: network.chainId,
    name: network.label,
    nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
    rpcUrls: { default: { http: [network.rpcUrl] } },
    blockExplorers: { default: { name: "explorer", url: network.explorerBase } },
  } as Chain;
}

export class RpcChain implements ChainReader, ChainWriter {
  readonly kind = "rpc" as const;
  readonly chainId: number;
  readonly signerAddress: Address;

  readonly publicClient;
  private readonly walletClient;
  private readonly registryAddress: Address;

  constructor(opts: { network: NetworkInfo; privateKey: `0x${string}`; tag: string; registryAddress: Address }) {
    const account = privateKeyToAccount(opts.privateKey);
    this.signerAddress = account.address;
    this.chainId = opts.network.chainId;
    const chain = viemChain(opts.network);
    this.registryAddress = opts.registryAddress;
    this.publicClient = createPublicClient({ chain, transport: http(opts.network.rpcUrl) });
    // Tagging at the client, per the Celo docs: every write on this wallet carries the suffix.
    this.walletClient = createWalletClient({
      account,
      chain,
      transport: http(opts.network.rpcUrl),
      dataSuffix: attributionSuffix(opts.tag),
    });
  }

  async getTransaction(hash: string): Promise<ChainTx | null> {
    try {
      const tx = await this.publicClient.getTransaction({ hash: hash as `0x${string}` });
      return {
        hash: tx.hash,
        from: tx.from,
        to: tx.to,
        input: tx.input,
        value: tx.value.toString(),
        blockNumber: tx.blockNumber ? tx.blockNumber.toString() : "0",
      };
    } catch {
      return null;
    }
  }

  async getTransactionReceipt(hash: string): Promise<ChainTxReceipt | null> {
    try {
      const r = await this.publicClient.getTransactionReceipt({ hash: hash as `0x${string}` });
      return {
        status: r.status,
        blockNumber: r.blockNumber.toString(),
        logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })),
      };
    } catch {
      return null;
    }
  }

  async getBlockTimestamp(blockNumber: bigint): Promise<number> {
    const block = await this.publicClient.getBlock({ blockNumber });
    return Number(block.timestamp) * 1000;
  }

  async getBlockNumber(): Promise<bigint> {
    return this.publicClient.getBlockNumber();
  }

  async balanceOf(token: Address, owner: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
  }

  async readTokenMeta(token: Address): Promise<{ symbol: string; decimals: number } | null> {
    try {
      const [symbol, decimals] = await Promise.all([
        this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
        this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      ]);
      return { symbol, decimals };
    } catch {
      return null;
    }
  }

  async transferErc20(args: { token: Address; to: Address; amount: bigint; from?: Address; onBroadcast?: (hash: `0x${string}`) => void }): Promise<{ hash: `0x${string}` }> {
    if (args.from && args.from.toLowerCase() !== this.signerAddress.toLowerCase()) {
      throw new ChainWriteError(
        `refusing to send from ${args.from}: this chain client only signs for ${this.signerAddress}`,
        "WRONG_SIGNER"
      );
    }
    const hash = await this.walletClient.writeContract({
      address: args.token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [args.to, args.amount],
    });
    args.onBroadcast?.(hash);
    await this.confirmWrite(hash, "Payout");
    return { hash };
  }

  async anchorReceipt(args: AnchorArgs): Promise<{ hash: `0x${string}` }> {
    if (!this.registryAddress) throw new ChainWriteError("REGISTRY_ADDRESS is not set", "NO_REGISTRY");
    const hash = await this.walletClient.writeContract({
      address: this.registryAddress,
      abi: RECEIPT_REGISTRY_ABI,
      functionName: "anchorReceipt",
      args: [
        args.receiptHash,
        args.quoteId,
        args.payer,
        args.payTo,
        args.usdAmountRaw,
        args.payoutAmountRaw,
        args.flowId,
      ],
    });
    await this.confirmWrite(hash, "Receipt anchor");
    return { hash };
  }

  private async confirmWrite(hash: `0x${string}`, label: string): Promise<void> {
    let receipt;
    try {
      receipt = await this.waitForReceipt(hash);
    } catch {
      throw new ChainWriteError(`${label} submitted as ${hash}; confirmation pending. Reconcile this hash before retrying.`, "CONFIRMATION_UNKNOWN", hash);
    }
    if (receipt.status !== "success") throw new ChainWriteError(`${label} ${hash} reverted`, "TX_REVERTED", hash);
  }

  /** Read-only helpers used by `npm run check`. */
  async getBalance(address: Address): Promise<bigint> {
    return this.publicClient.getBalance({ address });
  }

  /* Live Textile FX swap port (src/fx/swap.ts). Every write still goes through the wallet client,
   * which appends the ERC-8021 suffix, so approvals and the swap itself are tagged as well. */
  async allowance(token: Address, owner: Address, spender: Address): Promise<bigint> {
    return this.publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "allowance",
      args: [owner, spender],
    });
  }

  async sendCalldata(args: { to: Address; data: `0x${string}`; value?: bigint }): Promise<{ hash: `0x${string}` }> {
    const hash = await this.walletClient.sendTransaction({
      to: args.to,
      data: args.data,
      value: args.value ?? 0n,
      chain: null,
    });
    return { hash };
  }

  async getTransactionInput(hash: string): Promise<`0x${string}` | null> {
    const tx = await this.getTransaction(hash);
    return tx?.input ?? null;
  }

  async waitForReceipt(hash: string, timeoutMs = 180_000): Promise<{ status: "success" | "reverted" }> {
    const r = await this.publicClient.waitForTransactionReceipt({
      hash: hash as `0x${string}`,
      timeout: timeoutMs,
    });
    return { status: r.status };
  }

  async isQuoteSettled(quoteId: `0x${string}`): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.registryAddress,
      abi: RECEIPT_REGISTRY_ABI,
      functionName: "isQuoteSettled",
      args: [quoteId],
    });
  }
}

export type ChainClient = ChainReader & ChainWriter;

/* ------------------------------------------------------------------------------------------------
 * Factory
 * ---------------------------------------------------------------------------------------------- */

export interface ChainBundle {
  chain: ChainClient;
  sim?: SimChain;
}

/**
 * Build the ledger for this run.
 *
 * Sim mode seeds: the buyer agent holds the client's USD₮, the corridor agent (us) holds a small
 * float, and the freelancer starts at zero local token so the payout is visible as a real balance
 * change rather than a rounding difference.
 */
export function createChain(cfg: AppConfig, opts: { usdt: Address; local: TokenRef }): ChainBundle {
  if (cfg.chainMode === "sim") {
    const sim = new SimChain(cfg.network.chainId, cfg.attributionTag, [cfg.network.usdt, opts.local], cfg.agentAddress);
    sim.fund(opts.local.address, cfg.agentAddress, 0n);
    return { chain: sim, sim };
  }
  if (!cfg.agentPrivateKey) {
    throw new Error("CHAIN_MODE=rpc needs AGENT_PRIVATE_KEY (and a funded wallet); see .env.example");
  }
  if (!cfg.registryAddress) {
    throw new Error("CHAIN_MODE=rpc needs REGISTRY_ADDRESS — deploy with `npm run deploy:registry` first");
  }
  // The deposit address printed on every quote must be the address this client signs for.
  const signer = privateKeyToAccount(cfg.agentPrivateKey).address;
  if (signer.toLowerCase() !== cfg.agentAddress.toLowerCase()) {
    throw new Error(
      `AGENT_ADDRESS (${cfg.agentAddress}) does not match AGENT_PRIVATE_KEY (${signer}); quotes would name the wrong deposit address`
    );
  }
  return {
    chain: new RpcChain({
      network: cfg.network,
      privateKey: cfg.agentPrivateKey,
      tag: cfg.attributionTag,
      registryAddress: cfg.registryAddress,
    }),
  };
}

/** Decode an ERC-20 `transfer` call (suffix stripped ) → { to, amount } or null. */
export function decodeErc20Transfer(input: `0x${string}`): { to: Address; amount: bigint } | null {
  const decoded = decodeAttribution(input);
  const data = decoded.present && decoded.offset !== null ? (`0x${input.slice(2, 2 + decoded.offset * 2)}` as `0x${string}`) : input;
  try {
    const call = decodeFunctionData({ abi: erc20Abi, data });
    if (call.functionName !== "transfer") return null;
    const [to, amount] = call.args as [Address, bigint];
    return { to, amount };
  } catch {
    return null;
  }
}
