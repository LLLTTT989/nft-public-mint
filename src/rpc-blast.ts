import chalk from "chalk";
import { keccak256 } from "ethers";
import {
  RPC_RECEIPT_POLL_MS,
  RPC_RECEIPT_TIMEOUT_MS,
  RPC_SEND_TIMEOUT_MS,
  errorMessage,
  fetchTextWithTimeout,
  rpcRequest,
} from "./rpc-client";

export interface RpcEndpoint {
  url: string;
  label: string;
}

export type BlastStatus = "accepted" | "rejected" | "unknown";

export interface BlastResult {
  label: string;
  status: BlastStatus;
  txHash: string | null;
  error: string | null;
}

export function parseRpcEndpoints(rpcUrls: string[]): RpcEndpoint[] {
  return rpcUrls.map((url, i) => ({ url, label: labelFromUrl(url, i) }));
}

function labelFromUrl(url: string, index: number): string {
  const lower = url.toLowerCase();
  if (lower.includes("mainnet-sequencer.base.org")) return "BASE-SEQUENCER";
  if (lower.includes("sequencer.mainnet.chain.robinhood.com")) return "ROBINHOOD-SEQUENCER";
  if (lower.includes("rpc.mainnet.chain.robinhood.com")) return "ROBINHOOD-PUBLIC";
  if (lower.includes("alchemy")) return "ALCHEMY";
  if (lower.includes("quicknode")) return "QUICKNODE";
  if (lower.includes("infura")) return "INFURA";
  if (lower.includes("ankr")) return "ANKR";
  if (lower.includes("publicnode")) return "PUBLICNODE";
  if (lower.includes("cloudflare")) return "CLOUDFLARE";
  try {
    return new URL(url).hostname;
  } catch {
    return `RPC[${index}]`;
  }
}

export interface PreparedBlast {
  txHash: string;
  body: string;
}

export function prepareBlast(rawTx: string): PreparedBlast {
  return {
    txHash: keccak256(rawTx),
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "eth_sendRawTransaction",
      params: [rawTx],
      id: 1,
    }),
  };
}

function acceptedError(message: string): boolean {
  return /already known|already exists|known transaction|already in mempool/i.test(message);
}

function ambiguousError(message: string): boolean {
  return /nonce too low|replacement transaction underpriced|already imported/i.test(message);
}

async function sendOne(
  endpoint: RpcEndpoint,
  body: string
): Promise<BlastResult> {
  try {
    const { response, text } = await fetchTextWithTimeout(
      endpoint.url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      },
      RPC_SEND_TIMEOUT_MS,
      "eth_sendRawTransaction"
    );
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        label: endpoint.label,
        status:
          response.status >= 400 && response.status < 500
            ? "rejected"
            : "unknown",
        txHash: null,
        error: `HTTP ${response.status} non-JSON response`,
      };
    }

    if (typeof json.result === "string") {
      console.log(chalk.green(`  ${endpoint.label}  ACCEPTED ${json.result}`));
      return {
        label: endpoint.label,
        status: "accepted",
        txHash: json.result,
        error: null,
      };
    }

    const message = json.error?.message || JSON.stringify(json.error || json);
    if (acceptedError(message)) {
      console.log(chalk.yellow(`  ${endpoint.label}  KNOWN (${message})`));
      return {
        label: endpoint.label,
        status: "accepted",
        txHash: null,
        error: message,
      };
    }
    if (ambiguousError(message)) {
      console.log(chalk.yellow(`  ${endpoint.label}  UNKNOWN ${message}`));
      return {
        label: endpoint.label,
        status: "unknown",
        txHash: null,
        error: message,
      };
    }

    console.log(chalk.red(`  ${endpoint.label}  REJECTED ${message}`));
    return {
      label: endpoint.label,
      status: "rejected",
      txHash: null,
      error: message,
    };
  } catch (err: unknown) {
    // A client-side timeout does not prove rejection: the node may have accepted
    // the bytes before the response was lost. Keep checking the known local hash.
    const message = errorMessage(err);
    console.log(chalk.yellow(`  ${endpoint.label}  UNKNOWN ${message}`));
    return {
      label: endpoint.label,
      status: "unknown",
      txHash: null,
      error: message,
    };
  }
}

export function blastToAll(
  rawTxOrPrepared: string | PreparedBlast,
  endpoints: RpcEndpoint[]
): { txHash: string; responsePromise: Promise<BlastResult[]> } {
  const prepared =
    typeof rawTxOrPrepared === "string"
      ? prepareBlast(rawTxOrPrepared)
      : rawTxOrPrepared;
  const responsePromise = Promise.all(
    endpoints.map((endpoint) => sendOne(endpoint, prepared.body))
  );
  return { txHash: prepared.txHash, responsePromise };
}

export interface ReceiptInfo {
  block: number;
  position: number;
  gasUsed: number;
  status: "SUCCESS" | "REVERTED";
}

interface RpcReceipt {
  blockNumber: string;
  transactionIndex: string;
  gasUsed: string;
  status: string;
}

export async function waitForReceipt(
  txHash: string,
  rpcUrls: string[],
  timeoutMs = 60_000
): Promise<ReceiptInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const attempts = await Promise.allSettled(
      rpcUrls.map((rpcUrl) =>
        rpcRequest<RpcReceipt | null>(
          rpcUrl,
          "eth_getTransactionReceipt",
          [txHash],
          RPC_RECEIPT_TIMEOUT_MS
        )
      )
    );

    for (const attempt of attempts) {
      if (attempt.status !== "fulfilled" || !attempt.value) continue;
      const receipt = attempt.value;
      return {
        block: Number.parseInt(receipt.blockNumber, 16),
        position: Number.parseInt(receipt.transactionIndex, 16),
        gasUsed: Number.parseInt(receipt.gasUsed, 16),
        status: receipt.status === "0x1" ? "SUCCESS" : "REVERTED",
      };
    }

    await new Promise((resolve) => setTimeout(resolve, RPC_RECEIPT_POLL_MS));
  }
  return null;
}
