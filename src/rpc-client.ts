export class RpcRequestError extends Error {
  constructor(
    message: string,
    readonly method: string,
    readonly options: {
      code?: number;
      data?: unknown;
      httpStatus?: number;
      timedOut?: boolean;
    } = {}
  ) {
    super(message);
    this.name = "RpcRequestError";
  }
}

let requestId = 1;

export function envInt(
  name: string,
  fallback: number,
  min = 1,
  max = 120_000
): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export const RPC_READ_TIMEOUT_MS = envInt("RPC_READ_TIMEOUT_MS", 5_000);
export const RPC_SEND_TIMEOUT_MS = envInt("RPC_SEND_TIMEOUT_MS", 3_000);
export const RPC_WARM_TIMEOUT_MS = envInt("RPC_WARM_TIMEOUT_MS", 1_200);
export const RPC_RECEIPT_TIMEOUT_MS = envInt("RPC_RECEIPT_TIMEOUT_MS", 2_200);
export const RPC_RECEIPT_POLL_MS = envInt("RPC_RECEIPT_POLL_MS", 350, 50, 10_000);

export function isTimeoutError(err: unknown): boolean {
  return (
    (err instanceof RpcRequestError && err.options.timedOut === true) ||
    (err instanceof Error && /timed? ?out|abort/i.test(err.message))
  );
}

export interface TextResponse {
  response: Response;
  text: string;
}

// `fetch()` resolves as soon as response headers arrive. A hostile or broken
// endpoint can then leave the body stream open forever, so callers that need a
// body must keep the same AbortController alive through `response.text()`.
export async function fetchTextWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label = "request"
): Promise<TextResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { response, text };
  } catch (err: unknown) {
    if (
      controller.signal.aborted ||
      (err instanceof Error && err.name === "AbortError")
    ) {
      throw new RpcRequestError(
        `${label} timed out after ${timeoutMs}ms`,
        label,
        { timedOut: true }
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface JsonRpcEnvelope<T> {
  jsonrpc?: string;
  id?: number | string | null;
  result?: T;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

export interface RpcBatchCall {
  id: number;
  method: string;
  params?: unknown[];
}

export interface RpcBatchOutcome<T = unknown> {
  id: number;
  result?: T;
  error?: RpcRequestError;
}

export async function rpcBatchRequest<T = unknown>(
  url: string,
  calls: RpcBatchCall[],
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<RpcBatchOutcome<T>[]> {
  if (calls.length === 0) throw new Error("Cannot send an empty JSON-RPC batch");
  const ids = new Set<number>();
  for (const call of calls) {
    if (ids.has(call.id)) throw new Error(`Duplicate JSON-RPC batch id ${call.id}`);
    ids.add(call.id);
  }

  const { response, text } = await fetchTextWithTimeout(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        calls.map((call) => ({
          jsonrpc: "2.0",
          id: call.id,
          method: call.method,
          params: call.params || [],
        }))
      ),
    },
    timeoutMs,
    "JSON-RPC batch"
  );

  let payloads: Array<JsonRpcEnvelope<T>>;
  try {
    const decoded = JSON.parse(text);
    if (!Array.isArray(decoded)) throw new Error("not an array");
    payloads = decoded as Array<JsonRpcEnvelope<T>>;
  } catch {
    throw new RpcRequestError(
      `JSON-RPC batch returned HTTP ${response.status} with a non-array body`,
      "batch",
      { httpStatus: response.status }
    );
  }
  if (!response.ok) {
    throw new RpcRequestError(
      `JSON-RPC batch returned HTTP ${response.status}`,
      "batch",
      { httpStatus: response.status }
    );
  }

  const byId = new Map<number, JsonRpcEnvelope<T>>();
  for (const payload of payloads) {
    const id = Number(payload.id);
    if (Number.isInteger(id)) byId.set(id, payload);
  }

  return calls.map((call) => {
    const payload = byId.get(call.id);
    if (!payload) {
      return {
        id: call.id,
        error: new RpcRequestError(
          `JSON-RPC batch omitted id ${call.id}`,
          call.method
        ),
      };
    }
    if (payload.error) {
      return {
        id: call.id,
        error: new RpcRequestError(
          payload.error.message || `${call.method} failed with JSON-RPC error`,
          call.method,
          {
            code: payload.error.code,
            data: payload.error.data,
            httpStatus: response.status,
          }
        ),
      };
    }
    if (!("result" in payload)) {
      return {
        id: call.id,
        error: new RpcRequestError(
          `JSON-RPC batch id ${call.id} returned no result`,
          call.method
        ),
      };
    }
    return { id: call.id, result: payload.result as T };
  });
}

export async function rpcRequest<T>(
  url: string,
  method: string,
  params: unknown[] = [],
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<T> {
  const id = requestId++;
  const { response, text } = await fetchTextWithTimeout(
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
    },
    timeoutMs,
    method
  );
  let payload: JsonRpcEnvelope<T>;
  try {
    payload = JSON.parse(text) as JsonRpcEnvelope<T>;
  } catch {
    throw new RpcRequestError(
      `${method} returned HTTP ${response.status} with a non-JSON body`,
      method,
      { httpStatus: response.status }
    );
  }

  if (payload.error) {
    throw new RpcRequestError(
      payload.error.message || `${method} failed with JSON-RPC error`,
      method,
      {
        code: payload.error.code,
        data: payload.error.data,
        httpStatus: response.status,
      }
    );
  }

  if (!response.ok) {
    throw new RpcRequestError(
      `${method} returned HTTP ${response.status}`,
      method,
      { httpStatus: response.status }
    );
  }

  if (!("result" in payload)) {
    throw new RpcRequestError(`${method} returned no result`, method);
  }

  return payload.result as T;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
