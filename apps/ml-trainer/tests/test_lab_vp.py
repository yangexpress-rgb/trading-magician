"""Volume-profile levels study, stage 0 (spec v1.1): synthetic data only."""

from __future__ import annotations

import gzip
import hashlib
import json
import math
from pathlib import Path

import numpy as np
import pytest

from lab.vp import definitions as D
from lab.vp.events import Bars, DayLevels, name_day_events, plant_drift
from lab.vp.levels import five_minute_returns, profile, running_vwap, unit
from lab.vp.levels_alt import profile_alt
from lab.vp.pipeline import build_levels
from lab.vp.stats import bh, clustered_diff, day_sums, run_tests
from lab.vp.store import manifests, read_day

HEADER = "symbol,ticker,minute,o,h,l,c,v,vw,n"


def walk(rng: np.random.Generator, start: float, minutes: np.ndarray, vol: float = 0.0008) -> Bars:
    c = start * np.exp(np.cumsum(rng.normal(0, vol, minutes.size)))
    o = np.concatenate(([start], c[:-1]))
    h = np.maximum(o, c) * (1 + rng.uniform(0, vol, minutes.size))
    lo = np.minimum(o, c) * (1 - rng.uniform(0, vol, minutes.size))
    v = rng.integers(100, 5000, minutes.size).astype(float)
    return Bars(minutes.astype(np.int64), o, h, lo, c, v, (h + lo + c) / 3)


def write_store(folder: Path, n_days: int = 30, symbols=("AAA", "BBB", "CCC"), seed: int = 1) -> list[str]:
    rng = np.random.default_rng(seed)
    days = [str(np.datetime64("2019-06-03") + np.timedelta64(k, "D")) for k in range(n_days * 2)]
    days = [d for d in days if np.datetime64(d).astype("datetime64[D]").item().weekday() < 5][:n_days]
    price = {s: 50.0 + 30 * k for k, s in enumerate(symbols)}
    for d in days:
        lines = [HEADER]
        counts = []
        for s in symbols:
            pre = np.sort(rng.choice(np.arange(240, 570), 40, replace=False))
            mins = np.concatenate((pre, np.arange(570, 960)))
            b = walk(rng, price[s], mins)
            price[s] = float(b.close[-1])
            for i in range(mins.size):
                lines.append(f"{s},{s},{mins[i]},{b.open[i]:.4f},{b.high[i]:.4f},{b.low[i]:.4f},{b.close[i]:.4f},{int(b.volume[i])},{b.vw[i]:.4f},10")
            counts.append({"symbol": s, "ticker": s, "rows": int(mins.size)})
        body = gzip.compress(("\n".join(lines) + "\n").encode())
        (folder / d[:4]).mkdir(parents=True, exist_ok=True)
        (folder / d[:4] / f"{d}.csv.gz").write_bytes(body)
        m = {"day": d, "openMinute": 570, "closeMinute": 960, "symbols": counts, "rows": len(lines) - 1, "sha256": hashlib.sha256(body).hexdigest(), "file": f"{d}.csv.gz", "fetchedAt": "x"}
        (folder / d[:4] / f"{d}.json").write_text(json.dumps(m))
    return days


def test_frozen_hash_matches_definitions():
    frozen = json.loads((Path(D.__file__).with_name("frozen.json")).read_text())
    assert frozen["sha256"] == D.definitions_hash(), "a definition changed: new version, new trial (B3)"
    assert frozen["version"] == D.VERSION


def test_sealed_days_are_refused(tmp_path):
    with pytest.raises(PermissionError):
        D.assert_unsealed("2020-01-02")
    with pytest.raises(PermissionError):
        manifests(tmp_path, "2019-01-01", "2020-03-01")
    D.assert_unsealed("2019-12-31")


def test_profile_agrees_with_second_build():
    rng = np.random.default_rng(7)
    for k in range(40):
        b = walk(rng, 20 + 10 * k, np.arange(570, 960))
        main = profile(b.high, b.low, b.volume, float(b.close[-1]))
        alt = profile_alt(list(zip(b.high, b.low, b.volume)), float(b.close[-1]))
        assert max(abs(x - y) for x, y in zip((main.poc_bin, main.val_bin, main.vah_bin), alt)) <= 1


def test_value_area_ties_survive_float_dust():
    # §9 step 1 found TROW 2016-05-16: one bar over 38 bins gives neighbours the same volume, and the
    # cumulative sum's ~1e-11 dust used to decide the tie instead of the nearer-the-close rule
    for seed in range(40):
        rng = np.random.default_rng(seed)
        c = 74.13
        mid = c + rng.normal(0, 0.1, 300)
        span = rng.uniform(0.005, 0.04, 300)
        high, low = np.r_[mid + span, 74.94], np.r_[mid - span, 73.57]
        vol = np.r_[rng.integers(1, 60, 300).astype(float) * 7, 126897.0]
        main = profile(high, low, vol, c)
        alt = profile_alt(list(zip(high, low, vol)), c)
        assert (main.poc_bin, main.val_bin, main.vah_bin) == alt


def test_profile_small_case():
    # close 100 -> bins of 0.05; three bars
    high = np.array([100.04, 100.14, 100.24])
    low = np.array([100.01, 100.06, 100.21])
    vol = np.array([100.0, 1000.0, 50.0])
    pf = profile(high, low, vol, 100.0)
    assert pf.width == pytest.approx(0.05)
    assert pf.poc_bin in (2001, 2002)  # the 1000-share bar spans bins 2001-2002
    assert pf.val <= 100.06 and pf.vah >= 100.14


def test_five_minute_returns_leave_out_the_gap():
    m = np.arange(570, 580)
    o = np.full(10, 10.0)
    c = np.linspace(10.1, 11.0, 10)
    r = five_minute_returns(m, o, c, 960)
    assert r.size == 2  # buckets after the session's last bar are left out
    assert r[0] == pytest.approx(c[4] / o[0] - 1)
    assert r[1] == pytest.approx(c[9] / c[4] - 1)
    assert math.isnan(unit([r] * 3))
    assert unit([np.array([0.01, -0.01])] * 20) == pytest.approx(np.std([0.01, -0.01] * 20, ddof=1))


def scripted(path: list[float], start: int = 570) -> Bars:
    c = np.array(path, dtype=float)
    o = np.concatenate(([c[0]], c[:-1]))
    m = np.arange(start, start + c.size)
    return Bars(m, o, np.maximum(o, c) + 0.005, np.minimum(o, c) - 0.005, c, np.full(c.size, 1000.0), np.full(c.size, np.nan))


def levels(val: float = 99.0) -> DayLevels:
    # u = 0.001 of prior close 100 -> one u = $0.10
    return DayLevels("AAA", "2019-06-03", 0.001, 100.0, {"vah": 101.0, "val": val, "poc": 100.5, "prior_high": 102.0, "prior_low": 98.0, "prior_close": 100.0, "pm_high": math.nan, "pm_low": math.nan}, 2.0)


def test_rejection_and_acceptance_at_val():
    # opening range around 100, then down to VAL 99.0 and back up (rejection from above)
    path = [100.0] * 15 + list(np.linspace(100, 99.3, 10)) + [99.1, 99.02, 99.08, 99.15] + [99.3] * 120
    rows, why = name_day_events(levels(), scripted(path), placebos=False)
    assert why is None
    val = next(r for r in rows if r.level_type == "val")
    assert val.side == 1 and val.behaviour == "rejection"
    assert val.approach_minute == 570 + 26  # the first bar whose range reaches 99.0 +/- 0.25u
    assert val.class_minute == 570 + 28  # first close more than 1.0u above 99.0, none below 98.975
    assert val.entry_minute == val.class_minute + 1
    assert val.outcome[0] == pytest.approx(99.3 / 99.15 - 1)  # entry at the next bar's open
    # straight through: five consecutive closes below 99 - 0.25u
    path = [100.0] * 15 + list(np.linspace(100, 99.3, 10)) + [99.02, 98.95, 98.9, 98.9, 98.9, 98.9] + [98.5] * 120
    rows, _ = name_day_events(levels(), scripted(path), placebos=False)
    val = next(r for r in rows if r.level_type == "val")
    assert val.behaviour == "acceptance"
    assert val.outcome[0] > 0  # traded with the break: down is a gain


def test_placebos_and_vwap_move_with_vwap():
    rng = np.random.default_rng(3)
    b = walk(rng, 100.0, np.arange(570, 960), vol=0.002)
    lv = DayLevels("AAA", "2019-06-03", 0.0015, 100.0, levels().fixed, 2.0)
    rows, _ = name_day_events(lv, b)
    v = running_vwap(b.high, b.low, b.close, b.volume, b.vw)
    for r in rows:
        assert r.kind in (("real", "twap", "real_paired_out", "twap_paired_out") if r.level_type == "vwap" else ("real", "mirror", "random"))
        if r.level_type == "vwap" and r.kind.startswith("real"):
            assert r.level_0945 == pytest.approx(v[14])
        if r.level_type == "vwap" and r.kind.startswith("twap") and r.behaviour != "skipped":
            typical = (b.high[:15] + b.low[:15] + b.close[:15]) / 3
            assert r.level_0945 == pytest.approx(typical.mean())  # running TWAP from 09:30 (K1)


def _vwap_day(first_volume: float) -> Bars:
    # 09:30-09:44 climbs 100 -> 101.4, then drifts; TWAP at 09:44 ~ 100.7, clear of every fixed level
    path = list(np.linspace(100.0, 101.4, 15)) + list(np.linspace(101.4, 100.2, 60)) + [100.2] * 100
    b = scripted(path)
    b.volume[0] = first_volume
    return b


def test_vwap_and_twap_coinciding_are_both_paired_out():
    # equal volume and no vw: VWAP is exactly TWAP, so the name-day is not a VWAP test day (K2b);
    # TWAP is never skipped by G (K2a final)
    from lab.vp.pipeline import pack
    from lab.vp.stats import day_sums, test_index

    rows, why = name_day_events(levels(), _vwap_day(1000.0))
    assert why is None
    vw = {r.kind: r for r in rows if r.level_type == "vwap"}
    assert set(vw) == {"real_paired_out", "twap_paired_out"}
    assert vw["twap_paired_out"].behaviour != "skipped"
    assert vw["real_paired_out"].level_0945 == pytest.approx(vw["twap_paired_out"].level_0945)
    sums = day_sums([pack(0, r) for r in rows])
    vi = D.LEVEL_TYPES.index("vwap")
    assert all(sums[test_index(vi, bi, hi)].sum() == 0 for bi in range(2) for hi in range(2))  # never in a test


def test_vwap_and_twap_apart_are_both_kept():
    # heavy volume in the first minute pulls VWAP to ~100 while TWAP sits ~100.7: a VWAP test day
    rows, why = name_day_events(levels(), _vwap_day(1e6))
    assert why is None
    vw = {r.kind: r for r in rows if r.level_type == "vwap"}
    assert set(vw) == {"real", "twap"}
    assert vw["twap"].behaviour != "skipped"
    assert abs(vw["real"].level_0945 - vw["twap"].level_0945) >= 0.5 * 0.1


def test_twap_on_a_fixed_level_is_kept_and_counted():
    # K2a final: a fixed level right at TWAP's 09:45 value does not skip the control; the row is
    # flagged as near a fixed level for the K3 share check, as a real VWAP row would be
    b = _vwap_day(1e6)
    first = name_day_events(levels(), b)[0]
    t945 = next(r for r in first if r.kind == "twap").level_0945
    lv = levels()
    lv.fixed["pm_high"] = t945 + 0.02  # 0.2u away
    rows, _ = name_day_events(lv, b)
    vw = {r.kind: r for r in rows if r.level_type == "vwap"}
    assert vw["twap"].behaviour != "skipped" and vw["twap"].near_fixed
    assert vw["real"].near_fixed  # VWAP ~100.01 sits on the prior close (100) and is kept too
    assert all(not r.near_fixed for r in rows if r.level_type != "vwap")


def test_mirror_on_a_real_level_is_skipped_and_counted():
    # 09:45 price 100 midway between VAH 101 and VAL 99: VAH's mirror lands on VAL (G)
    lv = DayLevels("AAA", "d", 0.001, 100.0, {"vah": 101.0, "val": 99.0, "poc": math.nan, "prior_high": 102.0, "prior_low": 98.0, "prior_close": math.nan, "pm_high": math.nan, "pm_low": math.nan}, 2.0)
    rows, _ = name_day_events(lv, scripted([100.0] * 200))
    kinds = {(r.level_type, r.kind): r.behaviour for r in rows}
    assert kinds[("vah", "mirror")] == "skipped" and kinds[("val", "mirror")] == "skipped"
    for r in rows:
        if r.kind != "real" and r.level_type != "vwap" and r.behaviour != "skipped":  # G is not applied to TWAP (K2a final)
            assert min(abs(r.level_0945 - x) for x in (101.0, 99.0, 102.0, 98.0)) >= 0.5 * 0.1 - 1e-9


def test_economic_bar_needs_the_interval():
    from lab.vp.stats import clustered_mean

    m, se = clustered_mean(np.array([[1, 0.01], [1, -0.008], [1, 0.012]]))
    assert m == pytest.approx(0.014 / 3) and se > 0


def test_noise_after_the_judging_minute_changes_nothing():
    rng = np.random.default_rng(11)
    for k in range(10):
        b = walk(rng, 100.0, np.arange(570, 960), vol=0.0015)
        lv = DayLevels("AAA", "d", 0.0015, 100.0, {**levels().fixed, "val": 99.6, "vah": 100.4, "poc": 100.1}, 2.0)
        base, _ = name_day_events(lv, b)
        for e in (x for x in base if x.behaviour != "skipped"):
            cut = e.class_minute if e.class_minute >= 0 else 705
            n = b.copy()
            after = n.minute > cut
            for a in (n.open, n.high, n.low, n.close):
                a[after] *= 1 + rng.normal(0, 0.02, after.sum())
            again, _ = name_day_events(lv, n)
            match = next(x for x in again if x.key() == e.key())
            assert match.judged() == e.judged()


def test_planted_drift_shows_up():
    path = [100.0] * 15 + list(np.linspace(100, 99.3, 10)) + [99.1, 99.02, 99.08, 99.15] + [99.3] * 120
    b = scripted(path)
    rows, _ = name_day_events(levels(), b, placebos=False)
    base = next(r for r in rows if r.level_type == "val")
    planted = plant_drift(levels(), b, rows, 0.3)
    again, _ = name_day_events(levels(), planted, placebos=False)
    val = next(r for r in again if r.level_type == "val")
    assert val.judged() == base.judged()
    assert val.outcome[0] - base.outcome[0] == pytest.approx(0.3 * 0.1 / 99.15, rel=1e-6)


def test_stats_bh_and_clustering():
    assert bh(np.array([0.001, 0.03, 0.5, np.nan]), 0.05).tolist() == [True, False, False, False]
    x = np.array([[2, 2.0], [1, 3.0]])
    y = np.array([[1, 0.0], [1, 0.0]])
    diff, se, nx, ny = clustered_diff(x, y)
    assert diff == pytest.approx(5 / 3) and nx == 3 and ny == 2 and se > 0
    rows = [(0, 1, 0, 0, 1, 0.01, 0.02, 0.001), (0, 1, 1, 0, 1, -0.01, float("nan"), 0.001)]
    s = day_sums(rows)
    assert s.sum() == pytest.approx(1 + 10 + 0.01 + 1 + 20 + 0.02 + 1 - 10 - 0.01)
    t = run_tests(np.stack([s, s]), np.array([2019, 2019]))
    assert len(t) == 36


def test_store_and_pass_one(tmp_path):
    days = write_store(tmp_path, n_days=25)
    ms = manifests(tmp_path)
    assert [m.day for m in ms] == days
    bars = read_day(ms[0])
    assert set(bars) == {"AAA", "BBB", "CCC"} and bars["AAA"].minute[0] >= 240
    p1 = build_levels([(m.day, m.close_minute, (lambda m=m: read_day(m))) for m in ms], None)
    a = p1.table.arrays()
    # u needs 15 prior sessions: days 16..25 judged for each name
    assert a["symbol"].size == 3 * (25 - 15)
    assert sum(p1.unpriced.values()) == 3 * 15
    assert all(r["main"] and max(abs(x - y) for x, y in zip(r["main"], r["alt"])) <= 1 for r in p1.step1)
    assert p1.step3b["levels_changed"] == 0 and p1.step3b["u_changed"] == 0
    # a tampered file is refused
    f = ms[3].path
    f.write_bytes(f.read_bytes() + b"x")
    with pytest.raises(ValueError):
        read_day(ms[3])


def test_verify_end_to_end(tmp_path):
    from lab.vp.verify import verify

    write_store(tmp_path / "bars", n_days=24, symbols=tuple(f"S{k:02d}" for k in range(6)))
    r = verify(str(tmp_path / "bars"), str(tmp_path / "out"), None, workers=1, seeds=2, log=lambda *_: None)
    assert r["step1"]["pass"]
    assert r["step3"]["a_noise_after_judging_minute"]["rows changed"] == 0 if "rows changed" in r["step3"]["a_noise_after_judging_minute"] else True
    assert r["step3"]["b_noise_in_current_session"]["levels_changed"] == 0
    assert len(r["step5"]["per_seed"]) == 2
    assert set(r["step4"]) == {"planted_name_days", "recovery", "flags", "not_reported", "pass"}
    assert r["code"]["sha256"]
    ev = r["events_at_real_levels"]
    assert set(ev["all_years"]) == {f"{t} {k}" for t in D.LEVEL_TYPES for k in (("real", "twap", "real_paired_out", "twap_paired_out") if t == "vwap" else ("real", "mirror", "random"))}
    vt = r["vwap_test_days"]["all_years"]
    assert vt["vwap_eligible"] == vt["vwap_test_days"] + vt["real_vwap_paired_out"] == ev["all_years"]["vwap real"]["eligible"] + ev["all_years"]["vwap real_paired_out"]["eligible"]
    assert vt["judged"] > 0 and 0 <= vt["fewer_than_12_bars_0930_0945"] <= vt["judged"]
    assert set(ev["k3"]) == {"approach_rate", "rejection_share", "acceptance_share", "twap_events_with_outcome", "near_fixed_level_share", "accepted", "family"}
    so = r["limitations"]["short_opening"]
    assert so["judged_name_days"] == vt["judged"] and so["short_name_days"] == vt["fewer_than_12_bars_0930_0945"]
    assert set(r["step4"]["recovery"]["cells"][0]) >= {"real_arm_increment_u", "placebo_arm_increment_u"}
    for v in ev["all_years"].values():
        assert v["eligible"] >= v["approached"] == v["rejection"] + v["acceptance"] + v["unresolved"]
        assert v["outcome_60"] <= v["outcome_30"] <= v["rejection"] + v["acceptance"]
    assert "mean" not in json.dumps(ev)
    pc = r["placebos_at_real_levels"]
    assert set(pc["by_level_type"]) == set(D.LEVEL_TYPES)
    assert sum(sum(v.values()) for v in pc["by_year"].values()) == sum(sum(v.values()) for v in pc["by_level_type"].values()) > 0
    text = (tmp_path / "out" / "verification.md").read_text()
    assert "Step 5" in text and "Definitions sha256" in text


# ---------------------------------------------------------------- first test (K4, freeze)


def test_family_k4_keeps_vwap_out_of_bh():
    from lab.vp.stats import N_KINDS, N_TESTS, run_tests

    rng = np.random.default_rng(5)
    sums = np.zeros((40, N_TESTS, N_KINDS, 3))
    sums[:, :, :, 0] = 5
    sums[:, :, 0, 1] = rng.normal(2.0, 0.5, (40, N_TESTS)) * 5  # real well above placebo everywhere
    sums[:, :, 1:, 1] = rng.normal(0.0, 0.5, (40, N_TESTS, N_KINDS - 1)) * 5
    sums[:, :, 0, 2] = 0.01 * 5
    year = np.repeat([2016, 2017, 2018, 2019], 10)
    fam = tuple(t for t in D.LEVEL_TYPES if t != "vwap")
    tests = run_tests(sums, year, fam)
    assert sum(x.in_family for x in tests) == 32
    for x in tests:
        if x.level_type == "vwap":
            assert not x.in_family and not x.bh and not x.passed and math.isfinite(x.p)
        else:
            assert x.in_family and x.bh and x.passed


def _freeze_now(monkeypatch):
    from lab.vp import first_test as F
    from lab.vp import verify as V

    code = V.code_identity()
    monkeypatch.setattr(V, "code_identity", lambda: code | {"uncommitted_changes": "no"})
    return {
        "version": D.VERSION, "definitions_sha256": D.definitions_hash(), "lab_vp_code_sha256": code["sha256"],
        "lab_vp_commit": "test", "frozen_at": "2026-12-22T00:00:00Z",
        "family": {"name": "K4", "level_types": list(F.family_types("K4"))},
        "sessions": {"from": D.FIRST_TEST_FROM, "to": D.FIRST_TEST_TO},
    }


def test_first_test_refuses_a_freeze_that_does_not_match(monkeypatch, tmp_path):
    from lab.vp.first_test import first_test

    fr = _freeze_now(monkeypatch)
    for bad in ({"lab_vp_code_sha256": "0" * 64}, {"definitions_sha256": "0" * 64}, {"family": {"name": "K4", "level_types": list(D.LEVEL_TYPES)}}, {"sessions": {"from": "2016-01-04", "to": "2020-12-31"}}):
        with pytest.raises(SystemExit, match="first test refused"):
            first_test(str(tmp_path), str(tmp_path / "out"), None, workers=1, freeze=fr | bad, log=lambda *_: None)


def test_first_test_end_to_end(monkeypatch, tmp_path):
    from lab.vp.first_test import first_test

    fr = _freeze_now(monkeypatch)
    write_store(tmp_path / "bars", n_days=24, symbols=tuple(f"S{k:02d}" for k in range(6)))
    r = first_test(str(tmp_path / "bars"), str(tmp_path / "out"), None, workers=1, freeze=fr, log=lambda *_: None, rows_dir=tmp_path / "rows")
    assert r["family"]["tests_in_bh"] == 32 and "vwap" not in r["family"]["level_types"]
    assert len(r["tests"]) == 36
    assert all(not x["in_family"] and not x["bh"] for x in r["tests"] if x["level_type"] == "vwap")
    assert set(r["by_year"]) == {f"{x['level_type']} {x['behaviour']} {x['horizon']}" for x in r["tests"]}
    assert "vwap twap" in r["comparability"] and "vah mirror" in r["comparability"]
    text = (tmp_path / "out" / "first_test.md").read_text()
    assert "Freeze record: frozen at 2026-12-22T00:00:00Z" in text and "over 32 tests" in text
    assert "## Member-days (C5" in text and "shuffled diff" in text and "vs mirror" in text
    # amendment D: real minus mirror and minus random per test; real minus TWAP for VWAP
    assert set(r["by_arm"]["val rejection 30"]) == {"mirror", "random"} and set(r["by_arm"]["vwap rejection 30"]) == {"twap"}
    assert len(r["tests_shuffled"]) == 36 and r["shuffled_seed"] == 1
    # §9 step 6: every event with an outcome as a row; the rows reproduce the sums
    import pyarrow.parquet as pq

    rows = pq.read_table(tmp_path / "rows" / "events.parquet").to_pydict()
    sums = np.load(tmp_path / "rows" / "sums.npy")
    sha = dict(line.split("  ")[::-1] for line in (tmp_path / "rows" / "SHA256SUMS").read_text().splitlines())
    assert sha["events.parquet"] == hashlib.sha256((tmp_path / "rows" / "events.parquet").read_bytes()).hexdigest()
    assert len(rows["symbol"]) == r["rows"]["event_rows"] > 0
    assert set(rows) == {"symbol", "day", "level_type", "kind", "side", "behaviour", "approach_minute", "class_minute", "entry_minute", "u", "outcome_30", "outcome_60", "paired_out", "near_fixed"}
    for x in r["tests"]:
        if x["level_type"] == "vwap":
            continue
        on = [i for i in range(len(rows["symbol"])) if rows["level_type"][i] == x["level_type"] and rows["behaviour"][i] == x["behaviour"] and not rows["paired_out"][i] and math.isfinite(rows[f"outcome_{x['horizon']}"][i])]
        real = [i for i in on if rows["kind"][i] == "real"]
        assert len(real) == x["n_real"] and len(on) - len(real) == x["n_placebo"]
        if real and len(on) > len(real):
            mr = sum(rows[f"outcome_{x['horizon']}"][i] / rows["u"][i] for i in real) / len(real)
            mp = sum(rows[f"outcome_{x['horizon']}"][i] / rows["u"][i] for i in on if i not in real) / (len(on) - len(real))
            assert mr - mp == pytest.approx(x["diff_u"], abs=1e-9)
    assert sums.shape[0] == r["sessions"]["count"]


def test_committed_freeze_matches_the_code():
    from lab.vp.first_test import FREEZE, check_freeze, load_freeze

    fr = load_freeze(FREEZE)
    assert fr["family"]["name"] == "K4"
    assert [w for w in check_freeze(fr) if w != "lab/vp has uncommitted changes"] == []
