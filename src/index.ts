#!/usr/bin/env node

import path from "path";
import dotenv from "dotenv";
import chalk from "chalk";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });

import { runWizard } from "./wizard";
import { closePrompts } from "./prompt";

const HELP = `
NFT Public Mint Sniper

  Mints public SeaDrop stages with runtime verification, a T-5 final
  preflight, private-RPC isolation and bounded network requests.

Usage
  npm start              run the interactive wizard
  npm start -- --help    show this message
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(HELP);
    return;
  }

  try {
    await runWizard();
    closePrompts();
    process.exit(0);
  } catch (err: unknown) {
    closePrompts();
    const message = err instanceof Error ? err.message : String(err);
    console.error(chalk.red(`\n❌ ${message}\n`));
    process.exit(1);
  }
}

void main();
