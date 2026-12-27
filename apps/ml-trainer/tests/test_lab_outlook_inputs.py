"""The inputs the live outlook reads, and the corrected version taken into use (reading 68)."""

from __future__ import annotations

import datetime as dt
import json
from dataclasses import replace

import numpy as np
import pytest

from lab import outlook_corrected as oc
from lab import outlook_discovery as disc
from lab import outlook_inputs as oi
from lab import outlook_live as lv
from lab import outlook_live_model as lm
from lab import outlook_model as m
from lab import outlook_preclose as pre
from tests.test_lab_outlook_corrected import bar, write
from tests.test_lab_outlook_features import _cut, _inputs
from tests.test_lab_outlook_live import series_of, world

#: Ends on 2026-04-28, so the next session is in the same month.
DAYS = 328


class Conn:
    """No table is read through it but the member list's unpriced periods."""

    periods: tuple = ()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def execute(self, sql, _params=()):
        assert sql == "set default_transaction_read_only = on" or "lab.membership" in sql, sql
        return type("R", (), {"fetchall": lambda _s, r=self.periods: list(r)})()


def passed(home, **more):
    """The version's check as ``check --refit`` leaves it when it passes."""
    root = oi.ol.outlook_dir(home) / "corrected-1"
    doc = {"manifest_sha256": oc.sha_of(root / "manifest.json"), "within_t3": True, "beyond": 0, "published_changes_of_side": []}
    (root / "check.json").write_text(json.dumps(doc | more))


def take(home, *more):
    return oi.main(["use", "--home", str(home), "--version", "corrected-1", *more])


def corrected_lake(full, correct):
    lake = replace(full, **{k: getattr(full, k).copy() for k in ("O", "C", "R")}, member={k: v.copy() for k, v in full.member.items()})
    correct(lake.days, lake.O, lake.C, lake.R, lake.member, lake.symbol_on, {k: [(lake.days[0], None, s)] for k, s in enumerate(lake.symbol)})
    return lake


@pytest.fixture
def files(tmp_path, monkeypatch):
    """A home with the stored inputs, the corrections' files, and loaders that answer from memory."""
    _, full, dates, official, vix, pm = world(DAYS)
    inp = _inputs(full, dates, official, vix, pm)
    home = tmp_path / "home"
    outlook = home / "lab" / "ml" / "outlook"
    oc.of.write(oc.of.build(inp), outlook / "features" / "v1", None, oc.of.build_history(inp))
    precommit = tmp_path / "precommit.json"
    precommit.write_text("{}")
    sha = oc.sha_of(precommit)
    lm.live_dir(home).mkdir(parents=True)
    lm.live_path(home, sha).write_text(json.dumps({"series": {}, "model_version": m.MODEL_VERSION}))
    m.wf_outputs(lm.live_dir(home), sha)["result"].write_text('{"series": {}}')
    disc.discovery_dir(home).mkdir(parents=True, exist_ok=True)
    (disc.discovery_dir(home) / "stage3.json").write_text("{}")
    fit = {"code_version": pre.CODE_VERSION, "label": "co", "fit_through": "2024-12-31", "indexes": {}}
    pre.write_fit(fit, pre.preclose_dir(home))

    def load(_conn, _events, through=None, correct=None, next_day=None, **_how):
        """``next_day``: the store as it stood before that session."""
        lake = _cut(full, dates.index(next_day)) if next_day else full
        got = _inputs(lake, dates, official, vix, pm, through=through, next_day=next_day, ah=inp.afterhours, vx=inp.vx) if next_day else inp
        return got if correct is None else replace(got, lake=corrected_lake(lake, correct))

    import psycopg

    monkeypatch.setattr(psycopg, "connect", lambda *a, **k: Conn())
    monkeypatch.setenv("DATABASE_URL", "x")
    monkeypatch.setattr(oc.of, "load_inputs", load)
    monkeypatch.setattr(oc, "fit_models", lambda *a, **k: {})
    monkeypatch.setattr(oc, "fit_both", lambda jobs: {n: {"models": {}, "preclose": {"indexes": {}}} for n in jobs})
    monkeypatch.setattr(pre, "build_fit", lambda _data: dict(fit))
    monkeypatch.setattr(m, "code_commit", lambda _dir: ("c0ffee" * 7, True))
    events = tmp_path / "events.json"
    events.write_text("{}")
    rows = [bar("S3", dates[t], a, float(full.R[3, t]) * (1.1 if t % 2 else 1.0)) for t in range(40, 60) for a in ("raw", "all")]
    rows += [bar("CB.2016", dates[t], a, 60.0 + t) for t in range(20, 100) for a in ("raw", "all")]
    daily = write(tmp_path / "daily.csv", rows)
    minutes = write(tmp_path / "m.csv", [{"ticker": "S3", "day": dates[41], "minute": t, "close": c, "volume": 5} for t, c in ((300, 71.0), (574, 72.0))])
    shares = write(tmp_path / "s.csv", [{"ticker": "CB.2016", "filed": dates[21], "shares": 4e8, "source": "10-Q"}])
    given = ["--events", str(events), "--precommit", str(precommit), "--daily", str(daily), "--minutes", str(minutes), "--shares", str(shares),
             "--period", f"spx:CB.2016:{dates[20]}:{dates[100]}", "--remove", f"S5:{dates[0]}:{dates[30]}"]
    return home, given, full, dates, official, vix


def test_without_the_pointer_every_name_and_folder_is_the_one_before(tmp_path):
    v = oi.in_force(tmp_path)
    outlook = tmp_path / "lab" / "ml" / "outlook"
    assert (v.version, v.suffix, v.meta, v.corrections()) == (None, "", {}, None)
    assert v.features_dir == outlook / "features" / "v1" and v.model_dir == lm.live_dir(tmp_path)
    assert v.preclose_dir == pre.preclose_dir(tmp_path) and v.versions_dir == outlook / "versions"
    assert lv.version_name(dt.date(2026, 12, 29), v.suffix) == lv.version_name(dt.date(2026, 12, 29))
    v.check("anything")  # nothing of its own to hold it to
    assert oi.show(tmp_path) == "The outlook reads the stored inputs."


def test_the_version_is_built_beside_the_live_files_and_changes_nothing_until_it_is_taken(files, tmp_path):
    home, given, _full, dates, *_ = files
    outlook = oi.ol.outlook_dir(home)
    before = {p: p.read_bytes() for p in home.rglob("*") if p.is_file()}
    assert oi.main(["build", "--home", str(home), *given]) == 0
    after = {p: p.read_bytes() for p in home.rglob("*") if p.is_file()}
    assert {p: b for p, b in after.items() if p in before} == before
    folder = outlook / "corrected-1"
    assert {p for p in after if p not in before} == set(folder.rglob("*")) - {folder / "features", folder / "versions"}
    assert oi.in_force(home).version is None and pre.read_fit(home)[0]["code_version"] == pre.CODE_VERSION

    # Every part has a name of its own.
    manifest = json.loads((folder / "manifest.json").read_text())
    assert json.loads((folder / "features" / "manifest.json").read_text())["feature_version"] == "outlook-features 2, corrected 1"
    live = json.loads(next(folder.glob("live-*.json")).read_text())
    assert live["model_version"] == "outlook-model 3, corrected 1" and live["code_commit"] == "c0ffee" * 7
    month = next((folder / "versions").iterdir())
    assert month.name == f"{lv.version_name(oc.of.next_session(dates[-1]))}-corrected-1.json" and json.loads(month.read_text())["version"] == month.stem
    assert set(manifest["made_from"]) == {"daily.csv", "m.csv", "s.csv"} and manifest["corrections"]["added_to_the_lake"] == ["CB.2016"]
    assert manifest["corrections"]["removed"]["S5"]["days"] == 30
    with pytest.raises(SystemExit, match="built once"):
        oi.main(["build", "--home", str(home), *given])

    # Taken into use, and back.
    passed(home)
    assert take(home) == 0
    v = oi.in_force(home)
    assert (v.version, v.suffix, v.meta) == ("corrected-1", "-corrected-1", {"inputs": "corrected-1"})
    doc, sha = pre.read_fit(home, v)
    number = pre.live({**doc, "indexes": {i: {"chosen": "base", "fit": {"base": 0.55}} for i in oi.ol.INDEXES}}, sha, {}, dt.date(2026, 12, 30),
                      dt.date(2026, 12, 29), dt.datetime(2026, 12, 29, 20, 50, tzinfo=dt.timezone.utc))
    assert number["push"]["version"] == f"preclose-2-{sha[:12]}" and number["push"]["codeVersion"] == "index-outlook-preclose 2"
    assert lv.live_model_file(home, v.model_dir)[0].parent == folder
    assert oi.main(["use", "--home", str(home), "--version", "stored"]) == 0
    assert oi.in_force(home).version is None and {p: p.read_bytes() for p in before} == before
    assert [json.loads(line)["version"] for line in (outlook / "inputs_ledger.jsonl").read_text().splitlines()] == ["corrected-1", "stored"]


def test_a_changed_or_missing_file_gives_no_number_and_never_the_stored_one(files):
    home, given, *_ = files
    oi.main(["build", "--home", str(home), *given])
    passed(home)
    take(home)
    folder = oi.ol.outlook_dir(home) / "corrected-1"
    corrections = folder / "corrections.json"
    held = corrections.read_text()
    corrections.write_text(held + " ")
    with pytest.raises(lv.NotReady, match=r"corrections.json is not the file"):
        oi.in_force(home).corrections()
    with pytest.raises(SystemExit, match="is not the file"):
        take(home)
    corrections.write_text(held)
    live = next(folder.glob("live-*.json"))
    live.write_text("{}")
    assert lv.model_numbers(None, home, None, dt.date(2026, 12, 29), dt.date(2026, 12, 28), "close", oi.in_force(home))[:3] == (
        None, None, f"corrected-1/{live.name} is not the file the version was built with")
    (folder / "manifest.json").write_text("{}")
    with pytest.raises(lv.NotReady, match="not the one taken into use"):
        oi.in_force(home)
    (folder / "manifest.json").unlink()
    with pytest.raises(lv.NotReady, match="missing"):
        oi.in_force(home)


def test_the_live_lake_is_the_tables_and_the_months_fit_is_the_built_one(files, tmp_path, monkeypatch):
    """The snapshot loads its lake with the corrections the table was built on: the same rows, the
    same weights, and the same baselines for the month."""
    home, given, full, dates, official, vix = files
    oi.main(["build", "--home", str(home), *given])
    v = oi.built(home, "corrected-1")
    seen = {}

    def load_lake(_conn, through, next_day=None, correct=None):
        seen["args"] = (through, next_day)
        cut = _cut(full, dates.index(next_day))
        return corrected_lake(cut, correct) if correct else cut

    monkeypatch.setattr(oi.ol, "load_lake", load_lake)
    lake, fix = oi.load_lake(Conn(), v, str(dates[-2]), dates[-1])
    inp = oi.load_inputs(Conn(), v, {}, dates[-2], next_day=dates[-1])
    assert seen["args"] == (str(dates[-2]), dates[-1]) and lake.symbol[-1] == "CB.2016"
    for a, b in ((lake.R, inp.lake.R), (lake.C, inp.lake.C), (lake.SH, inp.lake.SH), (lake.member["spx"], inp.lake.member["spx"])):
        assert np.array_equal(a, b, equal_nan=True)
    assert fix is not None and inp.premarket[dates[41]]["S3"] == (1, 71.0, 72.0) and "S3" not in inp.premarket[dates[42]]
    untouched, none = oi.load_lake(Conn(), oi.InputSet(home), str(dates[-2]), dates[-1])
    assert none is None and len(untouched.ids) == len(full.ids)

    built = json.loads(next(v.versions_dir.iterdir()).read_text())
    pm = _inputs(full, dates, official, vix, world(DAYS)[5]).premarket
    got = lv.snapshot(lake, series_of(official, vix), {}, set(), dates[-1], dates[-2], "close", tmp_path / "scratch",
                      dt.datetime(2026, 4, 28, 1, 30, tzinfo=dt.timezone.utc), all_premarket=lambda: {d: fix.premarket_of(d, r) for d, r in pm.items()},
                      suffix=v.suffix)
    assert got["push"]["version"].endswith("-corrected-1") and got["push"]["codeVersion"] == oi.ol.CODE_VERSION
    assert got["push"]["version"] == built["version"] and got["version"]["fit_through"] == built["fit_through"] == "2026-03-31"
    assert json.loads(json.dumps(got["version"]["indexes"])) == built["indexes"]
    stored = lv.snapshot(untouched, series_of(official, vix), {}, set(), dates[-1], dates[-2], "close", tmp_path / "scratch",
                         dt.datetime(2026, 4, 28, 1, 30, tzinfo=dt.timezone.utc), all_premarket=lambda: pm)
    assert not stored["push"]["version"].endswith("corrected-1") and stored["version"]["indexes"] != got["version"]["indexes"]


def test_members_that_do_not_fit_the_list_make_a_snapshot_wait_with_the_reason(files, monkeypatch):
    home, given, full, dates, *_ = files
    oi.main(["build", "--home", str(home), *given])
    v = oi.built(home, "corrected-1")

    def other_list(_conn, _through, next_day=None, correct=None):
        lake = corrected_lake(replace(full, member={k: np.zeros_like(x) for k, x in full.member.items()}), correct)
        return lake

    monkeypatch.setattr(oi.ol, "load_lake", other_list)
    with pytest.raises(lv.NotReady, match="do not fit the store's member list: S5"):
        oi.load_lake(Conn(), v, str(dates[-2]), dates[-1])


def test_the_built_version_is_held_to_the_refit_within_t3(files, tmp_path, capsys):
    home, given, *_ = files
    refit = tmp_path / "refit"
    assert oc.main(["--home", str(home), *given, "--sessions", "10", "--out", str(refit)]) == 0
    oi.main(["build", "--home", str(home), *given])
    capsys.readouterr()
    assert oi.main(["check", "--home", str(home), "--refit", str(refit)]) == 0
    said = capsys.readouterr().out
    assert "the same as the refit" in said and "equal to the refit's: yes" in said and "exact: yes" in said and "PASSES" in said
    assert "Changes of side: 0 published" in said
    assert take(home) == 0  # the passed check opens it, and the ledger keeps the check
    entry = json.loads((oi.ol.outlook_dir(home) / "inputs_ledger.jsonl").read_text().splitlines()[-1])
    assert entry["check"]["within_t3"] is True and entry["check"]["exact"] is True and entry["check"]["refit"] == str(refit)
    assert entry["check"]["manifest_sha256"] == entry["manifest_sha256"]
    oi.main(["use", "--home", str(home), "--version", "stored"])

    # A refit that says something else stops it, and so does a published number on another side.
    fits = json.loads((refit / "fits.json").read_text())
    fits["corrected"]["month"]["indexes"]["spx"]["base"]["cc"] += 0.02
    (refit / "fits.json").write_text(json.dumps(fits))
    assert oi.main(["check", "--home", str(home), "--refit", str(refit)]) == 1
    said = capsys.readouterr().out
    with pytest.raises(SystemExit, match="did not pass its check"):
        take(home)
    assert "STOPS" in said and "spx-cc-close base" in said and "1 apart by over 0.1%" in said and "ANOTHER MONTH" not in said

    # Built after a month's end it has other baselines than the refit: said, not hidden.
    fits["corrected"]["month"]["fit_through"] = "2026-02-27"
    (refit / "fits.json").write_text(json.dumps(fits))
    assert oi.main(["check", "--home", str(home), "--refit", str(refit)]) == 1
    assert "ANOTHER MONTH: the refit's baselines end 2026-02-27, the version's 2026-03-31" in capsys.readouterr().out


def test_a_published_number_on_the_other_side_stops_for_the_owner(files, tmp_path, capsys, monkeypatch):
    home, given, *_ = files
    refit = tmp_path / "refit"
    oc.main(["--home", str(home), *given, "--sessions", "10", "--out", str(refit)])
    oi.main(["build", "--home", str(home), *given])
    rows = (refit / "probabilities.csv").read_text().splitlines()
    head = rows[0].split(",")
    i = next(k for k, r in enumerate(rows) if ",spx-cc-preopen,premarket," in r)
    cells = dict(zip(head, rows[i].split(","), strict=True))
    rows[i] = ",".join((cells | {"stored": "0.51", "corrected": "0.49"}).values())
    (refit / "probabilities.csv").write_text("\n".join(rows) + "\n")
    monkeypatch.setattr(oi, "published", lambda *_: {("spx-cc-preopen", "premarket"): "leads"})
    capsys.readouterr()
    assert oi.main(["check", "--home", str(home), "--refit", str(refit)]) == 1
    said = capsys.readouterr().out
    assert "Changes of side: 1 published" in said and "stop for the reviewer and the owner" in said
    with pytest.raises(SystemExit, match=r"1 published number.*0.5100 -> 0.4900.*--accept-sides"):
        take(home)
    assert take(home, "--accept-sides", "the reviewer and the owner, 2026-12-28") == 0
    entry = json.loads((oi.ol.outlook_dir(home) / "inputs_ledger.jsonl").read_text().splitlines()[-1])
    assert entry["check"]["sides_accepted"] == "the reviewer and the owner, 2026-12-28"


def test_the_published_numbers_are_the_leads_and_the_shown_models():
    models = {"spx-cc-preopen": {"snapshot": "preopen", "best_baseline": "premarket", "champion": "logistic"},
              "spx-co-close": {"snapshot": "close", "best_baseline": "vix", "champion": "logistic"}}
    assert oi.published(models, {"indexes": {"spx": {"chosen": "vix"}}}) == {
        ("spx-cc-preopen", "premarket"): "leads", ("spx-cc-preopen", "model logistic"): "shown model", ("spx-co-preclose", "vix"): "leads"}


def test_the_monthly_table_is_rebuilt_on_the_same_corrections_beside_the_versions_own(files):
    home, given, *_ = files
    oi.main(["build", "--home", str(home), *given])
    v = oi.built(home, "corrected-1")
    assert v.newest_table == v.features_dir and oi.InputSet(home).newest_table == oi.InputSet(home).features_dir
    own = {p: p.read_bytes() for p in v.root.rglob("*") if p.is_file()}
    events = given[given.index("--events") + 1]
    assert oi.main(["table", "--home", str(home), "--events", events]) == 0
    assert v.newest_table == v.root / "features-latest" and {p: p.read_bytes() for p in own} == own
    assert disc.load(v.newest_table).inputs["features_sha256"] == disc.load(v.features_dir).inputs["features_sha256"]
    passed(home)
    take(home)  # its own files are still the ones it was built with
    events_arg = ["--home", str(home), "--events", events]
    assert oi.main(["table", *events_arg]) == 0


def test_a_live_row_is_the_corrected_tables_row(files):
    """What the live runs read on the corrected inputs is what the corrected table holds for the day,
    and the check would see it if they read the stored ones."""
    home, given, _full, dates, *_ = files
    oi.main(["build", "--home", str(home), *given])
    v = oi.built(home, "corrected-1")
    table, days = disc.load(v.features_dir), [dates[80], dates[-1]]
    report = lm.parity(Conn(), {}, table, None, days, v)
    assert report["passed"] and report["data_drift"] == "none" and report["identical"] == 2
    assert not lm.parity(Conn(), {}, table, None, days)["passed"]


def test_a_frozen_snapshot_is_rebuilt_on_the_inputs_it_was_made_with(files, monkeypatch):
    home, given, _full, dates, *_ = files
    oi.main(["build", "--home", str(home), *given])
    live = next((oi.ol.outlook_dir(home) / "corrected-1").glob("live-*.json"))
    day, prior = dates[-1], dates[-2]
    seen = []

    def reconciled(_doc, _frozen, _built, _day):
        return {"columns_differ": 0}

    def load(_conn, v, *_a, **_k):
        seen.append(v.version)

    monkeypatch.setattr(oi.ol, "load_series", lambda *_: {n: {prior: 1.0} for n in ("spx", "ndx", "vix")})
    monkeypatch.setattr(oi, "load_inputs", load)
    monkeypatch.setattr(oc.of, "build", lambda *_a, **_k: None)
    monkeypatch.setattr(lm, "reconcile", reconciled)

    def frozen(path, **more):
        model = {"series": {"x": 1}, "file": path.name, "sha256": oc.sha_of(path), **more}
        return type("C", (), {"execute": lambda *_: type("R", (), {"fetchone": lambda _s: ({"model": model}, {})})()})()

    # The stored inputs are in use, the snapshot was made with the corrected ones; then the reverse.
    assert lv.reconcile_stage(frozen(live, inputs="corrected-1"), home, None, day, prior, "preopen")["result"] == {"columns_differ": 0}
    passed(home)
    take(home)
    stored = next(lm.live_dir(home).glob("live-*.json"))
    assert lv.reconcile_stage(frozen(stored), home, None, day, prior, "preopen")["result"] == {"columns_differ": 0}
    assert seen == ["corrected-1", None]


def test_no_version_goes_into_use_without_a_passed_check_of_its_own_manifest(files):
    home, given, *_ = files
    oi.main(["build", "--home", str(home), *given])
    check = oi.ol.outlook_dir(home) / "corrected-1" / "check.json"
    with pytest.raises(SystemExit, match="has not been checked"):
        take(home)
    passed(home, manifest_sha256="0" * 64)
    with pytest.raises(SystemExit, match="another manifest"):
        take(home)
    passed(home, within_t3=False, beyond=3)
    with pytest.raises(SystemExit, match="did not pass its check: 3 probabilities"):
        take(home, "--accept-sides", "no word covers this")
    check.write_text("{")
    with pytest.raises(SystemExit, match="check.json cannot be read"):
        take(home)
    assert oi.in_force(home).version is None and not (oi.ol.outlook_dir(home) / "inputs_ledger.jsonl").exists()
    assert oi.main(["use", "--home", str(home), "--version", "stored"]) == 0  # going back needs none


@pytest.mark.parametrize("held", ["", "{", "[]", "null", '{"version": "corrected-1"}', "\x00\x01"])
def test_an_unreadable_file_of_which_inputs_are_in_use_gives_no_number_with_the_reason(tmp_path, monkeypatch, held):
    home, out = tmp_path / "home", tmp_path / "r.json"
    folder = oi.ol.outlook_dir(home)
    folder.mkdir(parents=True)
    (folder / "inputs.json").write_text(held)
    with pytest.raises(lv.NotReady, match="inputs.json cannot be read"):
        oi.in_force(home)
    # The 15:50 run writes the reason down, as in every other case without a number.
    monkeypatch.setenv("DATABASE_URL", "x")
    assert pre.main(["live", "--home", str(home), "--day", "2026-12-30", "--prior", "2026-12-29", "--out", str(out)]) == lv.NOT_READY
    said = json.loads(out.read_text())
    assert said["ready"] is False and "inputs.json cannot be read" in said["reason"]
    # The way back does not depend on reading it.
    assert oi.main(["use", "--home", str(home), "--version", "stored"]) == 0 and oi.in_force(home).version is None


def test_an_unreadable_manifest_gives_no_number(files):
    home, given, *_ = files
    oi.main(["build", "--home", str(home), *given])
    (oi.ol.outlook_dir(home) / "corrected-1" / "manifest.json").write_text("{")
    with pytest.raises(lv.NotReady, match="manifest.json cannot be read"):
        oi.named(home, "corrected-1")
