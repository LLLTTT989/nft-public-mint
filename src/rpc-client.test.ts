import test from "node:test";
import assert from "node:assert/strict";
import {
  RpcRequestError,
  fetchTextWithTimeout,
  rpcBatchRequest,
  rpcRequest,
} from "./rpc-client";

test("rpcRequest aborts a stalled request before response headers", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    })) as typeof fetch;

  try {
    await assert.rejects(
      rpcRequest("https://example.invalid", "eth_chainId", [], 5),
      (error: unknown) =>
        error instanceof RpcRequestError && error.options.timedOut === true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rpcRequest preserves JSON-RPC errors", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "rejected" },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as typeof fetch;

  try {
    await assert.rejects(
      rpcRequest("https://example.invalid", "eth_chainId", [], 100),
      (error: unknown) =>
        error instanceof RpcRequestError &&
        error.message === "rejected" &&
        error.options.code === -32000
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchTextWithTimeout also bounds a stalled response body", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    return {
      status: 200,
      ok: true,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    } as Response;
  }) as typeof fetch;

  try {
    await assert.rejects(
      fetchTextWithTimeout("https://example.invalid", {}, 5, "body request"),
      (error: unknown) =>
        error instanceof RpcRequestError && error.options.timedOut === true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rpcBatchRequest uses one HTTP request and preserves per-item failures", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url, init) => {
    calls += 1;
    const requests = JSON.parse(String(init?.body)) as Array<{ id: number }>;
    assert.equal(requests.length, 3);
    return new Response(
      JSON.stringify([
        { jsonrpc: "2.0", id: 1, result: "0x01" },
        { jsonrpc: "2.0", id: 2, error: { code: -32007, message: "limited" } },
      ]),
      { status: 200 }
    );
  }) as typeof fetch;

  try {
    const outcomes = await rpcBatchRequest("https://example.invalid", [
      { id: 1, method: "eth_getBalance", params: [] },
      { id: 2, method: "eth_getBalance", params: [] },
      { id: 3, method: "eth_getBalance", params: [] },
    ]);
    assert.equal(calls, 1);
    assert.equal(outcomes[0].result, "0x01");
    assert.equal(outcomes[1].error?.options.code, -32007);
    assert.match(outcomes[2].error?.message || "", /omitted id 3/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
