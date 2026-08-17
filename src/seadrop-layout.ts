// Immutable layout extracted from ProjectOpenSea/seadrop's official SeaDrop 1.0
// deterministic deployment data (`docs/SeaDropDeployment.md`, tag seadrop-1.0).
// Keeping the byte-level operations dependency-free makes the most security-
// sensitive offsets easy to test in isolation.

export const SEADROP_RUNTIME_LENGTH = 0x5259;
export const SEADROP_CHAIN_ID_OFFSET = 0x3860;
export const SEADROP_DOMAIN_SEPARATOR_OFFSET = 0x3935;
export const EVM_WORD_BYTES = 32;

function strip0x(value: string): string {
  return value.startsWith("0x") ? value.slice(2) : value;
}

export function assertSeaDropRuntimeHex(code: string): string {
  const hex = strip0x(code);
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("SeaDrop eth_getCode returned invalid or empty bytecode");
  }
  const normalized = hex.toLowerCase();
  if (normalized.length / 2 !== SEADROP_RUNTIME_LENGTH) {
    throw new Error(
      `Unexpected SeaDrop runtime length ${normalized.length / 2}; expected ${SEADROP_RUNTIME_LENGTH}`
    );
  }
  return normalized;
}

export function runtimeWordAt(hex: string, byteOffset: number): string {
  const start = byteOffset * 2;
  const end = start + EVM_WORD_BYTES * 2;
  if (end > hex.length) {
    throw new Error("SeaDrop runtime is shorter than immutable offsets");
  }
  return hex.slice(start, end);
}

export function normalizeSeaDropRuntime(code: string): string {
  const hex = assertSeaDropRuntimeHex(code);
  const chars = hex.split("");
  for (const offset of [
    SEADROP_CHAIN_ID_OFFSET,
    SEADROP_DOMAIN_SEPARATOR_OFFSET,
  ]) {
    const start = offset * 2;
    const end = start + EVM_WORD_BYTES * 2;
    for (let i = start; i < end; i++) chars[i] = "0";
  }
  return `0x${chars.join("")}`;
}
