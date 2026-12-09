# ADR 0179: Live prices from Alpaca's stock stream

- **Status:** accepted
- **Date:** 2026-12-09
- **Design refs:** review "Alpaca Plus data not yet used" (Drive, 2026-12-09), item 2; Yong
  2026-12-09 ("Please move forward with #2"); N660. Builds on ADR 0178 (budget follows the
  reported limit), ADR 0160 (Algo Trader Plus), N328 (the quote hub).

## Context

Running strategies read prices from the quote hub (N328), which asks each feed for every wanted
symbol at most every 2 seconds through Alpaca's REST snapshots. On Algo Trader Plus, Alpaca's
stream sends every SIP trade and quote for any number of symbols over one websocket per key. A
free key is refused SIP on the stream (error 409).

## Decision

1. **One stream per paid key, shared.** The worker keeps one `AlpacaStockStream` per Alpaca key
   (`AlpacaStreams`), opened the first time a live (non-background) quote ask comes for a key
   whose replies have reported a market-data limit above 200 (ADR 0178). It subscribes trades and
   quotes for every symbol asked for (up to 500), and drops a symbol no one has asked for in 5
   minutes. Background work (recording, back tests) stays on REST.
2. **REST stays underneath.** A symbol is served from the stream only once Alpaca has confirmed
   its subscription and a REST snapshot fetched after that confirmation has seeded it; later trades
   move `last`, later quotes move bid, ask and size, and older messages are ignored. Anything the
   stream cannot serve is asked of REST in the same pass, as before.
3. **Falls back at once.** When the connection closes or errors, every symbol goes back to REST,
   prices are forgotten, and the stream reconnects after 1, 2, 4 … up to 60 seconds, then
   resubscribes and is seeded again. With symbols subscribed, a stream silent for 60 seconds in
   the regular session is treated as stuck, dropped and reconnected. Auth failure (402) and
   insufficient subscription (409) stop the stream for the process; over the connection limit
   (406, as when the old worker still holds it during a deploy) waits and tries again.
4. **Halts hold orders.** The stream also subscribes each symbol's trading status and limit
   up/limit down bands. A halt or pause (CTA `2`, UTP `H`, `P`, and `Q` quotes-only) marks the
   stream's quote `halted` until trading resumes (`3`, `T`); the band is carried as `luld`. A
   stock or ETF order leg whose quote is halted is not sent: it waits, pass by pass, and is sent
   once trading resumes (logged at most once a minute as "order held: trading halted"). Only the
   stream knows of halts; REST quotes carry no halt.
5. **Kill switch and log.** `ALPACA_STREAM=off` keeps every price on REST. Once a minute the
   worker logs `alpaca.stream` per key: trades and quotes received, symbols, state, reconnects;
   `alpaca.stream_ready`, `_lost`, `_quiet` and `_refused` are logged when they happen.

## Consequences

- During the session a running strategy's price is the latest SIP trade, not a snapshot up to
  2 seconds old, and the REST requests for live prices on the app's key fall to about none.
- Passes are still timed (the hub's 2-second reuse and the runtime loop): exits do not yet fire
  on each trade. That would be a later step.
- Halts (review item 3) no longer look like a stale price or end in a broker refusal. LULD bands
  are on the quote for later use (e.g. on order details); nothing acts on them yet.
- A second process with the same key (e.g. a local install, D6) holds the key's one connection
  only one at a time; the other stays on REST and retries.
