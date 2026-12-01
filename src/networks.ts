/**
 * Celo network table.
 *
 * Every address here comes from a source we can name. Anything we could not verify is either
 * `null` or carries `verified: false`, and the README's "Verified / Not verified" table points
 * back at this file. Nothing is invented to fill a gap.
 *
 * Sources
 * - Celo mainnet token addresses + Textile reactor: Textile FX / Celo hackathon material
 *   (DalloPay_해커톤4종_제출패키지 §2-1, itself from the event page), re-checked against the live
 *   Textile FX levels feed (`GET /v2/rfq/levels?chainId=42220`) which echoes the same token
 *   addresses and decimals.
 * - ERC-8004 registries: https://docs.celo.org/build-on-celo/build-with-ai/8004
 * - Celo Sepolia chain id / RPC / explorer: https://docs.celo.org/build/tools/testnets/celo-sepolia
 *   and the Celo developer skill (`docs.celo.org/skill.md`).
 * - Celo Sepolia USD₮ token: `0xd077A400968890Eacc75cdc901F0356c943e4fDb`, read on-chain with
 *   `npm run check` (symbol/decimals) — see docs/chain-check.json.
 */

export type Address = `0x${string}`;

export interface TokenRef {
  symbol: string;
  address: Address;
  decimals: number;
  /** False when the address could not be confirmed from a primary source. */
  verified: boolean;
  note?: string;
}

export interface NetworkInfo {
  key: "celo-mainnet" | "celo-sepolia";
  label: string;
  chainId: number;
  rpcUrl: string;
  explorerBase: string;
  isTestnet: boolean;
  erc8004: {
    identityRegistry: Address;
    reputationRegistry: Address;
  };
  /** USDT is the corridor's quote/payment asset (sell side). */
  usdt: TokenRef;
  /** Local stablecoins the agent can pay out. */
  local: Record<string, TokenRef | null>;
  textile: {
    /** Textile LimitOrderReactor (approve target + swap call target). */
    reactor: Address | null;
    /** Whether Textile FX has a live RFQ corridor for this chain. */
    corridor: boolean;
  };
}

export const CELO_MAINNET: NetworkInfo = {
  key: "celo-mainnet",
  label: "Celo Mainnet",
  chainId: 42220,
  rpcUrl: "https://forno.celo.org",
  explorerBase: "https://celoscan.io",
  isTestnet: false,
  erc8004: {
    identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    reputationRegistry: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  },
  usdt: {
    symbol: "USD₮",
    address: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
    decimals: 6,
    verified: true,
    note: "Celo mainnet Tether USD; decimals confirmed by the Textile FX levels feed (sellDecimals 6).",
  },
  local: {
    IDRX: {
      symbol: "IDRX",
      address: "0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22",
      decimals: 2,
      verified: true,
      note: "IDRX has two decimals on Celo mainnet, confirmed in Blockscout and the Textile FX levels feed.",
    },
    cNGN: {
      symbol: "cNGN",
      address: "0xF6829D7393dAe24509eb1E52eE8e572e2E271a4f",
      decimals: 6,
      verified: true,
      note: "Nigeria. decimals confirmed by the Textile FX levels feed (sellDecimals 6).",
    },
    wBRL: {
      symbol: "wBRL",
      address: "0xD76f5Faf6888e24D9F04Bf92a0c8B921FE4390e0",
      decimals: 18,
      verified: true,
      note: "Brazil. decimals from the hackathon brief's official token table.",
    },
    wARS: {
      symbol: "wARS",
      address: "0x0DC4F92879B7670e5f4e4e6e3c801D229129D90D",
      decimals: 18,
      verified: true,
    },
    wMXN: {
      symbol: "wMXN",
      address: "0x337E7456B420bD3481e7FA61fA9850343d610d34",
      decimals: 18,
      verified: true,
    },
    wCOP: {
      symbol: "wCOP",
      address: "0x8a1D45e102e886510e891d2Ec656a708991e2D76",
      decimals: 18,
      verified: true,
    },
  },
  textile: {
    reactor: "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3",
    corridor: true,
  },
};

export const CELO_SEPOLIA: NetworkInfo = {
  key: "celo-sepolia",
  label: "Celo Sepolia",
  chainId: 11142220,
  rpcUrl: "https://forno.celo-sepolia.celo-testnet.org",
  explorerBase: "https://sepolia.celoscan.io",
  isTestnet: true,
  erc8004: {
    identityRegistry: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    reputationRegistry: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
  },
  usdt: {
    symbol: "USD₮",
    address: "0xd077A400968890Eacc75cdc901F0356c943e4fDb",
    decimals: 6,
    verified: true,
    note: "Celo Sepolia USD₮ (Tether USD, 6 decimals). Address from Altana's Celo Sepolia table, symbol/decimals re-read on-chain by `npm run check`.",
  },
  local: {
    // Textile FX has no Celo Sepolia corridor and no IDRX deployment on the testnet; the demo
    // ledger mints a clearly-marked local token instead of borrowing a mainnet address.
    IDRX: null,
  },
  textile: {
    reactor: null,
    corridor: false,
  },
};

export const NETWORKS: Record<NetworkInfo["key"], NetworkInfo> = {
  "celo-mainnet": CELO_MAINNET,
  "celo-sepolia": CELO_SEPOLIA,
};

export function getNetwork(key: string): NetworkInfo {
  const net = NETWORKS[key as NetworkInfo["key"]];
  if (!net) {
    throw new Error(`unknown NETWORK ${JSON.stringify(key)} — use one of ${Object.keys(NETWORKS).join(", ")}`);
  }
  return net;
}

export function explorerTx(net: NetworkInfo, hash: string): string {
  return `${net.explorerBase}/tx/${hash}`;
}

export function explorerAddress(net: NetworkInfo, address: string): string {
  return `${net.explorerBase}/address/${address}`;
}
