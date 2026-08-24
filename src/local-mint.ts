// Hardened public-mint execution. The final chain state is refreshed shortly
// before firing; only eligible wallets are signed and only bounded RPC calls are
// allowed on the critical path.

import chalk from "chalk";
import { performance } from "perf_hooks";
import { Wallet, formatEther, keccak256 } from "ethers";
import { ChainProfile, explorerTx } from "./chains";
import {
  getCurrentFeeFloor,
  getLatestBlock,
  getRuntimeCodeIdentity,
} from "./chain-state";
import { warmConnections } from "./connection-warmer";
import { filterEligibleWallets, WalletPreflightSnapshot } from "./preflight";
import {
  BatchBlastOutcome,
  blastBatchToAll,
  parseRpcEndpoints,
  prepareStaggeredBatchBlasts,
  waitForReceipt,
} from "./rpc-blast";
import {
  RPC_WARM_TIMEOUT_MS,
  RpcBatchOutcome,
  envInt,
  errorMessage,
  rpcBatchRequest,
} from "./rpc-client";
import {
  LocalMintPlan,
  buildLocalMintPlan,
  decodeMintStatsResult,
  encodeMintStatsCall,
} from "./seadrop-public";
import { verifySelectedRuntimeAgainstHash } from "./seadrop-runtime";
import { waitUntil } from "./timer";
import { WsBatchSender, maskWsUrl } from "./ws-batch-sender";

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
  expectedNftRuntimeHash: string;
  wsSendUrls: string[];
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
  rawTx: string;
  txHash: string;
}

function mergeBatchOutcomes(
  outcomeSets: BatchBlastOutcome[][]
): BatchBlastOutcome[] {
  const merged = new Map<number, BatchBlastOutcome>();
  for (const outcomes of outcomeSets) {
    for (const outcome of outcomes) {
      const existing = merged.get(outcome.key);
      if (existing) existing.results.push(...outcome.results);
      else {
        merged.set(outcome.key, {
          key: outcome.key,
          txHash: outcome.txHash,
          results: [...outcome.results],
        });
      }
    }
  }
  return [...merged.values()].sort((a, b) => a.key - b.key);
}

function signedMilliseconds(value: number): string {
  return `${value >= 0 ? "+" : ""}${value}ms`;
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
  const staggeredBatches = prepareStaggeredBatchBlasts(
    prepared.map((transaction) => ({
      key: transaction.index,
      rawTx: transaction.rawTx,
    }))
  );

  const broadcastUrls = [...opts.rpcUrls];
  if (final.fireTime) {
    const warmAt = new Date(final.fireTime.getTime() - CONNECTION_WARM_LEAD_MS);
    if (warmAt.getTime() > Date.now()) {
      await waitUntil(warmAt, "Waiting for RPC warm-up", 30);
    }
  }

  const wsSenders = opts.wsSendUrls.map(
    (url, index) => new WsBatchSender(url, `WSS[${index}] ${maskWsUrl(url)}`)
  );
  const [warmResults, wsWarmResults] = await Promise.all([
    warmConnections(broadcastUrls, opts.sendOnlyUrls),
    Promise.allSettled(
      wsSenders.map((sender) =>
        sender.connectAndVerify(opts.chain.chainId, RPC_WARM_TIMEOUT_MS)
      )
    ),
  ]);
  const warmFailures = warmResults.filter((result) => !result.ok);
  for (const failure of warmFailures) {
    console.log(
      chalk.yellow(
        `  ⚠ ${parseRpcEndpoints([failure.url])[0].label} warm-up failed: ${failure.message}`
      )
    );
  }
  const activeWsSenders = wsSenders.filter((sender, index) => {
    const result = wsWarmResults[index];
    if (result.status === "fulfilled") {
      console.log(chalk.green(`  ✓ ${sender.label} connected and chain-verified`));
      return true;
    }
    console.log(
      chalk.yellow(`  ⚠ ${sender.label} unavailable: ${errorMessage(result.reason)}`)
    );
    sender.close();
    return false;
  });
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

  if (!final.fireTime) {
    console.log(chalk.bold.yellow("\n  🚀 Firing immediately..."));
  }

  const endpoints = parseRpcEndpoints(broadcastUrls);
  const baseFireTimeMs = final.fireTime?.getTime() ?? Date.now();
  const stageStartMs = final.plan.drop.startTime * 1_000;
  const preparedByIndex = new Map(prepared.map((tx) => [tx.index, tx]));

  const groupResponsePromises: Promise<BatchBlastOutcome[]>[] = [];
  for (let groupIndex = 0; groupIndex < staggeredBatches.length; groupIndex += 1) {
    const group = staggeredBatches[groupIndex];
    const waveTime = new Date(baseFireTimeMs + group.offsetMs);
    if (waveTime.getTime() > Date.now()) {
      await waitUntil(
        waveTime,
        `Waiting for mint wave ${groupIndex + 1}`,
        100
      );
    }

    const dispatchStart = performance.now();
    const httpBlast = blastBatchToAll(group.prepared, endpoints);
    const wsResponsePromises = activeWsSenders.map((sender) =>
      sender.sendBatch(group.prepared)
    );
    groupResponsePromises.push(
      Promise.all([httpBlast.responsePromise, ...wsResponsePromises]).then(
        mergeBatchOutcomes
      )
    );
    const dispatchMs = performance.now() - dispatchStart;
    const sinceStage = Date.now() - stageStartMs;
    console.log(
      chalk.bold.green(
        `  WAVE ${groupIndex + 1}/${staggeredBatches.length} ${signedMilliseconds(group.offsetMs)}: ${
          group.prepared.transactions.length
        } tx(s) × ${
          endpoints.length + activeWsSenders.length
        } endpoint batch(es) in ${dispatchMs.toFixed(2)}ms (${signedMilliseconds(sinceStage)} from on-chain stage start)`
      )
    );
    for (const transaction of group.prepared.transactions) {
      const tx = preparedByIndex.get(transaction.key);
      if (tx) console.log(chalk.gray(`    [W${tx.index}] ${tx.txHash}`));
    }
  }

  // Keep the complete T-50..T+50ms send window free of receipt-query traffic.
  // Receipt polling starts only after the final wave and remains independent
  // of RPC send responses. If every endpoint later proves a hard rejection,
  // abort that wallet's poll.
  const receiptControllers = new Map<number, AbortController>();
  const receiptPromises = new Map(
    prepared.map((transaction) => {
      const controller = new AbortController();
      receiptControllers.set(transaction.index, controller);
      return [
        transaction.index,
        waitForReceipt(
          transaction.txHash,
          opts.queryUrls,
          60_000,
          controller.signal
        ),
      ] as const;
    })
  );

  const responses = await Promise.all(groupResponsePromises).then(mergeBatchOutcomes);
  const responsesByKey = new Map(responses.map((response) => [response.key, response]));
  for (const response of responses) {
    if (response.results.every((result) => result.status === "rejected")) {
      receiptControllers.get(response.key)?.abort();
    }
  }

  console.log(chalk.gray("\n  Checking receipts for accepted or transport-unknown sends..."));
  await Promise.all(
    prepared.map(async (tx) => {
      const response = responsesByKey.get(tx.index);
      const results = response?.results || [];
      const allRejected =
        results.length > 0 && results.every((result) => result.status === "rejected");
      if (allRejected) {
        const reasons = [...new Set(results.map((result) => result.error).filter(Boolean))];
        console.log(chalk.bold.red(`  [W${tx.index}] rejected by every RPC.`));
        for (const reason of reasons) console.log(chalk.red(`      ${reason}`));
        return;
      }

      const receipt = await receiptPromises.get(tx.index)!;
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

  for (const sender of activeWsSenders) sender.close();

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

    const nftRuntime = await getRuntimeCodeIdentity(queryRpc, opts.nftContract);
    if (nftRuntime.hash !== opts.expectedNftRuntimeHash.toLowerCase()) {
      throw new Error("NFT contract runtime changed since confirmation; refusing to sign");
    }
    console.log(
      chalk.green(
        `  ✓ NFT runtime unchanged (${nftRuntime.byteLength} bytes, ${nftRuntime.hash.slice(0, 10)}…)`
      )
    );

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

    const latestBlock = await getLatestBlock(queryRpc);
    const localClockLagMs = Date.now() - latestBlock.timestamp * 1_000;
    const defaultClockLagLimitMs = opts.chain.chainId === 1 ? 20_000 : 5_000;
    const clockLagLimitMs = envInt(
      "MAX_CHAIN_CLOCK_LAG_MS",
      defaultClockLagLimitMs,
      500,
      60_000
    );
    if (localClockLagMs < -1_500 || localClockLagMs > clockLagLimitMs) {
      throw new Error(
        `Local clock/latest-block skew is ${localClockLagMs}ms (allowed -1500..${clockLagLimitMs}ms); refusing timed signing`
      );
    }
    console.log(chalk.gray(`  Local clock/latest-block skew: ${localClockLagMs}ms`));

    const feeFloor =
      latestBlock.baseFeePerGas ?? (await getCurrentFeeFloor(queryRpc));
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
    const snapshots = await fetchWalletPreflightBatch(
      queryRpc,
      opts.nftContract,
      wallets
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

interface WalletForBatchPreflight {
  key: string;
  index: number;
  wallet: Wallet;
}

function batchValue(
  outcomes: Map<number, RpcBatchOutcome<string>>,
  id: number,
  label: string,
  errors: string[]
): string | null {
  const outcome = outcomes.get(id);
  if (!outcome) {
    errors.push(`${label}: batch result missing`);
    return null;
  }
  if (outcome.error) {
    errors.push(`${label}: ${outcome.error.message}`);
    return null;
  }
  if (typeof outcome.result !== "string") {
    errors.push(`${label}: result is not a hex string`);
    return null;
  }
  return outcome.result;
}

function parseBatchQuantity(raw: string, label: string): bigint {
  if (!/^0x[0-9a-fA-F]+$/.test(raw)) {
    throw new Error(`${label} returned invalid hex ${raw}`);
  }
  return BigInt(raw);
}

async function fetchWalletPreflightBatch(
  rpcUrl: string,
  nftContract: string,
  wallets: WalletForBatchPreflight[]
): Promise<WalletPreflightSnapshot[]> {
  const calls = wallets.flatMap(({ index, wallet }) => {
    const baseId = index * 3 + 1;
    return [
      {
        id: baseId,
        method: "eth_getBalance",
        params: [wallet.address, "pending"],
      },
      {
        id: baseId + 1,
        method: "eth_getTransactionCount",
        params: [wallet.address, "pending"],
      },
      {
        id: baseId + 2,
        method: "eth_call",
        params: [
          { to: nftContract, data: encodeMintStatsCall(wallet.address) },
          "latest",
        ],
      },
    ];
  });
  const results = await rpcBatchRequest<string>(rpcUrl, calls);
  const outcomes = new Map(results.map((result) => [result.id, result]));

  return wallets.map(({ key, index, wallet }) => {
    const errors: string[] = [];
    const baseId = index * 3 + 1;
    const rawBalance = batchValue(outcomes, baseId, "balance", errors);
    const rawNonce = batchValue(outcomes, baseId + 1, "nonce", errors);
    const rawMintStats = batchValue(outcomes, baseId + 2, "mint stats", errors);
    let balance: bigint | null = null;
    let nonce: number | null = null;
    let mintStats: WalletPreflightSnapshot["mintStats"] = null;

    try {
      if (rawBalance) balance = parseBatchQuantity(rawBalance, "balance");
    } catch (err: unknown) {
      errors.push(`balance: ${errorMessage(err)}`);
    }
    try {
      if (rawNonce) {
        const parsed = parseBatchQuantity(rawNonce, "nonce");
        if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("nonce exceeds JavaScript safe integer range");
        }
        nonce = Number(parsed);
      }
    } catch (err: unknown) {
      errors.push(`nonce: ${errorMessage(err)}`);
    }
    try {
      if (rawMintStats) mintStats = decodeMintStatsResult(rawMintStats);
    } catch (err: unknown) {
      errors.push(`mint stats: ${errorMessage(err)}`);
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
  });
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
      rawTx,
      txHash: keccak256(rawTx),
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
