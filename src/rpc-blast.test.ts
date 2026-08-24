import assert from "node:assert/strict";
import test from "node:test";
import {
  blastBatchToAll,
  parseRpcEndpoints,
  prepareBatchBlast,
  prepareStaggeredBatchBlasts,
} from "./rpc-blast";

test("ten-wallet stagger sends the final group at T-50 before T0 and T+50", () => {
  const groups = prepareStaggeredBatchBlasts(
    Array.from({ length: 10 }, (_, key) => ({
      key,
      rawTx: `0x${(key + 1).toString(16).padStart(2, "0")}`,
    }))
  );

  assert.deepEqual(groups.map((group) => group.offsetMs), [-50, 0, 50]);
  assert.deepEqual(
    groups.map((group) => group.prepared.transactions.map((tx) => tx.key)),
    [
      [7, 8, 9],
      [0, 1, 2],
      [3, 4, 5, 6],
    ]
  );
  assert.deepEqual(
    groups
      .flatMap((group) => group.prepared.transactions.map((tx) => tx.rpcId))
      .sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
});

test("stagger keeps small filtered wallet sets on the earliest waves", () => {
  const one = prepareStaggeredBatchBlasts([{ key: 8, rawTx: "0x01" }]);
  assert.deepEqual(one.map((group) => group.offsetMs), [0]);
  assert.deepEqual(one[0].prepared.transactions.map((tx) => tx.key), [8]);

  const two = prepareStaggeredBatchBlasts([
    { key: 2, rawTx: "0x01" },
    { key: 9, rawTx: "0x02" },
  ]);
  assert.deepEqual(two.map((group) => group.offsetMs), [0, 50]);
  assert.deepEqual(
    two.map((group) => group.prepared.transactions.map((tx) => tx.rpcId)),
    [[1], [2]]
  );
});

test("batch blast performs one HTTP request per endpoint for every wallet", async () => {
  const originalFetch = globalThis.fetch;
  const prepared = prepareBatchBlast([
    { key: 0, rawTx: "0x01" },
    { key: 3, rawTx: "0x02" },
  ]);
  let calls = 0;

  globalThis.fetch = (async (_input, init) => {
    calls += 1;
    const requests = JSON.parse(String(init?.body)) as Array<{ id: number }>;
    return new Response(
      JSON.stringify(
        requests.map((request) => ({
          jsonrpc: "2.0",
          id: request.id,
          result: prepared.transactions[request.id - 1].txHash,
        }))
      ),
      { status: 200 }
    );
  }) as typeof fetch;

  try {
    const endpoints = parseRpcEndpoints([
      "https://rpc-one.example",
      "https://rpc-two.example",
    ]);
    const { responsePromise } = blastBatchToAll(prepared, endpoints);
    const outcomes = await responsePromise;

    assert.equal(calls, 2);
    assert.deepEqual(outcomes.map((outcome) => outcome.key), [0, 3]);
    assert.ok(
      outcomes.every(
        (outcome) =>
          outcome.results.length === 2 &&
          outcome.results.every((result) => result.status === "accepted")
      )
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("batch blast treats an omitted response id as transport-unknown", async () => {
  const originalFetch = globalThis.fetch;
  const prepared = prepareBatchBlast([
    { key: 0, rawTx: "0x01" },
    { key: 1, rawTx: "0x02" },
  ]);

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: prepared.transactions[0].txHash },
      ]),
      { status: 200 }
    )) as typeof fetch;

  try {
    const { responsePromise } = blastBatchToAll(
      prepared,
      parseRpcEndpoints(["https://rpc.example"])
    );
    const outcomes = await responsePromise;
    assert.equal(outcomes[0].results[0].status, "accepted");
    assert.equal(outcomes[1].results[0].status, "unknown");
    assert.match(outcomes[1].results[0].error || "", /omitted id 2/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
