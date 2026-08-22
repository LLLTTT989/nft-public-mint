import chalk from "chalk";
import ora from "ora";
import { performance } from "perf_hooks";

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(
  target: Date,
  label = "Waiting",
  spinWindowMs = 80
): Promise<void> {
  const wallRemaining = target.getTime() - Date.now();
  const monotonicDeadline = performance.now() + Math.max(0, wallRemaining);
  let remaining = monotonicDeadline - performance.now();
  if (remaining <= 0) return;

  let spinner: ReturnType<typeof ora> | null = null;
  if (remaining > 10_000) {
    spinner = ora({ text: formatCountdown(remaining, label), color: "cyan" }).start();
    while ((remaining = monotonicDeadline - performance.now()) > 5_000) {
      await sleep(Math.min(500, Math.max(50, remaining - 5_000)));
      if (spinner) spinner.text = formatCountdown(remaining, label);
    }
    spinner.stop();
  }

  remaining = monotonicDeadline - performance.now();
  if (remaining > spinWindowMs) {
    await sleep(remaining - spinWindowMs);
  }

  while (performance.now() < monotonicDeadline) {
    // A deliberately short final spin avoids scheduler jitter without burning
    // CPU during the long wait. The deadline is monotonic so an NTP correction
    // during the final wait cannot move the fire time.
  }
}

export async function waitForMintTime(
  mintTime: Date,
  earlyFireMs = 0
): Promise<void> {
  const fireTime = new Date(mintTime.getTime() - earlyFireMs);
  if (fireTime.getTime() <= Date.now()) {
    console.log(chalk.yellow("  Fire time already passed — sending immediately."));
    return;
  }
  console.log(chalk.bold.white(`\n⏰ Mint time: ${mintTime.toISOString()}`));
  await waitUntil(fireTime, "Waiting for mint");
  console.log(chalk.bold.green("  🟢 FIRING!\n"));
}

function formatCountdown(remainingMs: number, label: string): string {
  const diff = Math.max(0, remainingMs);
  const hours = Math.floor(diff / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  const seconds = Math.floor((diff % 60_000) / 1_000);
  if (hours > 0) return `  ${label}... ${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `  ${label}... ${minutes}m ${seconds}s`;
  return `  ${label}... ${seconds}s`;
}
