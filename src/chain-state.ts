import { keccak256 } from "ethers";
import { RPC_READ_TIMEOUT_MS, rpcRequest } from "./rpc-client";

interface RpcBlock {
  number?: string;
  timestamp?: string;
  baseFeePerGas?: string;
}

function parseHexBigInt(value: string, label: string): bigint {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} returned invalid hex: ${value}`);
  }
  return BigInt(value);
}

export async function getChainId(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<number> {
  const value = await rpcRequest<string>(rpcUrl, "eth_chainId", [], timeoutMs);
  return Number(parseHexBigInt(value, "eth_chainId"));
}

export async function getPendingNonce(
  rpcUrl: string,
  address: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<number> {
  const value = await rpcRequest<string>(
    rpcUrl,
    "eth_getTransactionCount",
    [address, "pending"],
    timeoutMs
  );
  const nonce = parseHexBigInt(value, "eth_getTransactionCount");
  if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Nonce for ${address} exceeds JavaScript's safe integer range`);
  }
  return Number(nonce);
}

export async function getBalance(
  rpcUrl: string,
  address: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<bigint> {
  const value = await rpcRequest<string>(
    rpcUrl,
    "eth_getBalance",
    [address, "pending"],
    timeoutMs
  );
  return parseHexBigInt(value, "eth_getBalance");
}

export interface RuntimeCodeIdentity {
  byteLength: number;
  hash: string;
}

export async function getRuntimeCodeIdentity(
  rpcUrl: string,
  address: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<RuntimeCodeIdentity> {
  const code = await rpcRequest<string>(
    rpcUrl,
    "eth_getCode",
    [address, "latest"],
    timeoutMs
  );
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(code) || code === "0x") {
    throw new Error(`eth_getCode returned invalid or empty bytecode for ${address}`);
  }
  return {
    byteLength: (code.length - 2) / 2,
    hash: keccak256(code).toLowerCase(),
  };
}

export async function getLatestBlock(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<{ number: bigint; timestamp: number; baseFeePerGas: bigint | null }> {
  const block = await rpcRequest<RpcBlock>(
    rpcUrl,
    "eth_getBlockByNumber",
    ["latest", false],
    timeoutMs
  );
  if (!block || !block.number || !block.timestamp) {
    throw new Error("eth_getBlockByNumber returned an incomplete latest block");
  }
  return {
    number: parseHexBigInt(block.number, "latest block number"),
    timestamp: Number(parseHexBigInt(block.timestamp, "latest block timestamp")),
    baseFeePerGas: block.baseFeePerGas
      ? parseHexBigInt(block.baseFeePerGas, "latest base fee")
      : null,
  };
}

export async function getCurrentFeeFloor(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<bigint> {
  const block = await getLatestBlock(rpcUrl, timeoutMs);
  if (block.baseFeePerGas !== null) return block.baseFeePerGas;

  const gasPrice = await rpcRequest<string>(rpcUrl, "eth_gasPrice", [], timeoutMs);
  return parseHexBigInt(gasPrice, "eth_gasPrice");
}
