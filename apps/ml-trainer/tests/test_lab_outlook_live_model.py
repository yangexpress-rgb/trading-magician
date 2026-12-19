"""Index outlook Phase 2 step 6: the pre-commit's models in the live runs (reading 48)."""

from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))

from test_lab_outlook_discovery import synth
from test_lab_outlook_model import (  # noqa: F401  (fixture)
    KEYS,
    _flip_from,
    _step4,
    small,
)

from lab import outlook_discovery as d
from lab import outlook_features as of
from lab import outlook_live_model as lm
from lab import outlook_model as m


@pytest.fixture
def live(small, tmp_path):  # noqa: F811
    """Step 4 on data that runs into 2025 (labels from 2025-01-02 present, as the Mac's table has
    them, and sealed by the code), with the walk-forward's result and models as JSON."""
    data, pc, sha, st2, st3 = _step4(synth(until="2025-07-01"), tmp_path)
    doc, days, models = m.walk_forward(data, pc, sha, st2, st3, beam=100, keys=KEYS)
    wf = json.loads(json.dumps(doc, default=m._plain))
    return data, pc, sha, st2, st3, wf, days, json.loads(json.dumps(models, default=m._plain))


def _built(data: d.Data, day: dt.date) -> of.Built:
    """One session's row as the feature build returns it, from the stored frames."""
    t = np.datetime64(day)
    cols = {}
    for index, f in data.frames.items():
        i = int(np.flatnonzero(f.days == t)[0])
        cols[index] = {n: np.array([v[i]]) for n, v in f.X.items()}
    return of.Built([day], cols, {n: fs for n, fs in data.columns.items() if fs[0] != "label"})


def test_the_live_fit_of_a_walk_forward_year_is_step_4s_model(live):
    """The same code with year 2024 gives step 4's 2024 models and calibrators exactly, and the
    probabilities it gives a 2024 day are the ones step 4 stored."""
    data, pc, sha, st2, st3, wf, days, models = live
    doc = lm.fit_live(data, pc, sha, st2, st3, wf, 2024, beam=100, keys=KEYS)
    assert lm.same_as_step4(doc, models, 2024) == []
    assert doc["year"] == 2024 and doc["labels_sealed_from"] == str(d.HOLDOUT_FROM)
    for key in KEYS:
        sr = doc["series"][key]
        assert sr["status"] == (lm.NOT_PASSED if not wf["series"][key]["passed"] else "passed")
        assert sr["best_baseline"] == pc["series"][key]["best_baseline"]
        assert sr["fit_years"][-1] == 2023 and 2024 not in sr["calibration_years"]["main"]
        frame = data.frames[sr["index"]]
        sel = [i for i in range(len(days["date"])) if days["series"][i] == key and days["year"][i] == 2024]
        for i in sel[:: max(1, len(sel) // 12)]:
            row = int(np.flatnonzero(frame.days == np.datetime64(days["date"][i]))[0])
            got = lm.predict(sr, frame, row)[days["candidate"][i]]
            assert got["raw_p"] == pytest.approx(days["raw_p"][i], abs=1e-12)
            assert got["p"] == pytest.approx(days["p"][i], abs=1e-12)
            assert got["calibrator"] == days["calibrator"][i] and got["range_capped"] == days["range_capped"][i]
    # A changed model is caught.
    bad = json.loads(json.dumps(models))
    key = KEYS[0]
    name = next(iter(bad[key]))
    bad[key][name]["2024"]["k"] = 0.123
    assert lm.same_as_step4(doc, bad, 2024) == [f"{key} {name}"]


def test_the_live_model_never_reads_a_label_from_2025(live):
    """Labels from 2025-01-02 change nothing in the 2025 fit (they are sealed before anything is
    read), and no later year can be fitted."""
    data, pc, sha, st2, st3, wf, _days, _models = live
    a = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    b = lm.fit_live(_flip_from(data, "2025-01-02"), pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    assert m.canonical(a) == m.canonical(b)
    assert a["year"] == lm.LIVE_YEAR and a["fit_through"] == "2024-12-31"
    for sr in a["series"].values():
        assert sr["fit_years"][-1] == 2024 and set(sr["candidates"]) == {sr["champion"], *sr["shadow"]} - {
            n for n in [sr["champion"], *sr["shadow"]] if n.endswith("+flags") and sr["calibration_years"]["flags"] is None}
    with pytest.raises(SystemExit, match="sealed"):
        lm.fit_live(data, pc, sha, st2, st3, wf, lm.LIVE_YEAR + 1, beam=100, keys=KEYS)
    with pytest.raises(SystemExit, match="pre-commit"):
        lm.fit_live(data, pc, sha, st2, st3, {**wf, "precommit_sha256": "0" * 64}, beam=100, keys=KEYS)


def test_a_live_row_gives_the_stored_rows_numbers(live):
    """A session's row as the live build returns it reads as the stored frame's row, every column,
    and the live numbers (champion, every candidate, the input row) are the stored row's."""
    data, pc, sha, st2, st3, wf, _days, _models = live
    doc = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    for day in (dt.date(2025, 3, 3), dt.date(2025, 6, 30)):
        built = _built(data, day)
        frames = lm.frames_of(built)
        assert lm.compare_frames(data.frames, frames, day, data.columns) == []
        for snapshot in ("close", "preopen"):
            nums = lm.live_numbers(doc, built, day, snapshot)
            assert set(nums) == {k for k in KEYS if k.endswith(snapshot)}
            for key, n in nums.items():
                sr = doc["series"][key]
                f = data.frames[sr["index"]]
                ref = lm.predict(sr, f, int(np.flatnonzero(f.days == np.datetime64(day))[0]))
                assert n["candidates"] == ref and n["p"] == ref[sr["champion"]]["p"]
                assert n["status"] == sr["status"] and list(n["inputs"]) == sr["columns"]
                assert 0.0 < n["p"] < 1.0
    # A column that differs is named.
    day = dt.date(2025, 3, 3)
    built = _built(data, day)
    name = next(iter(built.columns["spx"]))
    built.columns["spx"][name] = built.columns["spx"][name] + 1.0
    assert [b.split(" ")[0] for b in lm.compare_frames(data.frames, lm.frames_of(built), day, data.columns)] == [f"spx:{name}"]


def test_inputs_missing_at_the_freeze_are_named_and_the_pre_open_model_needs_the_pre_market_move(live):
    data, pc, sha, st2, st3, wf, _days, _models = live
    doc = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    ever = lm.fit_missing(data, doc)
    assert set(ever) == set(KEYS)
    day = dt.date(2025, 3, 3)
    built = _built(data, day)
    sr = doc["series"]["ndx-cc-preopen"]
    col = next(c for c in sr["columns"] if c not in lm.PREOPEN_REQUIRED)
    built.columns["ndx"][col] = np.array([np.nan])
    n = lm.live_numbers(doc, built, day, "preopen", ever)["ndx-cc-preopen"]
    assert n["withheld"] is None and n["p"] is not None
    assert n["missing"] == [{"column": col, "never_missing_in_fit": col not in ever["ndx-cc-preopen"]}]
    # Without the pre-market move the pre-open model is withheld for the day, with the reason.
    built.columns["ndx"]["pre_move"] = np.array([np.nan])
    n = lm.live_numbers(doc, built, day, "preopen", ever)["ndx-cc-preopen"]
    assert n["p"] is None and n["candidates"] is None and n["withheld"] == "pre_move missing at the freeze"


def test_the_fit_missing_file_is_written_from_the_loaded_table_and_then_only_read(live, tmp_path, monkeypatch):
    data, pc, sha, st2, st3, wf, _days, _models = live
    doc = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    lm.live_dir(tmp_path).mkdir(parents=True, exist_ok=True)
    # The fit and parity runs pass the table they hold; a snapshot never loads it.
    monkeypatch.setattr(lm.disc, "load", lambda *_: (_ for _ in ()).throw(AssertionError("table loaded")))
    live_sha = "ab" * 32
    first = lm.fit_missing_cached(tmp_path, doc, live_sha, data)
    assert (lm.live_dir(tmp_path) / f"fit-missing-{live_sha[:12]}.json").exists()
    assert lm.fit_missing_cached(tmp_path, doc, live_sha) == first == lm.fit_missing(data, doc)


def test_the_next_day_reconciliation_names_each_changed_column_and_why(live):
    data, pc, sha, st2, st3, wf, _days, _models = live
    doc = lm.fit_live(data, pc, sha, st2, st3, wf, beam=100, keys=KEYS)
    day = dt.date(2025, 3, 3)
    frozen_row = _built(data, day)
    sr = doc["series"]["spx-cc-close"]
    fam = {c: data.columns[c][0] for c in sr["columns"]}
    own = next(c for c in sr["columns"] if fam[c] == "own")
    other = next(c for c in sr["columns"] if fam[c] not in ("own", "setups", "vol"))
    gone = next(c for c in sr["columns"] if c not in (own, other))
    frozen_row.columns["spx"][own] = frozen_row.columns["spx"][own] + 0.01
    frozen_row.columns["spx"][other] = frozen_row.columns["spx"][other] + 0.5
    frozen_row.columns["spx"][gone] = np.array([np.nan])
    frozen = {"spx": {"close_source": "quote", "vix_source": "official"}, "ndx": {"close_source": "official"},
              "model": {"series": lm.live_numbers(doc, frozen_row, day, "close")}}
    full = _built(data, day)
    r = lm.reconcile(doc, frozen, full, day)
    got = {d["column"]: d["reason"] for d in r["series"]["spx-cc-close"]["columns"]}
    assert got == {own: "quote vs publisher", other: "revised", gone: "not yet posted"}
    # Each candidate's change in probability; the champion flagged past 2 points.
    s = r["series"]["spx-cc-close"]
    ref = lm.predict(sr, data.frames["spx"], int(np.flatnonzero(data.frames["spx"].days == np.datetime64(day))[0]))
    for name, ch in s["p_change"].items():
        assert ch == pytest.approx(ref[name]["p"] - frozen["model"]["series"]["spx-cc-close"]["candidates"][name]["p"], abs=1e-12)
    assert s["flagged"] == (abs(s["champion_change"]) > lm.RECONCILE_FLAG)
    assert r["columns_differ"] == 3
    # A row that stood as frozen reconciles clean.
    same = lm.reconcile(doc, {"model": {"series": lm.live_numbers(doc, full, day, "close")}}, full, day)
    assert same["columns_differ"] == 0 and same["champion_flags"] == 0
    # A value held at the freeze and gone from the rebuilt row (owner's review of PR 727).
    later = _built(data, day)
    later.columns["spx"][other] = np.array([np.nan])
    r = lm.reconcile(doc, {"model": {"series": lm.live_numbers(doc, full, day, "close")}}, later, day)
    assert {d["column"]: d["reason"] for d in r["series"]["spx-cc-close"]["columns"]} == {other: "missing after the freeze"}

    # The monthly check against the rebuilt table: the same comparison on the stored rows, and a
    # day the table does not hold yet is named, not compared.
    rep = lm.table_diff(doc, [(day, "close", frozen), (dt.date(2031, 1, 2), "close", frozen)], data)
    assert rep["snapshots"] == 2 and rep["compared"] == 1 and rep["with_changes"] == 1
    assert rep["columns_by_reason"] == {"quote vs publisher": 1, "revised": 1, "not yet posted": 1}
    assert rep["days"][1] == {"day": "2031-01-02", "snapshot": "close", "result": None, "reason": "not in the table yet"}
    assert lm.table_diff(doc, [(day, "close", {"model": {"series": lm.live_numbers(doc, full, day, "close")}})], data)["with_changes"] == 0


def test_only_established_rules_reach_the_card_and_only_on_days_they_fire():
    frame = synth(until="2017-01-01").frames["spx"]
    col = next(iter(frame.X))
    cut = float(np.nanmedian(frame.X[col]))
    rule = [{"feature": col, "op": "le", "q": 0.5, "cut": cut}]
    stage3 = {"result": {"targets": {"spx-cc-preopen": {"stage3_rules": [
        {"conditions": [{"feature": col, "op": "ge", "q": 0.5, "cut": cut}], "validate": {"established": False}},
        {"conditions": rule, "direction": "down",
         "validate": {"established": True, "days": 27, "up_days": 2, "baseline_expected_up_days": 8.77, "p": 0.0018}},
    ]}}}}
    est = lm.established_rules(stage3, "spx-cc-preopen")
    assert [r["rule"] for r in est] == [1] and est[0]["label"] == lm.CANDIDATE_RULE
    assert est[0]["test_period"] == {"years": [2022, 2023, 2024], "days": 27, "up_days": 2, "expected_up_days": 8.77, "p": 0.0018}
    assert lm.established_rules(stage3, "ndx-cc-preopen") == []
    sr = {"established_rules": est}
    fires = d.rule_flags(frame, rule) > 0
    on, off = int(np.flatnonzero(fires)[-1]), int(np.flatnonzero(~fires & np.isfinite(frame.X[col]))[-1])
    assert [r["rule"] for r in lm.rules_fired(sr, frame, on)] == [1]
    assert lm.rules_fired(sr, frame, off) == []


def test_parity_days_are_seeded_and_include_the_newest():
    data = synth(until="2018-01-01")
    a, b = lm.parity_days(data, 30, 7), lm.parity_days(data, 30, 7)
    assert a == b and len(a) == 30 and len(set(a)) == 30 and a == sorted(a)
    last = sorted({x for f in data.frames.values() for x in f.days.astype("datetime64[D]").tolist()})[-10:]
    assert set(last) <= set(a) and min(a) >= dt.date(2016, 11, 1)
    assert lm.parity_days(data, 30, 8) != a
