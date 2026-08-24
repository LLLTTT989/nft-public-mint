import assert from "node:assert/strict";
import test from "node:test";
import { keccak256 } from "ethers";
import { prepareBatchBlast, prepareStaggeredBatchBlasts } from "./rpc-blast";
import { WsBatchSender } from "./ws-batch-sender";

class FakeWebSocket {
  readyState = 0;
  bufferedAmount = 0;
  private listeners = new Map<string, Array<(event: any) => void>>();

  constructor(_url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(data: string): void {
    const decoded = JSON.parse(data);
    if (!Array.isArray(decoded)) {
      queueMicrotask(() =>
        this.emit("message", {
          data: JSON.stringify({ jsonrpc: "2.0", id: decoded.id, result: "0x1237" }),
        })
      );
      return;
    }
    queueMicrotask(() =>
      this.emit("message", {
        data: JSON.stringify(
          decoded.map((request: any) => ({
            jsonrpc: "2.0",
            id: request.id,
            result: keccak256(request.params[0]),
          }))
        ),
      })
    );
  }

  close(): void {
    this.readyState = 3;
    this.emit("close", {});
  }

  private emit(type: string, event: any): void {
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

test("WSS sender verifies chain and submits one tenable batch", async () => {
  const original = (globalThis as any).WebSocket;
  (globalThis as any).WebSocket = FakeWebSocket;
  try {
    const sender = new WsBatchSender("wss://example.invalid", "TEST-WSS");
    await sender.connectAndVerify(4663, 100);
    const prepared = prepareBatchBlast([
      { key: 0, rawTx: "0x01" },
      { key: 9, rawTx: "0x02" },
    ]);
    const outcomes = await sender.sendBatch(prepared, 100);
    assert.deepEqual(outcomes.map((outcome) => outcome.key), [0, 9]);
    assert.ok(
      outcomes.every((outcome) => outcome.results[0].status === "accepted")
    );
    sender.close();
  } finally {
    (globalThis as any).WebSocket = original;
  }
});

test("WSS sender accepts three staggered groups on one verified socket", async () => {
  const original = (globalThis as any).WebSocket;
  (globalThis as any).WebSocket = FakeWebSocket;
  try {
    const sender = new WsBatchSender("wss://example.invalid", "TEST-WSS");
    await sender.connectAndVerify(4663, 100);
    const groups = prepareStaggeredBatchBlasts(
      Array.from({ length: 10 }, (_, key) => ({
        key,
        rawTx: `0x${(key + 1).toString(16).padStart(2, "0")}`,
      }))
    );
    const outcomes = [];
    for (const group of groups) {
      outcomes.push(...(await sender.sendBatch(group.prepared, 100)));
    }
    assert.deepEqual(outcomes.map((outcome) => outcome.key), [7, 8, 9, 0, 1, 2, 3, 4, 5, 6]);
    assert.ok(
      outcomes.every((outcome) => outcome.results[0].status === "accepted")
    );
    sender.close();
  } finally {
    (globalThis as any).WebSocket = original;
  }
});
