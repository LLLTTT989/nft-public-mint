import chalk from "chalk";
import {
  RPC_WARM_TIMEOUT_MS,
  errorMessage,
  rpcRequest,
} from "./rpc-client";

export interface WarmResult {
  url: string;
  ok: boolean;
  message?: string;
}

export async function warmConnections(
  rpcUrls: string[],
  sendOnlyUrls: string[] = []
): Promise<WarmResult[]> {
  console.log(chalk.gray("  Warming RPC connections..."));
  const sendOnly = new Set(sendOnlyUrls.map(normalizeUrl));

  const results = await Promise.all(
    rpcUrls.map(async (url): Promise<WarmResult> => {
      try {
        if (sendOnly.has(normalizeUrl(url))) {
          // An invalid raw tx deliberately reaches the send handler and warms
          // TCP/TLS without exposing a real wallet or mint transaction.
          await rpcRequest<string>(
            url,
            "eth_sendRawTransaction",
            ["0x00"],
            RPC_WARM_TIMEOUT_MS
          );
        } else {
          await rpcRequest<string>(
            url,
            "eth_chainId",
            [],
            RPC_WARM_TIMEOUT_MS
          );
        }
        return { url, ok: true };
      } catch (err: unknown) {
        // JSON-RPC rejection of 0x00 is expected for a send-only endpoint. The
        // bounded request consumes the response body so the warmed connection
        // can return to Node's connection pool. A timeout/transport failure is
        // reported; the caller decides whether to retain the already approved
        // broadcast endpoint.
        const message = errorMessage(err);
        if (
          sendOnly.has(normalizeUrl(url)) &&
          /invalid|rlp|transaction|hex|decode|too short/i.test(message)
        ) {
          return { url, ok: true };
        }
        return { url, ok: false, message };
      }
    })
  );

  const hot = results.filter((result) => result.ok).length;
  console.log(chalk.green(`  Connections hot: ${hot}/${results.length}`));
  return results;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/$/, "").toLowerCase();
}
