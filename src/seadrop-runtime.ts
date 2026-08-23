// Validate that the fixed SeaDrop address contains the official runtime, while
// accounting for constructor immutables (chain id and EIP-712 domain separator).

import { AbiCoder, getAddress, keccak256, toUtf8Bytes } from "ethers";
import { ChainProfile } from "./chains";
import { RPC_READ_TIMEOUT_MS, rpcRequest } from "./rpc-client";
import {
  SEADROP_CHAIN_ID_OFFSET,
  SEADROP_DOMAIN_SEPARATOR_OFFSET,
  SEADROP_RUNTIME_LENGTH,
  assertSeaDropRuntimeHex,
  normalizeSeaDropRuntime,
  runtimeWordAt,
} from "./seadrop-layout";
import { SEADROP_ADDRESS } from "./seadrop-public";

export {
  SEADROP_CHAIN_ID_OFFSET,
  SEADROP_DOMAIN_SEPARATOR_OFFSET,
  SEADROP_RUNTIME_LENGTH,
  normalizeSeaDropRuntime,
} from "./seadrop-layout";

const DOMAIN_TYPEHASH = keccak256(
  toUtf8Bytes(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
  )
);
const NAME_HASH = keccak256(toUtf8Bytes("SeaDrop"));
const VERSION_HASH = keccak256(toUtf8Bytes("1.0"));

export interface RuntimeInspection {
  chainId: number;
  rawHash: string;
  normalizedHash: string;
  byteLength: number;
}

export function expectedDomainSeparator(chainId: number): string {
  const coder = AbiCoder.defaultAbiCoder();
  return keccak256(
    coder.encode(
      ["bytes32", "bytes32", "bytes32", "uint256", "address"],
      [
        DOMAIN_TYPEHASH,
        NAME_HASH,
        VERSION_HASH,
        BigInt(chainId),
        getAddress(SEADROP_ADDRESS),
      ]
    )
  ).toLowerCase();
}

export function inspectSeaDropRuntimeCode(
  code: string,
  expectedChainId: number
): RuntimeInspection {
  const hex = assertSeaDropRuntimeHex(code);
  const byteLength = hex.length / 2;

  const embeddedChainId = BigInt(
    `0x${runtimeWordAt(hex, SEADROP_CHAIN_ID_OFFSET)}`
  );
  if (embeddedChainId !== BigInt(expectedChainId)) {
    throw new Error(
      `SeaDrop runtime immutable chain id is ${embeddedChainId}, expected ${expectedChainId}`
    );
  }

  const embeddedDomain = `0x${runtimeWordAt(
    hex,
    SEADROP_DOMAIN_SEPARATOR_OFFSET
  )}`.toLowerCase();
  const expectedDomain = expectedDomainSeparator(expectedChainId);
  if (embeddedDomain !== expectedDomain) {
    throw new Error("SeaDrop EIP-712 domain separator does not match this chain/address");
  }

  const canonical = `0x${hex}`;
  return {
    chainId: expectedChainId,
    rawHash: keccak256(canonical),
    normalizedHash: keccak256(normalizeSeaDropRuntime(canonical)),
    byteLength,
  };
}

export async function fetchSeaDropRuntimeCode(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<string> {
  return rpcRequest<string>(
    rpcUrl,
    "eth_getCode",
    [SEADROP_ADDRESS, "latest"],
    timeoutMs
  );
}

function referenceRpc(name: "ETHEREUM" | "BASE", fallback: string): string {
  const configured = process.env[`SEADROP_REFERENCE_RPC_${name}`]?.trim();
  return configured || fallback;
}

export interface SeaDropVerificationReport {
  selected: RuntimeInspection;
  referenceNormalizedHash: string;
  ethereumReferenceHash: string;
  baseReferenceHash: string;
}

export async function verifySeaDropRuntime(
  selectedRpcUrl: string,
  profile: ChainProfile
): Promise<SeaDropVerificationReport> {
  const ethereumRpc = referenceRpc(
    "ETHEREUM",
    "https://ethereum-rpc.publicnode.com"
  );
  const baseRpc = referenceRpc("BASE", "https://mainnet.base.org");

  const [selectedCode, ethereumCode, baseCode] = await Promise.all([
    fetchSeaDropRuntimeCode(selectedRpcUrl),
    fetchSeaDropRuntimeCode(ethereumRpc),
    fetchSeaDropRuntimeCode(baseRpc),
  ]);

  const selected = inspectSeaDropRuntimeCode(selectedCode, profile.chainId);
  const ethereum = inspectSeaDropRuntimeCode(ethereumCode, 1);
  const base = inspectSeaDropRuntimeCode(baseCode, 8453);

  if (ethereum.normalizedHash !== base.normalizedHash) {
    throw new Error(
      "Official Ethereum and Base SeaDrop reference runtimes do not match after immutable normalization"
    );
  }
  if (selected.normalizedHash !== ethereum.normalizedHash) {
    throw new Error(
      `SeaDrop runtime on ${profile.name} is not the official normalized runtime`
    );
  }

  return {
    selected,
    referenceNormalizedHash: ethereum.normalizedHash,
    ethereumReferenceHash: ethereum.rawHash,
    baseReferenceHash: base.rawHash,
  };
}

export async function verifySelectedRuntimeAgainstHash(
  rpcUrl: string,
  chainId: number,
  expectedNormalizedHash: string
): Promise<RuntimeInspection> {
  const code = await fetchSeaDropRuntimeCode(rpcUrl);
  const inspection = inspectSeaDropRuntimeCode(code, chainId);
  if (inspection.normalizedHash !== expectedNormalizedHash.toLowerCase()) {
    throw new Error("SeaDrop runtime changed since setup validation; refusing to sign");
  }
  return inspection;
}
