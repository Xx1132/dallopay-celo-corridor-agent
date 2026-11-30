/**
 * ReceiptRegistry ABI, hand-written so runtime code (sim ledger, server, verification CLI) never
 * depends on Hardhat's build output being present. contracts/ReceiptRegistry.sol is the source of
 * truth; contract-test/ReceiptRegistry.test.cjs runs against the compiled artifact, so a drift
 * between this ABI and the contract shows up as a failing test rather than a silent mismatch.
 */
export const RECEIPT_REGISTRY_ABI = [
  {
    type: "constructor",
    inputs: [{ name: "code", type: "string", internalType: "string" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "anchorReceipt",
    inputs: [
      { name: "receiptHash", type: "bytes32", internalType: "bytes32" },
      { name: "quoteId", type: "bytes32", internalType: "bytes32" },
      { name: "payer", type: "address", internalType: "address" },
      { name: "payTo", type: "address", internalType: "address" },
      { name: "usdAmountRaw", type: "uint256", internalType: "uint256" },
      { name: "payoutAmountRaw", type: "uint256", internalType: "uint256" },
      { name: "flowId", type: "string", internalType: "string" },
    ],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "attributionCode",
    inputs: [],
    outputs: [{ name: "", type: "string", internalType: "string" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "totalAnchored",
    inputs: [],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "isAnchored",
    inputs: [{ name: "receiptHash", type: "bytes32", internalType: "bytes32" }],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "isQuoteSettled",
    inputs: [{ name: "quoteId", type: "bytes32", internalType: "bytes32" }],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "getReceipt",
    inputs: [{ name: "receiptHash", type: "bytes32", internalType: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        internalType: "struct ReceiptRegistry.Receipt",
        components: [
          { name: "receiptHash", type: "bytes32", internalType: "bytes32" },
          { name: "quoteId", type: "bytes32", internalType: "bytes32" },
          { name: "payer", type: "address", internalType: "address" },
          { name: "payTo", type: "address", internalType: "address" },
          { name: "usdAmountRaw", type: "uint256", internalType: "uint256" },
          { name: "payoutAmountRaw", type: "uint256", internalType: "uint256" },
          { name: "flowId", type: "string", internalType: "string" },
          { name: "anchoredAt", type: "uint256", internalType: "uint256" },
          { name: "anchoredBy", type: "address", internalType: "address" },
        ],
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "verifyReceipt",
    inputs: [
      { name: "receiptHash", type: "bytes32", internalType: "bytes32" },
      { name: "quoteId", type: "bytes32", internalType: "bytes32" },
      { name: "payer", type: "address", internalType: "address" },
      { name: "payTo", type: "address", internalType: "address" },
      { name: "usdAmountRaw", type: "uint256", internalType: "uint256" },
      { name: "payoutAmountRaw", type: "uint256", internalType: "uint256" },
    ],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "decodeAttribution",
    inputs: [{ name: "data", type: "bytes", internalType: "bytes" }],
    outputs: [
      { name: "present", type: "bool", internalType: "bool" },
      { name: "codes", type: "string", internalType: "string" },
    ],
    stateMutability: "pure",
  },
  {
    type: "event",
    name: "ReceiptAnchored",
    inputs: [
      { name: "receiptHash", type: "bytes32", indexed: true, internalType: "bytes32" },
      { name: "quoteId", type: "bytes32", indexed: true, internalType: "bytes32" },
      { name: "payTo", type: "address", indexed: true, internalType: "address" },
      { name: "payer", type: "address", indexed: false, internalType: "address" },
      { name: "usdAmountRaw", type: "uint256", indexed: false, internalType: "uint256" },
      { name: "payoutAmountRaw", type: "uint256", indexed: false, internalType: "uint256" },
      { name: "flowId", type: "string", indexed: false, internalType: "string" },
      { name: "anchoredAt", type: "uint256", indexed: false, internalType: "uint256" },
      { name: "anchoredBy", type: "address", indexed: false, internalType: "address" },
      { name: "codes", type: "string", indexed: false, internalType: "string" },
    ],
    anonymous: false,
  },
  { type: "error", name: "EmptyAttributionCode", inputs: [] },
  { type: "error", name: "EmptyFlowId", inputs: [] },
  { type: "error", name: "ZeroAddress", inputs: [] },
  { type: "error", name: "ZeroAmount", inputs: [] },
  { type: "error", name: "ZeroHash", inputs: [] },
  {
    type: "error",
    name: "DuplicateQuote",
    inputs: [{ name: "quoteId", type: "bytes32", internalType: "bytes32" }],
  },
  {
    type: "error",
    name: "DuplicateReceipt",
    inputs: [{ name: "receiptHash", type: "bytes32", internalType: "bytes32" }],
  },
  {
    type: "error",
    name: "MissingAttributionTag",
    inputs: [
      { name: "required", type: "string", internalType: "string" },
      { name: "found", type: "string", internalType: "string" },
    ],
  },
] as const;
