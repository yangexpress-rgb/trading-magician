"""The ML and research readers on the market store, with the 2025 seals (N819, ADR 0223 decision 8).

- Daily bars are the store's copies of Alpaca's own adjusted bars, with lab.ts's spin-off repair.
- The Python adjustment (intraday bars) equals the store's own (the golden cases the store's TS test also checks).
- The seal rules, purpose by purpose, and the one-time holdout opening.
- Against a throwaway Postgres (ML_TEST_DATABASE_URL): a store built from the store's own
  migrations 1, 3, 4 and 6 and a lab laid out like the ML host's, read through every public reader path;
  sealed rows never come back and never leave the database; the switch moves the research
  readers only; compare explains a dividend lab.bar has not applied.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import secrets
import uuid
from dataclasses import replace
from pathlib import Path

import pytest

from lab import bars as lb
from lab.bars import adjust as ad
from lab.bars import seals as sl
from lab.bars import settings as st
from lab.bars import sources as sr
from lab.bars import spinoff as sp
from lab.bars.compare import compare_instrument, run_compare

FIXTURES = Path(__file__).resolve().parent / "fixtures"
URL = os.environ.get("ML_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not URL, reason="ML_TEST_DATABASE_URL is not set")


# ---------------------------------------------------------------------------
# The adjustment: the store's golden cases


def golden_cases():
    return json.loads((FIXTURES / "market_store_adjust_golden.json").read_text())


@pytest.mark.parametrize("case", golden_cases(), ids=lambda c: c["name"])
def test_adjustment_equals_the_stores(case) -> None:
    bars = [ad.RawBar(b["day"], b["t"], b["o"], b["h"], b["l"], b["c"], b["v"], b["n"], b["vw"]) for b in case["bars"]]
    events = [ad.EventFactors(e["exDate"], e["splitRatio"], e["dividendFactor"], e["spinoffFactor"], e["status"]) for e in case["events"]]
    r = case["rounding"]
    got = ad.adjust_bars(bars, events, case["adjustment"], case["asOf"], ad.Rounding(r["priceDecimals"], r["roundVolume"], r["mode"]))
    want = [{"n": None, "vw": None, **e} for e in case["expected"]]
    assert [vars(g) for g in got] == want  # exact doubles, not approximately


def test_golden_cases_exercise_rounding_ties_and_events() -> None:
    cases = {c["name"]: c for c in golden_cases()}
    std = cases["all, store default rounding"]
    # A raw 190.10005 on an untouched day rounds half up to 4 places, as Decimal.js does.
    assert {e["status"] for e in std["events"]} == {"ok", "unpriced", "pending"}
    assert any(b["n"] is None for b in std["bars"])
    assert cases["half even, 2 decimals"]["expected"] != std["expected"]


# ---------------------------------------------------------------------------
# The seals


@pytest.mark.parametrize("purpose", ["train", "validate", "research", "evaluate"])
def test_sealed_purposes_end_before_2025_01_02(purpose: str) -> None:
    w = sl.allowed_window(purpose, "2016-01-04", "2024-12-31")
    assert (w.start, w.end, w.truncated, w.sealed_from) == ("2016-01-04", "2024-12-31", False, "2025-01-02")
    with pytest.raises(sl.SealedError):
        sl.allowed_window(purpose, "2016-01-04", "2025-01-02")
    with pytest.raises(sl.SealedError):
        sl.allowed_window(purpose, "2025-01-02", "2026-12-23", truncate=True)
    t = sl.allowed_window(purpose, "2016-01-04", "2026-12-23", truncate=True)
    assert (t.end, t.truncated) == ("2025-01-01", True)


def test_a_study_seal_can_only_be_earlier() -> None:
    assert sl.allowed_window("research", "2016-01-04", "2019-12-31", study_seal="2020-01-01").sealed_from == "2020-01-01"
    with pytest.raises(sl.SealedError):
        sl.allowed_window("research", "2016-01-04", "2020-01-02", study_seal="2020-01-01")
    # A later study seal does not unseal the holdout.
    with pytest.raises(sl.SealedError):
        sl.allowed_window("research", "2016-01-04", "2025-06-30", study_seal="2026-01-01")


def test_the_holdout_opens_once_and_only_for_evaluate(tmp_path: Path) -> None:
    marker = tmp_path / "models" / "s" / "holdout.json"
    with pytest.raises(sl.SealedError):
        sl.HoldoutGrant.from_marker("s", marker)  # not opened
    grant = sl.open_holdout("s", marker, "spec §7")
    with pytest.raises(sl.SealedError):
        sl.open_holdout("s", marker, "again")  # scored once
    assert sl.allowed_window("evaluate", "2016-01-04", "2026-12-23", grant=grant).sealed_from is None
    assert sl.HoldoutGrant.from_marker("s", marker) == grant  # a later report re-reads the opened holdout
    for purpose in ("train", "validate", "research"):
        with pytest.raises(sl.SealedError):
            sl.allowed_window(purpose, "2016-01-04", "2026-12-23", grant=grant)
    # The grant opens the holdout, not a study's own earlier seal.
    with pytest.raises(sl.SealedError):
        sl.allowed_window("evaluate", "2016-01-04", "2021-01-04", grant=grant, study_seal="2020-01-01")


def test_live_reads_need_the_outlook_switch() -> None:
    with pytest.raises(sl.SealedError):
        sl.allowed_window("live", "2016-01-04", "2026-12-23")
    with pytest.raises(sl.SealedError):
        sl.live_grant("lab")
    with pytest.raises(sl.SealedError):
        sl.LiveGrant("research")
    g = sl.live_grant("market_store")
    assert sl.allowed_window("live", "2016-01-04", "2026-12-23", grant=g).end == "2026-12-23"
    for purpose in ("train", "validate", "research", "evaluate"):
        with pytest.raises(sl.SealedError):
            sl.allowed_window(purpose, "2016-01-04", "2026-12-23", grant=g, truncate=True)


def test_unknown_purposes_are_refused() -> None:
    for purpose in ("parity", "", "TRAIN", "backtest"):
        with pytest.raises(ValueError):
            sl.allowed_window(purpose, "2016-01-04", "2016-02-01")


# ---------------------------------------------------------------------------
# The switch


def test_the_switch_defaults_to_lab_bar_for_everything(tmp_path: Path) -> None:
    s = st.load_settings(tmp_path / "none.json", env={})
    assert (s.bar_source, s.outlook_bar_source) == ("lab", "lab")
    p = tmp_path / "lab-bars.json"
    p.write_text(json.dumps({"bar_source": "market_store"}))
    s = st.load_settings(p, env={})
    assert s.source_for("research") == "market_store"
    assert s.source_for("outlook") == "lab"  # research's switch never moves the outlook runs
    p.write_text(json.dumps({"bar_source": "store"}))
    with pytest.raises(st.SettingsError):
        st.load_settings(p, env={})
    p.write_text(json.dumps({"bar_sorce": "lab"}))
    with pytest.raises(st.SettingsError):
        st.load_settings(p, env={})
    assert st.settings_path({"TM_LAB_BARS_SETTINGS": str(p)}) == p
    assert st.settings_path({"TM_COMPANION_HOME": str(tmp_path)}) == tmp_path / "lab-bars.json"


def test_store_rounding_follows_the_stores_settings(tmp_path: Path) -> None:
    env = {"TM_MARKET_STORE_HOME": str(tmp_path)}
    assert st.store_rounding(env) == ad.Rounding(4, True)
    (tmp_path / "settings.json").write_text(json.dumps({"priceDecimals": None, "roundVolume": False, "port": 54399}))
    assert st.store_rounding(env) == ad.Rounding(None, False)


# ---------------------------------------------------------------------------
# compare (pure)


def lbar(i: str, day: str, close: float, raw: float) -> lb.LabBar:
    return lb.LabBar(i, day, close, close, close, close, 100.0, raw, 100.0)


def test_compare_explains_a_dividend_lab_bar_has_not_applied() -> None:
    ref = lb.Ref("x", "XX")
    ev = [ad.EventFactors("2024-03-05", "1", "0.98", "1", "ok")]
    days = ["2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06"]
    raw = [50.0, 51.0, 49.0, 49.5]
    store = [lbar("x", d, round(r * (0.98 if d < "2024-03-05" else 1), 4), r) for d, r in zip(days, raw)]
    lab = [lbar("x", d, r, r) for d, r in zip(days, raw)]  # downloaded before the ex-date
    rep = compare_instrument(ref, lab, store, ev, "2024-03-06")
    assert rep.verdict == "explained by re-adjustments"
    assert [(e.ex_date, e.verdict) for e in rep.events] == [("2024-03-05", "not_in_lab")]
    assert rep.differs["close"] == {"days": 2, "first": "2024-03-01", "last": "2024-03-04", "largest": pytest.approx(1 / 0.98 - 1)}
    assert not rep.unexplained_days
    assert "not applied in lab.bar" in rep.summary()


def test_compare_names_a_changed_factor_and_what_it_cannot_explain() -> None:
    ref = lb.Ref("x", "XX")
    ev = [ad.EventFactors("2024-03-05", "1", "0.98", "1", "ok")]
    days = ["2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06"]
    raw = [50.0, 51.0, 49.0, 49.5]
    store = [lbar("x", d, round(r * (0.98 if d < "2024-03-05" else 1), 4), r) for d, r in zip(days, raw)]
    lab = [lbar("x", d, r * (0.97 if d < "2024-03-05" else 1), r) for d, r in zip(days, raw)]
    rep = compare_instrument(ref, lab, store, ev, "2024-03-06")
    assert [(e.verdict, round(e.lab_factor, 4)) for e in rep.events] == [("differs", 0.97)]
    assert rep.verdict == "explained by re-adjustments"
    lab[3] = lbar("x", days[3], 52.0, 52.0)  # a vendor correction of the raw close
    rep = compare_instrument(ref, lab, store, ev, "2024-03-06")
    assert rep.verdict == "unexplained differences" and rep.differs["close_raw"]["first"] == "2024-03-06"
    assert "52" not in rep.summary()  # no prices in the report


def test_compare_is_exact_and_tells_volume_from_prices() -> None:
    ref = lb.Ref("x", "XX")
    row = lb.LabBar("x", "2024-03-01", 50.0, 51.0, 49.0, 50.5, 1000.0, 50.5, 1000.0)
    same = compare_instrument(ref, [row], [row], [], "2024-03-06")
    assert (same.verdict, same.differs) == ("identical", {})
    late = replace(row, volume=800.0, volume_raw=800.0)
    rep = compare_instrument(ref, [late], [row], [], "2024-03-06")
    assert rep.verdict == "prices identical, volume differs" and rep.differs["volume_raw"]["largest"] == pytest.approx(0.2)
    # One cent on a high alone is a difference no factor explains.
    assert compare_instrument(ref, [replace(row, high=51.01)], [row], [], "2024-03-06").verdict == "unexplained differences"


def test_compare_allows_for_the_rounding_of_the_two_prices_in_a_factor() -> None:
    # A dividend's factor from closes of about $1, a tenth of a cent each: off by up to 5e-4, and still the same one.
    ref = lb.Ref("x", "XX")
    ev = [ad.EventFactors("2024-03-05", "1", "0.98", "1", "ok"), ad.EventFactors("2024-03-06", "1", "0.99", "1", "ok")]
    days = ["2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06"]
    raw = [1.337, 1.371, 1.313, 1.297]
    store = [lbar("x", d, round(r * m, 3), r) for d, r, m in zip(days, raw, (0.98 * 0.99, 0.98 * 0.99, 0.99, 1))]
    lab = [lbar("x", d, round(r * m, 3), r) for d, r, m in zip(days, raw, (0.98, 0.98, 1, 1))]
    rep = compare_instrument(ref, lab, store, ev, "2024-03-06")
    assert [(e.ex_date, e.verdict) for e in rep.events] == [("2024-03-05", "same"), ("2024-03-06", "not_in_lab")]
    assert rep.verdict == "explained by re-adjustments"


def test_the_spinoff_repair_is_lab_ts_s() -> None:
    # As apps/companion/test/lab.test.ts: a whole multiple on a day the raw close hardly moves.
    raw = [50.0, 51.0, 47.4, 48.0]
    closes = [300.0, 306.0, 47.4, 48.0]  # every earlier price times 6
    (b,) = sp.breaks(closes, raw)
    assert (b.index, b.price_factor, b.volume_factor) == (2, 47.4 / 306.0, 6.0)
    price, volume = sp.scales(4, [b])
    assert price == [47.4 / 306.0, 47.4 / 306.0, 1.0, 1.0] and volume == [6.0, 6.0, 1.0, 1.0]
    assert sp.breaks([100.0, 20.0], [100.0, 20.0]) == []  # a crash moves both
    assert sp.breaks([100.0, 10.0], [100.0, 10.0]) == []  # a real split's raw move
    assert sp.breaks([250.0, 50.0], [50.0, None]) == []
    assert sp.breaks([125.0, 47.0], [50.0, 47.0]) == []  # 2.5 times: no whole multiple


def test_members_under_several_tickers_join_as_lab_ts_joins_them() -> None:
    def bar(day: str, close: float, raw: float) -> lb.LabBar:
        return lb.LabBar("x", day, close, close, close, close, 100.0, raw, 100.0)

    old, new = [bar("2017-06-30", 40.0, 50.0)], [bar("2017-07-05", 30.0, 33.0)]
    for join, m, volume in (("continue", 30 / 33 / (40 / 50), 100.0), (17.5, 30 / 33 / (40 / 50) * ((50 - 17.5) / 50), 100.0),
                            ("flat", 30 / 40, 100 * (1 / (30 / 40)))):
        got = sr.joined([list(old), list(new)], [lb.Segment("BHI", "2017-07-05", join), lb.Segment("BKR")])
        assert (got[0].close, got[0].volume, got[0].close_raw) == (40.0 * m, volume, 50.0), join
        assert got[1] == new[0]
    assert sr.joined([[], list(new)], [lb.Segment("BHI", "2017-07-05"), lb.Segment("BKR")]) == new


def test_a_history_ends_and_starts_where_lab_ts_ends_and_starts_it() -> None:
    days = ["2016-01-04", "2016-01-05", "2016-06-01", "2016-06-02", "2017-01-03"]
    bars = [lbar("x", d, 10.0, 10.0) for d in days]
    kept = lambda **k: [b.day for b in sr.as_lab_ts(lb.Ref("x", "XX", **k), bars)]  # noqa: E731
    assert kept() == days
    assert kept(cut_after="2016-06-01") == days[:3]
    assert kept(member_from="2016-05-15") == days[2:]  # another company until January, and this one joined in May
    assert kept(member_from="2016-01-04") == days  # a gap long after it joined is its own
    assert kept(member_from="2016-05-15", market=True) == days


# ---------------------------------------------------------------------------
# Against Postgres: a store from migration 1 and a lab like the ML host's

U_AAA = str(uuid.UUID(int=1))
U_OLD = str(uuid.UUID(int=2))  # a former member: a local id in the lab, no app id in the store
U_SPY = str(uuid.UUID(int=3))
U_NONE = str(uuid.UUID(int=4))
U_TLT_APP = str(uuid.UUID(int=5))  # the app's id for TLT, in the store
U_TLT_LAB = str(uuid.UUID(int=6))  # the lab's own id for the context ticker TLT
BATCH = str(uuid.UUID(int=99))

DAYS = ["2024-12-20", "2024-12-23", "2024-12-24", "2024-12-26", "2024-12-27", "2024-12-30", "2024-12-31",
        "2025-01-02", "2025-01-03", "2025-01-06", "2025-01-07"]
RAW = {d: f"{100 + k}.125" for k, d in enumerate(DAYS)}
SPLIT = "2024-12-27"  # 2-for-1: ratio 0.5
DIVIDEND = "2025-01-06"  # factor 0.99
AS_OF = "2025-01-08"

LAB_DDL = """
create schema lab;
create table lab.bar (instrument_id uuid, bar_size text, day date, open double precision, high double precision,
  low double precision, close double precision, volume double precision, close_raw double precision,
  volume_raw double precision, primary key (instrument_id, bar_size, day));
create table lab.bar_state (instrument_id uuid, bar_size text, status text, updated_at timestamptz default now(),
  adjustment text not null default 'split_and_dividend', primary key (instrument_id, bar_size));
create table lab.bar_rebase (instrument_id uuid, bar_size text, found_at timestamptz);
create table lab.ml_instrument (instrument_id uuid primary key, symbol text, role text);
create table lab.ml_feature (instrument_id uuid, day date, primary key (instrument_id, day));
create table lab.membership (group_id text, symbol text, instrument_id uuid, from_date date, to_date date);
create table lab.former_member (symbol text primary key, instrument_id uuid, status text, member_to date, source text);
create table lab.context_symbol (symbol text primary key, instrument_id uuid);
"""


@pytest.fixture()
def dbs():
    assert URL
    names = [f"tm_labbars_{secrets.token_hex(4)}" for _ in range(2)]
    import psycopg

    with psycopg.connect(URL, autocommit=True) as owner:
        for n in names:
            owner.execute(f"create database {n}")
    head, _ = URL.rsplit("/", 1)
    lab_url, store_url = (f"{head}/{n}" for n in names)
    with psycopg.connect(store_url, autocommit=True) as c:
        c.execute((FIXTURES / "market_store_schema.sql").read_text())
        build_store(c)
    with psycopg.connect(lab_url, autocommit=True) as c:
        c.execute(LAB_DDL)
        build_lab(c)
    yield lab_url, store_url
    with psycopg.connect(URL, autocommit=True) as owner:
        for n in names:
            owner.execute(f"drop database {n} with (force)")


def build_store(c) -> None:
    tag = "'alpaca', 'sip', now(), %s"
    c.execute("insert into store.store_version (kind, status, data_through) values ('backfill', 'done', %s)", (DAYS[-1],))
    c.execute("insert into store.fetch_batch (batch_id, store_version, vendor, feed, endpoint) values (%s, 1, 'alpaca', 'sip', 'bars')", (BATCH,))
    for app, sym, ac in ((U_AAA, "AAA", "stock"), (None, "OLDCO", "stock"), (U_SPY, "SPY", "etf"), (U_TLT_APP, "TLT", "etf")):
        c.execute(f"insert into store.instrument (app_instrument_id, symbol, asset_class, vendor, feed, fetched_at, batch_id) values (%s, %s, %s, {tag})",
                  (app, sym, ac, BATCH))
    ids = dict(c.execute("select symbol, instrument_id from store.instrument").fetchall())
    for sym, sid in ids.items():
        for d in DAYS:
            v = "0" if (sym in ("AAA", "SPY") and d == "2024-12-24") else "1000"
            c.execute(f"insert into store.bar_1d_raw (instrument_id, day, symbol, t, o, h, l, c, v, n, vw, vendor, feed, fetched_at, batch_id) "
                      f"values (%s, %s, %s, %s, %s, %s, %s, %s, %s, 10, %s, {tag})",
                      (sid, d, sym, f"{d}T05:00:00Z", RAW[d], RAW[d], RAW[d], RAW[d], v, RAW[d], BATCH))
            for adjustment in ("split", "all"):
                served(c, sid, sym, d, store_close(d, adjustment), float(v) * (1 if d >= SPLIT else 2), adjustment)
        c.execute(f"insert into store.factor_set (instrument_id, set_no, digest, vendor, feed, fetched_at, batch_id) values (%s, 1, 'd', {tag})", (sid, BATCH))
        for ex, s, dv in ((SPLIT, "0.5", "1"), (DIVIDEND, "1", "0.99")):
            c.execute(f"insert into store.factor (instrument_id, set_no, ex_date, split_ratio, dividend_factor, spinoff_factor, cum_split, cum_all, status, action_ids, vendor, feed, fetched_at, batch_id) "
                      f"values (%s, 1, %s, %s, %s, 1, 1, 1, 'ok', '{{a}}', {tag})", (sid, ex, s, dv, BATCH))
        c.execute(f"insert into store.readjustment (instrument_id, to_set, affects_before, reason, before, after, vendor, feed, fetched_at, batch_id) "
                  f"values (%s, 1, %s, 'new dividend', '[]', '[]', {tag})", (sid, DIVIDEND, BATCH))


def served(c, sid: int, symbol: str, day: str, px: float, volume: float, adjustment: str = "all") -> None:
    """A daily bar as Alpaca adjusts it, the way the store keeps it."""
    c.execute("insert into store.bar_1d_adj (instrument_id, adjustment, day, symbol, t, o, h, l, c, v, n, vw, vendor, feed, fetched_at, batch_id, version) "
              "values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 10, %s, 'alpaca', 'sip', now(), %s, 1)",
              (sid, adjustment, day, symbol, f"{day}T05:00:00Z", px, px, px, px, volume, px, BATCH))


def store_close(day: str, adjustment: str = "all") -> float:
    """Alpaca's adjusted close, worked out by hand: raw x 0.5 before the split x 0.99 before the dividend, to the cent."""
    from decimal import ROUND_HALF_UP, Decimal

    m = Decimal(1) if day >= SPLIT else Decimal("0.5")
    if adjustment == "all" and day < DIVIDEND:
        m *= Decimal("0.99")
    return float((Decimal(RAW[day]) * m).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def build_lab(c) -> None:
    c.execute("insert into lab.ml_instrument values (%s, 'AAA', 'stock'), (%s, 'SPY', 'context')", (U_AAA, U_SPY))
    c.execute("insert into lab.membership values ('sp500', 'AAA', %s, '2016-01-04', null), ('sp500', 'OLDCO', %s, '2016-01-04', '2025-01-01')",
              (U_AAA, U_OLD))
    c.execute("insert into lab.former_member values ('OLDCO', %s, 'verified')", (U_OLD,))
    c.execute("insert into lab.context_symbol values ('TLT', %s)", (U_TLT_LAB,))
    for d in DAYS:  # the context ticker as lab.bar holds it (no zero-volume rule for context)
        close = float(RAW[d]) * (1.0 if d >= SPLIT else 0.5)
        c.execute("insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw) "
                  "values (%s, '1d', %s, %s, %s, %s, %s, 1, %s, 1)", (U_TLT_LAB, d, close, close, close, close, float(RAW[d])))
    c.execute("insert into lab.bar_state (instrument_id, bar_size, status, updated_at) values (%s, '1d', 'ok', '2025-01-03 18:00-05')", (U_AAA,))
    # lab.bar for AAA as downloaded on 2025-01-03: the split applied, the 2025-01-06 dividend not yet.
    for d in DAYS:
        if d == "2024-12-24":
            continue
        close = float(RAW[d]) * (1.0 if d >= SPLIT else 0.5)
        c.execute("insert into lab.bar values (%s, '1d', %s, %s, %s, %s, %s, %s, %s, %s)",
                  (U_AAA, d, close, close, close, close, 1000 / (1 if d >= SPLIT else 0.5), float(RAW[d]), 1000.0))


class Recording:
    """A connection that keeps every query's parameters (to prove the seal is in the SQL)."""

    def __init__(self, conn):
        self.conn, self.params = conn, []

    def execute(self, query, params=None):
        self.params.append(params)
        return self.conn.execute(query, params)


def dates_in(params) -> list[str]:
    out = []
    for p in params or ():
        for v in (p if isinstance(p, (list, tuple)) else [p]):
            if isinstance(v, str) and len(v) == 10 and v[4] == "-" and v[7] == "-":
                out.append(v)
            if isinstance(v, dt.datetime):
                out.append(v.astimezone(lb.sources.NY).date().isoformat())
    return out


@needs_db
def test_daily_bars_from_the_store_in_lab_bar_shape(dbs) -> None:
    import psycopg

    lab_url, store_url = dbs
    with psycopg.connect(lab_url, autocommit=True) as lc, psycopg.connect(store_url, autocommit=True) as sc:
        refs = lb.lab_refs(lc, [U_AAA, U_OLD, U_SPY])
        assert [(r.symbol, r.market, r.adjustment, r.local) for r in refs] == [
            ("AAA", False, "all", False), ("OLDCO", False, "all", True), ("SPY", True, "all", False)]
        src = lb.MarketStoreSource(sc, ad.Rounding(4, True), AS_OF)
        read = lb.read_daily(src, "train", refs, "2024-12-20", "2024-12-31")
        by = {(r.instrument_id, r.day): r for r in read.rows}
        assert read.meta["store_version"] == 1 and read.window.end == "2024-12-31"
        # A stock's zero-volume bar is no bar; market context keeps it (lab.ts).
        assert (U_AAA, "2024-12-24") not in by and (U_SPY, "2024-12-24") in by
        r = by[(U_OLD, "2024-12-23")]  # the former member found by its symbol
        assert (r.close, r.close_raw, r.volume, r.volume_raw) == (store_close("2024-12-23"), float(RAW["2024-12-23"]), 2000.0, 1000.0)
        assert by[(U_AAA, "2024-12-30")].close == store_close("2024-12-30")
        tuples = lb.read_lab_shape(src, "validate", refs[:1], "2024-12-20", "2024-12-23", ("day", "open", "close", "close_raw"))
        assert tuples[0] == (U_AAA, dt.date(2024, 12, 20), store_close("2024-12-20"), store_close("2024-12-20"), float(RAW["2024-12-20"]))
        with pytest.raises(lb.NotInStoreError):
            lb.read_daily(src, "train", [lb.Ref(U_NONE, "NOPE", local=True)], "2024-12-20", "2024-12-31")
        # An app id the store does not hold is refused even when its ticker is there (reused tickers).
        with pytest.raises(lb.NotInStoreError):
            lb.read_daily(src, "train", [lb.Ref(U_NONE, "AAA")], "2024-12-20", "2024-12-31")


@needs_db
def test_no_public_reader_path_returns_or_queries_sealed_rows(dbs) -> None:
    import psycopg

    lab_url, store_url = dbs
    with psycopg.connect(lab_url, autocommit=True) as lc, psycopg.connect(store_url, autocommit=True) as sc:
        refs = lb.lab_refs(lc, [U_AAA, U_OLD, U_SPY])
        readers = {
            "read_daily": lambda s, p, **k: lb.read_daily(s, p, refs, "2024-12-20", "2025-01-07", **k).rows,
            "read_lab_shape": lambda s, p, **k: lb.read_lab_shape(s, p, refs, "2024-12-20", "2025-01-07", ("day_text", "close"), **k),
            "read_intraday": lambda s, p, **k: lb.read_intraday(s, p, refs, "2024-12-20", "2025-01-07", **k).rows,
        }
        assert set(readers) == {n for n in lb.__all__ if n.startswith("read_")}  # every public reader is covered
        checked = 0
        for make in (lambda: lb.MarketStoreSource(Recording(sc), ad.Rounding(), AS_OF), lambda: lb.LabBarSource(Recording(lc))):
            for name, read in readers.items():
                for purpose in sorted(sl.SEALED_PURPOSES):
                    src = make()
                    with pytest.raises(sl.SealedError):
                        read(src, purpose)
                    assert src.conn.params == []  # refused before any query
                    src = make()
                    try:
                        rows = read(src, purpose, truncate=True)
                    except lb.NotHeldError:
                        assert name == "read_intraday"
                        rows = []
                    days = [r[1] if isinstance(r, tuple) else r.day for r in rows]
                    assert days and max(days) < sl.SEAL_FROM if name != "read_intraday" else True
                    assert all(d < sl.SEAL_FROM for d in days)
                    # Every day bound sent to the database is before the seal; the one later day is
                    # the as-of day factors count up to (back-adjustment, as lab.bar's own), never a bar's.
                    bounds = [d for p in src.conn.params for d in dates_in(p) if d != AS_OF]
                    assert all(d < sl.SEAL_FROM for d in bounds), (name, purpose)
                    assert bounds or name == "read_intraday"  # (no intraday tables: nothing asked)
                    checked += 1
        assert checked == 2 * 3 * 4


@needs_db
def test_the_holdout_and_live_reads_need_their_grants(dbs, tmp_path: Path) -> None:
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as sc:
        src = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        refs = [lb.Ref(U_AAA, "AAA")]
        with pytest.raises(sl.SealedError):
            lb.read_daily(src, "evaluate", refs, "2024-12-20", "2025-01-07")
        grant = sl.open_holdout("ml_v2-x", tmp_path / "holdout.json", "§6")
        got = lb.read_daily(src, "evaluate", refs, "2024-12-20", "2025-01-07", grant=grant)
        assert max(r.day for r in got.rows) == "2025-01-07"
        with pytest.raises(sl.SealedError):
            lb.read_daily(src, "live", refs, "2024-12-20", "2025-01-07")
        live = lb.read_daily(src, "live", refs, "2024-12-20", "2025-01-07", grant=lb.live_grant("market_store"))
        assert {r.day: r.close for r in live.rows}["2025-01-03"] == store_close("2025-01-03")


U_REU, U_BOTH, U_REU_LAB, U_REU_CTX = ("00000000-0000-4000-8000-0000000000b%d" % k for k in range(1, 5))


def reused_ticker(c, symbol: str, app: str, member: tuple[str, str | None]) -> tuple[int, int]:
    """A ticker one company had to 2024-12-26 (closes of 10) and another has since (closes of 90)."""
    tag = "'alpaca', 'sip', now(), %s"
    insert = ("insert into store.instrument (app_instrument_id, symbol, asset_class, ticker_of, ticker_until, vendor, feed, fetched_at, batch_id) "
              f"values (%s, %s, 'stock', %s, %s, {tag}) returning instrument_id")
    holder = c.execute(insert, (app, symbol, None, None, BATCH)).fetchone()[0]
    former = c.execute(insert, (None, symbol, holder, "2024-12-26", BATCH)).fetchone()[0]
    for d in DAYS:
        sid, px = (former, "10") if d <= "2024-12-26" else (holder, "90")
        c.execute(f"insert into store.bar_1d_raw (instrument_id, day, symbol, t, o, h, l, c, v, n, vw, vendor, feed, fetched_at, batch_id) "
                  f"values (%s, %s, %s, %s, %s, %s, %s, %s, 1000, 10, %s, {tag})", (sid, d, symbol, f"{d}T05:00:00Z", px, px, px, px, px, BATCH))
        served(c, sid, symbol, d, float(px), 1000)
    c.execute(f"insert into store.membership_period (group_id, symbol, app_instrument_id, from_date, to_date, vendor, feed, fetched_at, batch_id) "
              f"values ('sp500', %s, %s, %s, %s, {tag})", (symbol, app, *member, BATCH))
    return holder, former


@needs_db
def test_a_reused_ticker_never_joins_two_companies(dbs) -> None:
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as sc:
        holder, former = reused_ticker(sc, "REU", U_REU, ("2016-01-04", "2024-12-25"))
        src = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)

        def closes(ref: lb.Ref) -> set[float]:
            return {r.close for r in lb.read_daily(src, "train", [ref], "2024-12-20", "2024-12-31").rows}

        # The app's one id was an index member as the first company: its bars, and they end with it.
        assert src.resolve([lb.Ref(U_REU, "REU")]) == {U_REU: former} and closes(lb.Ref(U_REU, "REU")) == {10.0}
        # The lab's own former member of that ticker is that company too; a context ticker is today's.
        assert closes(lb.Ref(U_REU_LAB, "REU", local=True)) == {10.0}
        assert closes(lb.Ref(U_REU_CTX, "REU", market=True, local=True)) == {90.0}
        # A member as the later company only: the later company's bars.
        sc.execute("update store.membership_period set from_date = '2024-12-27', to_date = null where symbol = 'REU'")
        assert src.resolve([lb.Ref(U_REU, "REU")]) == {U_REU: holder} and closes(lb.Ref(U_REU, "REU")) == {90.0}
        # Not a member at all: the company the app lists today.
        sc.execute("delete from store.membership_period where symbol = 'REU'")
        assert src.resolve([lb.Ref(U_REU, "REU")]) == {U_REU: holder}
        # A membership over both companies has no single answer: refused.
        reused_ticker(sc, "BOTH", U_BOTH, ("2016-01-04", None))
        with pytest.raises(lb.NotInStoreError, match="two companies"):
            src.resolve([lb.Ref(U_BOTH, "BOTH")])
        # The lab's own periods decide: the app files a renamed member's earlier years under its last
        # ticker (Cabot's under CTRA, which Contura had then), and the lab reads those as another member.
        assert closes(lb.Ref(U_BOTH, "BOTH", members=(("2024-12-27", None),))) == {90.0}
        assert closes(lb.Ref(U_BOTH, "BOTH", members=(("2016-01-04", "2024-12-27"),))) == {10.0}
        with pytest.raises(lb.NotInStoreError, match="two companies"):
            src.resolve([lb.Ref(U_BOTH, "BOTH", members=(("2016-01-04", "2024-12-28"),))])
        # A stretch read by ticker is the company that had it on the stretch's first day.
        for first, close in (("2016-01-04", 10.0), ("2024-12-27", 90.0)):
            assert closes(lb.Ref(U_REU_LAB, "BOTH", local=True, member_from=first)) == {close}
        ref = lb.Ref(U_REU_LAB, "X", local=True, member_from="2016-01-04", segments=(lb.Segment("TLT", "2024-12-27"), lb.Segment("BOTH")))
        rows = lb.read_daily(src, "train", [ref], "2024-12-20", "2024-12-31").rows
        assert {r.close for r in rows if r.day >= "2024-12-27"} == {90.0} and len(rows) == len([d for d in DAYS if "2024-12-20" <= d <= "2024-12-31"])


INTRADAY_DDL = """
create table store.bar_1m_raw (instrument_id bigint not null references store.instrument (instrument_id), ts timestamptz not null,
  t_text text, o numeric not null, h numeric not null, l numeric not null, c numeric not null, v numeric not null, n bigint, vw numeric,
  vendor text not null, feed text not null, fetched_at timestamptz not null, batch_id uuid not null, primary key (instrument_id, ts));
create table store.intraday_progress (series text not null, instrument_id bigint not null, month date not null, through date not null,
  rows integer not null, store_version bigint, vendor text not null, feed text not null, fetched_at timestamptz not null,
  batch_id uuid not null, primary key (series, instrument_id, month));
"""


@needs_db
def test_intraday_bars_are_read_when_the_store_holds_them_and_sealed_by_new_york_day(dbs) -> None:
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as sc:
        src = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        refs = [lb.Ref(U_AAA, "AAA")]
        with pytest.raises(lb.NotHeldError):  # daily only: PR 790's migration 2 not applied
            lb.read_intraday(src, "research", refs, "2024-12-30", "2024-12-31")
        sc.execute(INTRADAY_DDL)  # as the store's migration 2 (N818) lays the tables out
        sid = sc.execute("select instrument_id from store.instrument where symbol = 'AAA'").fetchone()[0]
        tag = "'alpaca', 'sip', now(), %s"
        # 23:59 New York on 2024-12-31 is 2025-01-01 in UTC; 09:30 on 2025-01-02 is sealed.
        for ts in ("2024-12-31T14:30:00Z", "2025-01-01T04:59:00Z", "2025-01-02T14:30:00Z"):
            sc.execute(f"insert into store.bar_1m_raw (instrument_id, ts, o, h, l, c, v, vendor, feed, fetched_at, batch_id) "
                       f"values (%s, %s, 10, 10, 10, 10, 100, {tag})", (sid, ts, BATCH))
        with pytest.raises(lb.NotHeldError):  # not backfilled yet: refused, never read as no trades
            lb.read_intraday(src, "research", refs, "2024-12-30", "2024-12-31")
        for month, through in (("2024-12-01", "2024-12-31"), ("2025-01-01", "2025-01-31")):
            sc.execute(f"insert into store.intraday_progress values ('bar_1m', %s, %s, %s, 3, 1, {tag})", (sid, month, through, BATCH))
        got = lb.read_intraday(src, "research", refs, "2024-12-30", "2025-01-03", truncate=True)
        # Adjusted on their New York day like the daily bars: before the 2025-01-06 dividend (x 0.99).
        assert [(r.day, r.close) for r in got.rows] == [("2024-12-31", 9.9), ("2024-12-31", 9.9)]
        assert got.rows[0].ts == "2024-12-31T14:30:00+00:00"


def write_settings(tmp_path: Path, monkeypatch, store_url: str, **kw: str) -> None:
    p = tmp_path / "lab-bars.json"
    p.write_text(json.dumps(kw))
    monkeypatch.setenv("TM_LAB_BARS_SETTINGS", str(p))
    monkeypatch.setenv("TM_MARKET_STORE_DSN", store_url)
    monkeypatch.setenv("TM_MARKET_STORE_HOME", str(tmp_path / "store-home"))


@needs_db
def test_the_switch_moves_research_readers_and_leaves_the_outlook_on_lab_bar(dbs, tmp_path: Path, monkeypatch) -> None:
    import numpy as np
    import psycopg

    from lab import model_v2 as v2
    from lab import outlook as ol

    lab_url, store_url = dbs
    cal = np.array(DAYS, dtype="datetime64[D]")
    monkeypatch.setattr(ol, "DATA_FROM", "2024-12-20")
    # Default: no settings file, lab.bar everywhere.
    monkeypatch.setenv("TM_LAB_BARS_SETTINGS", str(tmp_path / "absent.json"))
    b = v2.load_bars_for(lab_url, [U_AAA], cal)
    assert b.close[0, DAYS.index("2025-01-03")] == float(RAW["2025-01-03"])  # lab.bar's own (no dividend yet)
    # Research on the store: the dividend applied; the holdout cut without a grant.
    write_settings(tmp_path, monkeypatch, store_url, bar_source="market_store")
    b = v2.load_bars_for(lab_url, [U_AAA], cal)
    assert b.close[0, DAYS.index("2024-12-31")] == store_close("2024-12-31")
    assert np.isnan(b.close[0, DAYS.index("2025-01-03")])
    with psycopg.connect(lab_url, autocommit=True) as lc:
        rows = ol.outlook_bars(lc, [U_AAA], ("day", "close"))  # the outlook ignores bar_source
        assert dict(rows_by_day(rows))[dt.date(2025, 1, 3)] == float(RAW["2025-01-03"])
    marker = tmp_path / "holdout.json"
    sl.open_holdout("s", marker, "test")
    b = v2.load_bars_for(lab_url, [U_AAA], cal, grant=sl.HoldoutGrant.from_marker("s", marker))
    assert b.close[0, DAYS.index("2025-01-03")] == store_close("2025-01-03")
    # Only the outlook's own switch moves the outlook (read as live).
    write_settings(tmp_path, monkeypatch, store_url, outlook_bar_source="market_store")
    with psycopg.connect(lab_url, autocommit=True) as lc:
        rows = ol.outlook_bars(lc, [U_AAA], ("day", "close"), through="2025-01-07")
        assert dict(rows_by_day(rows))[dt.date(2025, 1, 3)] == store_close("2025-01-03")
        # The context tickers too: the lab's own id for TLT is found in the store by its symbol.
        from lab import outlook_features as of

        closes = {(s_, d): c for s_, d, c in of.context_closes(lc)}
        assert closes[("TLT", dt.date(2024, 12, 24))] == store_close("2024-12-24")
    b = v2.load_bars_for(lab_url, [U_AAA], cal)  # and research stays on lab.bar
    assert b.close[0, DAYS.index("2025-01-03")] == float(RAW["2025-01-03"])
    write_settings(tmp_path, monkeypatch, store_url, bar_source="market_store")
    with psycopg.connect(lab_url, autocommit=True) as lc:
        from lab import outlook_features as of

        closes = {(s_, d): c for s_, d, c in of.context_closes(lc)}
        assert closes[("TLT", dt.date(2025, 1, 3))] == float(RAW["2025-01-03"])  # lab.bar: the outlook ignores bar_source


def rows_by_day(rows):
    return [(r[1], r[2]) for r in rows]


@needs_db
def test_compare_reports_the_dividend_lab_bar_has_not_applied(dbs) -> None:
    import psycopg

    lab_url, store_url = dbs
    with psycopg.connect(lab_url, autocommit=True) as lc, psycopg.connect(store_url, autocommit=True) as sc:
        store = lb.MarketStoreSource(sc, ad.Rounding(4, True), AS_OF)
        result = run_compare(lc, store, lb.lab_refs(lc, [U_AAA, U_NONE]), "2024-12-20", "2025-01-07")
    reps = {r["instrument_id"]: r for r in result["reports"]}
    aaa = reps[U_AAA]
    assert aaa["verdict"] == "explained by re-adjustments", aaa
    assert [(e["ex_date"], e["verdict"]) for e in aaa["events"]] == [(SPLIT, "same"), (DIVIDEND, "not_in_lab")]
    assert aaa["only_store"] == [] and aaa["only_lab"] == []  # the zero-volume day is no bar on either side
    assert aaa["readjustments"] and aaa["readjustments"][0]["affects_before"] == DIVIDEND
    assert reps[U_NONE]["verdict"] == "not in the store"
    assert result["verdicts"] == {"explained by re-adjustments": 1, "not in the store": 1}


@needs_db
def test_the_compare_command_prints_per_symbol_lines_and_writes_json(dbs, tmp_path: Path, monkeypatch, capsys) -> None:
    from lab.bars.__main__ import main

    lab_url, store_url = dbs
    write_settings(tmp_path, monkeypatch, store_url)  # the switch is off: compare works regardless
    monkeypatch.setenv("DATABASE_URL", lab_url)
    out = tmp_path / "compare.json"
    assert main(["compare", "--symbols", "AAA", "--from", "2024-12-20", "--to", "2025-01-07", "--out", str(out)]) == 0
    text = capsys.readouterr().out
    assert "AAA: explained by re-adjustments" in text and f"{DIVIDEND} factor 0.990000 not applied in lab.bar" in text
    assert json.loads(out.read_text())["instruments"] == 1
    assert main(["status"]) == 0
    assert "outlook runs and their research (lake, context closes): lab" in capsys.readouterr().out


@needs_db
def test_days_long_after_the_index_are_told_apart_from_missing_ones() -> None:
    from lab.bars.compare import Accept, compare_instrument, switch_blockers

    row = lambda day: lb.LabBar("i", day, 10.0, 11.0, 9.0, 10.0, 100.0, 10.0, 100.0)  # noqa: E731
    ended, member = (("2016-01-04", "2018-12-03"),), (("2016-01-04", None),)
    store = [row("2018-11-30")]

    def blockers(members, extra: list[str], **accept) -> list[str]:
        rep = compare_instrument(lb.Ref("i", "ESRX", members=members), [*store, *map(row, extra)], store, [], "2026-12-24")
        return switch_blockers({"reports": [vars(rep)]}, Accept(**accept))

    # N884: two days a year held by one side only are within tolerance, three are not.
    assert blockers(ended, ["2020-03-02", "2020-03-03"]) == []
    late = ["2020-03-02", "2020-03-03", "2020-03-04"]
    found = blockers(ended, late)
    assert found[0] == "ESRX: 3 days only in lab.bar, more than 100 days after it left the index, 0 only in the store"
    assert found[-1].startswith("STOPS on T1")
    assert blockers(ended, late, after_membership=1) == []
    # A day a trade could still need, or a member's own day, is never covered.
    assert blockers(ended, ["2019-01-02", *late], after_membership=1) and blockers(member, late, after_membership=1)


def test_the_switch_moves_the_readers_only_within_tolerance(dbs, tmp_path: Path, monkeypatch, capsys) -> None:
    import psycopg
    from lab.bars.__main__ import main

    lab_url, store_url = dbs
    settings = tmp_path / "lab-bars.json"
    write_settings(tmp_path, monkeypatch, store_url, outlook_bar_source="lab")
    monkeypatch.setenv("DATABASE_URL", lab_url)
    before = settings.read_text()
    assert main(["switch", "store"]) == 3  # no instrument read by research: nothing to compare
    with psycopg.connect(lab_url, autocommit=True) as lc:
        lc.execute("insert into lab.ml_feature values (%s, '2024-12-20'), (%s, '2024-12-20')", (U_AAA, U_SPY))  # SPY is context: not read
        # lab.bar has not applied the last dividend: one close differs, and nothing moves.
        assert main(["switch", "store"]) == 3
        out = capsys.readouterr().out
        assert "AAA: close differs beyond tolerance on" in out and "Not switched" in out and settings.read_text() == before
        for d in DAYS:
            px = store_close(d)
            lc.execute("update lab.bar set open = %s, high = %s, low = %s, close = %s where instrument_id = %s and day = %s", (px, px, px, px, U_AAA, d))
        # A volume read too early is reported by compare; the research readers read opens and closes.
        lc.execute("update lab.bar set volume = 1 where instrument_id = %s and day = '2025-01-07'", (U_AAA,))
        assert main(["switch", "store", "--out", str(tmp_path / "r.json")]) == 0
        assert json.loads((tmp_path / "r.json").read_text())["verdicts"] == {"prices identical, volume differs": 1}
        assert json.loads(settings.read_text()) == {"bar_source": "market_store", "outlook_bar_source": "lab"}
        # N884: one day held by one side only is within tolerance (two a year are); three are not.
        lc.execute("delete from lab.bar where instrument_id = %s and day = '2025-01-07'", (U_AAA,))
        assert main(["switch", "store"]) == 0
        assert main(["switch", "lab"]) == 0
        lc.execute("create temp table gone as select * from lab.bar where instrument_id = %s and day in ('2025-01-03', '2025-01-06')", (U_AAA,))
        lc.execute("delete from lab.bar where instrument_id = %s and day in ('2025-01-03', '2025-01-06')", (U_AAA,))
        capsys.readouterr()
        assert main(["switch", "store"]) == 3 and "3 only in the store" in capsys.readouterr().out
        assert main(["switch", "store", "--accept-opens", "2024-12-20:5"]) == 3  # the exception covers opens alone
        lc.execute("insert into lab.bar select * from gone")
        lc.execute("insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume, close_raw, volume_raw) "
                   "select instrument_id, bar_size, '2025-01-07', %s, %s, %s, %s, volume, close_raw, volume_raw from lab.bar "
                   "where instrument_id = %s and day = '2025-01-06'", (*[store_close("2025-01-07")] * 4, U_AAA))
        # An open one cent off is within tolerance: no exception is needed.
        lc.execute("update lab.bar set open = open + 0.01 where instrument_id = %s and day = '2024-12-20'", (U_AAA,))
        assert main(["switch", "store"]) == 0
        assert main(["switch", "lab"]) == 0
        # The owner's exception: opens that differ on one named day only, in at most so many instruments.
        lc.execute("update lab.bar set open = open + 0.99 where instrument_id = %s and day = '2024-12-20'", (U_AAA,))
        assert main(["switch", "store"]) == 3
        assert main(["switch", "store", "--accept-opens", "2024-12-20:0"]) == 3
        assert main(["switch", "store", "--accept-opens", "2024-12-23:5"]) == 3
        capsys.readouterr()
        assert main(["switch", "store", "--accept-opens", "2024-12-20:1"]) == 0
        assert "Opens that differ on 2024-12-20 only (1, at most 1 accepted): AAA" in capsys.readouterr().out
        lc.execute("update lab.bar set open = open + 1 where instrument_id = %s and day = '2024-12-23'", (U_AAA,))
        assert main(["switch", "store", "--accept-opens", "2024-12-20:1"]) == 3  # a second day: refused
        # Every open and close by one ratio: the same returns, only on the owner's word.
        for d in DAYS:
            px = round(store_close(d) * 2, 2)
            lc.execute("update lab.bar set open = %s, high = %s, low = %s, close = %s where instrument_id = %s and day = %s", (px, px, px, px, U_AAA, d))
        capsys.readouterr()
        assert main(["switch", "store"]) == 3 and "all by the ratio 2.0000" in capsys.readouterr().out
        assert main(["switch", "store", "--accept-scaled", "1"]) == 0
        lc.execute("update lab.bar set close = close + 0.02 where instrument_id = %s and day = '2024-12-23'", (U_AAA,))
        assert main(["switch", "store", "--accept-scaled", "1"]) == 3  # one day off the ratio
    assert main(["switch", "lab"]) == 0
    assert json.loads(settings.read_text()) == {"bar_source": "lab", "outlook_bar_source": "lab"}


@needs_db
def test_a_day_without_alpacas_adjusted_bar_is_refused(dbs) -> None:
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as sc:
        sc.execute("delete from store.bar_1d_adj where symbol = 'AAA' and adjustment = 'all' and day = '2024-12-23'")
        src = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        with pytest.raises(lb.NotHeldError, match="AAA on 1 days without Alpaca's adjusted bar"):
            lb.read_daily(src, "train", [lb.Ref(U_AAA, "AAA")], "2024-12-20", "2024-12-31")
        split = lb.read_daily(src, "train", [lb.Ref(U_AAA, "AAA", adjustment="split")], "2024-12-20", "2024-12-31")
        assert {r.day: r.close for r in split.rows}["2024-12-23"] == store_close("2024-12-23", "split")


@needs_db
def test_a_spinoff_adjusted_as_a_split_reads_as_lab_ts_repairs_it(dbs) -> None:
    import psycopg

    _, store_url = dbs
    with psycopg.connect(store_url, autocommit=True) as sc:
        # Alpaca multiplied every price before 2024-12-30 by 6; the raw close moves by a dollar.
        sc.execute("update store.bar_1d_adj set o = o * 6, h = h * 6, l = l * 6, c = c * 6 where symbol = 'SPY' and day < '2024-12-30' and day >= %s", (SPLIT,))
        src = lb.MarketStoreSource(sc, ad.Rounding(), AS_OF)
        rows = lb.read_daily(src, "train", [lb.Ref(U_SPY, "SPY", market=True)], SPLIT, "2024-12-31").rows
    by = {r.day: r for r in rows}
    after = store_close("2024-12-30")
    assert by["2024-12-27"].close == pytest.approx(after, rel=1e-12) and by["2024-12-27"].volume == 6000.0
    assert (by["2024-12-30"].close, by["2024-12-30"].volume) == (after, 1000.0)


@needs_db
def test_a_former_member_is_read_by_its_tickers_and_cut_after_it_left(dbs) -> None:
    import psycopg

    lab_url, store_url = dbs
    source = json.dumps([{"ticker": "OLDCO", "until": "2024-12-30"}, {"ticker": "TLT"}])
    with psycopg.connect(lab_url, autocommit=True) as lc, psycopg.connect(store_url, autocommit=True) as sc:
        lc.execute("update lab.former_member set member_to = '2024-09-22', source = %s where symbol = 'OLDCO'", (source,))
        (ref,) = lb.lab_refs(lc, [U_OLD])
        assert (ref.cut_after, ref.member_from) == ("2024-12-31", "2016-01-04")
        assert ref.segments == (lb.Segment("OLDCO", "2024-12-30"), lb.Segment("TLT"))
        sc.execute("update store.bar_1d_adj set c = c * 2 where symbol = 'TLT'")  # the later ticker on another scale
        rows = lb.read_daily(lb.MarketStoreSource(sc, ad.Rounding(), AS_OF), "evaluate", [ref], "2024-12-20", "2025-01-01").rows
        assert [r.day for r in rows] == [d for d in DAYS if d <= "2024-12-31"]
        by = {r.day: r.close for r in rows}
        assert by["2024-12-30"] == 2 * store_close("2024-12-30")
        assert by["2024-12-27"] == pytest.approx(2 * store_close("2024-12-27"), rel=1e-4)
        lc.execute("update lab.former_member set source = %s where symbol = 'OLDCO'", (json.dumps([{"ticker": "GONE"}]),))
        with pytest.raises(lb.NotInStoreError, match="GONE"):
            lb.read_daily(lb.MarketStoreSource(sc, ad.Rounding(), AS_OF), "train", lb.lab_refs(lc, [U_OLD]), "2024-12-20", "2024-12-31")
