"""Extended-hours vs regular-session entry study (brief v0.1, N655, ADR 0177).

    python -m trackb.exthours run --home <companion home>/trackb --symbol SPY
    python -m trackb.exthours verify --home <companion home>/trackb --symbol SPY
    python -m trackb.exthours register --home <companion home>/trackb --out <file.json>
    python -m trackb.exthours results --home <companion home>/trackb --out <file.json>

For each Track B study day T (decision at T's close) and each symbol, four
hypothetical executions of a buy and of a sell (§3):

    A  T+1 09:30  first trade print at/after 09:30:00, and the first NBBO at/after it
    B  T   16:30  first NBBO at/after 16:30:00
    C  T+1 09:00  first NBBO at/after 09:00:00
    D  T+1 10:00  first NBBO at/after 10:00:00

A buy takes the ask, a sell the bid. No NBBO within 10 minutes = "no quote",
counted. The pairs file (written by `tm-companion exthours-run`) gives T-1 and
T+1 by the NYSE calendar, each day's stratum and VIX close, and whether T's
afternoon window (16:00-17:16 ET) and T+1's morning window (04:00-10:46 ET) are
stored; a missing window makes its variants "no data", counted. The per-day, per-variant
table is the run's only source: every summary figure, the §6 judgement and
the STUDY results recompute from it (`verify`, acceptance check 4).

Reading choices (stated in the report, not tuned):
- "NBBO" = a quote row with bid > 0, ask > 0 and ask >= bid; one-sided or
  crossed rows are skipped and counted.
- Trades = S1's final tape (canceled/incorrect removed), every condition kept.
- Metric 4's touch rule is exactly the brief's: a trade at or through the mid
  (buy: price <= mid; sell: price >= mid) within 15 minutes of the moment.
- Metric 5: mid = last valid quote at or before the fill, and at or before
  the fill + 30 minutes.
- Signal-like day: |close(T)/close(T-1) - 1| >= 1% (day T's own return, the
  day before entry) OR VIX close(T) >= 25.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sys
from zoneinfo import ZoneInfo

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

NY = ZoneInfo("America/New_York")
NS = 1_000_000_000
MIN = 60 * NS
VARIANTS = ("A", "B", "C", "D")
SIDES = ("buy", "sell")
NOTIONAL = 5_000.0
QUOTE_WAIT = 10 * MIN
FILL_WAIT = 15 * MIN
MARKOUT = 30 * MIN
BEAT_BPS = 10.0
PRICE_EPS = 1e-6
OOS_FROM = "2026-06-30"
SIGNAL_RETURN = 0.01
SIGNAL_VIX = 25.0
# §6, as registered: a variant earns further work only if, on signal-like days,
# median advantage over A - median extra spread vs A >= 10 bps AND fill rate >= 90%.
RULE_NET_BPS = 10.0
RULE_FILL = 0.90
RULE_FLAT_BPS = 5.0
# Acceptance check 3: quoted spreads at D on calm days must be a few bps.
SANITY_SPREAD_BPS = 50.0
MOMENTS = {
    "A": ("next", 9, 30),
    "B": ("T", 16, 30),
    "C": ("next", 9, 0),
    "D": ("next", 10, 0),
}


def at(day: str, h: int, m: int) -> int:
    d = dt.date.fromisoformat(day)
    return int(dt.datetime(d.year, d.month, d.day, h, m, tzinfo=NY).timestamp()) * NS


def load(path: str, default=None):
    if not os.path.exists(path):
        return default
    with open(path) as f:
        return json.load(f)


# ---------- the stored data ----------


class Quotes:
    """Valid NBBO rows only (bid > 0, ask > 0, ask >= bid), in time order."""

    def __init__(self, t, bp, bs, ap, as_):
        t, bp, ap = (
            np.asarray(t, np.int64),
            np.asarray(bp, float),
            np.asarray(ap, float),
        )
        ok = (bp > 0) & (ap > 0) & (ap >= bp)
        self.skipped = int((~ok).sum())
        self.t, self.bp, self.ap = t[ok], bp[ok], ap[ok]
        self.bs, self.as_ = np.asarray(bs)[ok], np.asarray(as_)[ok]

    def first_at(self, moment: int, wait: int = QUOTE_WAIT) -> int | None:
        i = int(np.searchsorted(self.t, moment, "left"))
        if i < len(self.t) and self.t[i] - moment <= wait:
            return i
        return None

    def last_before(self, t: int) -> int | None:
        i = int(np.searchsorted(self.t, t, "right")) - 1
        return i if i >= 0 else None

    def mid(self, i: int) -> float:
        return (self.bp[i] + self.ap[i]) / 2


class Trades:
    def __init__(self, t, p, s, c):
        self.t = np.asarray(t, np.int64)
        self.p = np.asarray(p, float)
        self.s = np.asarray(s, np.int64)
        self.c = list(c)

    def window(self, a: int, b: int) -> slice:
        return slice(
            int(np.searchsorted(self.t, a, "left")),
            int(np.searchsorted(self.t, b, "right")),
        )


def read_quotes(path: str) -> Quotes:
    q = pq.read_table(path, columns=["t", "bp", "bs", "ap", "as"])
    return Quotes(
        q.column("t").cast(pa.int64()).to_numpy(),
        q.column("bp").to_numpy(),
        q.column("bs").to_numpy(),
        q.column("ap").to_numpy(),
        q.column("as").to_numpy(),
    )


def read_trades(path: str) -> Trades:
    t = pq.read_table(path, columns=["t", "p", "s", "c"])
    return Trades(
        t.column("t").cast(pa.int64()).to_numpy(),
        t.column("p").to_numpy(),
        t.column("s").to_numpy(),
        t.column("c").to_pylist(),
    )


def day_files(home: str, symbol: str, day: str, part: str) -> tuple[str, str]:
    """A fetched window: T's "afternoon" or T+1's "morning" (exthours_window)."""
    base = os.path.join(home, "exthours", "data", symbol, f"{day}.{part}")
    return f"{base}.quotes.parquet", f"{base}.trades.parquet"


# ---------- one day ----------


def official_open(tr: Trades, open_ns: int) -> tuple[float | None, int | None]:
    """The opening cross: the largest Q-condition print in the first minute."""
    w = tr.window(open_ns, open_ns + MIN)
    best = None
    for i in range(w.start, w.stop):
        if "Q" in (tr.c[i] or ()) and (best is None or tr.s[i] > tr.s[best]):
            best = i
    return (None, None) if best is None else (float(tr.p[best]), int(tr.t[best]))


def vwap(tr: Trades, a: int, b: int) -> float | None:
    w = tr.window(a, b - 1)
    s = tr.s[w].astype(float)
    return None if s.sum() <= 0 else float((tr.p[w] * s).sum() / s.sum())


def mid_fill(q: Quotes, tr: Trades, moment: int, mid: float, side: str):
    """Metric 4 and 5: the first print at or through the mid within 15 minutes."""
    w = tr.window(moment, moment + FILL_WAIT)
    p = tr.p[w]
    # "at" the mid: prices are in cents and the mid in half-cents, so compare within a micro-dollar.
    hit = np.nonzero(p <= mid + PRICE_EPS if side == "buy" else p >= mid - PRICE_EPS)[0]
    if len(hit) == 0:
        return False, None, None
    ft = int(tr.t[w.start + int(hit[0])])
    i0, i1 = q.last_before(ft), q.last_before(ft + MARKOUT)
    if i0 is None or i1 is None:
        return True, ft, None
    m0, m1 = q.mid(i0), q.mid(i1)
    move = (m1 - m0) / m0 * 1e4
    return True, ft, move if side == "buy" else -move


def day_rows(
    pair: dict,
    symbol: str,
    day_t: dict | None,
    day_n: dict | None,
    bars: dict,
    vix: float | None,
):
    """The per-variant rows for one study day T (8 rows: 4 variants x 2 sides)."""
    T, nxt = pair["T"], pair["next"]
    close_t, close_prev = bars.get(T, {}).get("c"), bars.get(pair["prev"], {}).get("c")
    ret = None if not close_t or not close_prev else close_t / close_prev - 1
    signal = (ret is not None and abs(ret) >= SIGNAL_RETURN) or (
        vix is not None and vix >= SIGNAL_VIX
    )
    base = {
        "symbol": symbol,
        "T": T,
        "next": nxt,
        "stratum": pair["stratum"],
        "split": "out" if T >= OOS_FROM else "in",
        "signal_like": bool(signal),
        "ret_T": ret,
        "vix_T": vix,
        "next_source": "morning" if pair.get("morning") else None,
        "bar_open_next": bars.get(nxt, {}).get("o"),
    }
    a_price = a_t = a_cond = off_open = off_t = vw = None
    if day_n is not None:
        tr_n = day_n["tr"]
        open_ns = at(nxt, 9, 30)
        w = tr_n.window(open_ns, open_ns + QUOTE_WAIT)
        if w.stop > w.start:
            a_price, a_t = float(tr_n.p[w.start]), int(tr_n.t[w.start])
            a_cond = "|".join(tr_n.c[w.start] or [])
        off_open, off_t = official_open(tr_n, open_ns)
        vw = vwap(tr_n, open_ns, at(nxt, 10, 30))
    base.update(
        {
            "a_trade": a_price,
            "a_trade_t": a_t,
            "a_trade_cond": a_cond,
            "official_open": off_open,
            "official_open_t": off_t,
            "vwap_next": vw,
        }
    )
    rows = []
    for v in VARIANTS:
        which, h, m = MOMENTS[v]
        src = day_t if which == "T" else day_n
        for side in SIDES:
            row = {**base, "variant": v, "side": side}
            if src is None:
                rows.append({**row, "status": "no_data"})
                continue
            q, tr = src["q"], src["tr"]
            moment = at(T if which == "T" else nxt, h, m)
            i = q.first_at(moment)
            if i is None:
                rows.append({**row, "status": "no_quote", "moment_ns": moment})
                continue
            bid, ask = float(q.bp[i]), float(q.ap[i])
            mid = (bid + ask) / 2
            price = ask if side == "buy" else bid
            size = int(q.as_[i] if side == "buy" else q.bs[i])
            shares = math.floor(NOTIONAL / price)
            sign = 1 if side == "buy" else -1
            adv = None if a_price is None else sign * (a_price - price) / a_price * 1e4
            adv_vw = None if vw is None else sign * (vw - price) / vw * 1e4
            filled, fill_t, mark = mid_fill(q, tr, moment, mid, side)
            rows.append(
                {
                    **row,
                    "status": "ok",
                    "moment_ns": moment,
                    "quote_t": int(q.t[i]),
                    "bid": bid,
                    "ask": ask,
                    "mid": mid,
                    "spread_bps": (ask - bid) / mid * 1e4,
                    "price": price,
                    "shares": shares,
                    "displayed_size": size,
                    "size_covers": size >= shares,
                    "adv_open_bps": adv,
                    "adv_vwap_bps": adv_vw,
                    "mid_filled": filled,
                    "fill_t": fill_t,
                    "markout_bps": mark,
                }
            )
    return rows


COLUMNS = [
    ("symbol", pa.string()),
    ("T", pa.string()),
    ("next", pa.string()),
    ("stratum", pa.string()),
    ("split", pa.string()),
    ("signal_like", pa.bool_()),
    ("ret_T", pa.float64()),
    ("vix_T", pa.float64()),
    ("next_source", pa.string()),
    ("bar_open_next", pa.float64()),
    ("a_trade", pa.float64()),
    ("a_trade_t", pa.int64()),
    ("a_trade_cond", pa.string()),
    ("official_open", pa.float64()),
    ("official_open_t", pa.int64()),
    ("vwap_next", pa.float64()),
    ("variant", pa.string()),
    ("side", pa.string()),
    ("status", pa.string()),
    ("moment_ns", pa.int64()),
    ("quote_t", pa.int64()),
    ("bid", pa.float64()),
    ("ask", pa.float64()),
    ("mid", pa.float64()),
    ("spread_bps", pa.float64()),
    ("price", pa.float64()),
    ("shares", pa.int64()),
    ("displayed_size", pa.int64()),
    ("size_covers", pa.bool_()),
    ("adv_open_bps", pa.float64()),
    ("adv_vwap_bps", pa.float64()),
    ("mid_filled", pa.bool_()),
    ("fill_t", pa.int64()),
    ("markout_bps", pa.float64()),
]
SCHEMA = pa.schema(COLUMNS)


def to_table(rows: list[dict]) -> pa.Table:
    return pa.Table.from_pylist(
        [{k: r.get(k) for k, _ in COLUMNS} for r in rows], schema=SCHEMA
    )


# ---------- summaries (only from the per-day table) ----------


def _pct(x, q):
    return None if len(x) == 0 else float(np.percentile(x, q))


def stats(rows: list[dict]) -> dict:
    ok = [r for r in rows if r["status"] == "ok"]
    spread = np.array([r["spread_bps"] for r in ok], float)
    adv = np.array(
        [r["adv_open_bps"] for r in ok if r["adv_open_bps"] is not None], float
    )
    advv = np.array(
        [r["adv_vwap_bps"] for r in ok if r["adv_vwap_bps"] is not None], float
    )
    fills = [r for r in ok if r["mid_filled"]]
    mark = np.array(
        [r["markout_bps"] for r in fills if r["markout_bps"] is not None], float
    )
    return {
        "days": len(rows),
        "ok": len(ok),
        "no_quote": sum(r["status"] == "no_quote" for r in rows),
        "no_data": sum(r["status"] == "no_data" for r in rows),
        "spread_median": _pct(spread, 50),
        "spread_p90": _pct(spread, 90),
        "adv_median": _pct(adv, 50),
        "adv_p25": _pct(adv, 25),
        "adv_p75": _pct(adv, 75),
        "adv_iqr": None if len(adv) == 0 else _pct(adv, 75) - _pct(adv, 25),
        "adv_worst_decile": _pct(adv, 10),
        "vwap_median": _pct(advv, 50),
        "vwap_p25": _pct(advv, 25),
        "vwap_p75": _pct(advv, 75),
        "vwap_worst_decile": _pct(advv, 10),
        "fill_rate": None if not ok else len(fills) / len(ok),
        "fills": len(fills),
        "markout_median": _pct(mark, 50),
        "beat_share": None if len(adv) == 0 else float((adv > BEAT_BPS).mean()),
        "lose_share": None if len(adv) == 0 else float((adv < -BEAT_BPS).mean()),
        "size_covers_share": None
        if not ok
        else sum(bool(r["size_covers"]) for r in ok) / len(ok),
    }


def summarise(rows: list[dict]) -> dict:
    """symbol -> daytype -> split -> variant -> side -> stats."""
    out: dict = {}
    for sym in sorted({r["symbol"] for r in rows}):
        for daytype in ("all", "signal"):
            for split in ("pooled", "in", "out"):
                for v in VARIANTS:
                    for side in SIDES:
                        sel = [
                            r
                            for r in rows
                            if r["symbol"] == sym
                            and r["variant"] == v
                            and r["side"] == side
                            and (daytype == "all" or r["signal_like"])
                            and (split == "pooled" or r["split"] == split)
                        ]
                        out.setdefault(sym, {}).setdefault(daytype, {}).setdefault(
                            split, {}
                        ).setdefault(v, {})[side] = stats(sel)
    return out


def judge(summary: dict) -> dict:
    """§6 verbatim, per symbol and side, on signal-like days, pooled."""
    out: dict = {}
    for sym, by in summary.items():
        for side in SIDES:
            sig = by["signal"]["pooled"]
            a = sig["A"][side]
            variants = {}
            for v in ("B", "C", "D"):
                s = sig[v][side]
                extra = (
                    None
                    if s["spread_median"] is None or a["spread_median"] is None
                    else s["spread_median"] - a["spread_median"]
                )
                net = (
                    None
                    if s["adv_median"] is None or extra is None
                    else s["adv_median"] - extra
                )
                fill = s["fill_rate"]
                variants[v] = {
                    "median_advantage_bps": s["adv_median"],
                    "extra_spread_bps": extra,
                    "net_edge_bps": net,
                    "mid_fill_rate": fill,
                    "earns_further_work": net is not None
                    and fill is not None
                    and net >= RULE_NET_BPS
                    and fill >= RULE_FILL,
                    "iqr_bps": s["adv_iqr"],
                    "iqr_vs_A": None
                    if not a["adv_iqr"] or s["adv_iqr"] is None
                    else s["adv_iqr"] / a["adv_iqr"],
                }
            flat = all(
                variants[v]["median_advantage_bps"] is not None
                and abs(variants[v]["median_advantage_bps"]) <= RULE_FLAT_BPS
                for v in variants
            )
            out.setdefault(sym, {})[side] = {
                "A_iqr_bps": a["adv_iqr"],
                "variants": variants,
                "any_earns_further_work": any(
                    x["earns_further_work"] for x in variants.values()
                ),
                "all_within_5bps": flat,
            }
    return out


# ---------- study record ----------

STUDY_KEY = "extended-hours-entry"


def scope_id(sym: str, v: str, side: str) -> str:
    return f"{sym.lower()}_{v.lower()}_{side}"


def bar(symbols=("SPY", "QQQ")) -> dict:
    return {
        "scopes": [
            {"id": scope_id(s, v, side), "label": f"{s} {v} {side}"}
            for s in symbols
            for v in ("B", "C", "D")
            for side in SIDES
        ],
        "conditions": [
            {
                "id": "net_edge",
                "label": "Signal-like days: median advantage over A minus median extra spread vs A >= 10 bps",
                "type": "threshold",
                "actual": "net_edge_bps",
                "op": ">=",
                "bound": RULE_NET_BPS,
                "unit": "number",
            },
            {
                "id": "fill_rate",
                "label": "Signal-like days: mid-limit fill rate >= 90%",
                "type": "threshold",
                "actual": "mid_fill_rate",
                "op": ">=",
                "bound": RULE_FILL,
                "unit": "ratio",
            },
        ],
        "within": "all",
        "across": "any",
        "units": {"net_edge_bps": "number", "mid_fill_rate": "ratio"},
        "statement": (
            "Brief v0.1 §6, verbatim: extended entry earns further work only if, on signal-like days, a variant's "
            "median advantage over A (metric 2) exceeds its median extra spread cost versus A (metric 1 difference) "
            "by >= 10 bps, and its mid-limit fill rate (metric 4) is >= 90%. If every variant's median advantage sits "
            "within ±5 bps while its dispersion (metric 2 IQR) is materially wider than A's, the verdict is: same "
            "average, more variance — regular-session execution confirmed, question closed. Any other shape is "
            "reported as measured, with no recommendation."
        ),
    }


def register_payload() -> dict:
    return {
        "key": STUDY_KEY,
        "title": "Extended-hours vs regular-session entry (SPY, QQQ)",
        "universe": "SPY and QQQ (Track B study days); options out of scope",
        "window": "Track B sample, 2025-11-03 to 2026-11-30 (144 VIX-stratified days); out-of-sample from 2026-06-30",
        "hypothesis": {
            "claim": "For a close-decided entry, executing after-hours on T (B), pre-market on T+1 (C) or at 10:00 on T+1 (D) may beat the current next-open execution (A).",
            "mechanism": "Overnight information is partly priced before the open; the open's price and spread may be worse or better than earlier or later moments.",
            "source": "Yong's brief v0.1 (2026-12-07), via Muse.",
        },
        "test": {
            "event": "Each study day T, a $5,000 buy and a $5,000 sell decided at T's close.",
            "rule": "A: first trade at/after 09:30 on T+1 (and first NBBO); B: first NBBO at/after 16:30 on T; C: 09:00 on T+1; D: 10:00 on T+1. Buy at ask, sell at bid. No NBBO within 10 min = no quote (counted).",
            "horizons": "Mid-limit fill within 15 minutes; markout 30 minutes after fill.",
            "controls": "Variant A is the control. Day-types: all days and signal-like (|return of T| >= 1% or VIX close >= 25).",
            "costs": "Quoted spread at the moment, in bps of mid.",
            "significance": "None declared; medians, IQR and worst decile reported with day counts.",
        },
        "bar": bar(),
        "keyDataExpectations": "SPY/QQQ quoted spreads at D on calm days a few bps (a whole-percent result stops the run). Variant A's first trade compared with the daily bar's open on every day.",
        "requiredWording": "The study measures market prices from SIP history; Alpaca paper fills, especially in extended hours, are simulated and may be kinder than a real book, so a positive result would still require a small live paper probe before any execution change.",
    }


CONCLUSION_KEYS = ("finding", "interpretation", "consequences", "reaskIf")

# Documents and PRs behind this study (STUDY record provenance).
PROVENANCE_DOCUMENTS = [
    {
        "title": "Extended-hours entry study brief v0.1",
        "url": "https://drive.google.com/file/d/1nGaPqugklJCkmKTQBEuQQYjnndoEGWWp/view",
    },
    {
        "title": "Extended-hours study P0 report (2026-12-08)",
        "url": "https://docs.google.com/document/d/17hpyHZ-v16Q4wwSEKsBrzDj-HbyU9-YjcqPlLH-YcfI/edit",
    },
]
PROVENANCE_PRS = [513, 571]


def read_conclusion(path: str | None) -> dict:
    """The conclusion is written prose, approved by a person; the run never invents it."""
    if not path:
        raise SystemExit(
            "results needs --conclusion <file.json> with finding, interpretation, "
            "consequences and reaskIf (approved wording)."
        )
    with open(path) as f:
        c = json.load(f)
    missing = [k for k in CONCLUSION_KEYS if not str(c.get(k) or "").strip()]
    if missing:
        raise SystemExit(f"Conclusion file is missing: {', '.join(missing)}")
    return {k: str(c[k]) for k in CONCLUSION_KEYS}


def results_payload(
    home: str,
    symbols: list[str],
    ran_at: str,
    conclusion: dict | None = None,
    documents: list[dict] | None = None,
) -> dict:
    rows = []
    for s in symbols:
        rows += read_rows(home, s)
    summary = summarise(rows)
    j = judge(summary)
    actuals, conditions = {}, {}
    for s in symbols:
        for side in SIDES:
            for v, x in j[s][side]["variants"].items():
                sid = scope_id(s, v, side)
                actuals[sid] = {
                    "net_edge_bps": x["net_edge_bps"],
                    "mid_fill_rate": x["mid_fill_rate"],
                    "median_advantage_bps": x["median_advantage_bps"],
                    "extra_spread_bps": x["extra_spread_bps"],
                }
                conditions[sid] = {
                    "net_edge": x["net_edge_bps"] is not None
                    and x["net_edge_bps"] >= RULE_NET_BPS,
                    "fill_rate": x["mid_fill_rate"] is not None
                    and x["mid_fill_rate"] >= RULE_FILL,
                }
    met = any(all(c.values()) for c in conditions.values())
    tables = []
    for s in symbols:
        for daytype in ("signal", "all"):
            rows_t = []
            for v in VARIANTS:
                for side in SIDES:
                    st = summary[s][daytype]["pooled"][v][side]
                    rows_t.append(
                        [
                            f"{v} {side}",
                            st["ok"],
                            st["no_quote"] + st["no_data"],
                            st["spread_median"],
                            st["spread_p90"],
                            st["adv_median"],
                            st["adv_p25"],
                            st["adv_p75"],
                            st["adv_worst_decile"],
                            st["fill_rate"],
                            st["markout_median"],
                            st["beat_share"],
                        ]
                    )
            tables.append(
                {
                    "title": f"{s}, {'signal-like' if daytype == 'signal' else 'all'} days (pooled)",
                    "role": "primary" if daytype == "signal" else "secondary",
                    "columns": [
                        {"label": "Variant", "unit": "text"},
                        {"label": "Days", "unit": "count"},
                        {"label": "No quote/data", "unit": "count"},
                        {"label": "Spread med bps", "unit": "number", "places": 2},
                        {"label": "Spread p90 bps", "unit": "number", "places": 2},
                        {"label": "Adv med bps", "unit": "number", "places": 2},
                        {"label": "Adv p25", "unit": "number", "places": 2},
                        {"label": "Adv p75", "unit": "number", "places": 2},
                        {"label": "Worst decile", "unit": "number", "places": 2},
                        {"label": "Fill rate", "unit": "ratio", "places": 3},
                        {"label": "Markout med bps", "unit": "number", "places": 2},
                        {"label": "Beat >10 bps", "unit": "ratio", "places": 3},
                    ],
                    "rows": rows_t,
                }
            )
    return {
        "key": STUDY_KEY,
        "outcome": "completed",
        "bar": bar(),
        "verdict": "met" if met else "not_met",
        "conditions": conditions,
        "actuals": actuals,
        "ranAt": ran_at,
        "completedAt": dt.datetime.now(NY).date().isoformat(),
        "keyData": {"facts": [], "notes": ""},
        "execution": {
            "where": "companion",
            "summary": "Run on the Mac from the Track B store.",
            "phases": [],
            "deviations": [],
        },
        "tables": tables,
        "additions": [],
        "conclusion": conclusion
        or {k: "" for k in CONCLUSION_KEYS},  # main() refuses to write without one
        "provenance": {
            "factors": [],
            "scans": [],
            "strategies": [],
            "theories": [],
            "documents": PROVENANCE_DOCUMENTS + (documents or []),
            "prs": [{"number": n} for n in PROVENANCE_PRS],
            "designRefs": ["N655", "ADR 0177"],
            "ranBy": "Claude, on the Local Companion (Yong's Mac)",
            "reviewedBy": "Yong",
        },
    }


# ---------- run ----------


def out_dir(home: str, symbol: str) -> str:
    return os.path.join(home, "exthours", "results", symbol)


def read_rows(home: str, symbol: str) -> list[dict]:
    return pq.read_table(
        os.path.join(out_dir(home, symbol), "days.parquet")
    ).to_pylist()


def run(home: str, symbol: str, log=print) -> int:
    pairs = load(os.path.join(home, "exthours", f"pairs-{symbol}.json"))
    if pairs is None:
        log("No pairs file: run `tm-companion exthours-run` (it writes it).")
        return 2
    bars = {
        b["t"][:10]: b
        for b in load(os.path.join(home, "exthours", f"bars-{symbol}.json"), [])
    }
    rows, skipped = [], 0
    for pair in pairs["pairs"]:
        day_t = day_n = None
        if pair.get("afternoon"):
            qf, tf = day_files(home, symbol, pair["T"], "afternoon")
            day_t = {"q": read_quotes(qf), "tr": read_trades(tf)}
            skipped += day_t["q"].skipped
        if pair.get("morning"):
            qn, tn = day_files(home, symbol, pair["next"], "morning")
            day_n = {"q": read_quotes(qn), "tr": read_trades(tn)}
            skipped += day_n["q"].skipped
        rows += day_rows(pair, symbol, day_t, day_n, bars, pair.get("vix"))
        log(f"{symbol} {pair['T']}: done")
    # Acceptance check 3, before anything is written: spreads at D on calm days.
    calm_d = [
        r["spread_bps"]
        for r in rows
        if r["variant"] == "D" and r["stratum"] == "calm" and r["status"] == "ok"
    ]
    if calm_d and float(np.median(calm_d)) > SANITY_SPREAD_BPS:
        log(
            f"STOP: median calm-day spread at D is {np.median(calm_d):.1f} bps (expected a few); units?"
        )
        return 4
    os.makedirs(out_dir(home, symbol), exist_ok=True)
    table = to_table(rows)
    pq.write_table(table, os.path.join(out_dir(home, symbol), "days.parquet"))
    with open(os.path.join(out_dir(home, symbol), "days.csv"), "w") as f:
        import csv

        w = csv.writer(f)
        w.writerow(table.column_names)
        for r in table.to_pylist():
            w.writerow([r[k] for k in table.column_names])
    summary = summarise(table.to_pylist())
    report = {
        "symbol": symbol,
        "made_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "skipped_quote_rows": skipped,
        "tie_out": tie_out(table.to_pylist()),
        "summary": summary,
        "judgement": judge(summary),
    }
    with open(os.path.join(out_dir(home, symbol), "summary.json"), "w") as f:
        json.dump(report, f, indent=2)
    log(f"{symbol}: {len(pairs['pairs'])} days, {len(rows)} rows written")
    return 0


def tie_out(rows: list[dict]) -> dict:
    """Acceptance check 2: A's first trade and the opening cross against the bar's open."""
    seen, diff_first, diff_cross, no_bar = set(), [], [], 0
    for r in rows:
        if r["T"] in seen or r["a_trade"] is None:
            continue
        seen.add(r["T"])
        if r["bar_open_next"] is None:
            no_bar += 1
            continue
        o = r["bar_open_next"]
        diff_first.append((r["a_trade"] - o) / o * 1e4)
        if r["official_open"] is not None:
            diff_cross.append((r["official_open"] - o) / o * 1e4)
    f, c = np.array(diff_first), np.array(diff_cross)
    return {
        "days": len(seen),
        "no_bar": no_bar,
        "first_trade_equals_bar_open": int((np.abs(f) < 1e-9).sum()) if len(f) else 0,
        "first_trade_minus_open_bps": {
            "median": _pct(f, 50),
            "p10": _pct(f, 10),
            "p90": _pct(f, 90),
            "max_abs": None if not len(f) else float(np.abs(f).max()),
        },
        "cross_equals_bar_open": int((np.abs(c) < 1e-9).sum()) if len(c) else 0,
        "cross_days": len(c),
    }


def verify(home: str, symbol: str, log=print) -> int:
    """Acceptance check 4: every headline figure recomputes from the retained per-day table."""
    stored = load(os.path.join(out_dir(home, symbol), "summary.json"))
    rows = read_rows(home, symbol)
    again = json.loads(
        json.dumps({"summary": summarise(rows), "judgement": judge(summarise(rows))})
    )
    ok = (
        again["summary"] == stored["summary"]
        and again["judgement"] == stored["judgement"]
    )
    log(f"{symbol}: summary recomputes from days.parquet: {'yes' if ok else 'NO'}")
    return 0 if ok else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["run", "verify", "register", "results"])
    ap.add_argument("--home")
    ap.add_argument("--symbol", default="SPY")
    ap.add_argument("--symbols", default="SPY,QQQ")
    ap.add_argument("--out")
    ap.add_argument("--ran-at", default=dt.datetime.now(NY).date().isoformat())
    ap.add_argument("--conclusion")
    ap.add_argument("--report-url")
    a = ap.parse_args(argv)
    if a.command == "run":
        return run(a.home, a.symbol.upper())
    if a.command == "verify":
        return verify(a.home, a.symbol.upper())
    payload = (
        register_payload()
        if a.command == "register"
        else results_payload(
            a.home,
            a.symbols.upper().split(","),
            a.ran_at,
            read_conclusion(a.conclusion),
            [{"title": "Extended-hours study results report", "url": a.report_url}]
            if a.report_url
            else [],
        )
    )
    with open(a.out, "w") as f:
        json.dump(payload, f, indent=2)
    print(f"Wrote {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
