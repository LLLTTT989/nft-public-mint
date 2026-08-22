// Interactive hardened public-mint wizard.

import chalk from "chalk";
import {
  Wallet,
  formatEther,
  getAddress,
  isAddress,
} from "ethers";
import { CHAINS, ChainProfile, resolveChain } from "./chains";
import {
  getBalance,
  getCurrentFeeFloor,
  getRuntimeCodeIdentity,
} from "./chain-state";
import { localPublicSnipe, TimingMode } from "./local-mint";
import { parseNftLink } from "./nft-link";
import { askChoice, askHidden, askNumber, askText, askYesNo, closePrompts } from "./prompt";
import { parseRpcEndpoints } from "./rpc-blast";
import {
  maskRpc,
  planRpcs,
  privateRpcsFromEnv,
  resolveRpcsForChain,
  toRpcUrl,
  wsSendUrlsFromEnv,
} from "./rpc-resolver";
import { buildLocalMintPlan } from "./seadrop-public";
import { verifySeaDropRuntime } from "./seadrop-runtime";
import { resolveSlug } from "./slug-resolver";
import { istTimeToDate, toIST } from "./time-format";

export async function runWizard(): Promise<void> {
  printBanner();

  const walletKeys = await promptKeys();
  let chainKey = await askChoice<string>(
    "Which chain?",
    CHAINS.map((chain) => ({
      label: chain.name,
      value: chain.key,
      hint: `chain id ${chain.chainId}`,
    })),
    Math.max(
      0,
      CHAINS.findIndex(
        (chain) => chain.key === (process.env.CHAIN || "base").toLowerCase()
      )
    )
  );

  const quantity = await promptQuantity(walletKeys.length);
  const target = await promptTarget(chainKey);
  chainKey = target.chainKey;
  const chain = resolveChain(chainKey)!;

  const manualRpcs = await promptRpc(chain);
  const resolved = resolveRpcsForChain(chainKey, manualRpcs);
  console.log(chalk.gray(`  Source: ${resolved.source}`));
  console.log(chalk.gray(`  Checking ${resolved.urls.length} endpoint(s)...`));

  const rpcPlan = await planRpcs(
    resolved.urls,
    chain.chainId,
    resolved.trustedSendOnly
  );
  const wsSendUrls = wsSendUrlsFromEnv(chain.key);
  for (const dropped of rpcPlan.dropped) {
    console.log(
      chalk.red(
        `    ✗ ${labelOf(dropped.url)} reported chain ${dropped.chainId} — dropped`
      )
    );
  }
  for (const failure of rpcPlan.failures) {
    console.log(
      chalk.yellow(
        `    ✗ ${labelOf(failure.url)} unusable: ${failure.message.slice(0, 120)}`
      )
    );
  }
  for (const url of rpcPlan.queryUrls) {
    console.log(chalk.green(`    ✓ ${labelOf(url)} read + send`));
  }
  for (const url of rpcPlan.sendOnly) {
    console.log(chalk.green(`    ✓ ${labelOf(url)} trusted send-only`));
  }
  for (const url of wsSendUrls) {
    console.log(chalk.green(`    ✓ ${labelOf(url)} WSS hot-send`));
  }

  if (!rpcPlan.verified || rpcPlan.queryUrls.length === 0) {
    throw new Error(
      `No RPC endpoint verified chain id ${chain.chainId}; continuing would risk signing for the wrong network`
    );
  }
  if (rpcPlan.urls.length === 0) {
    throw new Error(`No usable RPC endpoint for ${chain.name}`);
  }

  const queryRpc = rpcPlan.queryUrls[0];

  console.log(chalk.bold.white("\nSeaDrop runtime"));
  console.log(
    chalk.gray(
      "  Comparing selected-chain bytecode with official Ethereum and Base references..."
    )
  );
  const runtimeReport = await verifySeaDropRuntime(queryRpc, chain);
  console.log(
    chalk.green(
      `  ✓ Official runtime verified (${runtimeReport.selected.byteLength} bytes, normalized ${shortHash(
        runtimeReport.referenceNormalizedHash
      )})`
    )
  );

  const nftRuntime = await getRuntimeCodeIdentity(queryRpc, target.contract);
  console.log(
    chalk.green(
      `  ✓ NFT runtime pinned (${nftRuntime.byteLength} bytes, ${shortHash(nftRuntime.hash)})`
    )
  );

  console.log(chalk.bold.white("\nDrop"));
  const mintPlan = await buildLocalMintPlan(queryRpc, target.contract, quantity);
  if (!mintPlan) {
    throw new Error(
      `No SeaDrop public drop readable for ${target.contract} on ${chain.name}`
    );
  }

  const now = Date.now();
  const startsAt = new Date(mintPlan.drop.startTime * 1_000);
  const endsAt = new Date(mintPlan.drop.endTime * 1_000);
  if (mintPlan.drop.maxTotalMintableByWallet <= 0) {
    throw new Error("Public drop wallet cap is zero; mintPublic would always revert");
  }
  if (quantity > mintPlan.drop.maxTotalMintableByWallet) {
    throw new Error(
      `Quantity ${quantity} exceeds the on-chain wallet cap ${mintPlan.drop.maxTotalMintableByWallet}`
    );
  }
  if (now > endsAt.getTime()) {
    throw new Error(`Public stage ended at ${toIST(endsAt)} IST`);
  }

  const live = now >= startsAt.getTime() && now <= endsAt.getTime();
  console.log(chalk.green("  ✓ Calldata built from current on-chain SeaDrop state"));
  console.log(chalk.gray(`    Fee recipient: ${mintPlan.feeRecipient}`));
  console.log(
    chalk.gray(
      `    Price:         ${formatEther(mintPlan.drop.mintPrice)} × ${quantity} = ${formatEther(
        mintPlan.value
      )} per wallet`
    )
  );
  console.log(
    chalk.gray(
      `    Max/wallet:    ${mintPlan.drop.maxTotalMintableByWallet}`
    )
  );
  console.log(
    chalk.gray(
      `    Window:        ${toIST(startsAt)} → ${toIST(endsAt)} IST ${
        live
          ? chalk.green("(live)")
          : chalk.yellow(`(opens in ${formatRemaining(startsAt.getTime() - now)})`)
      }`
    )
  );

  console.log(chalk.bold.white("\nGas"));
  const currentFeeFloor = await getCurrentFeeFloor(queryRpc);
  const currentFeeGwei = Number(currentFeeFloor) / 1e9;
  console.log(chalk.gray(`  Current fee floor: ${currentFeeGwei.toFixed(6)} gwei`));

  const envMaxFee = envNumber(
    "MAX_FEE_PER_GAS",
    chainKey === "ethereum" ? 80 : 2
  );
  const envPriority = envNumber(
    "MAX_PRIORITY_FEE",
    chainKey === "ethereum" ? 5 : 0.05
  );
  const suggestedMax = Math.max(
    envMaxFee,
    Math.ceil((currentFeeGwei * 2 + envPriority) * 1_000) / 1_000
  );
  const maxFeeGwei = await askNumber(
    "Max fee per gas (gwei) — hard ceiling",
    suggestedMax,
    { min: currentFeeGwei }
  );
  const priorityGwei = await askNumber(
    "Priority fee / tip (gwei)",
    Math.min(envPriority, maxFeeGwei),
    { min: 0, max: maxFeeGwei }
  );
  const gasLimit = Math.floor(
    await askNumber(
      "Gas limit",
      Number.parseInt(process.env.GAS_LIMIT || "250000", 10) || 250_000,
      { min: 21_000, max: 5_000_000, integer: true }
    )
  );
  const maxFeePerGas = gweiToWei(maxFeeGwei);
  const maxPriorityFee = gweiToWei(priorityGwei);

  const timing = await promptTiming(mintPlan.drop.startTime, mintPlan.drop.endTime);

  console.log(chalk.bold.white("\nWallet preview"));
  const wallets = walletKeys.map((key) => new Wallet(key));
  const previewBalances = await Promise.allSettled(
    wallets.map((wallet) => getBalance(queryRpc, wallet.address))
  );
  const required = BigInt(gasLimit) * maxFeePerGas + mintPlan.value;
  wallets.forEach((wallet, index) => {
    const result = previewBalances[index];
    if (result.status === "rejected") {
      console.log(
        chalk.yellow(
          `  [W${index}] ${wallet.address} balance unavailable now; final T-5 preflight will decide`
        )
      );
      return;
    }
    const enough = result.value >= required;
    const text = `  [W${index}] ${wallet.address} ${formatEther(result.value)} ${chain.nativeSymbol}`;
    console.log(
      enough
        ? chalk.gray(text)
        : chalk.yellow(
            `${text} — currently below worst-case requirement ${formatEther(required)}`
          )
    );
  });
  console.log(
    chalk.gray(
      "  Final eligibility is recalculated immediately before signing; ineligible wallets are skipped."
    )
  );

  console.log(chalk.bold.white("\n──────── READY ────────"));
  line("Chain", `${chain.name} (${chain.chainId})`);
  line("RPC", `${rpcPlan.queryUrls.length} query + ${rpcPlan.sendOnly.length} send-only`);
  line("WSS", wsSendUrls.length > 0 ? `${wsSendUrls.length} hot-send` : "disabled");
  line("Fallback", manualRpcs.length > 0 || privateRpcsFromEnv(chain.key).length > 0 ? "disabled" : "public-only mode");
  line("Target", target.label);
  line("Contract", target.contract);
  line("Wallets", `${wallets.length} loaded; final count determined at T-5`);
  line("Quantity", `${quantity} per eligible wallet`);
  line("Mint cost", `${formatEther(mintPlan.value)} per eligible wallet (+ gas)`);
  line("Gas", `${maxFeeGwei} / ${priorityGwei} gwei · limit ${gasLimit}`);
  line("Timing", timing.label);
  line("Runtime", shortHash(runtimeReport.referenceNormalizedHash));
  line("NFT code", shortHash(nftRuntime.hash));
  console.log(chalk.bold.white("───────────────────────"));

  if (!(await askYesNo(chalk.bold("Fire?"), false))) {
    console.log(chalk.yellow("\n  Aborted — nothing was signed or sent.\n"));
    closePrompts();
    return;
  }

  closePrompts();
  await localPublicSnipe({
    nftContract: target.contract,
    quantity,
    walletKeys,
    rpcUrls: rpcPlan.urls,
    queryUrls: rpcPlan.queryUrls,
    sendOnlyUrls: rpcPlan.sendOnly,
    maxFeePerGas,
    maxPriorityFee,
    gasLimit,
    targetStart: timing.targetStart,
    timingMode: timing.mode,
    initialPlan: mintPlan,
    chain,
    expectedSeaDropNormalizedHash: runtimeReport.referenceNormalizedHash,
    expectedNftRuntimeHash: nftRuntime.hash,
    wsSendUrls,
  });
}

async function promptKeys(): Promise<string[]> {
  console.log(chalk.bold.white("Private keys"));
  console.log(chalk.gray("  Paste one dedicated hot-wallet key per line. Blank line finishes."));
  console.log(chalk.gray("  Input is hidden and keys are never written to disk."));

  const keys: string[] = [];
  const seen = new Set<string>();
  for (;;) {
    const raw = await askHidden(chalk.gray(`  › key ${keys.length + 1}: `));
    if (!raw) {
      if (keys.length === 0) {
        console.log(chalk.red("  ✗ At least one key is required."));
        continue;
      }
      break;
    }

    const normalized = raw.startsWith("0x") ? raw : `0x${raw}`;
    try {
      const wallet = new Wallet(normalized);
      const key = wallet.address.toLowerCase();
      if (seen.has(key)) {
        console.log(chalk.yellow(`  ↷ Duplicate ${short(wallet.address)} skipped.`));
        continue;
      }
      seen.add(key);
      keys.push(normalized);
      console.log(chalk.green(`  ✓ [W${keys.length - 1}] ${wallet.address}`));
    } catch {
      console.log(chalk.red("  ✗ Invalid private key."));
    }
  }
  return keys;
}

async function promptQuantity(walletCount: number): Promise<number> {
  console.log(chalk.bold.white("\nQuantity"));
  const quantity = await askNumber("NFTs per wallet", 1, {
    min: 1,
    max: 100,
    integer: true,
  });
  if (walletCount > 1) {
    console.log(
      chalk.gray(`  Up to ${quantity * walletCount} total before final filtering.`)
    );
  }
  return quantity;
}

async function promptTarget(
  chainKey: string
): Promise<{ contract: string; label: string; chainKey: string }> {
  console.log(chalk.bold.white("\nNFT target"));
  console.log(chalk.gray("  Paste an OpenSea link, slug, or raw contract address."));
  let activeChain = chainKey;

  for (;;) {
    const raw = await askText("NFT link");
    if (!raw) continue;

    let parsed;
    try {
      parsed = parseNftLink(raw);
    } catch (err: unknown) {
      console.log(chalk.red(`  ✗ ${messageOf(err)}`));
      continue;
    }

    if (
      parsed.chainHint &&
      parsed.chainHint !== activeChain &&
      resolveChain(parsed.chainHint)
    ) {
      const hinted = resolveChain(parsed.chainHint)!;
      if (await askYesNo(`Link points to ${hinted.name}. Switch chain?`, true)) {
        activeChain = hinted.key;
      }
    }

    if (parsed.kind === "address") {
      const normalized = normalizeAddress(parsed.value);
      if (!normalized) {
        console.log(chalk.red("  ✗ Invalid 20-byte contract address."));
        continue;
      }
      if (normalized.checksumWarning) {
        console.log(chalk.yellow("  ⚠ Mixed-case checksum is invalid."));
        if (!(await askYesNo("Use this address anyway?", false))) continue;
      }
      return {
        contract: normalized.address,
        label: short(normalized.address),
        chainKey: activeChain,
      };
    }

    try {
      const apiKey = process.env.OPENSEA_API_KEY?.trim() || undefined;
      console.log(chalk.gray(`  Resolving slug "${parsed.value}"...`));
      const info = await resolveSlug(parsed.value, apiKey, activeChain);
      const normalized = normalizeAddress(info.contractAddress);
      if (!normalized) throw new Error("OpenSea returned an invalid contract address");
      if (info.chain && resolveChain(info.chain) && info.chain !== activeChain) {
        if (await askYesNo(`Collection is on ${info.chain}. Switch chain?`, true)) {
          activeChain = resolveChain(info.chain)!.key;
        }
      }
      console.log(chalk.green(`  ✓ ${info.name} → ${normalized.address}`));
      return {
        contract: normalized.address,
        label: info.name || parsed.value,
        chainKey: activeChain,
      };
    } catch (err: unknown) {
      console.log(chalk.red(`  ✗ ${messageOf(err)}`));
      console.log(chalk.gray("    Paste the raw contract address to avoid this lookup."));
    }
  }
}

async function promptRpc(profile: ChainProfile): Promise<string[]> {
  console.log(chalk.bold.white("\nRPC endpoints"));
  console.log(
    chalk.gray(
      "  Private/manual endpoints are isolated: no public fallback will be appended."
    )
  );
  console.log(chalk.gray("  Comma-separate every endpoint you explicitly want to receive the signed tx."));

  const fromEnv = privateRpcsFromEnv(profile.key);
  if (fromEnv.length > 0) {
    console.log(chalk.gray(`  .env: ${fromEnv.map(maskRpc).join(", ")}`));
    console.log(chalk.gray("  Blank keeps exactly those endpoints."));
  } else {
    console.log(
      chalk.yellow(
        `  No private endpoint configured. Blank uses only built-in public endpoints for ${profile.name}.`
      )
    );
  }

  for (;;) {
    const raw = await askText(`RPC for ${profile.name}`);
    if (!raw) return [];
    const parts = raw
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const urls: string[] = [];
    let invalid = false;
    for (const part of parts) {
      const url = toRpcUrl(part, profile.key);
      if (!url) {
        console.log(chalk.red(`  ✗ Invalid RPC URL or provider key: ${part}`));
        invalid = true;
        break;
      }
      urls.push(url);
    }
    if (invalid || urls.length === 0) continue;
    for (const url of urls) console.log(chalk.green(`  ✓ ${maskRpc(url)}`));
    return urls;
  }
}

async function promptTiming(
  startTime: number,
  endTime: number
): Promise<{ mode: TimingMode; targetStart: Date | null; label: string }> {
  const now = Date.now();
  const start = new Date(startTime * 1_000);
  const end = new Date(endTime * 1_000);
  const future = start.getTime() > now;
  const choices: {
    label: string;
    value: TimingMode;
    hint: string;
  }[] = [];

  if (future) {
    choices.push({
      label: "Wait for on-chain stage",
      value: "stage",
      hint: `${toIST(start)} IST; full T-5 refresh`,
    });
  } else {
    choices.push({
      label: "Fire now",
      value: "now",
      hint: "stage is currently live",
    });
  }
  choices.push({
    label: "Custom time",
    value: "custom",
    hint: "HH:MM IST today; must remain inside the on-chain window",
  });

  const mode = await askChoice("When should it fire?", choices, 0);
  if (mode === "stage") {
    return { mode, targetStart: start, label: `on-chain start — ${toIST(start)} IST` };
  }
  if (mode === "now") return { mode, targetStart: null, label: "immediately" };

  for (;;) {
    const raw = await askText("Time (HH:MM, 24-hour IST)");
    try {
      const custom = istTimeToDate(raw);
      if (custom.getTime() <= Date.now()) {
        throw new Error("Custom time must be in the future");
      }
      if (custom.getTime() < start.getTime() || custom.getTime() > end.getTime()) {
        throw new Error(
          `Custom time must be within ${toIST(start)} → ${toIST(end)} IST`
        );
      }
      return { mode, targetStart: custom, label: `custom — ${toIST(custom)} IST` };
    } catch (err: unknown) {
      console.log(chalk.red(`  ✗ ${messageOf(err)}`));
    }
  }
}

function normalizeAddress(
  raw: string
): { address: string; checksumWarning: boolean } | null {
  const value = raw.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return null;
  const body = value.slice(2);
  const mixedCase = /[a-f]/.test(body) && /[A-F]/.test(body);
  return {
    address: getAddress(value.toLowerCase()),
    checksumWarning: mixedCase && !isAddress(value),
  };
}


function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function gweiToWei(gwei: number): bigint {
  return BigInt(Math.round(gwei * 1e9));
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function short(value: string): string {
  return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

function shortHash(value: string): string {
  return `${value.slice(0, 10)}…${value.slice(-8)}`;
}

function labelOf(url: string): string {
  return parseRpcEndpoints([url])[0].label;
}

function line(label: string, value: string): void {
  console.log(`  ${chalk.gray(label.padEnd(11))} ${chalk.white(value)}`);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function printBanner(): void {
  console.log(
    chalk.bold.cyan(`
╔═══════════════════════════════════════╗
║        NFT PUBLIC MINT SNIPER         ║
║  Verified runtime · final preflight   ║
╚═══════════════════════════════════════╝`)
  );
  console.log(
    chalk.gray(
      "  Public SeaDrop only. Dedicated low-balance hot wallets are strongly recommended.\n"
    )
  );
}
