import {
  BatchBlastOutcome,
  BlastResult,
  PreparedBatchBlast,
} from "./rpc-blast";

interface NativeWebSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  close(): void;
  send(data: string): void;
}

type WebSocketConstructor = new (url: string) => NativeWebSocket;

const OPEN = 1;
const CONTROL_ID = 900_001;

function webSocketConstructor(): WebSocketConstructor {
  const constructor = (globalThis as any).WebSocket as WebSocketConstructor | undefined;
  if (!constructor) {
    throw new Error("QuickNode WSS requires Node.js 22 or newer");
  }
  return constructor;
}

function knownError(message: string): boolean {
  return /already known|already exists|known transaction|already in mempool/i.test(message);
}

function ambiguousError(message: string): boolean {
  return /nonce too low|replacement transaction underpriced|already imported/i.test(message);
}

function classify(
  label: string,
  expectedHash: string,
  payload: any
): BlastResult {
  if (typeof payload?.result === "string") {
    if (payload.result.toLowerCase() === expectedHash.toLowerCase()) {
      return { label, status: "accepted", txHash: payload.result, error: null };
    }
    return {
      label,
      status: "unknown",
      txHash: payload.result,
      error: `WSS returned unexpected transaction hash ${payload.result}`,
    };
  }
  const message = payload?.error?.message || JSON.stringify(payload?.error || payload);
  if (knownError(message)) {
    return { label, status: "accepted", txHash: null, error: message };
  }
  if (ambiguousError(message)) {
    return { label, status: "unknown", txHash: null, error: message };
  }
  return { label, status: "rejected", txHash: null, error: message };
}

function unknownOutcomes(
  prepared: PreparedBatchBlast,
  label: string,
  message: string
): BatchBlastOutcome[] {
  return prepared.transactions.map((transaction) => ({
    key: transaction.key,
    txHash: transaction.txHash,
    results: [
      { label, status: "unknown", txHash: null, error: message },
    ],
  }));
}

export class WsBatchSender {
  private socket: NativeWebSocket | null = null;

  constructor(
    private readonly url: string,
    readonly label: string
  ) {}

  async connectAndVerify(expectedChainId: number, timeoutMs = 1_200): Promise<void> {
    this.close();
    const Constructor = webSocketConstructor();
    const socket = new Constructor(this.url);
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      let opened = false;
      const timer = setTimeout(() => {
        this.close();
        reject(new Error(`${this.label} WSS verification timed out`));
      }, timeoutMs);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };

      socket.addEventListener("open", () => {
        opened = true;
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: CONTROL_ID,
            method: "eth_chainId",
            params: [],
          })
        );
      });
      socket.addEventListener("message", (event: any) => {
        let payload: any;
        try {
          payload = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (Number(payload?.id) !== CONTROL_ID) return;
        const chainId = Number.parseInt(String(payload.result), 16);
        if (chainId !== expectedChainId) {
          finish(new Error(`${this.label} WSS chain id ${chainId}, expected ${expectedChainId}`));
          return;
        }
        finish();
      });
      socket.addEventListener("error", () => {
        finish(new Error(`${this.label} WSS transport error`));
      });
      socket.addEventListener("close", () => {
        if (!opened) finish(new Error(`${this.label} WSS closed before verification`));
      });
    });
  }

  sendBatch(
    prepared: PreparedBatchBlast,
    timeoutMs = 3_000
  ): Promise<BatchBlastOutcome[]> {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) {
      return Promise.resolve(
        unknownOutcomes(prepared, this.label, `${this.label} WSS is not open`)
      );
    }

    return new Promise((resolve) => {
      const byId = new Map<number, any>();
      let settled = false;
      const finish = (message?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(
          prepared.transactions.map((transaction) => {
            const payload = byId.get(transaction.rpcId);
            return {
              key: transaction.key,
              txHash: transaction.txHash,
              results: [
                payload
                  ? classify(this.label, transaction.txHash, payload)
                  : {
                      label: this.label,
                      status: "unknown" as const,
                      txHash: null,
                      error: message || `WSS batch omitted id ${transaction.rpcId}`,
                    },
              ],
            };
          })
        );
      };
      const timer = setTimeout(
        () => finish(`${this.label} WSS response timed out`),
        timeoutMs
      );

      socket.addEventListener("message", (event: any) => {
        if (settled) return;
        let decoded: any;
        try {
          decoded = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const payloads = Array.isArray(decoded) ? decoded : [decoded];
        for (const payload of payloads) {
          const id = Number(payload?.id);
          if (prepared.transactions.some((transaction) => transaction.rpcId === id)) {
            byId.set(id, payload);
          }
        }
        if (prepared.transactions.every((transaction) => byId.has(transaction.rpcId))) {
          finish();
        }
      });
      socket.addEventListener("close", () => finish(`${this.label} WSS closed after send`));
      socket.addEventListener("error", () => finish(`${this.label} WSS transport error`));

      try {
        socket.send(prepared.body);
      } catch (error: unknown) {
        finish(error instanceof Error ? error.message : String(error));
      }
    });
  }

  close(): void {
    try {
      this.socket?.close();
    } catch {}
    this.socket = null;
  }
}

export function maskWsUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "WSS";
  }
}
