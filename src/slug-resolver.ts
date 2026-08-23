import { envInt, fetchTextWithTimeout } from "./rpc-client";

interface CollectionInfo {
  name: string;
  contractAddress: string;
  chain: string;
}

const OPENSEA_HTTP_TIMEOUT_MS = envInt("OPENSEA_HTTP_TIMEOUT_MS", 8_000);

export async function resolveSlug(
  slug: string,
  apiKey?: string,
  preferredChain?: string
): Promise<CollectionInfo> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey) headers["x-api-key"] = apiKey;

  const { response: res, text } = await fetchTextWithTimeout(
    `https://api.opensea.io/api/v2/collections/${encodeURIComponent(slug)}`,
    { headers },
    OPENSEA_HTTP_TIMEOUT_MS,
    "OpenSea collection lookup"
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      apiKey
        ? `OpenSea rejected the API key (${res.status}) — check OPENSEA_API_KEY.`
        : `OpenSea refused the lookup (${res.status}) — use the raw contract address.`
    );
  }
  if (res.status === 404) throw new Error(`No OpenSea collection called "${slug}".`);
  if (res.status === 429) throw new Error("OpenSea rate-limited the lookup.");
  if (!res.ok) {
    throw new Error(`Could not resolve "${slug}": ${res.status} ${res.statusText}`);
  }

  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`OpenSea returned a non-JSON response (${res.status})`);
  }
  const contracts = json.contracts;
  if (!Array.isArray(contracts) || contracts.length === 0) {
    throw new Error(`No contracts listed for "${slug}".`);
  }

  const wanted = preferredChain?.trim().toLowerCase();
  const picked =
    (wanted &&
      contracts.find((contract: any) => contract.chain?.toLowerCase() === wanted)) ||
    contracts[0];
  return {
    name: json.name || slug,
    contractAddress: picked.address,
    chain: picked.chain,
  };
}

export function isSlug(input: string): boolean {
  return !input.startsWith("0x");
}
