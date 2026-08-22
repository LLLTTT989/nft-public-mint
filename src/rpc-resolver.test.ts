import test from "node:test";
import assert from "node:assert/strict";
import { maskRpc, planRpcs, resolveRpcsForChain } from "./rpc-resolver";

const ENV_NAMES = [
  "RPC_URL_BASE",
  "RPC_URL",
  "EXTRA_RPC_URLS",
  "CHAIN",
] as const;

function withCleanEnv(fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const name of ENV_NAMES) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  try {
    fn();
  } finally {
    for (const name of ENV_NAMES) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("manual RPCs are not widened with public fallbacks", () => {
  withCleanEnv(() => {
    const manual = ["https://private.example/rpc"];
    const resolved = resolveRpcsForChain("base", manual);
    assert.deepEqual(resolved.urls, manual);
    assert.match(resolved.source, /fallbacks disabled/);
  });
});

test("per-chain env RPCs are not widened with public fallbacks", () => {
  withCleanEnv(() => {
    process.env.RPC_URL_BASE = "https://private-a.example,https://private-b.example";
    const resolved = resolveRpcsForChain("base");
    assert.deepEqual(resolved.urls, [
      "https://private-a.example",
      "https://private-b.example",
    ]);
  });
});

test("public endpoints are used only when no private/manual RPC exists", () => {
  withCleanEnv(() => {
    const resolved = resolveRpcsForChain("base");
    assert.ok(resolved.urls.includes("https://mainnet.base.org"));
    assert.ok(resolved.urls.includes("https://mainnet-sequencer.base.org"));
    assert.match(resolved.source, /public endpoints only/);
  });
});


test("maskRpc removes credentials and query-string API keys", () => {
  const masked = maskRpc(
    "https://user:secret@rpc.example/v2/abcdefghijklmnop?apiKey=leak#fragment"
  );
  assert.equal(masked, "https://rpc.example/v2/abcd…mnop");
  assert.ok(!masked.includes("secret"));
  assert.ok(!masked.includes("apiKey"));
});

test("planRpcs keeps only chain-verified query endpoints", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    const result = url.includes("base") ? "0x2105" : "0x1";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const plan = await planRpcs(
      ["https://base.example", "https://ethereum.example"],
      8453
    );
    assert.deepEqual(plan.queryUrls, ["https://base.example"]);
    assert.deepEqual(plan.urls, ["https://base.example"]);
    assert.deepEqual(plan.dropped, [
      { url: "https://ethereum.example", chainId: 1 },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("only an explicitly trusted sequencer may survive a send-only probe", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("query")) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x2105" }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32601, message: "method not found" },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const trusted = "https://mainnet-sequencer.base.org";
  const untrusted = "https://unknown-send-only.example";
  try {
    const plan = await planRpcs(
      ["https://query.example", trusted, untrusted],
      8453,
      [trusted]
    );
    assert.deepEqual(plan.queryUrls, ["https://query.example"]);
    assert.deepEqual(plan.sendOnly, [trusted]);
    assert.deepEqual(plan.urls, ["https://query.example", trusted]);
    assert.equal(plan.failures[0].url, untrusted);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recognizes Robinhood's live send-only eth_chainId error", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32601,
          message: "the method eth_chainId does not exist/is not available",
        },
      }),
      { status: 200 }
    )) as typeof fetch;

  const sequencer = "https://sequencer.mainnet.chain.robinhood.com";
  try {
    const plan = await planRpcs([sequencer], 4663, [sequencer]);
    assert.deepEqual(plan.sendOnly, [sequencer]);
    assert.deepEqual(plan.urls, [sequencer]);
    assert.deepEqual(plan.failures, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
