"""Index outlook: the overnight number made before the close (spec reading 62, ADR 0222)."""

from __future__ import annotations

import datetime as dt
import hashlib
import json

import numpy as np
import pytest

from lab import outlook_discovery as d
from lab import outlook_features as of
from lab import outlook_live as live_run
from lab import outlook_preclose as pc

COLUMNS = {
    "vol_vix": ("vol", "close"),
    "vol_vix_chg_1": ("vol", "close"),
    "own_ret_1": ("own", "close"),
    "label_co": ("label", "label"),
}


def table(spx_up: tuple[float, float] = (0.8, 0.3), until: dt.date = dt.date(2026, 6, 30), seed: int = 3) -> d.Data:
    """Both indexes on real NYSE sessions from late 2015. ``vol_vix`` of a session is the VIX close
    of the one before it. SPX opens higher with the first chance of ``spx_up`` after a high VIX two
    sessions before (what the pre-close run can know) and with the second after a low one; NDX has
    no such edge."""
    rng = np.random.default_rng(seed)
    days = []
    day = dt.date(2015, 12, 1)
    while day <= until:
        if of.is_session(day):
            days.append(day)
        day += dt.timedelta(days=1)
    n = len(days)
    vix_close = 12 + 14 * rng.uniform(size=n)
    vol = np.concatenate([[np.nan], vix_close[:-1]])
    chg = np.full(n, np.nan)
    chg[2:] = vol[2:] / vol[1:-1] - 1
    hist = sum(x < dt.date(2016, 1, 5) for x in days)
    frames = {}
    for index in ("spx", "ndx"):
        up = np.full(n, 0.55)
        if index == "spx":
            two_before = np.concatenate([[19.0, 19.0], vix_close[:-2]])
            up = np.where(two_before > 19, *spx_up)
        co = np.where(rng.uniform(size=n) < up, 0.002, -0.002)
        co[:hist] = np.nan
        frames[index] = d.Frame(
            np.array(days, dtype="datetime64[D]"),
            {"vol_vix": vol.copy(), "vol_vix_chg_1": chg.copy(), "own_ret_1": rng.normal(0, 0.01, n)},
            {"co": co, "cc": co.copy(), "oc": co.copy()},
            hist,
        )
    return d.Data(frames, COLUMNS, {"feature_version": "test", "features_sha256": "f" * 64})


def flipped(data: d.Data, day: str) -> d.Data:
    cut = np.datetime64(day)
    return d.Data(
        {
            i: d.Frame(f.days, f.X, {k: np.where(f.days >= cut, -v, v) for k, v in f.labels.items()}, f.history_rows)
            for i, f in data.frames.items()
        },
        data.columns,
        data.inputs,
    )


@pytest.fixture(scope="module")
def data():
    return table()


@pytest.fixture(scope="module")
def doc(data):
    return pc.build_fit(data)


def test_the_input_is_the_vix_close_of_the_session_before_the_prior_one(data):
    f = data.frames["spx"]
    prev = pc.previous_vix(f)
    days = [x.astype(object) for x in f.days]
    i = days.index(dt.date(2024, 12, 26))  # after the holiday: prior session Dec 24, the one before Dec 23
    assert days[i - 1] == dt.date(2024, 12, 24)
    assert prev[i, 0] == f.X["vol_vix"][i - 1]  # the VIX close of Dec 23
    assert prev[i, 1] == f.X["vol_vix_chg_1"][i - 1]
    # A session missing from the table leaves the next day's input empty, never an older one.
    keep = np.arange(len(days)) != i - 1
    short = d.Frame(f.days[keep], {k: v[keep] for k, v in f.X.items()}, {}, f.history_rows)
    assert np.isnan(pc.previous_vix(short)[i - 1]).all()


def test_the_choice_takes_the_vix_only_when_it_is_better_than_the_tie(doc):
    spx, ndx = doc["indexes"]["spx"], doc["indexes"]["ndx"]
    assert spx["chosen"] == "vix" and spx["cv"]["log_loss"]["vix"] < spx["cv"]["log_loss"]["base"] - pc.TIE
    assert spx["cv"]["vix_minus_base"]["interval"][1] < 0
    # No edge planted: the base rate, whichever side of it chance puts the VIX.
    assert ndx["chosen"] == "base"
    for ix in (spx, ndx):
        assert ix["cv"]["years"] == [2018, 2019, 2020, 2021]
        assert set(ix["cv"]["vix_minus_base"]["by_year"]) == {2018, 2019, 2020, 2021}
        assert ix["fit"]["first_day"].startswith("2016-01") and ix["fit"]["last_day"] == "2024-12-31"


@pytest.mark.parametrize(
    ("seed", "chosen"),
    [
        (4, "base"),  # the VIX better by 0.000469: inside the tie
        (6, "vix"),  # better by 0.000517: just past it
    ],
)
def test_a_vix_better_by_less_than_the_tie_leaves_the_base_rate(seed, chosen, monkeypatch):
    weak = table((0.6, 0.5), seed=seed)
    ix = pc.build_fit(weak)["indexes"]["spx"]
    better = ix["cv"]["log_loss"]["base"] - ix["cv"]["log_loss"]["vix"]
    assert 0.0004 < better < 0.0006 and (better > 0.0005) == (chosen == "vix")
    assert ix["chosen"] == ix["cv"]["chosen"] == chosen
    # The live run leads with it.
    push = pc.live(pc.build_fit(weak), "a" * 64, VIX, DAY, PRIOR, NOW)["push"]
    assert push["indexes"][0]["headline"] == [{"label": "co", "source": chosen}]
    # Without the tie the better one would lead: the tie alone decides here.
    monkeypatch.setattr(pc, "TIE", 0.0)
    assert pc.build_fit(weak)["indexes"]["spx"]["chosen"] == "vix"


def test_the_choice_reads_no_label_from_2022_and_the_fit_none_from_2025(data, doc):
    late = pc.build_fit(flipped(data, "2022-01-01"))
    for index in ("spx", "ndx"):
        assert late["indexes"][index]["cv"] == doc["indexes"][index]["cv"]
        assert late["indexes"][index]["fit"] != doc["indexes"][index]["fit"]
    assert pc.build_fit(flipped(data, "2025-01-02")) == doc


def test_a_validation_years_labels_do_not_reach_its_own_predictions(data, doc):
    # Flipping 2021 changes only what 2021 is scored on: the other years' differences stay.
    other = pc.build_fit(flipped(data, "2021-01-01"))["indexes"]["spx"]["cv"]["vix_minus_base"]["by_year"]
    own = doc["indexes"]["spx"]["cv"]["vix_minus_base"]["by_year"]
    assert all(other[y] == own[y] for y in (2018, 2019, 2020)) and other[2021] != own[2021]


def test_the_fit_file_is_named_by_its_hash_and_never_replaced(doc, tmp_path):
    path = pc.write_fit(doc, tmp_path)
    assert path.name == f"preclose-{hashlib.sha256(path.read_bytes()).hexdigest()[:12]}.json"
    assert pc.write_fit(doc, tmp_path) == path  # the same fit again: nothing changes
    with pytest.raises(SystemExit, match="new decision"):
        pc.write_fit({**doc, "rule": "another"}, tmp_path)


DAY, PRIOR = dt.date(2026, 12, 28), dt.date(2026, 12, 24)  # over Christmas; Dec 24 is a half day
NOW = dt.datetime(2026, 12, 24, 17, 50, 3, 250000, tzinfo=dt.timezone.utc)
VIX = {dt.date(2026, 12, 21): 16.0, dt.date(2026, 12, 22): 15.0, dt.date(2026, 12, 23): 18.0}


def test_the_live_number_reads_the_vix_of_the_session_before_the_one_under_way(doc):
    r = pc.live(doc, "a" * 64, VIX, DAY, PRIOR, NOW)
    push = r["push"]
    assert (push["day"], push["snapshot"], push["frozenAt"]) == ("2026-12-28", "preclose", "2026-12-24T17:50:03.250Z")
    assert push["version"] == "preclose-1-aaaaaaaaaaaa" and push["codeVersion"] == pc.CODE_VERSION
    spx = push["indexes"][0]
    fit = doc["indexes"]["spx"]["fit"]
    want = live_run.logistic_p(fit["vix"], [18.0, 18.0 / 15.0 - 1])
    assert {p["source"]: p["pUp"] for p in spx["predictions"]} == {"base": round(fit["base"], 4), "vix": round(want, 4)}
    assert {p["label"] for p in spx["predictions"]} == {"co"}
    assert spx["headline"] == [{"label": "co", "source": "vix"}]
    assert push["indexes"][1]["headline"] == [{"label": "co", "source": "base"}]
    assert spx["vix"] is None and spx["fallbacks"] == []
    assert r["features"]["spx"]["vix_day"] == "2026-12-23"
    # A VIX value dated the session under way or later changes nothing.
    later = {**VIX, PRIOR: 40.0, DAY: 50.0}
    assert pc.live(doc, "a" * 64, later, DAY, PRIOR, NOW)["push"] == push


@pytest.mark.parametrize("gone", [dt.date(2026, 12, 23), dt.date(2026, 12, 22)])
def test_a_missing_vix_close_leaves_the_base_rate_with_the_reason(doc, gone):
    held = {k: v for k, v in VIX.items() if k != gone}
    spx = pc.live(doc, "a" * 64, held, DAY, PRIOR, NOW)["push"]["indexes"][0]
    assert [p["source"] for p in spx["predictions"]] == ["base"]
    assert spx["fallbacks"] == [{"label": "co", "source": "vix", "reason": f"VIX close for {gone} missing at the freeze"}]


def test_no_number_without_exactly_one_unchanged_fit(doc, tmp_path):
    with pytest.raises(live_run.NotReady, match="has not run"):
        pc.read_fit(tmp_path)
    folder = pc.preclose_dir(tmp_path)
    path = pc.write_fit(doc, folder)
    assert pc.read_fit(tmp_path)[0] == json.loads(path.read_text())
    body = path.read_text()
    path.write_text(body.replace('"tie"', '"tie "') + " ")
    with pytest.raises(live_run.NotReady, match="not the file it was"):
        pc.read_fit(tmp_path)
    path.write_text(body)
    (folder / "preclose-000000000000.json").write_text("{}")
    with pytest.raises(live_run.NotReady, match="one at a time"):
        pc.read_fit(tmp_path)


def test_the_run_without_a_fit_says_so_and_stops_before_the_store(tmp_path, monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    out = tmp_path / "r.json"
    args = ["live", "--home", str(tmp_path), "--day", str(DAY), "--prior", str(PRIOR), "--out", str(out)]
    assert pc.main(args) == live_run.NOT_READY
    assert json.loads(out.read_text())["ready"] is False
