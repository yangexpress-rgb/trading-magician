# ADR 0240: TradeStation platforms, signed in by the owner himself

- **Status:** accepted (2026-12-30). Yong agreed the TradeStation design (v5, Drive 1GH_hlahAtwWi1-FXmRwRceAljTQYUkcT) at 17:51 New York on Dec 30 and said the build starts now. This record covers its first step, Connect.
- **Date:** 2026-12-30
- **Design refs:** N957. Builds on ADR 0015 and 0035 (sealed credentials), ADR 0018 (platforms and discovery) and ADR 0109 (paper and live platforms).

## Context

TradeStation signs in with OAuth: an API key and secret name the app, and the owner signs in on TradeStation's own page. The answer is a one-time code, exchanged for a 20-minute access token and a refresh token. The web app may only seal values; only the worker can open them (ADR 0015). Everything here must hold without a key, token or password passing through chat, a document, a log or a commit.

## Decision

1. **A provider, `tradestation`**, offering broker only, with two credential fields: the API key (also the client id) and the API secret. A field marked `public` (the client id, which TradeStation's sign-in page shows in its address anyway) is also kept whole in `credential.public_fields`, so the web app can build that address. Everything stays sealed as before.
2. **`broker_sign_in`**, one row per platform (migration 0211). The web app keeps a SHA-256 hash of a fresh state (10 minutes), and the callback address. The callback at `/api/integrations/tradestation/callback`, registered with TradeStation for both keys, finds the row by the state's hash, for the signed-in person only. It seals the code with the worker's public key and asks for a platform check. tm_app reads only the plain columns; tm_secrets reads only the sealed ones.
3. **The worker exchanges and renews.** On the platform's check it opens the code, exchanges it with the key's secret (sent to signin.tradestation.com only), and seals the refresh token at once with its own public key (the KMS key's public half, or derived from the development PEM). Access tokens live in the worker's memory only and are renewed two minutes early, one renewal at a time. A rotated refresh token is sealed before it is used. A refused code or refresh token drops the stored sign-in, and the owner signs in again.
4. **SIM and live by account number.** The platform's environment picks the host: sim-api.tradestation.com for paper (SIM), api.tradestation.com for live. Discovery lists Cash and Margin accounts only. A SIM platform keeps only accounts whose numbers start with "SIM", and a live platform never keeps them, so one key may serve both.
5. **A request budget per process.** TradeStation's limits are per user per 5 minutes. Each process takes a share: the worker 0.5 of 250 brokerage calls, 450 quotes and 120 orders. The live service will get its own share.
6. **No orders yet.** A TradeStation account cannot be routed to: the adapter refuses until the SIM step. Live platforms still need the server's live flag, as before.
7. **The live path** is listed in `deploy/live-path.txt`. It drives the live service's watch paths, the hold after a live-path deploy, and the evening rule for live-table migrations.

## Consequences

- The owner adds the key on Settings › Accounts, then presses "Sign in with TradeStation" and signs in on TradeStation's page. The platform connects and lists its SIM accounts.
- TradeStation puts the one-time code in the callback's address, as OAuth does, so a request log that keeps whole addresses can show it. The code works once, within minutes, and only with the secret, which never leaves the worker. The app's own logs never write it.
- Positions the owner holds outside the app, and his own trades, are handled in the SIM and safeguards steps: the app's book per run decides what it holds, and nothing outside it is sold or counted against the caps.
