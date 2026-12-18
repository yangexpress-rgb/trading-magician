"""Meta-labeling §1-§2: rule signals, first true days, S00402's top-20% filter and trade labels."""

from __future__ import annotations

import numpy as np
import pytest

from lab import meta
from lab import model as m
from lab import model_v2 as v2


def calendar(start: str, n: int) -> np.ndarray:
    days = np.arange(np.datetime64(start), np.datetime64(start, "D") + np.timedelta64(3 * n, "D"), dtype="datetime64[D]")
    days = days[np.is_busday(days)]
    return days[:n]


def cap_panel(cal: np.ndarray, true_days: dict[str, list[int]], symbols: list[str]) -> meta.Panel:
    """A panel where each symbol meets cap_strict's conditions on the listed calendar indexes."""
    dates, inst, sym = [], [], []
    cols: dict[str, list[float]] = {c: [] for c in meta.panel_columns()}
    for k, d in enumerate(cal):
        for s in symbols:
            hit = k in true_days.get(s, [])
            dates.append(d)
            inst.append(f"id-{s}")
            sym.append(s)
            for c in cols:
                cols[c].append(0.0)
            cols["rev_ret_1"][-1] = -0.06 if hit else 0.01
            cols["rev_ret_5_1"][-1] = -0.05
            cols["mkt_spy_ret_20_1"][-1] = -0.05
            cols["rev_ret_60_1"][-1] = -0.20
            cols["mkt_spy_ret_1"][-1] = -0.01
            cols["rev_rsi_2"][-1] = 50.0
    return meta.panel_from(
        "sp500", np.array(dates, dtype="datetime64[D]"), np.array(inst, dtype=object), np.array(sym, dtype=object),
        {c: np.array(v, dtype=float) for c, v in cols.items()},
    )


def flat_bars(cal: np.ndarray, ids: list[str], opens: dict[str, dict[int, float]] | None = None) -> v2.Bars:
    series = {}
    for iid in ids:
        rows = []
        for k, d in enumerate(cal):
            o = (opens or {}).get(iid, {}).get(k, 100.0 + k)
            if o is None:
                continue
            rows.append((str(d), o, o + 0.5))
        series[iid] = rows
    return v2.make_bars(cal, series)


def test_true_days_and_first_flag() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3, 4, 5, 9], "BBB": [4]}, ["AAA", "BBB"])
    g = meta.generate(panel, meta.RULES["cap_strict"], None)
    got = sorted((s, int(np.searchsorted(cal, d)), bool(f)) for s, d, f in zip(g["symbol"], g["day"], g["first"]))
    assert got == [("AAA", 3, True), ("AAA", 4, False), ("AAA", 5, False), ("AAA", 9, True), ("BBB", 4, True)]


def test_top_pct_keeps_top_fifth_with_symbol_ties() -> None:
    cal = calendar("2022-03-01", 1)
    syms = [f"S{k:02d}" for k in range(11)]
    vals = [0.5, 0.9, 0.9, 0.1, np.nan, 0.2, 0.3, 0.4, 0.6, 0.7, 0.8]
    cols = {c: np.zeros(11) for c in meta.panel_columns()}
    cols["mom_ret_252_21"] = np.array(vals)
    panel = meta.panel_from("sp500", np.array([cal[0]] * 11), np.array([f"id-{s}" for s in syms], dtype=object), np.array(syms, dtype=object), cols)
    keep = meta.top_mask(panel, "mom_ret_252_21", 20.0)
    # floor(11 × 20%) = 2 (the row without a value still counts); S01 and S02 tie at 0.9 and both fit
    assert sorted(panel.symbol[keep]) == ["S01", "S02"]
    keep10 = meta.top_mask(panel, "mom_ret_252_21", 10.0)
    assert list(panel.symbol[keep10]) == ["S01"]  # tie broken by symbol


def test_cap_trade_buys_next_open_sells_five_sessions_later() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3]}, ["AAA"])
    bars = flat_bars(cal, ["id-AAA"])
    g = meta.generate(panel, meta.RULES["cap_strict"], bars)
    assert g["entry_day"][0] == cal[4] and g["exit_day"][0] == cal[9]
    c = m.COST_PER_SIDE
    assert g["y_ret"][0] == pytest.approx(109.0 * (1 - c) / (104.0 * (1 + c)) - 1)
    assert g["y_win"][0] == 1.0 and g["label_end"][0] == cal[9]


def test_no_bar_at_entry_means_no_trade_and_halt_sells_at_last_close() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3], "BBB": [3]}, ["AAA", "BBB"])
    bars = flat_bars(cal, ["id-AAA", "id-BBB"], {"id-AAA": {4: None}, "id-BBB": {k: None for k in range(7, 30)}})
    g = meta.generate(panel, meta.RULES["cap_strict"], bars)
    by = {s: k for k, s in enumerate(g["symbol"])}
    assert np.isnat(g["entry_day"][by["AAA"]]) and np.isnan(g["y_ret"][by["AAA"]])
    k = by["BBB"]
    assert g["exit_day"][k] == cal[9]
    assert g["exit_px"][k] == pytest.approx(106.5)  # last close (day 6), not a later open


def test_exit_after_the_limit_has_no_label() -> None:
    cal = calendar("2024-12-19", 20)
    panel = cap_panel(cal, {"AAA": [3]}, ["AAA"])
    bars = flat_bars(cal, ["id-AAA"])
    g = meta.generate(panel, meta.RULES["cap_strict"], bars)
    assert g["entry_day"][0] == cal[4]
    assert np.isnat(g["exit_day"][0]) and np.isnan(g["y_ret"][0]) and np.isnan(g["y_win"][0])


def pullback_panel(cal: np.ndarray, signal: int, exit_close: int | None) -> meta.Panel:
    n = len(cal)
    cols = {c: np.zeros(n) for c in meta.panel_columns()}
    cols["mkt_spy_ma_dist_200"][:] = 0.08
    cols["mom_ma_dist_200"][:] = 0.30
    cols["mom_ret_252_21"][:] = 0.5
    cols["rev_rsi_2"][:] = 30.0
    cols["rev_ma_dist_5"][:] = -0.01
    cols["rev_rsi_2"][signal] = 5.0
    cols["rev_ma_dist_5"][signal] = -0.04
    if exit_close is not None:
        cols["rev_ma_dist_5"][exit_close] = 0.01  # close > SMA5
    return meta.panel_from("sp500", cal.copy(), np.array(["id-AAA"] * n, dtype=object), np.array(["AAA"] * n, dtype=object), cols)


def test_pullback_exits_on_condition_or_after_ten_sessions() -> None:
    cal = calendar("2022-03-01", 40)
    bars = flat_bars(cal, ["id-AAA"])
    rule = meta.RULES["pullback_v3b"]
    g = meta.generate(pullback_panel(cal, 5, exit_close=8), rule, bars)
    assert list(g["day"]) == [cal[5]] and g["first"][0]
    assert g["entry_day"][0] == cal[6] and g["exit_day"][0] == cal[9]  # close of day 8 > SMA5 -> open of day 9
    g = meta.generate(pullback_panel(cal, 5, exit_close=None), rule, bars)
    assert g["exit_day"][0] == cal[16]  # time stop: the open ten sessions after entry
    g = meta.generate(pullback_panel(cal, 5, exit_close=6), rule, bars)
    assert g["exit_day"][0] == cal[7]  # the entry day's own close counts


def test_match_finds_app_trades_and_compares_exits() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3], "BBB": [5]}, ["AAA", "BBB"])
    g = meta.generate(panel, meta.RULES["cap_strict"], flat_bars(cal, ["id-AAA", "id-BBB"]))
    trades = [
        {"rule": "cap_strict", "symbol": "AAA", "entry_day": str(cal[4]), "exit_day": str(cal[9])},
        {"rule": "cap_strict", "symbol": "BBB", "entry_day": str(cal[6]), "exit_day": str(cal[12])},
        {"rule": "cap_strict", "symbol": "CCC", "entry_day": str(cal[6]), "exit_day": ""},
    ]
    r = meta.match(g, trades, cal)["cap_strict"]["2022"]
    assert (r["app"], r["found"], r["exit_checked"], r["exit_same"]) == (3, 2, 2, 1)
    assert r["missing"] == [f"CCC {cal[6]}"]
    assert r["exit_differs"] == [f"BBB {cal[6]}: app {cal[12]}, ours {cal[11]}"]


def test_counts_use_first_true_days() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"AAA": [3, 4], "BBB": [3]}, ["AAA", "BBB"])
    g = meta.generate(panel, meta.RULES["cap_strict"], flat_bars(cal, ["id-AAA", "id-BBB"]))
    c = meta.counts(g)["cap_strict"]
    assert c["2022"]["signals"] == 2 and c["2022"]["signal_days"] == 1
    assert c["2022"]["win_rate"] == 1.0
    assert c["2023"]["signals"] == 0 and c["2023"]["win_rate"] is None
    assert "cap_strict" in meta.counts_markdown(meta.counts(g))


def test_app_account_sizes_fills_caps_exposure_and_marks_exits() -> None:
    cal = calendar("2022-03-01", 30)
    syms = ["A", "B", "C", "D", "E", "F"]
    panel = cap_panel(cal, {s: [3] for s in syms} | {"A": [3, 4]}, syms)
    # rank: 1-month return ascending -> F first
    panel.cols["mom_ret_21"] = np.array([-0.01 * (k + 1) for _ in cal for k in range(len(syms))])
    bars = flat_bars(cal, [f"id-{s}" for s in syms])
    g = meta.generate(panel, meta.RULES["cap_strict"], bars)
    r = meta.app_account(meta.RULES["cap_strict"], g, bars, None, 0, 20)
    t = r["trades"]
    # $10,000 cap at $2,000 a pick: shares = floor(2000 / 103.5) = 19 accepted for 5 names; the 6th (A,
    # ranked last) doesn't fit, nor on day 4 while the five are held
    assert sorted(x["symbol"] for x in t) == ["B", "C", "D", "E", "F"]
    assert all(x["entry_day"] == str(cal[4]) and x["exit_day"] == str(cal[9]) for x in t)
    assert all(x["shares"] == 19 for x in t)
    assert r["halts"] == []
    assert r["total_return"] == pytest.approx(
        (10000 + 5 * 19 * (109.0 * (1 - m.COST_PER_SIDE) - 104.0 * (1 + m.COST_PER_SIDE))) / 10000 - 1
    )


def test_app_account_halts_entries_after_a_daily_loss() -> None:
    cal = calendar("2022-03-01", 30)
    panel = cap_panel(cal, {"A": [3], "B": [6]}, ["A", "B"])
    opens = {"id-A": {k: (100.0 if k <= 4 else 40.0) for k in range(30)}}
    bars = flat_bars(cal, ["id-A", "id-B"], opens)
    g = meta.generate(panel, meta.RULES["cap_strict"], bars)
    r = meta.app_account(meta.RULES["cap_strict"], g, bars, None, 0, 20, loss_limit=500)
    assert r["halts"] == [str(cal[5])]
    # B's signal on day 6 is after the halt day, so it is bought
    assert [x["symbol"] for x in r["trades"]] == ["A", "B"]


def test_app_account_pullback_exit_flag() -> None:
    cal = calendar("2022-03-01", 40)
    panel = pullback_panel(cal, 5, exit_close=8)
    bars = flat_bars(cal, ["id-AAA"])
    rule = meta.RULES["pullback_v3b"]
    g = meta.generate(panel, rule, bars)
    r = meta.app_account(rule, g, bars, meta.exit_flags(panel), 0, 30)
    assert [(x["entry_day"], x["exit_day"]) for x in r["trades"]] == [(str(cal[6]), str(cal[9]))]


def test_load_panel_reads_a_date32_store_up_to_through(tmp_path) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    cal = calendar("2022-03-01", 6)
    n = len(cal) * 2
    cols = {c: pa.array(np.zeros(n)) for c in meta.panel_columns()}
    table = pa.table({
        "date": pa.array([d.astype(object) for d in cal for _ in range(2)], type=pa.date32()),
        "instrument_id": ["id-A", "id-B"] * len(cal),
        "symbol": ["A", "B"] * len(cal),
        "universe": ["sp500", "ndx"] * len(cal),
        **cols,
    })
    root = m.store_dir(tmp_path) / "year=2022"
    root.mkdir(parents=True)
    pq.write_table(table, root / "data.parquet")
    p = meta.load_panel(tmp_path, "sp500", str(cal[3]))
    assert list(p.calendar) == list(cal[:4]) and set(p.symbol) == {"A"}


def test_excluded_signals_are_left_out() -> None:
    cal = calendar("2020-03-30", 10)
    k = int(np.searchsorted(cal, np.datetime64("2020-04-03")))
    panel = cap_panel(cal, {"RTX": [k], "XOM": [k]}, ["RTX", "XOM"])
    g = meta.generate(panel, meta.RULES["cap_strict"], None, meta.BAD_ADJUSTMENTS)
    assert list(g["symbol"]) == ["XOM"]


def write_summary_store(home, cal, rows_by_symbol: dict[str, dict[str, float]]) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    cols = sorted(set(meta.panel_columns()) | set(meta.REGIME_COLUMNS.values()) | set(meta.ROW_COLUMNS))
    recs: dict[str, list] = {"date": [], "instrument_id": [], "symbol": [], "universe": [], "sector": [], **{c: [] for c in cols}}
    for d in cal:
        for universe in ("sp500", "ndx"):
            for sym, vals in rows_by_symbol.items():
                recs["date"].append(d.astype(object))
                recs["instrument_id"].append(f"id-{sym}")
                recs["symbol"].append(sym)
                recs["universe"].append(universe)
                recs["sector"].append("Energy")
                base = {"mkt_spy_ma_dist_200": -0.0199, "mkt_spy_ret_20_1": -0.0495, "mkt_spy_ret_1": 0.0329,
                        "mkt_vix": 23.77, "mkt_vix_vs_ma20": 0.9858, "mkt_breadth_200": 0.504, "rev_rsi_2": 50.0}
                for c in cols:
                    recs[c].append(vals.get(c, base.get(c, 0.0)))
    table = pa.table({**{k: v for k, v in recs.items() if k != "date"}, "date": pa.array(recs["date"], type=pa.date32())})
    root = m.store_dir(home) / f"year={str(cal[0])[:4]}"
    root.mkdir(parents=True, exist_ok=True)
    pq.write_table(table, root / "data.parquet")


def test_daily_summary_regime_signals_and_near_misses(tmp_path) -> None:
    cal = calendar("2026-12-15", 3)
    cap = {"rev_ret_1": -0.06, "rev_ret_5_1": -0.04, "mkt_spy_ret_20_1": -0.05, "rev_ret_60_1": -0.2, "mkt_spy_ret_1": -0.01}
    write_summary_store(
        tmp_path,
        cal,
        {
            "AAA": {**cap, "mom_ret_21": -0.10},
            "BBB": {**cap, "mom_ret_21": -0.20},
            "CCC": {**cap, "rev_ret_60_1": -0.05},  # one condition short
            "DDD": {},
        },
    )
    s = meta.today_summary(tmp_path)
    assert s["asOf"] == str(cal[-1]) and s["version"] == 1
    assert s["regime"]["days"] == [str(d) for d in cal]
    assert s["regime"]["vix"] == [23.77] * 3 and s["regime"]["breadth200"][-1] == 0.504
    cs = next(r for r in s["rules"] if r["rule"] == "cap_strict")
    assert cs["signals"] == 2 and cs["members"] == 4
    assert [r["symbol"] for r in cs["rows"]] == ["BBB", "AAA", "CCC"]  # ranked by 1-month return, then the near miss
    assert cs["rows"][2]["signal"] is False and cs["rows"][2]["missed"] == ["rev_ret_60_1"]
    assert cs["rows"][2]["missedValues"] == {"rev_ret_60_1": -0.05}
    assert cs["rows"][0]["met"] == 5 and cs["rows"][0]["of"] == 5 and cs["rows"][0]["sector"] == "Energy"
    pb = next(r for r in s["rules"] if r["rule"] == "pullback_v3b")
    assert pb["rows"][0]["of"] == 5 if pb["rows"] else True
    assert {r["rule"] for r in s["rules"]} == {"cap_strict", "cap_ndx", "pullback_v3b"}
    out = meta.stage_summary(tmp_path)
    assert out["signals"]["cap_strict"] == 2 and (meta.meta_dir(tmp_path) / "summary.json").exists()
