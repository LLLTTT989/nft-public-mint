// Resolve, verify and classify RPC endpoints without silently widening the
// broadcast set. Once private/manual endpoints exist, public fallbacks are not
// appended.

import { ChainProfile, publicRpcs, resolveChain } from "./chains";
import {
  RPC_READ_TIMEOUT_MS,
  errorMessage,
  rpcRequest,
} from "./rpc-client";

export interface ResolvedRpcs {
  urls: string[];
  source: string;
  trustedSendOnly: string[];
}

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url.trim().replace(/\/$/, "");
  }
}

function dedupe(urls: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const url of urls) {
    const key = canonicalUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(url);
  }
  return result;
}

function urlMatchesChain(url: string, profile: ChainProfile): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (profile.rpc.alchemyHost && host === profile.rpc.alchemyHost.toLowerCase()) {
    return true;
  }
  return publicRpcs(profile).some((candidate) => {
    try {
      return new URL(candidate).hostname.toLowerCase() === host;
    } catch {
      return false;
    }
  });
}

export function privateRpcsFromEnv(chainKey: string): string[] {
  const profile = resolveChain(chainKey);
  if (!profile) return [];

  const perChain = splitList(process.env[`RPC_URL_${chainKey.toUpperCase()}`]);
  if (perChain.length > 0) return dedupe(perChain);

  const generic = [
    ...splitList(process.env.RPC_URL),
    ...splitList(process.env.EXTRA_RPC_URLS),
  ];

  const envChain = (process.env.CHAIN || "").trim().toLowerCase();
  if (envChain === chainKey && generic.length > 0) return dedupe(generic);

  const matched = generic.filter((u) => urlMatchesChain(u, profile));
  return dedupe(matched);
}

export function wsSendUrlsFromEnv(chainKey: string): string[] {
  return dedupe(splitList(process.env[`RPC_WS_URL_${chainKey.toUpperCase()}`])).filter(
    (value) => {
      try {
        return new URL(value).protocol === "wss:";
      } catch {
        return false;
      }
    }
  );
}

function trustedSendOnlyFrom(
  urls: string[],
  profile: ChainProfile
): string[] {
  const trusted = new Set(profile.rpc.trustedSendOnly.map(canonicalUrl));
  return urls.filter((url) => trusted.has(canonicalUrl(url)));
}

export function resolveRpcsForChain(
  chainKey: string,
  manual: string[] = []
): ResolvedRpcs {
  const profile = resolveChain(chainKey);
  if (!profile) throw new Error(`Unknown chain "${chainKey}"`);

  if (manual.length > 0) {
    const urls = dedupe(manual);
    return {
      urls,
      source: "entered endpoints only — public fallbacks disabled",
      trustedSendOnly: trustedSendOnlyFrom(urls, profile),
    };
  }

  const fromEnv = privateRpcsFromEnv(chainKey);
  if (fromEnv.length > 0) {
    return {
      urls: fromEnv,
      source: ".env endpoints only — public fallbacks disabled",
      trustedSendOnly: trustedSendOnlyFrom(fromEnv, profile),
    };
  }

  const urls = dedupe(publicRpcs(profile));
  return {
    urls,
    source: "public endpoints only — configure a private RPC for contested mints",
    trustedSendOnly: profile.rpc.trustedSendOnly,
  };
}

export function toRpcUrl(value: string, chainKey: string): string | null {
  const raw = value.trim();
  if (!raw) return null;

  if (raw.includes("://")) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      return raw;
    } catch {
      return null;
    }
  }

  const host = resolveChain(chainKey)?.rpc.alchemyHost;
  if (!host) return null;
  if (!/^[A-Za-z0-9_-]{16,}$/.test(raw)) return null;
  return `https://${host}/v2/${raw}`;
}

export function maskRpc(url: string): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    const segments = u.pathname.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) return u.origin;
    const last = segments[segments.length - 1];
    segments[segments.length - 1] =
      last.length > 8 ? `${last.slice(0, 4)}…${last.slice(-4)}` : "…";
    return `${u.origin}/${segments.join("/")}`;
  } catch {
    return "<invalid RPC URL>";
  }
}

export interface RpcPlan {
  urls: string[];
  queryUrls: string[];
  verified: boolean;
  dropped: { url: string; chainId: number }[];
  sendOnly: string[];
  failures: { url: string; message: string }[];
}

interface ProbeResult {
  chainId: number | null;
  error?: string;
}

async function probe(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<ProbeResult> {
  try {
    const result = await rpcRequest<string>(rpcUrl, "eth_chainId", [], timeoutMs);
    return { chainId: Number.parseInt(result, 16) };
  } catch (err: unknown) {
    return { chainId: null, error: errorMessage(err) };
  }
}

function looksSendOnly(message: string | undefined): boolean {
  if (!message) return false;
  return /method not found|does not exist|not available|not supported|not allowed|unsupported method|only.*sendRawTransaction/i.test(
    message
  );
}

export async function planRpcs(
  urls: string[],
  expectedChainId: number,
  trustedSendOnlyUrls: string[] = []
): Promise<RpcPlan> {
  const probes = await Promise.all(
    urls.map(async (url) => ({ url, ...(await probe(url)) }))
  );

  const trusted = new Set(trustedSendOnlyUrls.map(canonicalUrl));
  const queryUrls = probes
    .filter((p) => p.chainId === expectedChainId)
    .map((p) => p.url);

  const sendOnly = probes
    .filter(
      (p) =>
        p.chainId === null &&
        trusted.has(canonicalUrl(p.url)) &&
        looksSendOnly(p.error)
    )
    .map((p) => p.url);

  const dropped = probes
    .filter((p) => p.chainId !== null && p.chainId !== expectedChainId)
    .map((p) => ({ url: p.url, chainId: p.chainId as number }));

  const failures = probes
    .filter(
      (p) =>
        p.chainId === null &&
        !sendOnly.some((url) => canonicalUrl(url) === canonicalUrl(p.url))
    )
    .map((p) => ({ url: p.url, message: p.error || "unreachable" }));

  return {
    urls: [...queryUrls, ...sendOnly],
    queryUrls,
    verified: queryUrls.length > 0,
    dropped,
    sendOnly,
    failures,
  };
}

export async function verifyChainId(
  rpcUrl: string,
  timeoutMs = RPC_READ_TIMEOUT_MS
): Promise<number | null> {
  try {
    const result = await rpcRequest<string>(rpcUrl, "eth_chainId", [], timeoutMs);
    return Number.parseInt(result, 16);
  } catch {
    return null;
  }
}
