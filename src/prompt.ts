import readline from "readline";
import chalk from "chalk";

let rl: readline.Interface | null = null;
let shuttingDown = false;
const queue: string[] = [];
let waiter: ((line: string) => void) | null = null;
const isTty = Boolean(process.stdin.isTTY);

function getRl(): readline.Interface {
  if (!rl) {
    rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: isTty,
    });
    rl.on("line", (line) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(line);
      } else {
        queue.push(line);
      }
    });
    rl.on("close", () => {
      if (waiter && !shuttingDown) {
        console.log(chalk.yellow("\n  Input closed — aborting. Nothing was sent.\n"));
        process.exit(130);
      }
    });
  }
  return rl;
}

export function closePrompts(): void {
  shuttingDown = true;
  if (rl) {
    rl.close();
    rl = null;
  }
}

function readLine(): Promise<string> {
  getRl();
  const queued = queue.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  return new Promise((resolve) => {
    waiter = resolve;
  });
}

export async function ask(prompt: string, fallback = ""): Promise<string> {
  process.stdout.write(prompt);
  const answer = (await readLine()).trim();
  if (!isTty) process.stdout.write(`${answer}\n`);
  return answer.length > 0 ? answer : fallback;
}

export async function askHidden(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (!isTty) {
    const answer = await readLine();
    process.stdout.write("\n");
    return answer.trim();
  }

  const r = getRl() as unknown as { _writeToOutput?: (s: string) => void };
  const original = r._writeToOutput;
  r._writeToOutput = () => {};
  try {
    return (await readLine()).trim();
  } finally {
    r._writeToOutput = original;
    process.stdout.write("\n");
  }
}

export interface Choice<T> {
  label: string;
  value: T;
  hint?: string;
}

export async function askChoice<T>(
  title: string,
  choices: Choice<T>[],
  defaultIndex = 0
): Promise<T> {
  console.log(chalk.bold.white(`\n${title}`));
  choices.forEach((choice, index) => {
    const hint = choice.hint ? chalk.gray(`  — ${choice.hint}`) : "";
    console.log(`    ${chalk.bold.cyan(`${index + 1})`)} ${choice.label}${hint}`);
  });

  for (;;) {
    const raw = await ask(
      chalk.gray(`  › choose 1-${choices.length} [${defaultIndex + 1}]: `),
      String(defaultIndex + 1)
    );
    const index = Number.parseInt(raw, 10) - 1;
    if (Number.isInteger(index) && index >= 0 && index < choices.length) {
      console.log(chalk.green(`  ✓ ${choices[index].label}`));
      return choices[index].value;
    }
    console.log(chalk.red(`  ✗ Enter a number between 1 and ${choices.length}.`));
  }
}

export async function askNumber(
  question: string,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): Promise<number> {
  const { min = -Infinity, max = Infinity, integer = false } = opts;
  for (;;) {
    const raw = await ask(
      chalk.gray(`  › ${question} [${fallback}]: `),
      String(fallback)
    );
    const value = Number(raw);
    if (
      Number.isFinite(value) &&
      value >= min &&
      value <= max &&
      (!integer || Number.isInteger(value))
    ) {
      return value;
    }
    console.log(chalk.red(`  ✗ Enter a valid${integer ? " integer" : " number"}.`));
  }
}

export async function askText(question: string, fallback = ""): Promise<string> {
  const suffix = fallback ? ` [${fallback}]` : "";
  return ask(chalk.gray(`  › ${question}${suffix}: `), fallback);
}

export async function askYesNo(
  question: string,
  defaultYes = false
): Promise<boolean> {
  const hint = defaultYes ? "Y/n" : "y/N";
  for (;;) {
    const raw = (
      await ask(chalk.gray(`  › ${question} (${hint}): `), defaultYes ? "y" : "n")
    ).toLowerCase();
    if (raw === "y" || raw === "yes") return true;
    if (raw === "n" || raw === "no") return false;
    console.log(chalk.red("  ✗ Answer y or n."));
  }
}
