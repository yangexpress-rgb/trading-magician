"""Track B S3 (brief v0.2 §5–§7, N699, ADR 0191): freeze θ, then evaluate.

    python -m trackb.s3 freeze   --home <trackb> --symbols SPY QQQ
    python -m trackb.s3 evaluate --home <trackb> --symbols SPY QQQ

`freeze` reads ONLY the in-sample days (§3.1 roles over S1's selected days),
scores Arm B's grid θ ∈ {1.5, 2.0, 2.5} by mean net 15-minute return (ties →
the larger θ), and writes theta.json with the grid values and the freeze time.
`evaluate` refuses to run without theta.json and never changes it; it reads the
out-of-sample days for the first time and writes s3-report.md.

Pre-declared sensitivity (Yong 2026-12-06): every result that uses the primary
imbalance ratio (z_imb) is also given with the signable-volume ratio
(z_imb_signable) in its place; the primary is never replaced.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys

import numpy as np

from trackb import features as F
from trackb.s1_report import load, roles

GRID = (1.5, 2.0, 2.5)
PRIMARY_H = 15
COOLDOWN = 30  # minutes, same direction, per symbol (§5)
WINDOW = 15  # Arm A breakout: highest of the trailing 15 minute-end mids
ARM_E_Z = 2.0
TOD = (("09:30–11:00", 0, 90), ("11:00–14:00", 90, 270), ("14:00–16:00", 270, 390))
IMB = {"primary": "z_imb", "signable": "z_imb_signable"}
VERDICT_PASS = (
    "PASS: flow confirmation adds a usable predictive edge at the 15-minute "
    "horizon with this feed (out of sample, net of costs)"
)
VERDICT_NO_EDGE = "no usable predictive edge at these horizons with this feed"
VERDICT_GROSS_ONLY = (
    "flow predicts gross but not net of costs: the information is real and "
    "untradeable at these horizons with this feed"
)


# ------------------------------------------------------------------ data


def load_days(home: str, symbol: str) -> tuple[dict, dict]:
    """Every selected day's minute columns and S2 diagnostics for a symbol."""
    import pyarrow.parquet as pq

    sel = load(os.path.join(home, f"selected-{symbol}.json"))
    if sel is None:
        raise SystemExit(f"No selected-{symbol}.json")
    days = sorted(d for v in sel.values() for d in v)
    out = os.path.join(home, "features", symbol)
    minutes = {}
    for d in days:
        t = pq.read_table(os.path.join(out, f"{d}.parquet")).to_pydict()
        minutes[d] = {k: np.asarray(v, float) for k, v in t.items()}
    if "z_imb_signable" not in minutes[days[0]]:
        raise SystemExit(f"{symbol} features predate the sensitivity: re-run s2")
    return minutes, load(os.path.join(out, "diag.json")) or {}


def split(days: list[str]) -> dict[str, str]:
    return roles(days)


# ------------------------------------------------------------------ events


def cooldown(cands: np.ndarray) -> np.ndarray:
    """Keep candidate minutes (ascending) at least COOLDOWN after the last kept."""
    kept, last = [], -(10**9)
    for m in cands:
        if m - last >= COOLDOWN:
            kept.append(m)
            last = m
    return np.asarray(kept, int)


def arm_a(mins: dict) -> list[tuple[int, int]]:
    """§5.1: (minute, direction). Long: minute_return > 0 and the minute-end mid
    is the highest of the trailing 15 (m included, ties count), with at least 15
    prior minute-end mids. Short: the mirror."""
    mid, ret = mins["mid_end"], mins["minute_return"]
    out = []
    for sign in (1, -1):
        cands = []
        for m in range(WINDOW, F.MINUTES):
            w = mid[m - WINDOW + 1 : m + 1]
            if np.isnan(w).any() or np.isnan(mid[:m]).sum() > m - WINDOW:
                continue
            if sign * ret[m] > 0 and sign * mid[m] >= max(sign * w):
                cands.append(m)
        out += [(int(m), sign) for m in cooldown(np.asarray(cands, int))]
    return sorted(out)


def flow_hit(mins: dict, m: int, sign: int, theta: float, legs) -> bool:
    return any(sign * mins[k][m] >= theta for k in legs if not np.isnan(mins[k][m]))


def arm_b(mins: dict, theta: float, legs) -> list[tuple[int, int]]:
    """§5.2: long when any leg's z ≥ θ, short when any ≤ −θ (cooldown each side)."""
    out = []
    for sign in (1, -1):
        cands = [m for m in range(F.MINUTES) if flow_hit(mins, m, sign, theta, legs)]
        out += [(int(m), sign) for m in cooldown(np.asarray(cands, int))]
    return sorted(out)


def arm_e(mins: dict, legs) -> list[tuple[int, int]]:
    """§5.4 EXPLORATORY: fade heavy one-sided flow that barely moved price."""
    ret, base = np.abs(mins["minute_return"]), mins["absret_median"]
    out = []
    for flow_sign in (-1, 1):
        cands = [
            m
            for m in range(F.MINUTES)
            if flow_hit(mins, m, flow_sign, ARM_E_Z, legs)
            and not np.isnan(base[m])
            and not np.isnan(ret[m])
            and ret[m] <= base[m]
        ]
        out += [(int(m), -flow_sign) for m in cooldown(np.asarray(cands, int))]
    return sorted(out)


def outcome(mins: dict, m: int, sign: int, h: int):
    """(gross, net) direction-adjusted, or None when the label is null (§4.8, §6)."""
    fwd = mins[f"fwd_{h}"][m]
    if np.isnan(fwd) or m + h >= F.MINUTES:
        return None
    s0, s1 = mins["spread_end_bps"][m], mins["spread_end_bps"][m + h]
    if np.isnan(s0) or np.isnan(s1):
        return None
    return sign * fwd, F.net_return(sign, fwd, s0, s1)


# ------------------------------------------------------------------ statistics


def clustered_mean(x: np.ndarray, g: np.ndarray) -> tuple[float, float]:
    """Mean and its day-clustered standard error (CR1)."""
    n = len(x)
    if n == 0:
        return np.nan, np.nan
    mu = x.mean()
    groups = np.unique(g)
    G = len(groups)
    if G < 2:
        return mu, np.nan
    s = np.array([(x[g == k] - mu).sum() for k in groups])
    return mu, float(np.sqrt(G / (G - 1) * (s**2).sum()) / n)


def clustered_diff(x: np.ndarray, d: np.ndarray, g: np.ndarray):
    """OLS of x on [1, d] with day-clustered (CR1) errors: (diff, se, t)."""
    if d.sum() == 0 or (1 - d).sum() == 0:
        return np.nan, np.nan, np.nan
    X = np.column_stack([np.ones_like(x), d])
    XtX_inv = np.linalg.inv(X.T @ X)
    beta = XtX_inv @ X.T @ x
    e = x - X @ beta
    groups = np.unique(g)
    G, n, k = len(groups), len(x), 2
    if G < 2:
        return beta[1], np.nan, np.nan
    meat = np.zeros((2, 2))
    for c in groups:
        sc = X[g == c].T @ e[g == c]
        meat += np.outer(sc, sc)
    V = XtX_inv @ meat @ XtX_inv * (G / (G - 1)) * ((n - 1) / (n - k))
    se = float(np.sqrt(V[1, 1]))
    return float(beta[1]), se, float(beta[1] / se) if se > 0 else np.nan


# ------------------------------------------------------------------ freeze


def freeze(data: dict[str, dict], role: dict[str, dict]) -> dict:
    """θ from the in-sample days only. `data[sym]` must already be restricted to
    in-sample days by the caller; this asserts it."""
    rows = []
    for theta in GRID:
        nets = []
        for sym, days in data.items():
            for d, mins in days.items():
                assert role[sym][d] == "in-sample", "freeze saw a non-in-sample day"
                for m, s in arm_b(mins, theta, ("z_imb", "z_ofi")):
                    o = outcome(mins, m, s, PRIMARY_H)
                    if o is not None:
                        nets.append(o[1])
        rows.append(
            {
                "theta": theta,
                "events": len(nets),
                "mean_net_bps": float(np.mean(nets) * 1e4) if nets else None,
            }
        )
    valid = [r for r in rows if r["mean_net_bps"] is not None]
    best = max(valid, key=lambda r: (r["mean_net_bps"], r["theta"]))
    return {
        "theta": best["theta"],
        "grid": rows,
        "criterion": "mean net 15-minute direction-adjusted return, Arm B, "
        "in-sample days; ties to the larger θ",
        "in_sample_days": {s: sorted(v) for s, v in data.items()},
        "frozen_at": dt.datetime.now(dt.UTC).isoformat(timespec="seconds"),
    }


# ------------------------------------------------------------------ evaluate


def collect(data, strata, theta, imb_key):
    """Every event of every arm on evaluation days, one dict per event × horizon."""
    legs = (imb_key, "z_ofi")
    rows = []
    for sym, days in data.items():
        for d, mins in days.items():
            arms = {
                "A": arm_a(mins),
                "B": arm_b(mins, theta, legs),
                "B-imb": arm_b(mins, theta, (imb_key,)),
                "B-ofi": arm_b(mins, theta, ("z_ofi",)),
                "E": arm_e(mins, legs),
            }
            for arm, evs in arms.items():
                for m, s in evs:
                    conf = flow_hit(mins, m, s, theta, legs) if arm == "A" else None
                    for h in F.HORIZONS:
                        o = outcome(mins, m, s, h)
                        rows.append(
                            {
                                "sym": sym,
                                "day": d,
                                "stratum": strata[d],
                                "arm": arm,
                                "m": m,
                                "dir": s,
                                "h": h,
                                "conf": conf,
                                "gross": None if o is None else o[0],
                                "net": None if o is None else o[1],
                            }
                        )
    return rows


def sel(rows, **kw):
    out = []
    for r in rows:
        ok = True
        for k, v in kw.items():
            if callable(v):
                ok = v(r[k])
            elif r[k] != v:
                ok = False
            if not ok:
                break
        if ok:
            out.append(r)
    return out


def headline(rows):
    """Confirmed minus unconfirmed Arm-A events, net and gross, day-clustered."""
    lab = [r for r in rows if r["net"] is not None]
    if not lab:
        return None
    g = np.array([r["day"] for r in lab])
    d = np.array([1.0 if r["conf"] else 0.0 for r in lab])
    res = {"n_conf": int(d.sum()), "n_unconf": int(len(d) - d.sum())}
    for k in ("net", "gross"):
        x = np.array([r[k] for r in lab])
        res[k] = clustered_diff(x, d, g)
        res[f"{k}_conf"] = clustered_mean(x[d == 1], g[d == 1])
        res[f"{k}_unconf"] = clustered_mean(x[d == 0], g[d == 0])
        res[f"{k}_hit_conf"] = float((x[d == 1] > 0).mean()) if d.sum() else np.nan
        res[f"{k}_hit_unconf"] = (
            float((x[d == 0] > 0).mean()) if (1 - d).sum() else np.nan
        )
    res["days"] = len(np.unique(g))
    return res


def bps(x):
    return "—" if x is None or np.isnan(x) else f"{x * 1e4:+.2f}"


def verdict(hl_by_stratum, hl) -> tuple[str, list[str]]:
    """§7.3 on out-of-sample days at 15 minutes."""
    if hl is None:
        return VERDICT_NO_EDGE, ["no labelled Arm-A events"]
    diff, _se, t = hl["net"]
    conds = [
        ("1. confirmed beats unconfirmed (net)", diff > 0),
        ("2. day-clustered t ≥ 2", not np.isnan(t) and t >= 2),
        (
            "3. positive in ≥ 2 of 3 VIX strata",
            sum(1 for h in hl_by_stratum.values() if h is not None and h["net"][0] > 0)
            >= 2,
        ),
        ("4. confirmed mean net > 0", hl["net_conf"][0] > 0),
    ]
    lines = [f"- {name}: {'yes' if ok else 'NO'}" for name, ok in conds]
    if all(ok for _, ok in conds):
        return VERDICT_PASS, lines
    gdiff, _, gt = hl["gross"]
    gross_ok = gdiff > 0 and not np.isnan(gt) and gt >= 2 and hl["gross_conf"][0] > 0
    return (VERDICT_GROSS_ONLY if gross_ok else VERDICT_NO_EDGE), lines


def report(home, symbols, theta_rec, data, diags, strata, role) -> str:
    theta = theta_rec["theta"]
    L: list[str] = []
    w = L.append
    w("# Track B S3: evaluation (brief v0.2 §7)\n")
    w(
        f"Symbols: {', '.join(symbols)}. θ = **{theta}**, frozen "
        f"{theta_rec['frozen_at']} from in-sample days only, before this "
        "evaluation read any out-of-sample day.\n"
    )
    w("## θ selection (§7.1, §9 check 7)\n")
    w(f"Criterion: {theta_rec['criterion']}.\n")
    w("| θ | In-sample Arm-B events | Mean net 15-min (bps) |")
    w("|---|---|---|")
    for r in theta_rec["grid"]:
        w(f"| {r['theta']} | {r['events']:,} | {r['mean_net_bps']:+.3f} |")
    w("")
    caveat_lr = (
        "Signing caveat (§4.2): quote/tick-rule signing misclassifies roughly 15–20% "
        "of trades, which shrinks real imbalances toward zero; a null here may "
        "partly mean the signing is too noisy at this horizon."
    )
    caveat_13 = (
        "Thin base: the out-of-sample stressed stratum has only 13 days per "
        "symbol, so stressed out-of-sample results rest on few days."
    )
    out = {}
    for variant, key in IMB.items():
        ev_rows = collect(
            {
                s: {d: m for d, m in data[s].items() if role[s][d] != "baseline"}
                for s in symbols
            },
            strata,
            theta,
            key,
        )
        out[variant] = ev_rows
    groups = [(s, (s,)) for s in symbols] + (
        [("Combined", tuple(symbols))] if len(symbols) > 1 else []
    )

    def oos(rows, syms):
        return [
            r
            for r in rows
            if r["sym"] in syms and role[r["sym"]][r["day"]] == "out-of-sample"
        ]

    verdict_text = None
    for variant in ("primary", "signable"):
        rows_all = out[variant]
        name = (
            "Primary measure (imbalance ratio over total volume)"
            if variant == "primary"
            else "Sensitivity (imbalance ratio over signable volume, pre-declared)"
        )
        w(f"## {name}\n")
        for gname, syms in groups:
            rows = oos(rows_all, syms)
            w(f"### {gname}: out-of-sample\n")
            w(
                "| Horizon | Confirmed n | Unconfirmed n | Confirmed net | Unconfirmed "
                "net | Diff net (SE) | t | Diff gross | Hit conf / unconf |"
            )
            w("|---|---|---|---|---|---|---|---|---|")
            for h in F.HORIZONS:
                hl = headline(sel(rows, arm="A", h=h))
                if hl is None:
                    w(f"| {h} | 0 | 0 | | | | | | |")
                    continue
                dn, se, t = hl["net"]
                w(
                    f"| {h}{' (primary)' if h == PRIMARY_H else ''} | {hl['n_conf']:,} | "
                    f"{hl['n_unconf']:,} | {bps(hl['net_conf'][0])} | "
                    f"{bps(hl['net_unconf'][0])} | {bps(dn)} ({bps(se)}) | "
                    f"{t:+.2f} | {bps(hl['gross'][0])} | "
                    f"{hl['net_hit_conf']:.1%} / {hl['net_hit_unconf']:.1%} |"
                )
            w("")
            hA = sel(rows, arm="A", h=PRIMARY_H)
            w("Splits of the 15-minute headline difference (net, bps; t):\n")
            w("| Split | Confirmed n | Unconfirmed n | Diff net | t |")
            w("|---|---|---|---|---|")
            by_stratum = {}
            for st in ("calm", "normal", "stressed"):
                hl = headline(sel(hA, stratum=st))
                by_stratum[st] = hl
                note = " ⚑ thin base (13 days)" if st == "stressed" else ""
                if hl:
                    w(
                        f"| {st}{note} | {hl['n_conf']:,} | {hl['n_unconf']:,} | "
                        f"{bps(hl['net'][0])} | {hl['net'][2]:+.2f} |"
                    )
            for lab, lo, hi in TOD:
                hl = headline(sel(hA, m=lambda m, lo=lo, hi=hi: lo <= m < hi))
                if hl:
                    w(
                        f"| {lab} | {hl['n_conf']:,} | {hl['n_unconf']:,} | "
                        f"{bps(hl['net'][0])} | {hl['net'][2]:+.2f} |"
                    )
            for lab, s in (("long", 1), ("short", -1)):
                hl = headline(sel(hA, dir=s))
                if hl:
                    w(
                        f"| {lab} | {hl['n_conf']:,} | {hl['n_unconf']:,} | "
                        f"{bps(hl['net'][0])} | {hl['net'][2]:+.2f} |"
                    )
            w("")
            w(caveat_13 + "\n")
            # Secondary: trade only confirmed vs all Arm-A events.
            lab = [r for r in hA if r["net"] is not None]
            ndays = (
                sum(
                    1 for sy in syms for d in data[sy] if role[sy][d] == "out-of-sample"
                )
                or 1
            )
            alln = np.array([r["net"] for r in lab])
            conf = np.array([r["net"] for r in lab if r["conf"]])
            w(
                "Secondary view (15 min, net): trade only confirmed vs all Arm-A events\n"
            )
            w("| Set | Events | Mean per event | Mean per symbol-day |")
            w("|---|---|---|---|")
            for nm, x in (("All Arm-A", alln), ("Confirmed only", conf)):
                w(
                    f"| {nm} | {len(x):,} | {bps(x.mean() if len(x) else np.nan)} | "
                    f"{bps(x.sum() / ndays if len(x) else np.nan)} |"
                )
            w("")
            w("Arm B (flow only) and its legs, out-of-sample:\n")
            w("| Arm | Horizon | Events | Mean net (SE) | Mean gross | Hit |")
            w("|---|---|---|---|---|---|")
            for arm in ("B", "B-imb", "B-ofi"):
                for h in F.HORIZONS:
                    lab = [r for r in sel(rows, arm=arm, h=h) if r["net"] is not None]
                    if not lab:
                        continue
                    x = np.array([r["net"] for r in lab])
                    gr = np.array([r["gross"] for r in lab])
                    mu, se = clustered_mean(x, np.array([r["day"] for r in lab]))
                    w(
                        f"| {arm} | {h} | {len(x):,} | {bps(mu)} ({bps(se)}) | "
                        f"{bps(gr.mean())} | {(x > 0).mean():.1%} |"
                    )
            w("")
            w("**EXPLORATORY** Arm E (absorption fade; not part of the pass bar):\n")
            w("| Horizon | Events | Mean net (SE) | Mean gross | Hit |")
            w("|---|---|---|---|---|")
            for h in F.HORIZONS:
                lab = [r for r in sel(rows, arm="E", h=h) if r["net"] is not None]
                if not lab:
                    continue
                x = np.array([r["net"] for r in lab])
                gr = np.array([r["gross"] for r in lab])
                mu, se = clustered_mean(x, np.array([r["day"] for r in lab]))
                w(
                    f"| {h} | {len(x):,} | {bps(mu)} ({bps(se)}) | {bps(gr.mean())} | "
                    f"{(x > 0).mean():.1%} |"
                )
            w("")
            if variant == "primary" and gname == groups[-1][0]:
                hl = headline(hA)
                verdict_text, verdict_lines = verdict(by_stratum, hl)
    w("## Verdict (§7.3, primary measure, out-of-sample, 15 minutes)\n")
    w(f"Evaluated on: {groups[-1][0]}.\n")
    L.extend(verdict_lines)
    w("")
    w(f"**{verdict_text}**\n")
    if verdict_text != VERDICT_PASS:
        w(caveat_lr + "\n")
    w(caveat_13 + "\n")

    w("## Signing-excluded share per day (era check, Yong 2026-12-06)\n")
    w("| Symbol | Role | Days | Mean excluded share | Min | Max |")
    w("|---|---|---|---|---|---|")
    for s in symbols:
        for rl in ("baseline", "in-sample", "out-of-sample"):
            xs = [
                diags[s][d]["excluded_share"]
                for d in data[s]
                if role[s][d] == rl and d in diags[s]
            ]
            if xs:
                w(
                    f"| {s} | {rl} | {len(xs)} | {np.mean(xs):.2%} | {min(xs):.2%} | "
                    f"{max(xs):.2%} |"
                )
    w("")
    w("Per day: see the S2 reports' per-day tables (unsigned and excluded shares).\n")
    w("## Null labels and excluded minutes (§7.2)\n")
    w("| Symbol | Arm-A events | Null fwd_5 | Null fwd_15 | Null fwd_30 |")
    w("|---|---|---|---|---|")
    for s in symbols:
        a = [r for r in out["primary"] if r["sym"] == s and r["arm"] == "A"]
        n_ev = len(a) // len(F.HORIZONS)
        nulls = [
            sum(1 for r in a if r["h"] == h and r["net"] is None) for h in F.HORIZONS
        ]
        w(f"| {s} | {n_ev:,} | {nulls[0]} | {nulls[1]} | {nulls[2]} |")
    w("")
    w(
        "Null minutes per feature are in the S2 reports; the evaluation counts "
        "every event and never drops one silently (a null label is counted here).\n"
    )
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=("freeze", "evaluate"))
    ap.add_argument("--home", required=True)
    ap.add_argument("--symbols", nargs="+", default=["SPY", "QQQ"])
    a = ap.parse_args(argv)
    plan = load(os.path.join(a.home, "plan.json"))
    strata = {d: v["stratum"] for d, v in plan["byDate"].items()}
    data, diags, role = {}, {}, {}
    for s in a.symbols:
        data[s], diags[s] = load_days(a.home, s)
        role[s] = split(list(data[s]))
    theta_path = os.path.join(a.home, "theta.json")
    if a.cmd == "freeze":
        if os.path.exists(theta_path):
            raise SystemExit("theta.json exists: θ is frozen once (§7.1).")
        ins = {
            s: {d: m for d, m in data[s].items() if role[s][d] == "in-sample"}
            for s in a.symbols
        }
        rec = freeze(ins, role)
        with open(theta_path, "w") as f:
            json.dump(rec, f, indent=2)
        print(json.dumps({k: rec[k] for k in ("theta", "grid", "frozen_at")}))
        return 0
    rec = load(theta_path)
    if rec is None:
        raise SystemExit("No theta.json: run `freeze` first (§7.1).")
    text = report(a.home, a.symbols, rec, data, diags, strata, role)
    path = os.path.join(a.home, "s3-report.md")
    with open(path, "w") as f:
        f.write(text)
    print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
