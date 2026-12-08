"""Extended-hours entry study (brief v0.1 §3, N655): one next-day morning window.

The Track B sample days are not consecutive, so a sampled day T's next trading
day T+1 is often not stored. The study needs T+1 only from 04:00 to 10:45 ET
(10:00 + the 15-minute fill window + the 30-minute markout), so the companion
fetches that window alone and this converter stores it the way S1 stores a
whole day: the final tape (canceled and incorrect trades removed) and the
quotes, as Parquet with the session and auction flags. A partial day cannot be
tied out to the daily bar; instead the manifest records the window, the row
counts and the first and last event, and the run refuses events outside the
window or out of time order.

    python -m trackb.exthours_morning --symbol SPY --day 2026-06-04 \
        --raw <raw dir> --out <exthours>/data/SPY --start <iso> --end <iso>

Exit code 0: stored; 3: stored with problems (the day is fetched again);
anything else: an error.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from trackb.ingest_day import (
    AUCTION,
    QUOTE_SCHEMA,
    REMOVED,
    TRADE_SCHEMA,
    ordered,
    read_stream,
    to_ns,
    with_flags,
)


def iso_ns(s: str) -> int:
    return int(to_ns(pa.array([s])).to_pylist()[0])


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbol", required=True)
    ap.add_argument("--day", required=True)
    ap.add_argument("--raw", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--start", required=True)
    ap.add_argument("--end", required=True)
    ap.add_argument("--fetch", default="{}")
    a = ap.parse_args(argv)
    day, symbol = a.day, a.symbol
    start_ns, end_ns = iso_ns(a.start), iso_ns(a.end)

    trades = read_stream(a.raw, "trades", TRADE_SCHEMA)
    quotes = read_stream(a.raw, "quotes", QUOTE_SCHEMA)
    t_ns, q_ns = to_ns(trades.column("t")), to_ns(quotes.column("t"))
    in_window = lambda ns: (
        len(ns) == 0
        or (pc.min(ns).as_py() >= start_ns and pc.max(ns).as_py() <= end_ns)
    )
    problems = []
    if not in_window(t_ns) or not in_window(q_ns):
        problems.append("events outside the window")
    if not ordered(t_ns) or not ordered(q_ns):
        problems.append("events out of time order")
    if quotes.num_rows == 0:
        problems.append("no quotes")
    if trades.num_rows == 0:
        problems.append("no trades")

    u = trades.column("u").to_pylist()
    removed_mask = pa.array([x in REMOVED for x in u], pa.bool_())
    final = trades.filter(pc.invert(removed_mask))
    auction = pa.array(
        [bool(AUCTION.intersection(c or ())) for c in final.column("c").to_pylist()],
        pa.bool_(),
    )
    status = "ok" if not problems else "problem"

    os.makedirs(a.out, exist_ok=True)
    base = os.path.join(a.out, f"{day}.morning")
    opts = {"compression": "zstd", "compression_level": 6}
    pq.write_table(with_flags(final, day, auction), f"{base}.trades.parquet", **opts)
    pq.write_table(with_flags(quotes, day, None), f"{base}.quotes.parquet", **opts)

    def edge(ns, fn):
        return None if len(ns) == 0 else fn(ns).as_py()

    manifest = {
        "symbol": symbol,
        "day": day,
        "window": {"start": a.start, "end": a.end},
        "status": status,
        "problems": problems,
        "trades_raw": trades.num_rows,
        "trades_final": final.num_rows,
        "removed": {k: u.count(k) for k in sorted(REMOVED)},
        "quotes": quotes.num_rows,
        "first_ns": {"trade": edge(t_ns, pc.min), "quote": edge(q_ns, pc.min)},
        "last_ns": {"trade": edge(t_ns, pc.max), "quote": edge(q_ns, pc.max)},
        "bytes": {
            name: os.path.getsize(f"{base}.{name}.parquet")
            for name in ("trades", "quotes")
        },
        "fetch": json.loads(a.fetch),
        "pyarrow": pa.__version__,
        "made_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
    with open(f"{base}.manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)
    print(
        json.dumps(
            {k: manifest[k] for k in ("day", "status", "trades_final", "quotes")}
        )
    )
    return 0 if status == "ok" else 3


if __name__ == "__main__":
    sys.exit(main())
