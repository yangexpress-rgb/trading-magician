"""ML feature store Parquet job (spec §5–§8, §10, §12.3–4; ADR 0210).

The cross-sectional parts on synthetic days, and the whole job against a
throwaway store laid out like the ML host's (needs ML_TEST_DATABASE_URL).
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

import numpy as np
import psycopg
import pytest

from lab.features import (
    DayFrame,
    MIN_SECTOR_MEMBERS,
    build_day,
    carry_context,
    output_columns,
    pct_rank,
    rank_sanity,
    sector_on,
)

ROOT = Path(__file__).resolve().parents[1]
KEYS = [
    "mom_ret_21",
    "mom_ret_63",
    "mom_ma_dist_50",
    "mom_ma_dist_200",
    "rev_ret_1",
    "rev_ret_5_1",
    "rev_ret_20_1",
    "rev_rsi_2",
    "rev_down_streak",
    "liq_rel_vol_20",
    "aux_ret_5",
    "aux_ret_20",
    "aux_ma_dist_20",
    "aux_close",
]
PER_STOCK = [k for k in KEYS if not k.startswith("aux_")]


def uid(i: int) -> str:
    return f"00000000-0000-4000-8000-{i:012d}"


def test_pct_rank_ties_and_nan():
    r = pct_rank(np.array([3.0, 1.0, np.nan, 3.0, 2.0]))
    assert np.isnan(r[2])
    assert r[1] == 0.0 and r[4] == pytest.approx(1 / 3)
    assert r[0] == r[3] == pytest.approx(5 / 6)


def test_sector_eras():
    assert sector_on("2018-09-21", "Communication Services", "Communication Services", "Information Technology") == (
        "Information Technology"
    )
    assert sector_on("2018-09-24", "Communication Services", "Communication Services", "Information Technology") == (
        "Communication Services"
    )
    assert sector_on("2023-03-16", "Financials", "Information Technology", "Information Technology") == (
        "Information Technology"
    )


def frame(n: int, rng: np.random.Generator) -> DayFrame:
    own = {k: rng.normal(size=n) for k in KEYS}
    own["rev_rsi_2"] = np.linspace(1, 99, n)
    own["mom_ma_dist_200"] = np.linspace(-0.3, 0.5, n)
    own["rev_ret_1"][0] = np.nan
    ctx = {
        "SPY": {"mom_ret_21": 0.02, "mom_ret_63": 0.05, "rev_ret_1": -0.01, "mom_ma_dist_200": 0.04,
                "mom_ma_dist_50": 0.01, "rev_ret_20_1": -0.04, "aux_ret_20": 0.01},
        "QQQ": {"aux_ret_20": 0.03},
        "VIX": {"aux_close": 22.0, "aux_ret_5": 0.1, "aux_ma_dist_20": 0.25},
        "XLK": {"mom_ret_21": 0.01, "aux_ret_5": 0.002},
    }
    return DayFrame(day="2020-03-02", ids=[uid(i) for i in range(n)], own=own, context=ctx)


def test_build_day_universe_ranks_regime_and_interactions():
    rng = np.random.default_rng(7)
    f = frame(40, rng)
    members = {uid(i) for i in range(30)}  # ten stocks are not members that day
    sectors = {uid(i): ("Information Technology" if i < 12 else "Energy" if i < 20 else "Utilities") for i in range(40)}
    out = build_day(f, "sp500", members, {}, sectors, PER_STOCK)
    assert len(out["date"]) == 30 and set(out["instrument_id"]) == members
    cols = output_columns(PER_STOCK)
    assert set(out) == set(cols)
    for k in cols:
        if k.endswith("__rank"):
            v = np.array(out[k], dtype=float)
            assert np.nanmin(v) == 0.0 and np.nanmax(v) == 1.0
    # sector ranks only where the sector has 10 or more members that day (IT 12, Energy 8, Utilities 10)
    sr = np.array(out["mom_ret_21__srank"], dtype=float)
    sec = out["sector"]
    assert all(np.isnan(sr[i]) for i, s in enumerate(sec) if s == "Energy")
    assert all(not np.isnan(sr[i]) for i, s in enumerate(sec) if s in ("Information Technology", "Utilities"))
    # relative strength: vs SPY everywhere, vs XLK for IT only (no Energy/Utilities ETF in this frame)
    i0 = out["instrument_id"].index(uid(5))
    assert out["rel_ret_21_spy"][i0] == pytest.approx(f.own["mom_ret_21"][5] - 0.02)
    assert out["rel_ret_21_sector"][i0] == pytest.approx(f.own["mom_ret_21"][5] - 0.01)
    assert np.isnan(out["rel_ret_21_sector"][out["instrument_id"].index(uid(15))])
    # market regime: same on every row; breadth from the members only
    assert set(out["mkt_vix_vs_ma20"]) == {1.25}
    assert out["mkt_qqq_vs_spy_20"][0] == pytest.approx(0.02)
    d200 = f.own["mom_ma_dist_200"][:30]
    assert out["mkt_breadth_200"][0] == pytest.approx((d200 > 0).mean())
    # interactions
    ix = np.array(out["ix_oversold_uptrend"], dtype=float)
    assert set(np.unique(ix[~np.isnan(ix)])) <= {0.0, 1.0}
    assert np.isnan(out["ix_capitulation"][0])  # rev_ret_1 unknown
    assert out["ix_drop_x_regime"][3] == pytest.approx(f.own["rev_ret_1"][3] * 0.04)


def test_rank_sanity_spec_12_4():
    rng = np.random.default_rng(3)
    f = frame(200, rng)
    f.own["rev_down_streak"] = rng.integers(0, 3, size=200).astype(float)  # many ties
    sectors = {uid(i): "Information Technology" for i in range(200)}
    out = build_day(f, "sp500", {uid(i) for i in range(200)}, {}, sectors, PER_STOCK)
    assert rank_sanity(out) == []
    for k in out:
        if k.endswith("__rank"):
            v = np.array(out[k], dtype=float)
            assert np.nanmin(v) >= 0 and np.nanmax(v) <= 1
    skewed = np.linspace(0.6, 1.0, 100)
    assert rank_sanity({"a__rank": skewed, "b__srank": np.array([0.2, 1.4]), "c": skewed}) == ["a__rank", "b__srank"]
    ties = np.r_[np.zeros(80), np.ones(20)]
    assert rank_sanity({"t__rank": ties}) == []  # tie-heavy: bounds only


def test_carry_context_one_session_only():
    position = {"2020-03-02": 0, "2020-03-03": 1, "2020-03-04": 2}
    seen: dict = {}
    d0 = DayFrame(day="2020-03-02", ids=[], own={}, context={"SPY": {"a": 1.0}, "VIX": {"aux_close": 20.0}})
    assert not carry_context(d0, seen, {"SPY", "VIX"}, position)
    d1 = DayFrame(day="2020-03-03", ids=[], own={}, context={"SPY": {"a": 2.0}})
    assert carry_context(d1, seen, {"SPY", "VIX"}, position)
    assert d1.context["VIX"] == {"aux_close": 20.0}
    d2 = DayFrame(day="2020-03-04", ids=[], own={}, context={"SPY": {"a": 3.0}})
    assert not carry_context(d2, seen, {"SPY", "VIX"}, position)  # never two sessions back
    assert "VIX" not in d2.context


def test_min_sector_members_is_ten():
    assert MIN_SECTOR_MEMBERS == 10


URL = os.environ.get("ML_TEST_DATABASE_URL")

DDL = """
create schema lab;
create schema companion;
create table lab.ml_feature (version text, instrument_id uuid, day date, v double precision[]);
create table lab.ml_column (version text, idx int, key text, family text, app jsonb, plain text);
create table lab.ml_instrument (instrument_id uuid primary key, symbol text, role text, sector text,
  sector_before_2023 text, sector_before_2018 text);
create table lab.ml_label (version text, instrument_id uuid, day date, y_fwd_ret_5 double precision,
  y_fwd_ret_10 double precision, y_hit_up3_dn3_10 double precision, label_end_5 date, label_end_10 date);
create table companion.membership_period (group_id text, instrument_id uuid, symbol text, from_date date, to_date date);
create view lab.membership as select group_id, symbol, instrument_id, from_date, to_date from companion.membership_period;
"""


@pytest.mark.skipif(not URL, reason="ML_TEST_DATABASE_URL is not set")
def test_job_writes_parquet_by_year_with_manifest(tmp_path):
    import pyarrow.parquet as pq

    assert URL
    name = f"tm_mltest_{secrets.token_hex(4)}"
    with psycopg.connect(URL, autocommit=True) as owner:
        owner.execute(f"create database {name}")
    url = f"{URL.rsplit('/', 1)[0]}/{name}"
    try:
        with psycopg.connect(url, autocommit=True) as c:
            c.execute(DDL)
            for i, k in enumerate(KEYS):
                c.execute("insert into lab.ml_column values ('ml_v1', %s, %s, %s, null, '')", (i, k, k[:3]))
            c.execute("insert into lab.ml_instrument values (%s, 'SPY', 'context', null, null, null)", (uid(900),))
            c.execute("insert into lab.ml_instrument values (%s, 'VIX', 'context', null, null, null)", (uid(901),))
            for i in range(25):
                c.execute(
                    "insert into lab.ml_instrument values (%s, %s, 'stock', 'Energy', 'Energy', 'Energy')",
                    (uid(i), f"S{i:02d}"),
                )
            # S00..S19 in the S&P 500 throughout; S20..S24 in the Nasdaq-100 only; S03 leaves 2017-06-01
            for i in range(20):
                c.execute(
                    "insert into companion.membership_period values ('sp500', %s, %s, '2016-01-04', %s)",
                    (uid(i), f"S{i:02d}", "2017-06-01" if i == 3 else None),
                )
            for i in range(20, 25):
                c.execute(
                    "insert into companion.membership_period values ('ndx', %s, %s, '2016-01-04', null)",
                    (uid(i), f"S{i:02d}"),
                )
            days = ["2016-12-29", "2016-12-30", "2017-06-01", "2017-06-02"]
            rng = np.random.default_rng(1)
            for d in days:
                # The VIX feed is a day late: no row on the newest day yet.
                for i in list(range(25)) + [900] + ([901] if d != days[-1] else []):
                    v = rng.normal(size=len(KEYS)).tolist()
                    c.execute("insert into lab.ml_feature values ('ml_v1', %s, %s, %s)", (uid(i), d, v))
            # Labels for the first two days, S00 hitting nothing (NaN)
            for d, e5, e10 in [("2016-12-29", "2017-01-06", "2017-01-13"), ("2016-12-30", "2017-01-09", "2017-01-17")]:
                for i in range(25):
                    c.execute(
                        "insert into lab.ml_label values ('ml_v1', %s, %s, %s, %s, %s, %s, %s)",
                        (uid(i), d, i / 100, i / 50, None if i == 0 else float(i % 2), e5, e10),
                    )
        env = {**os.environ, "DATABASE_URL": url}
        out = tmp_path / "ml"
        run = subprocess.run(
            [sys.executable, "-m", "lab.features", "--out", str(out)],
            cwd=ROOT, env=env, capture_output=True, text=True, check=False,
        )
        assert run.returncode == 0, run.stderr[-2000:]
        status = json.loads(run.stdout.strip().splitlines()[-1])
        assert status["written"] == [2016, 2017]
        assert status["rows_by_day"]["2017-06-02"] == 19 + 5  # S03 left the day before
        assert status["nan"]["mom_ret_21"] == 0.0
        manifest = json.loads((out / "ml_v1" / "manifest.json").read_text())
        assert manifest["feature_version"] == "ml_v1" and manifest["years"]["2016"]["rows"] == 50
        t = pq.read_table(out / "ml_v1" / "year=2017" / "data.parquet")
        assert t.num_rows == 2 * (19 + 5)  # S03 is out from 2017-06-01 (to_date is exclusive)
        assert "aux_close" not in t.column_names and "mkt_vix" in t.column_names
        vix = {str(d): v for d, v in zip(t["date"].to_pylist(), t["mkt_vix"].to_pylist())}
        assert vix["2017-06-02"] == vix["2017-06-01"] and vix["2017-06-02"] is not None  # carried one session
        assert status["carried_days"] == ["2017-06-02"]
        assert manifest["years"]["2017"]["provisional"] == ["2017-06-02"]
        assert manifest["years"]["2016"]["provisional"] == []
        assert status["rank_failures"] == []
        assert set(t["universe"].to_pylist()) == {"sp500", "ndx"}
        assert status["labels_written"] == [2016] and status["labels_through"] == "2016-12-30"
        lab = pq.read_table(out / "ml_v1" / "labels" / "year=2016" / "data.parquet").to_pylist()
        assert len(lab) == 2 * (20 + 5)
        sp = [r for r in lab if r["universe"] == "sp500" and str(r["date"]) == "2016-12-29"]
        assert sorted(r["y_fwd_ret_5_xs"] for r in sp)[10] == pytest.approx(0.005)  # median of 0..0.19 is 0.095
        assert all(str(r["label_end_date_10"]) == "2017-01-13" for r in sp)
        assert any(r["y_hit_up3_dn3_10"] is None for r in sp)  # unknown kept as null
        assert manifest["labels"]["columns"][-1] == "label_end_date_10"
        before = (out / "ml_v1" / "year=2016" / "data.parquet").stat().st_mtime_ns
        # The next day: a finished year is not written again.
        subprocess.run(
            [sys.executable, "-m", "lab.features", "--out", str(out)],
            cwd=ROOT, env=env, capture_output=True, text=True, check=True,
        )
        assert (out / "ml_v1" / "year=2016" / "data.parquet").stat().st_mtime_ns == before
        # A row of it is replaced after a corrected bar (N856): written again, once.
        with psycopg.connect(url, autocommit=True) as c:
            c.execute(
                "create table lab.ml_feature_prior (version text, instrument_id uuid, day date, revision int, "
                "v double precision[], reason text, replaced_at timestamptz default now())"
            )
            c.execute("insert into lab.ml_feature_prior select version, instrument_id, day, 1, v, 'test' from lab.ml_feature "
                      "where instrument_id = %s and day = '2016-12-30'", (uid(0),))
            c.execute("update lab.ml_feature set v[1] = 7 where instrument_id = %s and day = '2016-12-30'", (uid(0),))
        for _ in range(2):
            subprocess.run(
                [sys.executable, "-m", "lab.features", "--out", str(out)],
                cwd=ROOT, env=env, capture_output=True, text=True, check=True,
            )
        year = json.loads((out / "ml_v1" / "manifest.json").read_text())["years"]["2016"]
        assert year["revised"]["rows"] == 1 and year["rows"] == 50
        assert [r["why"] for r in year["rewritten"]] == ["corrected bars"]
        rows = pq.read_table(out / "ml_v1" / "year=2016" / "data.parquet").to_pylist()
        mine = [r for r in rows if r["symbol"] == "S00" and str(r["date"]) == "2016-12-30"]
        assert [r[KEYS[0]] for r in mine] == [7.0]
    finally:
        with psycopg.connect(URL, autocommit=True) as owner:
            owner.execute(f"drop database {name} with (force)")


def test_members_digest_changes_only_for_years_touched():
    from lab.features import members_digest

    before = [("sp500", "a", "2010-01-04", None), ("sp500", "b", "2010-01-04", "2018-01-02")]
    # A member priced afresh for 2016-2017 (a new id) changes 2016 and 2017, not 2019.
    after = before + [("sp500", "c", "2016-01-04", "2017-06-19")]
    assert members_digest(before, 2016) != members_digest(after, 2016)
    assert members_digest(before, 2017) != members_digest(after, 2017)
    assert members_digest(before, 2019) == members_digest(after, 2019)
    assert members_digest(list(reversed(after)), 2016) == members_digest(after, 2016)
