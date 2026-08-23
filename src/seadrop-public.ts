// Build SeaDrop public-mint calldata locally from bounded on-chain reads.

import { Interface } from "ethers";
import { RPC_READ_TIMEOUT_MS, rpcRequest } from "./rpc-client";

export const SEADROP_ADDRESS = "0x00005EA00Ac477B1030CE78506496e8C2dE24bf5";
const OPENSEA_FEE_RECIPIENT = "0x0000a26b00c1F0DF003000390027140000fAa719";

const SEADROP_ABI = [
  "function mintPublic(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity) payable",
  "function getPublicDrop(address nftContract) view returns (tuple(uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients))",
  "function getAllowedFeeRecipients(address nftContract) view returns (address[])",
];

const NFT_ABI = [
  "function getMintStats(address minter) view returns (uint256 minterNumMinted, uint256 currentTotalSupply, uint256 maxSupply)",
];

const SEADROP_IFACE = new Interface(SEADROP_ABI);
const NFT_IFACE = new Interface(NFT_ABI);

export interface PublicDrop {
  mintPrice: bigint;
  startTime: number;
  endTime: number;
  maxTotalMintableByWallet: number;
  feeBps: number;
  restrictFeeRecipients: boolean;
}

export interface MintStats {
  minterNumMinted: bigint;
  currentTotalSupply: bigint;
  maxSupply: bigint;
}

export interface LocalMintPlan {
  to: string;
  data: string;
  value: bigint;
  drop: PublicDrop;
  feeRecipient: string;
}

async function ethCall(
  rpcUrl: string,
  to: string,
  data: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<string> {
  return rpcRequest<string>(
    rpcUrl,
    "eth_call",
    [{ to, data }, "latest"],
    timeoutMs
  );
}

export async function fetchPublicDrop(
  rpcUrl: string,
  nftContract: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<PublicDrop | null> {
  try {
    const data = SEADROP_IFACE.encodeFunctionData("getPublicDrop", [nftContract]);
    const raw = await ethCall(rpcUrl, SEADROP_ADDRESS, data, timeoutMs);
    const [decoded] = SEADROP_IFACE.decodeFunctionResult("getPublicDrop", raw);
    const drop: PublicDrop = {
      mintPrice: BigInt(decoded.mintPrice),
      startTime: Number(decoded.startTime),
      endTime: Number(decoded.endTime),
      maxTotalMintableByWallet: Number(decoded.maxTotalMintableByWallet),
      feeBps: Number(decoded.feeBps),
      restrictFeeRecipients: Boolean(decoded.restrictFeeRecipients),
    };

    if (
      drop.startTime === 0 &&
      drop.endTime === 0 &&
      drop.maxTotalMintableByWallet === 0
    ) {
      return null;
    }
    return drop;
  } catch {
    return null;
  }
}

export async function resolveFeeRecipient(
  rpcUrl: string,
  nftContract: string,
  restricted: boolean,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<{ address: string; source: string } | null> {
  let allowed: string[] = [];
  try {
    const data = SEADROP_IFACE.encodeFunctionData("getAllowedFeeRecipients", [
      nftContract,
    ]);
    const raw = await ethCall(rpcUrl, SEADROP_ADDRESS, data, timeoutMs);
    const decoded = SEADROP_IFACE.decodeFunctionResult(
      "getAllowedFeeRecipients",
      raw
    );
    allowed = Array.from(decoded[0] as readonly string[], (value) => String(value));
  } catch {
    allowed = [];
  }

  if (allowed.length > 0) {
    return { address: allowed[0], source: "allowed fee recipient on-chain" };
  }
  if (restricted) return null;
  return {
    address: OPENSEA_FEE_RECIPIENT,
    source: "OpenSea default (drop does not restrict)",
  };
}

export function encodeMintPublic(
  nftContract: string,
  feeRecipient: string,
  quantity: number
): string {
  return SEADROP_IFACE.encodeFunctionData("mintPublic", [
    nftContract,
    feeRecipient,
    "0x0000000000000000000000000000000000000000",
    BigInt(quantity),
  ]);
}

export async function buildLocalMintPlan(
  rpcUrl: string,
  nftContract: string,
  quantity: number,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<LocalMintPlan | null> {
  const drop = await fetchPublicDrop(rpcUrl, nftContract, timeoutMs);
  if (!drop) return null;

  const fee = await resolveFeeRecipient(
    rpcUrl,
    nftContract,
    drop.restrictFeeRecipients,
    timeoutMs
  );
  if (!fee) return null;

  return {
    to: SEADROP_ADDRESS,
    data: encodeMintPublic(nftContract, fee.address, quantity),
    value: drop.mintPrice * BigInt(quantity),
    drop,
    feeRecipient: fee.address,
  };
}

export async function fetchMintStats(
  rpcUrl: string,
  nftContract: string,
  minter: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<MintStats> {
  const data = encodeMintStatsCall(minter);
  const raw = await ethCall(rpcUrl, nftContract, data, timeoutMs);
  return decodeMintStatsResult(raw);
}

export function encodeMintStatsCall(minter: string): string {
  return NFT_IFACE.encodeFunctionData("getMintStats", [minter]);
}

export function decodeMintStatsResult(raw: string): MintStats {
  const decoded = NFT_IFACE.decodeFunctionResult("getMintStats", raw);
  return {
    minterNumMinted: BigInt(decoded[0]),
    currentTotalSupply: BigInt(decoded[1]),
    maxSupply: BigInt(decoded[2]),
  };
}
