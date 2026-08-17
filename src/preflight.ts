import type { MintStats } from "./seadrop-public";

export interface WalletPreflightSnapshot {
  index: number;
  key: string;
  address: string;
  balance: bigint | null;
  nonce: number | null;
  mintStats: MintStats | null;
  errors: string[];
}

export interface EligibleWallet extends WalletPreflightSnapshot {
  balance: bigint;
  nonce: number;
  mintStats: MintStats;
}

export interface SkippedWallet {
  index: number;
  address: string;
  reason: string;
}

export interface PreflightFilterOptions {
  quantity: number;
  requiredBalance: bigint;
  maxTotalMintableByWallet: number;
}

export interface PreflightFilterResult {
  eligible: EligibleWallet[];
  skipped: SkippedWallet[];
  currentTotalSupply: bigint;
  maxSupply: bigint;
  remainingSupply: bigint;
}

export function filterEligibleWallets(
  snapshots: WalletPreflightSnapshot[],
  options: PreflightFilterOptions
): PreflightFilterResult {
  const { quantity, requiredBalance, maxTotalMintableByWallet } = options;
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error("Preflight quantity must be a positive integer");
  }
  if (maxTotalMintableByWallet <= 0) {
    throw new Error("SeaDrop maxTotalMintableByWallet is zero; every public mint would revert");
  }

  const eligible: EligibleWallet[] = [];
  const skipped: SkippedWallet[] = [];

  const validStats = snapshots
    .map((snapshot) => snapshot.mintStats)
    .filter((stats): stats is MintStats => stats !== null);
  if (validStats.length === 0) {
    return {
      eligible: [],
      skipped: snapshots.map((snapshot) => ({
        index: snapshot.index,
        address: snapshot.address,
        reason: snapshot.errors.join("; ") || "mint stats unavailable",
      })),
      currentTotalSupply: 0n,
      maxSupply: 0n,
      remainingSupply: 0n,
    };
  }

  // Use the most conservative coherent view seen across concurrent reads.
  const currentTotalSupply = validStats.reduce(
    (max, stats) => (stats.currentTotalSupply > max ? stats.currentTotalSupply : max),
    0n
  );
  const maxSupply = validStats.reduce(
    (min, stats) => (stats.maxSupply < min ? stats.maxSupply : min),
    validStats[0].maxSupply
  );
  const remainingSupply = maxSupply > currentTotalSupply
    ? maxSupply - currentTotalSupply
    : 0n;
  let remainingWalletSlots = remainingSupply / BigInt(quantity);

  for (const snapshot of snapshots.sort((a, b) => a.index - b.index)) {
    let reason: string | null = null;
    if (snapshot.errors.length > 0) {
      reason = snapshot.errors.join("; ");
    } else if (snapshot.balance === null) {
      reason = "balance unavailable";
    } else if (snapshot.nonce === null) {
      reason = "pending nonce unavailable";
    } else if (snapshot.mintStats === null) {
      reason = "mint stats unavailable";
    } else if (snapshot.balance < requiredBalance) {
      reason = `insufficient balance: has ${snapshot.balance}, needs ${requiredBalance}`;
    } else if (
      snapshot.mintStats.minterNumMinted + BigInt(quantity) >
      BigInt(maxTotalMintableByWallet)
    ) {
      reason =
        `wallet cap exceeded: already minted ${snapshot.mintStats.minterNumMinted}, ` +
        `quantity ${quantity}, cap ${maxTotalMintableByWallet}`;
    } else if (
      snapshot.mintStats.currentTotalSupply + BigInt(quantity) >
      snapshot.mintStats.maxSupply
    ) {
      reason = "collection has insufficient remaining supply";
    } else if (remainingWalletSlots <= 0n) {
      reason = "excluded to avoid collectively exceeding remaining collection supply";
    }

    if (reason) {
      skipped.push({
        index: snapshot.index,
        address: snapshot.address,
        reason,
      });
      continue;
    }

    eligible.push(snapshot as EligibleWallet);
    remainingWalletSlots -= 1n;
  }

  return {
    eligible,
    skipped,
    currentTotalSupply,
    maxSupply,
    remainingSupply,
  };
}
