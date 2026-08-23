import test from "node:test";
import assert from "node:assert/strict";
import {
  EVM_WORD_BYTES,
  SEADROP_CHAIN_ID_OFFSET,
  SEADROP_DOMAIN_SEPARATOR_OFFSET,
  SEADROP_RUNTIME_LENGTH,
  assertSeaDropRuntimeHex,
  normalizeSeaDropRuntime,
  runtimeWordAt,
} from "./seadrop-layout";

// Tail of the constructor in OpenSea's official deterministic deployment data:
// copy 0x5259 runtime bytes from creation offset 0xeb, write the domain
// separator at 0x3935 and chain id at 0x3860, then return 0x5259 bytes.
const OFFICIAL_CREATION_LAYOUT =
  "615259620000eb60003960006139350152600061386001526152596000f3fe";

function push2(value: number): string {
  return value.toString(16).padStart(4, "0");
}

test("immutable offsets match OpenSea's official creation-bytecode layout", () => {
  const expected =
    `61${push2(SEADROP_RUNTIME_LENGTH)}620000eb600039` +
    `600061${push2(SEADROP_DOMAIN_SEPARATOR_OFFSET)}0152` +
    `600061${push2(SEADROP_CHAIN_ID_OFFSET)}0152` +
    `61${push2(SEADROP_RUNTIME_LENGTH)}6000f3fe`;
  assert.equal(expected, OFFICIAL_CREATION_LAYOUT);
});

test("runtime normalization zeroes only the two immutable words", () => {
  const bytes = new Uint8Array(SEADROP_RUNTIME_LENGTH).fill(0xaa);
  bytes.fill(
    0x11,
    SEADROP_CHAIN_ID_OFFSET,
    SEADROP_CHAIN_ID_OFFSET + EVM_WORD_BYTES
  );
  bytes.fill(
    0x22,
    SEADROP_DOMAIN_SEPARATOR_OFFSET,
    SEADROP_DOMAIN_SEPARATOR_OFFSET + EVM_WORD_BYTES
  );
  const code = `0x${Buffer.from(bytes).toString("hex")}`;
  const normalized = normalizeSeaDropRuntime(code).slice(2);

  assert.equal(
    runtimeWordAt(normalized, SEADROP_CHAIN_ID_OFFSET),
    "00".repeat(EVM_WORD_BYTES)
  );
  assert.equal(
    runtimeWordAt(normalized, SEADROP_DOMAIN_SEPARATOR_OFFSET),
    "00".repeat(EVM_WORD_BYTES)
  );
  assert.equal(normalized.slice(0, 2), "aa");
  assert.equal(normalized.slice(-2), "aa");
});

test("runtime validation rejects wrong byte length", () => {
  assert.throws(
    () => assertSeaDropRuntimeHex("0x6000"),
    /Unexpected SeaDrop runtime length/
  );
});
