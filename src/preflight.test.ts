import test from "node:test";
import assert from "node:assert/strict";
import { filterEligibleWallets, WalletPreflightSnapshot } from "./preflight";

function snapshot(
  index: number,
  overrides: Partial<WalletPreflightSnapshot> = {}
): WalletPreflightSnapshot {
  return {
    index,
    key: `key-${index}`,
    address: `0x${String(index + 1).padStart(40, "0")}`,
    balance: 10_000n,
    nonce: index,
    mintStats: {
      minterNumMinted: 0n,
      currentTotalSupply: 90n,
      maxSupply: 100n,
    },
    errors: [],
    ...overrides,
  };
}

test("filters underfunded, over-cap and failed wallets before signing", () => {
  const result = filterEligibleWallets(
    [
      snapshot(0),
      snapshot(1, { balance: 999n }),
      snapshot(2, {
        mintStats: {
          minterNumMinted: 2n,
          currentTotalSupply: 90n,
          maxSupply: 100n,
        },
      }),
      snapshot(3, { nonce: null, errors: ["nonce timeout"] }),
    ],
    {
      quantity: 2,
      requiredBalance: 1_000n,
      maxTotalMintableByWallet: 3,
    }
  );

  assert.deepEqual(result.eligible.map((wallet) => wallet.index), [0]);
  assert.equal(result.skipped.length, 3);
  assert.match(result.skipped[0].reason, /insufficient balance/);
  assert.match(result.skipped[1].reason, /wallet cap exceeded/);
  assert.match(result.skipped[2].reason, /nonce timeout/);
});

test("conservatively limits the wallet set to remaining collection supply", () => {
  const result = filterEligibleWallets(
    [snapshot(0), snapshot(1), snapshot(2), snapshot(3)],
    {
      quantity: 3,
      requiredBalance: 1n,
      maxTotalMintableByWallet: 5,
    }
  );
  assert.deepEqual(result.eligible.map((wallet) => wallet.index), [0, 1, 2]);
  assert.match(result.skipped[0].reason, /collectively exceeding/);
});

test("zero wallet cap is a hard failure", () => {
  assert.throws(
    () =>
      filterEligibleWallets([snapshot(0)], {
        quantity: 1,
        requiredBalance: 1n,
        maxTotalMintableByWallet: 0,
      }),
    /maxTotalMintableByWallet is zero/
  );
});
