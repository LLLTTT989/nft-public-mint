# NFT Public Mint Sniper

A command-line tool for public OpenSea SeaDrop mints on Ethereum, Base and
Robinhood Chain. Transactions are assembled from on-chain SeaDrop state, signed
locally and sent as raw transactions to the exact RPC endpoints you approve.

This version adds a hardened final execution path:

1. **Private RPC isolation.** Once a manual or `.env` RPC exists, built-in public
   fallbacks are not appended and never receive the signed transaction.
2. **SeaDrop runtime verification.** The fixed SeaDrop address is checked against
   official Ethereum and Base runtime references. Constructor immutables are
   validated separately, so Robinhood must have the same normalized runtime,
   the expected chain ID and the correct EIP-712 domain separator.
3. **Final T-5 refresh.** Drop terms, runtime, base fee, pending nonce, balance,
   wallet mint count and collection supply are refreshed shortly before fire.
   Transactions are signed only after that refresh. RPC sockets are warmed again
   shortly before T0.
4. **Real wallet filtering.** A wallet is skipped before signing when its balance,
   nonce or mint stats cannot be verified, it is underfunded, it exceeds the
   per-wallet cap, or including it would exceed remaining collection supply.
5. **Bounded networking.** Every RPC, OpenSea lookup, warm-up, send and receipt
   request has a timeout. A send timeout is treated as **unknown**, not as proof
   of rejection, and the locally known transaction hash is still checked.

## Scope

Only `SeaDrop.mintPublic()` is supported. Signed stages, Merkle allowlists and
token-gated stages require different calldata and are intentionally rejected.

Use dedicated low-balance hot wallets funded only for the intended mint. Do not
paste a primary wallet key into any minting script.

## Install

Node.js 22 or newer is required when the optional WSS hot-send path is enabled.

```bash
git clone https://github.com/morsyxbt/nft-public-mint.git
cd nft-public-mint
npm ci --ignore-scripts
npm run build
npm test
```

Run:

```bash
npm start
```

The wizard asks for private keys, chain, quantity, NFT link or contract, RPCs,
gas and timing. Nothing is signed or sent until the final `Fire?` confirmation.

## RPC behavior

Configure one or more comma-separated endpoints:

```dotenv
RPC_URL_BASE=https://base-mainnet.g.alchemy.com/v2/YOUR_KEY
RPC_URL_ROBINHOOD=https://your-private-robinhood-rpc.example
RPC_WS_URL_ROBINHOOD=wss://your-private-robinhood-rpc.example
```

When either a manual value or a chain-specific `.env` value exists, that exact
set is used. Public fallbacks are disabled. To broadcast to a sequencer as well,
enter it explicitly together with a query-capable RPC:

```text
https://your-private-rpc.example,https://mainnet-sequencer.base.org
```

A wrong-chain endpoint is dropped. An endpoint that cannot prove its chain ID is
dropped unless it is an explicitly entered, built-in trusted sequencer URL.

For a rate-limited ten-wallet Robinhood run, use the public HTTP endpoint for
the 30-item final read batch, QuickNode WSS for one ten-transaction hot-send
batch, and the chain-operated sequencer as an independent HTTP send path. The
WSS connection is opened and chain-verified before T0; a WSS failure degrades
only that route and never blocks the HTTP routes.

## Runtime verification

Before reading a drop, the program fetches code at:

```text
0x00005EA00Ac477B1030CE78506496e8C2dE24bf5
```

It verifies:

- exact official runtime length;
- embedded immutable chain ID;
- embedded EIP-712 domain separator for `SeaDrop`, version `1.0`, selected chain
  and the fixed contract address;
- normalized runtime hash against both Ethereum and Base references.

The reference RPCs receive only `eth_getCode` for the fixed SeaDrop address. They
never receive wallet addresses, NFT targets or signed transactions. Override
them when desired:

```dotenv
SEADROP_REFERENCE_RPC_ETHEREUM=https://your-ethereum-reference.example
SEADROP_REFERENCE_RPC_BASE=https://your-base-reference.example
```

If the two references disagree or Robinhood does not match them after immutable
normalization, the program exits before signing.

## Final preflight and timing

For a future on-chain stage, the default flow is:

```text
T-5s   verify runtime; refresh drop, base fee, nonce, balances and mint stats
       in one bounded JSON-RPC batch; filter wallets; sign and serialize
       eligible transactions
T-1.5s warm the exact approved HTTP endpoints and chain-verify WSS
T-50ms send the final three-wallet assignment first
T0     send the first three-wallet assignment
T+50ms send the middle four-wallet assignment, then start receipt polling
```

With ten eligible wallets the assignment remains `3 / 4 / 3`, while chronological
send order is `W7-W9 @ T-50`, `W0-W2 @ T0`, then `W3-W6 @ T+50`. Every wallet
transaction is sent exactly once per approved endpoint, so each endpoint still
receives ten `eth_sendRawTransaction` calls in total. The three waves use disjoint
JSON-RPC IDs and the send window contains no receipt-query traffic. The T-50 wave
can be included before the stage opens and revert; use it only when that risk is
explicitly accepted.

If the project moves its on-chain start time later, the tool reschedules and
performs the full final preflight again at the new T-5. If price, fee recipient
or calldata changes after confirmation, it aborts because new user authorization
would be required.

Timing values are configurable:

```dotenv
PREFLIGHT_LEAD_MS=5000
CONNECTION_WARM_LEAD_MS=1500
MAX_CHAIN_CLOCK_LAG_MS=5000
```

For many wallets or slow RPCs, increase `PREFLIGHT_LEAD_MS` so the final reads and
signatures finish before warm-up.

## Network timeouts

Defaults:

```dotenv
RPC_READ_TIMEOUT_MS=5000
RPC_SEND_TIMEOUT_MS=3000
RPC_WARM_TIMEOUT_MS=1200
RPC_RECEIPT_TIMEOUT_MS=2200
RPC_RECEIPT_POLL_MS=350
OPENSEA_HTTP_TIMEOUT_MS=8000
```

A timed-out `eth_sendRawTransaction` is ambiguous: bytes may have reached the
node even when its response was lost. The tool therefore continues querying the
receipt for the locally computed hash instead of incorrectly reporting that the
transaction was never broadcast.

## Gas and balance checks

The worst-case node reservation per wallet is:

```text
mint value + gasLimit × maxFeePerGas
```

The final preflight removes wallets below this amount. It also refuses to sign if
the configured max fee is below the latest base-fee floor. The max fee remains a
user-approved ceiling; the tool never silently raises it.

## Tests

```bash
npm test
```

The test suite covers private-RPC isolation and endpoint classification, wallet
filtering, aggregate supply protection, batched wallet preflight, request and
response-body timeouts, JSON-RPC error preservation, and the official SeaDrop
immutable layout.

## Security properties

- Private keys are accepted only through hidden terminal input.
- Keys remain in process memory and are not written to disk.
- RPC URLs are masked before display; query strings and credentials are removed.
- The transaction destination is the verified SeaDrop singleton.
- The selected NFT runtime hash is pinned at confirmation and checked again
  before signing.
- Mint calldata, value and fee recipient are rebuilt from chain state.
- Only wallets that pass the final preflight are signed.
- `.env`, `wallets/`, `keys.txt` and `*.key` are git-ignored.

The operating system, Node.js runtime, npm dependencies and RPC providers remain
part of the trust boundary. Pin the audited Git commit and use dedicated wallets.

## License

MIT
