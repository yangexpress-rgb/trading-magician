"""Track B S2 run + report (brief v0.2 §4, §9 checks 5–6, §10; N631, ADR 0168).

    python -m trackb.s2 --home <companion home>/trackb --symbol SPY

Computes the minute features for every study day in selected-<SYM>.json (S1's
final 144), adds the §4.7 z-scores across days in date order, writes
features/<SYM>/<day>.parquet, and prints the S2 report: signing shares per
day, the quote-age distribution, null counts, and the hand-check material
for the signing audit (20+ consecutive real trades) and three labels. The
audit tables are built by plain scans (bisect), not by the feature code, so
they are an independent read of the stored quotes.
"""

from __future__ import annotations

import argparse
import bisect
import datetime as dt
import json
import os
import sys
import time

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from trackb import features as F
from trackb.s1_report import load, roles

AGE_EDGES_NS = [0, 1_000, 1_000_000, 10_000_000, 100_000_000, F.NS, 10 * F.NS]
AGE_LABELS = ["< 1 µs", "1 µs–1 ms", "1–10 ms", "10–100 ms", "0.1–1 s", "1–10 s"]
LOG_BINS = np.arange(0, 13.01, 0.05)  # log10(ns) bins for pooled percentiles
UNSIGNED_FLAG = 0.10


def load_day(home: str, symbol: str, day: str):
    base = os.path.join(home, "data", symbol, day)
    tt = pq.read_table(
        f"{base}.trades.parquet",
        columns=["t", "p", "s", "c", "z", "session", "auction"],
    )
    qt = pq.read_table(f"{base}.quotes.parquet", columns=["t", "bp", "bs", "ap", "as"])
    tns = tt.column("t").cast(pa.int64()).to_numpy()
    qns = qt.column("t").cast(pa.int64()).to_numpy()
    tr = F.make_trades(
        tns,
        tt.column("p").to_numpy(),
        tt.column("s").to_numpy(),
        tt.column("c").to_pylist(),
        tt.column("z").to_pylist(),
        tt.column("session").to_numpy(zero_copy_only=False),
        tt.column("auction").to_numpy(zero_copy_only=False),
    )
    q = F.make_quotes(
        qns,
        qt.column("bp").to_numpy(),
        qt.column("bs").to_numpy(),
        qt.column("ap").to_numpy(),
        qt.column("as").to_numpy(),
    )
    return tr, q, tt, qt


def compute(home: str, symbol: str, days: list[str]) -> tuple[dict, dict]:
    minutes, diags = {}, {}
    for i, d in enumerate(days):
        t0 = time.time()
        tr, q, _, _ = load_day(home, symbol, d)
        r = F.day_features(d, tr, q)
        ages = r.quote_age_ns
        logs = np.log10(np.maximum(ages, 1))
        r.diag["age_hist"] = np.histogram(logs, LOG_BINS)[0].tolist()
        r.diag["age_buckets"] = np.histogram(ages, AGE_EDGES_NS + [2**62])[0].tolist()
        r.diag["age_max_ns"] = int(ages.max()) if len(ages) else None
        r.diag["seconds"] = round(time.time() - t0, 1)
        minutes[d], diags[d] = r.minutes, r.diag
        print(f"[{i + 1}/{len(days)}] {d} {r.diag['seconds']} s", file=sys.stderr)
    F.add_zscores(minutes)
    out = os.path.join(home, "features", symbol)
    os.makedirs(out, exist_ok=True)
    for d in days:
        cols = {"minute": np.arange(F.MINUTES)} | minutes[d]
        pq.write_table(pa.table(cols), os.path.join(out, f"{d}.parquet"))
    with open(os.path.join(out, "diag.json"), "w") as f:
        json.dump(diags, f, indent=1)
    return minutes, diags


def ny(ns: int) -> str:
    t = dt.datetime.fromtimestamp(ns / F.NS, dt.timezone.utc).astimezone(F.NY)
    return t.strftime("%H:%M:%S.") + f"{ns % F.NS:09d}"


def pct_from_hist(hist: np.ndarray, p: float) -> float:
    c = np.cumsum(hist)
    k = int(np.searchsorted(c, p / 100 * c[-1]))
    return 10 ** LOG_BINS[min(k + 1, len(LOG_BINS) - 1)]


def fmt_ns(ns: float) -> str:
    for unit, div in (("s", F.NS), ("ms", 1e6), ("µs", 1e3)):
        if ns >= div:
            return f"{ns / div:.3g} {unit}"
    return f"{ns:.0f} ns"


# ------------------------------------------------------------ hand-check tables


def audit_window(r_how: np.ndarray, tr, q, n: int = 24) -> int:
    """The start of the first stretch of n consecutive RTH trades holding a
    tick-rule (at-mid) case, a simultaneous-quote case and an excluded trade;
    failing that, the stretch holding the most of those kinds."""
    rth = np.flatnonzero(tr.rth)
    simul = np.zeros(len(tr.t), bool)
    k_lo = np.searchsorted(q.t, tr.t, "left")
    k_hi = np.searchsorted(q.t, tr.t, "right")
    simul[(k_hi > k_lo)] = True
    kinds = np.vstack(
        [r_how == "tick", simul & tr.rth & (r_how != "excluded"), r_how == "excluded"]
    )[:, rth]
    best, best_i = -1, 0
    for i in range(len(rth) - n):
        score = int(kinds[:, i : i + n].any(axis=1).sum())
        if score > best:
            best, best_i = score, i
            if score == 3:
                break
    return int(rth[best_i])


def audit_table(tr, tt, qt, how, signs, start: int, n: int = 24) -> list[str]:
    q_t = qt.column("t").cast(pa.int64()).to_pylist()
    bp, ap = qt.column("bp").to_pylist(), qt.column("ap").to_pylist()
    conds = tt.column("c").to_pylist()
    rows = [
        (
            "| # | Time (ET) | Price | Size | Conditions | Prevailing quote (strictly "
            "before): time, bid / ask | Quote at the same instant | Previous "
            "different price | Code says |"
        ),
        "|---|---|---|---|---|---|---|---|---|",
    ]
    idx = [i for i in range(start, len(tr.t)) if tr.rth[i]][:n]
    for j, i in enumerate(idx, 1):
        t = int(tr.t[i])
        k = bisect.bisect_left(q_t, t) - 1
        while k >= 0 and (bp[k] <= 0 or ap[k] <= 0):
            k -= 1
        same = [
            m for m in range(bisect.bisect_left(q_t, t), bisect.bisect_right(q_t, t))
        ]
        prev = None
        for m in range(i - 1, -1, -1):  # earlier eligible RTH trade at another price
            if tr.rth[m] and not tr.excluded[m] and tr.p[m] != tr.p[i]:
                prev = tr.p[m] / F.TICK
                break
        sq = f"{bp[same[-1]]:.4f} / {ap[same[-1]]:.4f} ({len(same)})" if same else "—"
        pq_ = f"{ny(q_t[k])}, {bp[k]:.4f} / {ap[k]:.4f}" if k >= 0 else "none"
        sign = {1: "+1", -1: "−1", 0: "0"}[int(signs[i])]
        rows.append(
            f"| {j} | {ny(t)} | {tr.p[i] / F.TICK:.4f} | {tr.s[i]} | "
            f"{' '.join(conds[i] or [])} | {pq_} | {sq} | "
            f"{'—' if prev is None else f'{prev:.4f}'} | {sign} ({how[i]}) |"
        )
    return rows


def label_rows(day: str, qt, minutes: dict, picks=(30, 200, 374, 380)) -> list[str]:
    q_t = qt.column("t").cast(pa.int64()).to_pylist()
    bp, ap = qt.column("bp").to_pylist(), qt.column("ap").to_pylist()
    open_ns = F.session_open_ns(day)

    def before(T):
        k = bisect.bisect_left(q_t, T) - 1
        while k >= 0 and (bp[k] <= 0 or ap[k] <= 0):
            k -= 1
        return k

    rows = [
        (
            "| Minute (ET) | Entry: last quote before minute end | Exit: last quote "
            "before end + 15 min | Hand label | Code's fwd_15 |"
        ),
        "|---|---|---|---|---|",
    ]
    for m in picks:
        end = open_ns + (m + 1) * 60 * F.NS
        k0 = before(end)
        e0 = (bp[k0] + ap[k0]) / 2
        exit_end = end + 15 * 60 * F.NS
        code = minutes["fwd_15"][m]
        if m + 15 >= F.MINUTES:
            rows.append(
                f"| {ny(end - 60 * F.NS)[:5]} | {ny(q_t[k0])}, {bp[k0]:.4f} / "
                f"{ap[k0]:.4f} (mid {e0:.4f}) | horizon ends {ny(exit_end)[:5]}, "
                f"after 16:00 | null | {'null' if np.isnan(code) else code} |"
            )
            continue
        k1 = before(exit_end)
        e1 = (bp[k1] + ap[k1]) / 2
        rows.append(
            f"| {ny(end - 60 * F.NS)[:5]} | {ny(q_t[k0])}, {bp[k0]:.4f} / {ap[k0]:.4f} "
            f"(mid {e0:.4f}) | {ny(q_t[k1])}, {bp[k1]:.4f} / {ap[k1]:.4f} "
            f"(mid {e1:.4f}) | {e1:.4f} ÷ {e0:.4f} − 1 = {(e1 / e0 - 1) * 1e4:+.3f} bps "
            f"| {code * 1e4:+.3f} bps |"
        )
    return rows


# --------------------------------------------------------------------- report


def report(home, symbol, days, minutes, diags, audit_day) -> str:
    plan = load(os.path.join(home, "plan.json"))
    role = roles(days)
    strat = {d: plan["byDate"][d]["stratum"] for d in days}
    L: list[str] = []
    w = L.append
    w(f"# Track B S2 — {symbol} minute features (brief v0.2 §4)\n")
    w(
        f"{len(days)} study days (S1's final set), 390 minutes each = "
        f"{len(days) * F.MINUTES:,} minute rows. Made {dt.datetime.now(dt.timezone.utc).date()}.\n"
    )
    w("## Signing (§4.2)\n")
    w(
        "Signing-excluded conditions (not current-price trades; Alpaca Market Data "
        "FAQ, conditions that may not set a minute bar's last price): any tape "
        + ", ".join(sorted(F.NOT_CURRENT_ANY_TAPE))
        + "; tapes A/B also B (average price); tape C also G (bunched sold) and W "
        "(average price). Odd lots (I) are signed: their price is current.\n"
    )
    tot = {
        k: sum(diags[d][k] for d in days)
        for k in (
            "volume_rth",
            "volume_unsigned",
            "volume_excluded",
            "trades_rth",
            "trades_signed_quote",
            "trades_signed_tick",
            "trades_unsigned",
            "trades_excluded",
            "at_mid",
            "simultaneous_quote",
            "no_quote",
            "crossed_quote",
            "quotes_dropped_nonpositive",
        )
    }
    flagged = [d for d in days if (diags[d]["unsigned_share"] or 0) > UNSIGNED_FLAG]
    w(
        f"- Regular-session non-auction volume: {tot['volume_rth']:,} shares in "
        f"{tot['trades_rth']:,} trades."
    )
    w(
        f"- **Unsigned share: {tot['volume_unsigned'] / tot['volume_rth']:.3%}** of "
        f"volume ({tot['trades_unsigned']:,} trades). Days over 10%: "
        f"{', '.join(flagged) if flagged else 'none'}."
    )
    w(
        f"- **Signing-excluded share: {tot['volume_excluded'] / tot['volume_rth']:.3%}** "
        f"of volume ({tot['trades_excluded']:,} trades)."
    )
    w(
        f"- Signed by the quote rule: {tot['trades_signed_quote']:,} trades; by the "
        f"tick rule: {tot['trades_signed_tick']:,} (at the mid {tot['at_mid']:,}, "
        f"crossed quote {tot['crossed_quote']:,}, no quote yet {tot['no_quote']:,})."
    )
    w(
        f"- Trades with a quote stamped at the same instant (that quote not used): "
        f"{tot['simultaneous_quote']:,}."
    )
    w(
        f"- Quote updates left out for a zero bid or ask price: "
        f"{tot['quotes_dropped_nonpositive']:,}.\n"
    )
    w("Known caveat (§4.2): quote/tick-rule signing misclassifies roughly 15–20% of")
    w("trades, which shrinks measured imbalances toward zero.\n")

    w("## Quote age at signing (diagnostic)\n")
    hist = np.sum([diags[d]["age_hist"] for d in days], axis=0)
    buckets = np.sum([diags[d]["age_buckets"] for d in days], axis=0)
    n_age = int(buckets.sum())
    w(
        "Age of the prevailing quote (strictly before the trade) for every RTH "
        f"current-price trade with a quote: {n_age:,} trades.\n"
    )
    w("| Age | Trades | Share |")
    w("|---|---|---|")
    for lab, c in zip(AGE_LABELS + ["≥ 10 s"], buckets):
        w(f"| {lab} | {int(c):,} | {c / n_age:.2%} |")
    w("")
    w(
        "Pooled percentiles (from 0.05-decade bins): "
        + ", ".join(
            f"p{p} ≈ {fmt_ns(pct_from_hist(hist, p))}" for p in (50, 90, 99, 99.9)
        )
        + f"; longest {fmt_ns(max(diags[d]['age_max_ns'] or 0 for d in days))}.\n"
    )

    w("## Null counts (§4, §9 check 6)\n")
    ev = [d for d in days if role[d] != "baseline"]
    w(
        f"Over all {len(days)} days ({len(days) * F.MINUTES:,} minutes); the z columns "
        f"also over the {len(ev)} evaluation days, where a baseline exists.\n"
    )
    w("| Feature | Null minutes (all days) | Null minutes (evaluation days) |")
    w("|---|---|---|")
    for k in list(F.FEATURES) + ["z_imb", "z_ofi", "absret_median"]:
        a = sum(int(np.isnan(minutes[d][k]).sum()) for d in days)
        e = sum(int(np.isnan(minutes[d][k]).sum()) for d in ev)
        w(f"| {k} | {a:,} | {e:,} |")
    w("")
    w(
        "fwd_h is null for the last h minutes of every day by construction "
        "(horizon past 16:00): 5, 15 and 30 a day.\n"
    )

    w("## Per day\n")
    w(
        "| Day | Stratum | Role | RTH volume | Unsigned | Excluded | Quote-rule / "
        "tick-rule trades | Seconds |"
    )
    w("|---|---|---|---|---|---|---|---|")
    for d in days:
        g = diags[d]
        flag = " ⚑" if (g["unsigned_share"] or 0) > UNSIGNED_FLAG else ""
        w(
            f"| {d} | {strat[d]} | {role[d]} | {g['volume_rth']:,} | "
            f"{g['unsigned_share']:.3%}{flag} | {g['excluded_share']:.3%} | "
            f"{g['trades_signed_quote']:,} / {g['trades_signed_tick']:,} | "
            f"{g['seconds']} |"
        )
    w("")

    tr, q, tt, qt = load_day(home, symbol, audit_day)
    r = F.day_features(audit_day, tr, q)
    start = audit_window(r.how, tr, q)
    w(f"## Signing audit material (§9 check 5) — {audit_day}\n")
    g = diags[audit_day]
    w(
        f"Day's unsigned share {g['unsigned_share']:.3%}, signing-excluded share "
        f"{g['excluded_share']:.3%}. 24 consecutive regular-session trades; the "
        "quote and previous-price columns come from a plain scan of the stored "
        "files, not from the feature code.\n"
    )
    L.extend(audit_table(tr, tt, qt, r.how, r.signs, start))
    w("")
    w(f"## Label check material (§9 check 6) — {audit_day}\n")
    L.extend(label_rows(audit_day, qt, minutes[audit_day]))
    w("")
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--symbol", default="SPY")
    ap.add_argument("--audit-day")
    ap.add_argument("--reuse", action="store_true", help="read stored features")
    a = ap.parse_args(argv)
    sel = load(os.path.join(a.home, f"selected-{a.symbol}.json"))
    if sel is None:
        raise SystemExit(f"No selected-{a.symbol}.json: run trackb-report first.")
    days = sorted(d for v in sel.values() for d in v)
    if a.reuse:
        out = os.path.join(a.home, "features", a.symbol)
        minutes = {
            d: {
                k: np.asarray(v, float)
                for k, v in pq.read_table(os.path.join(out, f"{d}.parquet"))
                .to_pydict()
                .items()
            }
            for d in days
        }
        diags = load(os.path.join(out, "diag.json"))
    else:
        minutes, diags = compute(a.home, a.symbol, days)
    audit_day = a.audit_day or days[len(days) // 2]
    text = report(a.home, a.symbol, days, minutes, diags, audit_day)
    path = os.path.join(a.home, f"s2-report-{a.symbol}.md")
    with open(path, "w") as f:
        f.write(text)
    print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
