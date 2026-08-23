// Chain registry — everything chain-specific lives here.

export interface ChainProfile {
  key: string;
  chainId: number;
  name: string;
  explorer: string;
  nativeSymbol: string;
  rpc: {
    alchemyHost?: string;
    // Public endpoints that support reads such as eth_chainId and eth_call.
    publicRead: string[];
    // Known chain-operated send-only endpoints. They are never appended when a
    // private/manual RPC is configured; users must explicitly enter one.
    trustedSendOnly: string[];
  };
}

export const CHAINS: ChainProfile[] = [
  {
    key: "ethereum",
    chainId: 1,
    name: "Ethereum",
    explorer: "https://etherscan.io",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "eth-mainnet.g.alchemy.com",
      publicRead: [
        "https://ethereum-rpc.publicnode.com",
        "https://eth.merkle.io",
        "https://cloudflare-eth.com",
      ],
      trustedSendOnly: [],
    },
  },
  {
    key: "base",
    chainId: 8453,
    name: "Base",
    explorer: "https://basescan.org",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "base-mainnet.g.alchemy.com",
      publicRead: [
        "https://mainnet.base.org",
        "https://base-rpc.publicnode.com",
      ],
      trustedSendOnly: ["https://mainnet-sequencer.base.org"],
    },
  },
  {
    key: "robinhood",
    chainId: 4663,
    name: "Robinhood Chain",
    explorer: "https://robinhoodchain.blockscout.com",
    nativeSymbol: "ETH",
    rpc: {
      alchemyHost: "robinhood-mainnet.g.alchemy.com",
      publicRead: ["https://rpc.mainnet.chain.robinhood.com"],
      trustedSendOnly: ["https://sequencer.mainnet.chain.robinhood.com"],
    },
  },
];

const DEFAULT_EXPLORER = "https://basescan.org";

export function resolveChain(
  idOrKey: string | number | bigint | null | undefined
): ChainProfile | undefined {
  if (idOrKey === null || idOrKey === undefined) return undefined;
  if (typeof idOrKey === "string") {
    const key = idOrKey.trim().toLowerCase();
    return CHAINS.find((c) => c.key === key);
  }
  const id = Number(idOrKey);
  return CHAINS.find((c) => c.chainId === id);
}

export function publicRpcs(profile: ChainProfile): string[] {
  return [...profile.rpc.publicRead, ...profile.rpc.trustedSendOnly];
}

export function explorerTx(
  idOrKey: string | number | bigint | null | undefined,
  txHash: string
): string {
  const profile = resolveChain(idOrKey);
  const base = profile?.explorer ?? DEFAULT_EXPLORER;
  return `${base}/tx/${txHash}`;
}
