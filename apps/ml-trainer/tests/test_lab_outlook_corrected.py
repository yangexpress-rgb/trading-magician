"""The outlook on corrected member bars, as a trial (reading 66)."""

from __future__ import annotations

import csv
import datetime as dt
import gzip
import json
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from test_lab_outlook_live_model import live  # noqa: F401  (fixture)
from test_lab_outlook_model import KEYS, small  # noqa: F401  (fixture)

from lab import outlook_corrected as oc
from lab import outlook_live as lv
from lab import outlook_live_model as lm
from lab import outlook_model as m
from lab import outlook_preclose as pre
from tests.test_lab_outlook import grid
from tests.test_lab_outlook_features import _inputs
from tests.test_lab_outlook_live import world

D = [d.astype(object) for d in grid("2017-08-28", 6)]


def write(path: Path, rows: list[dict]) -> Path:
    with gzip.open(path, "wt", newline="") if path.suffix == ".gz" else path.open("w", newline="") as f:
        w = csv.DictWriter(f, rows[0].keys())
        w.writeheader()
        w.writerows(rows)
    return path


def bar(ticker: str, day: dt.date, adjustment: str, price: float) -> dict:
    return {"ticker": ticker, "day": day, "adjustment": adjustment, "open": price - 1, "high": price, "low": price - 1, "close": price, "volume": 10}


def arrays():
    """Three rows over six days: DD to day 3, then its successor under the same row's next ticker; CCEP; an untouched one."""
    days = np.array(D, dtype="datetime64[D]")
    O, C, R = (np.full((3, 6), v) for v in (48.0, 49.0, 50.0))
    member = {"spx": np.ones((3, 6), bool), "ndx": np.zeros((3, 6), bool)}
    member["spx"][0] = [False, True, True, True, False, False]
    names = ("DD", "CCEP", "AAPL")
    return days, O, C, R, member, lambda k, t: names[k], {k: [(days[0], None, n)] for k, n in enumerate(names)}


def test_the_files_bars_replace_the_stretch_and_nothing_else(tmp_path):
    rows = [bar("DD", d, a, p) for d, p in ((D[0], 80.0), (D[1], 81.0), (D[3], 83.0)) for a in ("raw", "all", "split") for p in [p if a == "raw" else p / 2]]
    fix = oc.read_corrections(write(tmp_path / "daily.csv.gz", rows), remove=[f"CCEP:{D[0]}:{D[2]}"])
    days, O, C, R, member, on, spans = arrays()
    fix.apply(days, O, C, R, member, on, spans)
    assert R[0].tolist()[:2] == [80, 81] and np.isnan(R[0, 2]) and R[0, 3:].tolist() == [83, 50, 50]
    assert C[0, 1] == 40.5 and O[0, 1] == 39.5  # the adjusted bar, not the split-only one
    assert (R[1:] == 50).all() and (C[1:] == 49).all()
    assert member["spx"][1].tolist() == [False, False, True, True, True, True] and member["spx"][2].all()
    assert fix.replaced["DD"] == D[1:4] and fix.unpriced["DD"] == [D[2]] and fix.removed["CCEP"] == D[:2]
    assert fix.seams == []
    s = fix.summary()
    assert s["replaced"]["DD"] == {"days": 3, "first": str(D[1]), "last": str(D[3]), "without_a_price": 1, "with_pre_market": 0}


def test_a_replaced_day_beside_a_stored_one_is_named_and_an_unknown_ticker_stops(tmp_path):
    rows = [bar("AAPL", D[2], a, 80.0) for a in ("raw", "all")]
    fix = oc.read_corrections(write(tmp_path / "daily.csv", rows))
    days, O, C, R, member, on, spans = arrays()
    fix.apply(days, O, C, R, member, on, spans)
    assert fix.seams == [("AAPL", D[2])] and R[2].tolist() == [50, 50, 80, 50, 50, 50]
    nobody = oc.read_corrections(write(tmp_path / "x.csv", [bar("XYZ", D[2], a, 80.0) for a in ("raw", "all")]))
    nobody.apply(*arrays())
    assert nobody.missing() == ["XYZ"] and not nobody.replaced
    with pytest.raises(SystemExit, match="XYZ"):
        nobody.complete(_inputs(*world(330)[1:]), [])
    with pytest.raises(SystemExit, match="CCEP"):
        oc.Corrections(remove=[("CCEP", dt.date(2020, 1, 1), dt.date(2020, 2, 1))]).apply(*arrays())
    with pytest.raises(SystemExit, match="raw and its fully adjusted"):
        oc.read_corrections(write(tmp_path / "y.csv", [bar("DD", D[2], "raw", 80.0)]))
    two = write(tmp_path / "two.csv", [bar(t, D[2], a, 80.0) for t in ("DD", "CBS") for a in ("raw", "all")])
    assert set(oc.read_corrections(two).daily) == {"DD", "CBS"} and set(oc.read_corrections(two, tickers=["DD"]).daily) == {"DD"}
    with pytest.raises(SystemExit, match="no row of STI"):
        oc.read_corrections(two, tickers=["DD", "STI"])
    with pytest.raises(SystemExit, match="twice"):
        oc.read_corrections(write(tmp_path / "z.csv", [bar("DD", D[2], "raw", 80.0)] * 2))


def test_two_tickers_on_one_row_are_one_company_already():
    days, O, C, R, member, on, spans = arrays()
    spans[2] = [(days[0], None, "AAPL"), (days[0], days[3], "CPRI")]
    fix = oc.Corrections(remove=[("CPRI", D[0], D[2])])
    fix.apply(days, O, C, R, member, on, spans)
    assert member["spx"][2].all() and fix.counted_once["CPRI"] == D[:2]
    assert fix.summary()["already_counted_once"]["CPRI"]["days"] == 2 and fix.summary()["removed"] == {}


def test_a_member_without_prices_joins_with_its_share_counts_and_is_named_without(tmp_path):
    _, full, dates, official, vix, pm = world(330)
    inp = _inputs(full, dates, official, vix, pm)
    daily = write(tmp_path / "d.csv", [bar("STI", dates[t], a, 50.0) for t in range(300) for a in ("raw", "all")])
    period = [("spx", "STI", dates[20], dates[100])]
    without = oc.read_corrections(daily)
    assert len(without.complete(inp, period).lake.ids) == len(full.ids) and without.still_absent == ["STI"]
    counts = write(tmp_path / "s.csv", [{"ticker": "STI", "filed": dates[30], "shares": 4e8, "source": "10-Q"}])
    fix = oc.read_corrections(daily, shares=counts)
    lake = fix.complete(inp, period).lake
    k = len(full.ids)
    assert lake.symbol[k] == "STI" and lake.symbol_on(k, 5) == "STI" and lake.symbol_on(0, 5) == full.symbol_on(0, 5)
    assert lake.member["spx"][k].nonzero()[0].tolist() == list(range(20, 100)) and not lake.member["ndx"][k].any()
    w = oc.ol.weights(lake, "spx")
    # No weight before the first count was in force (the day after its filing), nor after it left.
    assert (w[k] > 0).nonzero()[0].tolist() == list(range(32, 100)) and np.allclose(w[:, 1:].sum(0), 1)
    assert np.isclose(w[k, 50] / w[0, 50], 4e8 * 50 / (full.SH[0, 49] * full.R[0, 49]))
    assert len(full.ids) == k and fix.added == ["STI"]
    # Its days without a weight are named, and so are those of a priced member without any count.
    assert {"ticker": "STI", "lacks": "share count", "days": 12, "first": str(dates[20]), "last": str(dates[31])} in oc.without_a_weight(lake)["spx"]
    lake.SH[0], lake.R[0, 60] = np.nan, np.nan
    own = [r for r in oc.without_a_weight(lake)["spx"] if r["ticker"] == lake.symbol_on(0, 61)]
    held = int(lake.member["spx"][0, 1:].sum())
    assert [(r["lacks"], r["days"]) for r in own] == [("price", 1), ("share count", held - 1)] and not (oc.ol.weights(lake, "spx")[0] > 0).any()
    # A lake cut before the membership starts leaves the member out and says so; a period no list has still stops.
    after = dates[-1] + dt.timedelta(days=9)
    later = oc.read_corrections(write(tmp_path / "l.csv", [bar("STI", after, a, 50.0) for a in ("raw", "all")]), shares=counts)
    assert later.complete_lake(inp.lake, [("spx", "STI", after, None)]).ids == inp.lake.ids
    assert later.summary()["member_after_the_last_day"] == ["STI"] and later.added == []
    with pytest.raises(SystemExit, match="neither index's member list"):
        later.complete_lake(inp.lake, [])


def test_the_minutes_give_the_pre_market_as_the_store_counts_it(tmp_path):
    daily = write(tmp_path / "d.csv", [bar("DD", D[1], a, 80.0) for a in ("raw", "all")])
    closes = {239: 1.0, 240: 70.0, 244: 71.0, 300: 72.0, 544: 73.0, 545: 74.0, 570: 75.0, 574: 76.0, 575: 77.0}
    minutes = write(tmp_path / "m.csv", [{"ticker": "DD", "day": D[1], "minute": t, "close": c, "volume": 5} for t, c in closes.items()])
    fix = oc.read_corrections(daily, minutes)
    # 4:00 and 4:04 share a five-minute bar; nothing from 9:05 on is pre-market; 9:35's price is the close of 9:34.
    assert fix.premarket["DD"][D[1]] == (3, 73.0, 76.0)
    fix.apply(*arrays())
    inp = replace(_inputs(*world(330)[1:]), premarket={D[1]: {"DD": (9, 1.0, 1.0), "AAPL": (1, 2.0, 2.0)}, D[4]: {"DD": (9, 1.0, 1.0)}},
                  afterhours={D[1]: {"DD": (1, 1.0, 1), "AAPL": (1, 2.0, 1)}})
    got = fix.minutes(inp)
    assert got.premarket == {D[1]: {"DD": (3, 73.0, 76.0), "AAPL": (1, 2.0, 2.0)}, D[4]: {"DD": (9, 1.0, 1.0)}}
    assert got.afterhours == {D[1]: {"AAPL": (1, 2.0, 1)}} and "DD" in inp.afterhours[D[1]]


def test_on_the_same_table_the_trials_models_are_the_live_fits(live):  # noqa: F811
    data, pc, sha, st2, st3, wf, _days, _models = live
    want = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)["series"]
    got = oc.fit_models(data, pc, st3, wf, beam=100, keys=KEYS)
    assert m.canonical(got) == m.canonical(want)
    # Equal fits show no change; a moved coefficient shows as itself, by its column's name.
    plain = json.loads(json.dumps(got, default=m._plain))
    moved = json.loads(json.dumps(plain))
    key, name = next((k, n) for k, s in moved.items() for n, c in s["candidates"].items() if c["model"]["type"] == "logistic" and c["model"]["keep"])
    moved[key]["candidates"][name]["model"]["coef"][0] += 0.25
    fits = {n: {"models": f, "month": None, "preclose": None} for n, f in (("stored", plain), ("control", plain), ("corrected", moved))}
    nums, probs = oc.compare(fits, {"control": data, "corrected": data}, 5)
    assert all(r["control_less_stored"] in (0.0, "same") for r in [*nums, *probs])
    off = [r for r in nums if r["corrected_less_control"] not in (0.0, "same")]
    column = plain[key]["columns"][plain[key]["candidates"][name]["model"]["keep"][0]]
    assert [(r["key"], round(r["corrected_less_control"], 9)) for r in off] == [((f"model {key}", f"{name}/coef/{column}"), 0.25)]
    assert {(r["key"][1], r["key"][2]) for r in probs if r["corrected_less_control"]} == {(key, f"model {name}")}
    assert len(probs) == 5 * sum(len(s["candidates"]) for s in plain.values())
    assert oc.moves(nums, 1)[f"model {key}"]["changed"] == 1
    # The labels from 2025 stay sealed.
    flipped = replace(data, frames={i: replace(f, labels={k: np.where(f.days >= np.datetime64("2025-01-02"), -v, v) for k, v in f.labels.items()})
                                    for i, f in data.frames.items()})
    assert m.canonical(oc.fit_models(flipped, pc, st3, wf, beam=100, keys=KEYS)) == m.canonical(got)


def test_the_whole_trial_writes_only_its_folder_and_moves_only_with_the_bars(tmp_path, monkeypatch):
    _, full, dates, official, vix, pm = world(330)
    inp = _inputs(full, dates, official, vix, pm)
    home, out = tmp_path / "home", tmp_path / "trial"
    outlook = home / "lab" / "ml" / "outlook"
    v1 = outlook / "features" / "v1"
    oc.of.write(oc.of.build(inp), v1, None, oc.of.build_history(inp))
    precommit = tmp_path / "precommit.json"
    precommit.write_text("{}")
    sha = oc.sha_of(precommit)
    lm.live_path(home, sha).parent.mkdir(parents=True)
    lm.live_path(home, sha).write_text(json.dumps({"series": {}}))
    month = json.loads(json.dumps(oc.fit_month(inp), default=m._plain))
    (outlook / "versions").mkdir()
    (outlook / "versions" / f"{month['version']}.json").write_text(json.dumps(month))
    monkeypatch.setattr(pre, "read_fit", lambda _home: ({"indexes": {}}, "x"))
    monkeypatch.setattr(oc, "fit_both", lambda jobs: {n: {"models": {}, "preclose": {"indexes": {}}} for n in jobs})

    def load(_conn, _events, correct=None):
        if correct is None:
            return inp
        lake = replace(full, **{k: getattr(full, k).copy() for k in ("O", "C", "R")}, member={k: v.copy() for k, v in full.member.items()})
        correct(lake.days, lake.O, lake.C, lake.R, lake.member, lake.symbol_on, {k: [(lake.days[0], None, s)] for k, s in enumerate(lake.symbol)})
        return replace(inp, lake=lake)

    monkeypatch.setattr(oc.of, "load_inputs", load)

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

        def execute(self, sql):
            assert sql == "set default_transaction_read_only = on"

    import psycopg

    monkeypatch.setattr(psycopg, "connect", lambda *a, **k: Conn())
    monkeypatch.setenv("DATABASE_URL", "x")
    events = tmp_path / "events.json"
    events.write_text("{}")
    k = 3
    rows = [bar(f"S{k}", dates[t], a, float(full.R[k, t]) * (1.1 if t % 2 else 1.0)) for t in range(40, 60) for a in ("raw", "all")]
    daily = write(tmp_path / "daily.csv", rows)
    before = {p: p.read_bytes() for p in home.rglob("*") if p.is_file()}
    args = ["--home", str(home), "--events", str(events), "--precommit", str(precommit), "--daily", str(daily), "--sessions", "10"]
    assert oc.main([*args, "--out", str(out)]) == 0
    assert {p: p.read_bytes() for p in home.rglob("*") if p.is_file()} == before
    rep = json.loads((out / "report.json").read_text())
    assert rep["live_files_unchanged"] and rep["corrections"]["replaced"][f"S{k}"]["days"] == 20
    w = rep["index_weights"]
    assert 0 < w["control"][f"S{k}"]["spx"]["average_pct"] < w["corrected"][f"S{k}"]["spx"]["average_pct"] < 100
    assert rep["table_changes"]["spx"]["outcomes"]["cc"]["sessions"] >= 0 and rep["table_changes"]["spx"]["columns"]
    with (out / "probabilities.csv").open() as f:
        probs = list(csv.DictReader(f))
    assert len({r["day"] for r in probs}) == 10 and {r["control_less_stored"] for r in probs} == {"0.0"}
    assert any(float(r["corrected_less_control"]) for r in probs)
    # Never beside the live files, never into a folder in use.
    with pytest.raises(SystemExit, match="not empty"):
        oc.main([*args, "--out", str(out)])
    with pytest.raises(SystemExit, match="never writes beside"):
        oc.main([*args, "--out", str(outlook / "features" / "v3")])
    assert lv.version_name(dates[-1]) == month["version"]
