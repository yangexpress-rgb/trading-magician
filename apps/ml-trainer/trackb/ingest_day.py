"""Track B S1 (brief v0.2 §3.2–§3.4, N559, ADR 0153): one symbol-day of SIP events.

Reads the day's raw pages (one JSON row a line, as Alpaca delivered them),
writes the final tape and the quotes as Parquet with the session and auction
flags, and ties the tape out exactly to Alpaca's SIP daily bar under Alpaca's
published daily-bar rules. Exit code 0: stored and tied out; 3: stored but the
tie-out failed (the day is replaced); anything else: an error.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import sys
from collections import defaultdict
from zoneinfo import ZoneInfo

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.json as pj
import pyarrow.parquet as pq

NY = ZoneInfo("America/New_York")

# Alpaca's Market Data FAQ, "How are bars aggregated?": the only conditions
# whose trades do not add to a DAILY bar's volume (minute bars differ).
DAILY_VOLUME_EXCLUDED = frozenset({"M", "Q", "9"})
# Opening, re-opening and closing prints, and the official open/close reports.
AUCTION = frozenset({"O", "Q", "5", "6", "M"})
# Trades no longer valid (`u`): removed from the final tape (§3.3).
REMOVED = frozenset({"canceled", "incorrect"})
# The Texas Stock Exchange's SIP participant ID. It began trading in July 2026, and
# Alpaca's daily bar left its prints out until late September 2026 (S1, Yong
# 2026-12-04): a day whose only gap is exactly its TXSE prints counts as tied out.
TXSE = "F"


def tie_out(conds: list, sizes: list, venues: list, bar: dict | None) -> dict:
    """§3.4: the tape's daily volume and trade count against the SIP daily bar.

    `rule` is "exact", or "bar_omits_txse" when the residual is exactly the
    day's TXSE prints (shares and trades both), or None when it does not tie.
    """
    tape_v = tape_n = txse_v = txse_n = 0
    by_cond: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    for c, s, x in zip(conds, sizes, venues):
        key = "|".join(sorted(c or [])) or "(none)"
        by_cond[key][0] += 1
        by_cond[key][1] += s
        if not DAILY_VOLUME_EXCLUDED.intersection(c or ()):
            tape_v += s
            tape_n += 1
            if x == TXSE:
                txse_v += s
                txse_n += 1
    residual = None
    rule = None
    if bar is not None:
        residual = {"v": tape_v - int(bar["v"]), "n": tape_n - int(bar.get("n", -1))}
        if residual == {"v": 0, "n": 0}:
            rule = "exact"
        elif txse_n > 0 and residual == {"v": txse_v, "n": txse_n}:
            rule = "bar_omits_txse"
    return {
        "tape": {"v": tape_v, "n": tape_n},
        "txse": {"v": txse_v, "n": txse_n},
        "residual": residual,
        "rule": rule,
        "by_cond": dict(by_cond),
    }


TRADE_SCHEMA = pa.schema(
    [
        ("t", pa.string()),
        ("x", pa.string()),
        ("p", pa.float64()),
        ("s", pa.int64()),
        ("c", pa.list_(pa.string())),
        ("i", pa.int64()),
        ("z", pa.string()),
        ("u", pa.string()),
    ]
)
QUOTE_SCHEMA = pa.schema(
    [
        ("t", pa.string()),
        ("ax", pa.string()),
        ("ap", pa.float64()),
        ("as", pa.int64()),
        ("bx", pa.string()),
        ("bp", pa.float64()),
        ("bs", pa.int64()),
        ("c", pa.list_(pa.string())),
        ("z", pa.string()),
    ]
)


def to_ns(t: pa.ChunkedArray) -> pa.Array:
    """RFC 3339 UTC strings with 0–9 fractional digits → exact int64 nanoseconds."""
    t = t.combine_chunks() if isinstance(t, pa.ChunkedArray) else t
    secs = pc.strptime(
        pc.utf8_slice_codeunits(t, 0, 19), format="%Y-%m-%dT%H:%M:%S", unit="s"
    )
    secs = pc.cast(secs, pa.int64())
    frac = pc.extract_regex(t, r"\.(?P<f>\d{1,9})Z$").field("f")
    frac = pc.cast(pc.fill_null(pc.utf8_rpad(frac, 9, "0"), "000000000"), pa.int64())
    return pc.add(pc.multiply(secs, 1_000_000_000), frac)


def session_bounds(day: str) -> tuple[int, int]:
    d = dt.date.fromisoformat(day)
    open_ = dt.datetime(d.year, d.month, d.day, 9, 30, tzinfo=NY)
    close = dt.datetime(d.year, d.month, d.day, 16, 0, tzinfo=NY)
    return int(open_.timestamp()) * 1_000_000_000, int(
        close.timestamp()
    ) * 1_000_000_000


def day_bounds(day: str) -> tuple[int, int]:
    d = dt.date.fromisoformat(day)
    start = dt.datetime(d.year, d.month, d.day, tzinfo=NY)
    end = start + dt.timedelta(days=1)
    return int(start.timestamp()) * 1_000_000_000, int(
        end.astimezone(NY).timestamp()
    ) * 1_000_000_000


def read_stream(raw: str, stream: str, schema: pa.Schema) -> pa.Table:
    files = sorted(
        glob.glob(os.path.join(raw, f"{stream}-*.ndjson")),
        key=lambda f: int(f.rsplit("-", 1)[1].split(".")[0]),
    )
    tables = []
    for f in files:
        if os.path.getsize(f) == 0:
            continue
        tables.append(
            pj.read_json(
                f,
                read_options=pj.ReadOptions(block_size=64 << 20),
                parse_options=pj.ParseOptions(
                    explicit_schema=schema, unexpected_field_behavior="ignore"
                ),
            )
        )
    return pa.concat_tables(tables) if tables else schema.empty_table()


def with_flags(table: pa.Table, day: str, auction: pa.Array | None) -> pa.Table:
    ns = to_ns(table.column("t"))
    ts = pc.cast(ns, pa.timestamp("ns", tz="UTC"))
    rth_open, rth_close = session_bounds(day)
    session = pc.if_else(
        pc.less(ns, rth_open), "pre", pc.if_else(pc.less(ns, rth_close), "rth", "post")
    )
    out = table.set_column(table.schema.get_field_index("t"), "t", ts)
    out = out.append_column("session", session)
    out = out.append_column(
        "auction",
        auction if auction is not None else pa.array([False] * len(out), pa.bool_()),
    )
    return out


def ordered(ns: pa.Array) -> bool:
    if len(ns) < 2:
        return True
    return bool(pc.all(pc.greater_equal(ns.slice(1), ns.slice(0, len(ns) - 1))).as_py())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbol", required=True)
    ap.add_argument("--day", required=True)
    ap.add_argument("--stratum", required=True)
    ap.add_argument("--raw", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--fetch", default="{}")
    a = ap.parse_args(argv)
    day, symbol = a.day, a.symbol

    trades = read_stream(a.raw, "trades", TRADE_SCHEMA)
    quotes = read_stream(a.raw, "quotes", QUOTE_SCHEMA)
    with open(os.path.join(a.raw, "bar.json")) as f:
        bars = json.load(f)
    start_ns, end_ns = day_bounds(day)
    bar = next(
        (b for b in bars if start_ns <= to_ns(pa.array([b["t"]]))[0].as_py() < end_ns),
        None,
    )

    # Every event belongs to the New York day and arrives in time order.
    t_ns, q_ns = to_ns(trades.column("t")), to_ns(quotes.column("t"))
    in_day = lambda ns: (
        len(ns) == 0 or (pc.min(ns).as_py() >= start_ns and pc.max(ns).as_py() < end_ns)
    )
    problems = []
    if not in_day(t_ns) or not in_day(q_ns):
        problems.append("events outside the New York day")
    if not ordered(t_ns) or not ordered(q_ns):
        problems.append("events out of time order")

    # §3.3 the final tape: canceled and incorrect trades removed, corrections kept.
    u = trades.column("u").to_pylist()
    removed_mask = pa.array([x in REMOVED for x in u], pa.bool_())
    removed = trades.filter(removed_mask)
    final = trades.filter(pc.invert(removed_mask))
    conds = final.column("c").to_pylist()
    sizes = final.column("s").to_pylist()
    auction = pa.array([bool(AUCTION.intersection(c or ())) for c in conds], pa.bool_())

    # §3.4 the tie-out against the SIP daily bar.
    t = tie_out(conds, sizes, final.column("x").to_pylist(), bar)
    tape_v, tape_n, by_cond = t["tape"]["v"], t["tape"]["n"], t["by_cond"]
    status = "ok" if t["rule"] and not problems else "tie_failed"

    os.makedirs(a.out, exist_ok=True)
    base = os.path.join(a.out, day)
    opts = {"compression": "zstd", "compression_level": 6}
    pq.write_table(with_flags(final, day, auction), f"{base}.trades.parquet", **opts)
    pq.write_table(with_flags(quotes, day, None), f"{base}.quotes.parquet", **opts)
    if removed.num_rows:
        pq.write_table(
            with_flags(removed, day, None), f"{base}.trades.removed.parquet", **opts
        )
    sizes_on_disk = {
        name: os.path.getsize(f"{base}.{name}.parquet")
        for name in ("trades", "quotes", "trades.removed")
        if os.path.exists(f"{base}.{name}.parquet")
    }
    rth_open, rth_close = session_bounds(day)
    manifest = {
        "symbol": symbol,
        "day": day,
        "stratum": a.stratum,
        "status": status,
        "problems": problems,
        "trades_raw": trades.num_rows,
        "trades_final": final.num_rows,
        "removed": {k: u.count(k) for k in sorted(REMOVED)},
        "corrected": u.count("corrected"),
        "auction_prints": int(pc.sum(auction).as_py() or 0),
        "quotes": quotes.num_rows,
        "quotes_rth": int(
            pc.sum(
                pc.and_(pc.greater_equal(q_ns, rth_open), pc.less(q_ns, rth_close))
            ).as_py()
            or 0
        ),
        "bar": None
        if bar is None
        else {"v": int(bar["v"]), "n": int(bar.get("n", -1))},
        "tape": {"v": tape_v, "n": tape_n},
        "residual": t["residual"],
        "tie_rule": t["rule"],
        "txse": t["txse"],
        "excluded_from_daily_volume": {
            k: v
            for k, v in by_cond.items()
            if DAILY_VOLUME_EXCLUDED.intersection(k.split("|"))
        },
        "by_condition": None if status == "ok" else dict(by_cond),
        "bytes": {**sizes_on_disk, "total": sum(sizes_on_disk.values())},
        "fetch": json.loads(a.fetch),
        "pyarrow": pa.__version__,
        "made_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
    with open(f"{base}.manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)
    print(
        json.dumps(
            {
                k: manifest[k]
                for k in ("day", "status", "trades_final", "quotes", "tape", "bar")
            }
        )
    )
    return 0 if status == "ok" else 3


if __name__ == "__main__":
    sys.exit(main())
