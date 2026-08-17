// Hardened public-mint execution. The final chain state is refreshed shortly
// before firing; only eligible wallets are signed and only bounded RPC calls are
// allowed on the critical path.

import chalk from "chalk";
import { performance } from "perf_hooks";
import { Wallet, formatEther } from "ethers";
import { ChainProfile, explorerTx } from "./chains";
import { getBalance, getCurrentFeeFloor, getPendingNonce } from "./chain-state";
import { warmConnections } from "./connection-warmer";
import { filterEligibleWallets, WalletPreflightSnapshot } from "./preflight";
import {
  PreparedBlast,
  blastToAll,
  parseRpcEndpoints,
  prepareBlast,
  waitForReceipt,
} from "./rpc-blast";
import { RPC_WARM_TIMEOUT_MS, envInt, errorMessage } from "./rpc-client";
import {
  LocalMintPlan,
  buildLocalMintPlan,
  fetchMintStats,
} from "./seadrop-public";
import { verifySelectedRuntimeAgainstHash } from "./seadrop-runtime";
import { waitForMintTime, waitUntil } from "./timer";

export type TimingMode = "stage" | "custom" | "now";

export interface LocalSnipeOpts {
  nftContract: string;
  quantity: number;
  walletKeys: string[];
  rpcUrls: string[];
  queryUrls: string[];
  sendOnlyUrls: string[];
  maxFeePerGas: bigint;
  maxPriorityFee: bigint;
  gasLimit: number;
  targetStart: Date | null;
  timingMode: TimingMode;
  initialPlan: LocalMintPlan;
  chain: ChainProfile;
  expectedSeaDropNormalizedHash: string;
}

const PREFLIGHT_LEAD_MS = envInt("PREFLIGHT_LEAD_MS", 5_000, 1_000, 60_000);
const CONNECTION_WARM_LEAD_MS = envInt(
  "CONNECTION_WARM_LEAD_MS",
  1_500,
  100,
  10_000
);

interface PreparedWalletTx {
  index: number;
  address: string;
  blast: PreparedBlast;
}

export async function localPublicSnipe(opts: LocalSnipeOpts): Promise<void> {
  if (opts.queryUrls.length === 0) {
    throw new Error("No verified query-capable RPC is available");
  }
  if (opts.rpcUrls.length === 0) {
    throw new Error("No RPC endpoint is available for broadcast");
  }

  console.log(chalk.bold.magenta("\n── HARDENED LOCAL PUBLIC MINT ──"));
  console.log(chalk.gray(`  SeaDrop: ${opts.initialPlan.to}`));
  console.log(chalk.gray(`  NFT:     ${opts.nftContract}`));
  console.log(chalk.gray(`  Wallets: ${opts.walletKeys.length} loaded`));

  const final = await runFinalPreflight(opts);
  const prepared = await signEligibleTransactions(opts, final);

  const broadcastUrls = [...opts.rpcUrls];
  if (final.fireTime) {
    const warmAt = new Date(final.fireTime.getTime() - CONNECTION_WARM_LEAD_MS);
    if (warmAt.getTime() > Date.now()) {
      await waitUntil(warmAt, "Waiting for RPC warm-up", 30);
    }
  }

  const warmResults = await warmConnections(broadcastUrls, opts.sendOnlyUrls);
  const warmFailures = warmResults.filter((result) => !result.ok);
  for (const failure of warmFailures) {
    console.log(
      chalk.yellow(
        `  ⚠ ${parseRpcEndpoints([failure.url])[0].label} warm-up failed: ${failure.message}`
      )
    );
  }
  // Keep the exact user-approved broadcast set. A warm-up timeout neither adds
  // a fallback nor proves that a concurrent bounded send will fail.

  // One final best-effort bounded fee check after warm-up. A slow monitoring
  // request must never make the already-prepared transaction miss T0.
  try {
    const latestFeeFloor = await getCurrentFeeFloor(
      opts.queryUrls[0],
      Math.min(750, RPC_WARM_TIMEOUT_MS)
    );
    if (opts.maxFeePerGas < latestFeeFloor) {
      throw new Error(
        `Max fee ${opts.maxFeePerGas} is below the latest fee floor ${latestFeeFloor}; refusing guaranteed rejection`
      );
    }
  } catch (err: unknown) {
    const message = errorMessage(err);
    if (/below the latest fee floor/.test(message)) throw err;
    console.log(
      chalk.yellow(`  ⚠ Final sub-second fee recheck unavailable (${message}); using the successful T-5 check.`)
    );
  }

  if (final.fireTime) {
    await waitForMintTime(final.fireTime, 0);
  } else {
    console.log(chalk.bold.yellow("\n  🚀 Firing immediately..."));
  }

  const endpoints = parseRpcEndpoints(broadcastUrls);
  const dispatchStart = performance.now();
  const fired = prepared.map((entry) => {
    const sent = blastToAll(entry.blast, endpoints);
    return { ...entry, ...sent };
  });
  const dispatchMs = performance.now() - dispatchStart;
  const stageStartMs = final.plan.drop.startTime * 1_000;
  const sinceStage = Math.max(0, Date.now() - stageStartMs);

  console.log(
    chalk.bold.green(
      `  DISPATCHED ${fired.length} tx(s) in ${dispatchMs.toFixed(2)}ms (+${sinceStage}ms from on-chain stage start)`
    )
  );
  for (const tx of fired) {
    console.log(chalk.gray(`    [W${tx.index}] ${tx.txHash}`));
  }

  const responses = await Promise.all(
    fired.map(async (tx) => ({ ...tx, results: await tx.responsePromise }))
  );

  console.log(chalk.gray("\n  Checking receipts for accepted or transport-unknown sends..."));
  await Promise.all(
    responses.map(async (tx) => {
      const allRejected = tx.results.every((result) => result.status === "rejected");
      if (allRejected) {
        const reasons = [...new Set(tx.results.map((result) => result.error).filter(Boolean))];
        console.log(chalk.bold.red(`  [W${tx.index}] rejected by every RPC.`));
        for (const reason of reasons) console.log(chalk.red(`      ${reason}`));
        return;
      }

      const receipt = await waitForReceipt(tx.txHash, opts.queryUrls, 60_000);
      if (!receipt) {
        console.log(
          chalk.yellow(
            `  [W${tx.index}] no receipt before timeout — broadcast status remains unknown: ${explorerTx(
              opts.chain.chainId,
              tx.txHash
            )}`
          )
        );
        return;
      }

      const color = receipt.status === "SUCCESS" ? chalk.bold.green : chalk.bold.red;
      console.log(
        color(
          `  [W${tx.index}] Block ${receipt.block} | Pos ${receipt.position} | ${receipt.status} | Gas ${receipt.gasUsed}`
        )
      );
      console.log(
        chalk.gray(`  [W${tx.index}] ${explorerTx(opts.chain.chainId, tx.txHash)}`)
      );
    })
  );

  console.log(chalk.bold.white("\n===== HARDENED PUBLIC MINT COMPLETE =====\n"));
}

async function runFinalPreflight(opts: LocalSnipeOpts): Promise<{
  plan: LocalMintPlan;
  fireTime: Date | null;
  eligible: ReturnType<typeof filterEligibleWallets>["eligible"];
}> {
  let scheduled = opts.targetStart;

  for (;;) {
    if (scheduled) {
      const preflightAt = new Date(scheduled.getTime() - PREFLIGHT_LEAD_MS);
      if (preflightAt.getTime() > Date.now()) {
        console.log(
          chalk.gray(
            `  Final preflight scheduled ${PREFLIGHT_LEAD_MS}ms before fire time.`
          )
        );
        await waitUntil(preflightAt, "Waiting for final preflight", 20);
      }
    }

    const queryRpc = opts.queryUrls[0];
    console.log(chalk.bold.white("\nFinal preflight"));

    await verifySelectedRuntimeAgainstHash(
      queryRpc,
      opts.chain.chainId,
      opts.expectedSeaDropNormalizedHash
    );
    console.log(chalk.green("  ✓ SeaDrop runtime still matches the verified reference"));

    const plan = await buildLocalMintPlan(
      queryRpc,
      opts.nftContract,
      opts.quantity
    );
    if (!plan) {
      throw new Error("SeaDrop public drop is no longer readable at final preflight");
    }

    if (plan.value !== opts.initialPlan.value) {
      throw new Error(
        `Mint cost changed from ${formatEther(opts.initialPlan.value)} to ${formatEther(
          plan.value
        )}; user confirmation is required, so nothing was signed`
      );
    }
    if (plan.feeRecipient.toLowerCase() !== opts.initialPlan.feeRecipient.toLowerCase()) {
      throw new Error("Fee recipient changed after confirmation; nothing was signed");
    }
    if (plan.data.toLowerCase() !== opts.initialPlan.data.toLowerCase()) {
      throw new Error("Mint calldata changed after confirmation; nothing was signed");
    }
    if (plan.drop.maxTotalMintableByWallet <= 0) {
      throw new Error("Public drop wallet cap is zero; every mint would revert");
    }
    if (opts.quantity > plan.drop.maxTotalMintableByWallet) {
      throw new Error(
        `Quantity ${opts.quantity} exceeds current wallet cap ${plan.drop.maxTotalMintableByWallet}`
      );
    }

    const now = Date.now();
    const startMs = plan.drop.startTime * 1_000;
    const endMs = plan.drop.endTime * 1_000;
    if (now > endMs) throw new Error("Public mint stage ended before final preflight");

    let fireTime: Date | null;
    if (opts.timingMode === "stage") {
      fireTime = startMs > now ? new Date(startMs) : null;
      // If the project moved the stage materially later, wait and redo the full
      // state refresh at the new T-5 rather than holding stale signatures.
      if (fireTime && fireTime.getTime() - now > PREFLIGHT_LEAD_MS + 250) {
        if (!scheduled || Math.abs(fireTime.getTime() - scheduled.getTime()) > 250) {
          console.log(
            chalk.yellow(
              `  Stage start moved to ${fireTime.toISOString()}; rescheduling final preflight.`
            )
          );
          scheduled = fireTime;
          continue;
        }
      }
    } else if (opts.timingMode === "custom") {
      if (!opts.targetStart) throw new Error("Custom timing has no target time");
      const customMs = opts.targetStart.getTime();
      if (customMs < startMs || customMs > endMs) {
        throw new Error("Custom fire time is outside the refreshed on-chain stage window");
      }
      fireTime = customMs > now ? opts.targetStart : null;
    } else {
      if (now < startMs) {
        throw new Error("Fire-now selected but the refreshed public stage has not started");
      }
      fireTime = null;
    }

    const feeFloor = await getCurrentFeeFloor(queryRpc);
    console.log(chalk.gray(`  Current fee floor: ${Number(feeFloor) / 1e9} gwei`));
    if (opts.maxFeePerGas < feeFloor) {
      throw new Error(
        `Max fee ${Number(opts.maxFeePerGas) / 1e9} gwei is below the current fee floor ${
          Number(feeFloor) / 1e9
        } gwei`
      );
    }

    const wallets = opts.walletKeys.map((key, index) => ({
      key,
      index,
      wallet: new Wallet(key),
    }));
    const snapshots: WalletPreflightSnapshot[] = await Promise.all(
      wallets.map(async ({ key, index, wallet }) => {
        const errors: string[] = [];
        const [balanceResult, nonceResult, statsResult] = await Promise.allSettled([
          getBalance(queryRpc, wallet.address),
          getPendingNonce(queryRpc, wallet.address),
          fetchMintStats(queryRpc, opts.nftContract, wallet.address),
        ]);

        const balance =
          balanceResult.status === "fulfilled" ? balanceResult.value : null;
        const nonce = nonceResult.status === "fulfilled" ? nonceResult.value : null;
        const mintStats =
          statsResult.status === "fulfilled" ? statsResult.value : null;

        if (balanceResult.status === "rejected") {
          errors.push(`balance: ${errorMessage(balanceResult.reason)}`);
        }
        if (nonceResult.status === "rejected") {
          errors.push(`nonce: ${errorMessage(nonceResult.reason)}`);
        }
        if (statsResult.status === "rejected") {
          errors.push(`mint stats: ${errorMessage(statsResult.reason)}`);
        }

        return {
          index,
          key,
          address: wallet.address,
          balance,
          nonce,
          mintStats,
          errors,
        };
      })
    );

    const requiredBalance = BigInt(opts.gasLimit) * opts.maxFeePerGas + plan.value;
    const filtered = filterEligibleWallets(snapshots, {
      quantity: opts.quantity,
      requiredBalance,
      maxTotalMintableByWallet: plan.drop.maxTotalMintableByWallet,
    });

    for (const wallet of filtered.eligible) {
      console.log(
        chalk.green(
          `  ✓ [W${wallet.index}] ${wallet.address} nonce=${wallet.nonce} balance=${formatEther(
            wallet.balance
          )}`
        )
      );
    }
    for (const wallet of filtered.skipped) {
      console.log(
        chalk.yellow(`  ↷ [W${wallet.index}] ${wallet.address} skipped: ${wallet.reason}`)
      );
    }

    console.log(
      chalk.gray(
        `  Supply snapshot: ${filtered.currentTotalSupply}/${filtered.maxSupply}; ` +
          `${filtered.eligible.length}/${snapshots.length} wallet(s) eligible.`
      )
    );

    if (filtered.eligible.length === 0) {
      throw new Error("No wallet passed final preflight; nothing was signed or broadcast");
    }

    return { plan, fireTime, eligible: filtered.eligible };
  }
}

async function signEligibleTransactions(
  opts: LocalSnipeOpts,
  final: {
    plan: LocalMintPlan;
    eligible: ReturnType<typeof filterEligibleWallets>["eligible"];
  }
): Promise<PreparedWalletTx[]> {
  const start = performance.now();
  const prepared: PreparedWalletTx[] = [];

  for (const snapshot of final.eligible) {
    const wallet = new Wallet(snapshot.key);
    const rawTx = await wallet.signTransaction({
      to: final.plan.to,
      data: final.plan.data,
      value: final.plan.value,
      nonce: snapshot.nonce,
      maxFeePerGas: opts.maxFeePerGas,
      maxPriorityFeePerGas: opts.maxPriorityFee,
      gasLimit: opts.gasLimit,
      type: 2,
      chainId: opts.chain.chainId,
    });
    prepared.push({
      index: snapshot.index,
      address: snapshot.address,
      blast: prepareBlast(rawTx),
    });
  }

  console.log(
    chalk.green(
      `  ✓ ${prepared.length} eligible tx(s) signed and serialized in ${(
        performance.now() - start
      ).toFixed(1)}ms`
    )
  );
  return prepared;
}
