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

export interface BatchBlastInput {
  key: number;
  rawTx: string;
}

export interface PreparedBatchTransaction {
  key: number;
  rpcId: number;
  txHash: string;
}

export interface PreparedBatchBlast {
  transactions: PreparedBatchTransaction[];
  body: string;
}

export interface StaggeredBatchBlast {
  offsetMs: number;
  prepared: PreparedBatchBlast;
}

// Wallet assignment remains 3 / 4 / 3. The final three-wallet group is sent
// first so it reaches the network 50ms before the on-chain stage boundary.
export const STAGGERED_BATCH_OFFSETS_MS = [0, 50, -50] as const;

export interface BatchBlastOutcome {
  key: number;
  txHash: string;
  results: BlastResult[];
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

export function prepareBatchBlast(
  inputs: BatchBlastInput[],
  rpcIdStart = 1
): PreparedBatchBlast {
  if (inputs.length === 0) throw new Error("Cannot prepare an empty RPC batch");
  if (!Number.isSafeInteger(rpcIdStart) || rpcIdStart < 1) {
    throw new Error("RPC batch id start must be a positive safe integer");
  }
  if (!Number.isSafeInteger(rpcIdStart + inputs.length - 1)) {
    throw new Error("RPC batch ids exceed the safe integer range");
  }
  const keys = new Set<number>();
  const transactions = inputs.map((input, index) => {
    if (keys.has(input.key)) throw new Error(`Duplicate batch key ${input.key}`);
    keys.add(input.key);
    return {
      key: input.key,
      rpcId: rpcIdStart + index,
      txHash: keccak256(input.rawTx),
    };
  });
  return {
    transactions,
    body: JSON.stringify(
      inputs.map((input, index) => ({
        jsonrpc: "2.0",
        method: "eth_sendRawTransaction",
        params: [input.rawTx],
        id: rpcIdStart + index,
      }))
    ),
  };
}

export function prepareStaggeredBatchBlasts(
  inputs: BatchBlastInput[]
): StaggeredBatchBlast[] {
  if (inputs.length === 0) throw new Error("Cannot stagger an empty RPC batch");

  let sizes: [number, number, number];
  if (inputs.length === 1) sizes = [1, 0, 0];
  else if (inputs.length === 2) sizes = [1, 1, 0];
  else {
    const base = Math.floor(inputs.length / 3);
    const remainder = inputs.length % 3;
    sizes = [base, base, base];
    if (remainder === 1) sizes[1] += 1;
    else if (remainder === 2) {
      sizes[0] += 1;
      sizes[1] += 1;
    }
  }

  const groups: StaggeredBatchBlast[] = [];
  let inputOffset = 0;
  let rpcIdStart = 1;
  for (let groupIndex = 0; groupIndex < sizes.length; groupIndex += 1) {
    const size = sizes[groupIndex];
    if (size === 0) continue;
    const groupInputs = inputs.slice(inputOffset, inputOffset + size);
    groups.push({
      offsetMs: STAGGERED_BATCH_OFFSETS_MS[groupIndex],
      prepared: prepareBatchBlast(groupInputs, rpcIdStart),
    });
    inputOffset += size;
    rpcIdStart += size;
  }
  return groups.sort((a, b) => a.offsetMs - b.offsetMs);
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

function classifyBatchPayload(
  endpoint: RpcEndpoint,
  expectedHash: string,
  payload: any
): BlastResult {
  if (typeof payload?.result === "string") {
    if (payload.result.toLowerCase() === expectedHash.toLowerCase()) {
      return {
        label: endpoint.label,
        status: "accepted",
        txHash: payload.result,
        error: null,
      };
    }
    return {
      label: endpoint.label,
      status: "unknown",
      txHash: payload.result,
      error: `RPC returned unexpected transaction hash ${payload.result}`,
    };
  }

  const message = payload?.error?.message || JSON.stringify(payload?.error || payload);
  if (acceptedError(message)) {
    return { label: endpoint.label, status: "accepted", txHash: null, error: message };
  }
  if (ambiguousError(message)) {
    return { label: endpoint.label, status: "unknown", txHash: null, error: message };
  }
  return { label: endpoint.label, status: "rejected", txHash: null, error: message };
}

async function sendBatchOne(
  endpoint: RpcEndpoint,
  prepared: PreparedBatchBlast
): Promise<Map<number, BlastResult>> {
  const results = new Map<number, BlastResult>();
  try {
    const { response, text } = await fetchTextWithTimeout(
      endpoint.url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: prepared.body,
      },
      RPC_SEND_TIMEOUT_MS,
      "eth_sendRawTransaction batch"
    );

    let payloads: any[];
    try {
      const decoded = JSON.parse(text);
      if (!Array.isArray(decoded)) throw new Error("response is not a JSON-RPC array");
      payloads = decoded;
    } catch {
      const status: BlastStatus =
        response.status >= 400 && response.status < 500 ? "rejected" : "unknown";
      for (const transaction of prepared.transactions) {
        results.set(transaction.key, {
          label: endpoint.label,
          status,
          txHash: null,
          error: `HTTP ${response.status} non-batch JSON response`,
        });
      }
      return results;
    }

    const byId = new Map<number, any>();
    for (const payload of payloads) {
      const id = Number(payload?.id);
      if (Number.isInteger(id)) byId.set(id, payload);
    }
    for (const transaction of prepared.transactions) {
      const payload = byId.get(transaction.rpcId);
      results.set(
        transaction.key,
        payload
          ? classifyBatchPayload(endpoint, transaction.txHash, payload)
          : {
              label: endpoint.label,
              status: "unknown",
              txHash: null,
              error: `RPC batch omitted id ${transaction.rpcId}`,
            }
      );
    }
    return results;
  } catch (err: unknown) {
    const message = errorMessage(err);
    for (const transaction of prepared.transactions) {
      results.set(transaction.key, {
        label: endpoint.label,
        status: "unknown",
        txHash: null,
        error: message,
      });
    }
    return results;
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

// Submit every wallet transaction in one JSON-RPC batch per endpoint. This keeps
// T0 to one write on each pre-warmed connection instead of opening extra sockets
// for wallet × endpoint fan-out.
export function blastBatchToAll(
  prepared: PreparedBatchBlast,
  endpoints: RpcEndpoint[]
): { responsePromise: Promise<BatchBlastOutcome[]> } {
  const responsePromise = Promise.all(
    endpoints.map((endpoint) => sendBatchOne(endpoint, prepared))
  ).then((endpointResults) =>
    prepared.transactions.map((transaction) => ({
      key: transaction.key,
      txHash: transaction.txHash,
      results: endpointResults.map(
        (results, endpointIndex) =>
          results.get(transaction.key) || {
            label: endpoints[endpointIndex].label,
            status: "unknown" as const,
            txHash: null,
            error: "endpoint returned no batch result",
          }
      ),
    }))
  );
  return { responsePromise };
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
  timeoutMs = 60_000,
  signal?: AbortSignal
): Promise<ReceiptInfo | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return null;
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

    if (signal?.aborted) return null;
    await new Promise((resolve) => setTimeout(resolve, RPC_RECEIPT_POLL_MS));
  }
  return null;
}
