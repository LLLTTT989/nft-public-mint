# Security notes

## Private keys

Use dedicated low-balance hot wallets only. Private keys are held in memory for
the current process and used exclusively to sign the displayed SeaDrop public
mint transaction.

## Audited execution boundary

The hardened path signs only after all of the following succeed:

- RPC chain ID verification;
- official SeaDrop runtime verification;
- fresh public-drop read;
- unchanged mint value, fee recipient and calldata after confirmation;
- fresh fee-floor check;
- fresh pending nonce and balance;
- fresh per-wallet mint count and collection supply check.

## Reporting

Do not publish private keys, complete private RPC URLs or `.env` contents in an
issue. Redact transaction strategy details when a mint is still active.
