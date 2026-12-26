"""Which inputs the live outlook reads: the stored ones, or a version built on corrected member bars
(spec reading 68; adopted by the owner, 2026-12-26).

    python -m lab.outlook_inputs build --home H --events F --precommit FILE --daily FILE --minutes FILE --shares FILE
        [--ticker T ...] [--remove TICKER:FROM:TO ...] [--period INDEX:TICKER:FROM:TO ...]
    python -m lab.outlook_inputs check --home H --refit FOLDER
    python -m lab.outlook_inputs use   --home H --version corrected-1|stored
    python -m lab.outlook_inputs show  --home H
    python -m lab.outlook_inputs table --home H --events F

Without ``lab/ml/outlook/inputs.json`` every run reads what it always read: the feature table v1, its
live models, the 15:50 fit and the month's baselines, under their own names. ``use`` writes that file
and a line of the ledger, so taking the corrected version is one step, and so is going back. It takes
a version only after ``check`` has passed for that manifest. An unreadable file gives no number.

``build`` makes the corrected version in a folder of its own, ``lab/ml/outlook/corrected-1``: the
corrections themselves (``corrections.json``), the feature table, the live models, the 15:50 fit and
the month's baselines, each fitted as reading 66's trial fits them, with the settings, choices and
calibration already in force. ``manifest.json`` holds every file's hash, and ``inputs.json`` the
manifest's: a run whose corrections or fit have changed gives no number. ``check`` holds the version to a trial's refit
(``lab.outlook_corrected``) within T3 on the trial's own sessions, and lists from the trial how far
every published number moves from today's and which change side. ``table`` is the monthly rebuild of
the feature table on the same corrections, for the checks that compare later sessions with it.

The live runs then load the lake with the same corrections, so the day's row and the month's
baselines are read the way the table was. The outcome runs are not touched: they read one session's
bars, and no correction is that new.
"""

from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import hashlib
import json
import os
import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lab import outlook as ol
from lab.outlook_live import NotReady

if TYPE_CHECKING:
    from lab import outlook_corrected as oc
    from lab import outlook_features as of

POINTER = "inputs.json"
STORED = "stored"
#: The one corrected version there is. Other files, members or share counts are another version.
VERSION, NAME = "corrected-1", "corrected 1"
#: The names its parts carry, so no record mixes them up with the stored ones.
PRECLOSE_CODE = "index-outlook-preclose 2"
LATER_TABLE = "features-latest"
CORRECTIONS, MANIFEST = "corrections.json", "manifest.json"
#: The last ``check`` of the version: ``use`` takes none into use without a passed one of its manifest.
CHECK = "check.json"


def sha_of(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


@dataclass(frozen=True)
class InputSet:
    home: Path
    #: None: the stored inputs, as before this version existed.
    version: str | None = None
    #: The corrected version's own files and their hashes.
    files: dict[str, str] = dataclasses.field(default_factory=dict)
    #: Where the version is while it is being built.
    folder: Path | None = None

    @property
    def root(self) -> Path:
        return self.folder or ol.outlook_dir(self.home) / (self.version or "")

    @property
    def features_dir(self) -> Path:
        return self.root / "features" if self.version else ol.outlook_dir(self.home) / "features" / "v1"

    @property
    def newest_table(self) -> Path:
        """The table for checks of later sessions: the monthly rebuild, once there is one. The version's
        own table never changes: its fits were made on it."""
        later = self.root / LATER_TABLE
        return later if self.version and (later / MANIFEST).exists() else self.features_dir

    @property
    def model_dir(self) -> Path:
        if self.version:
            return self.root
        from lab import outlook_live_model as lm

        return lm.live_dir(self.home)

    @property
    def preclose_dir(self) -> Path:
        return self.root if self.version else ol.outlook_dir(self.home) / "preclose"

    @property
    def versions_dir(self) -> Path:
        return self.root / "versions" if self.version else ol.outlook_dir(self.home) / "versions"

    @property
    def suffix(self) -> str:
        """What the month's baselines carry after their name."""
        return f"-{self.version}" if self.version else ""

    @property
    def meta(self) -> dict[str, str]:
        """Beside a model's numbers in the record; nothing for the stored inputs."""
        return {"inputs": self.version} if self.version else {}

    def check(self, name: str) -> None:
        """The file is the one the version was built with."""
        if not self.version:
            return
        path = self.root / name
        if name not in self.files or not path.exists() or sha_of(path.read_bytes()) != self.files[name]:
            raise NotReady(f"{self.version}/{name} is not the file the version was built with")

    def corrections(self) -> oc.Corrections | None:
        """A fresh copy for one lake (applying them notes what they changed)."""
        if not self.version:
            return None
        self.check(CORRECTIONS)
        return unpack(json.loads((self.root / CORRECTIONS).read_text()))


def pointer(home: Path) -> Path:
    return ol.outlook_dir(home) / POINTER


def built(home: Path, version: str, manifest_sha: str | None = None) -> InputSet:
    """A version by its manifest, which must be the one named."""
    path = ol.outlook_dir(home) / version / MANIFEST
    body = path.read_bytes() if path.exists() else b""
    if not body or (manifest_sha is not None and sha_of(body) != manifest_sha):
        raise NotReady(f"{version}/{MANIFEST} is {'not the one taken into use' if body else 'missing'}")
    try:
        return InputSet(home, version, dict(json.loads(body)["files"]))
    except (ValueError, KeyError, TypeError) as e:
        raise NotReady(f"{version}/{MANIFEST} cannot be read: {type(e).__name__}: {e}") from e


def in_force(home: Path) -> InputSet:
    """What the live runs read now. A version that is named but not whole gives no number: a run
    never goes back to the stored inputs by itself."""
    path = pointer(home)
    if not path.exists():
        return InputSet(home)
    try:
        doc = json.loads(path.read_text())
        version, manifest_sha = str(doc["version"]), str(doc["manifest_sha256"])
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise NotReady(f"{POINTER} cannot be read, so the inputs in use are not known: {type(e).__name__}: {e}") from e
    return built(home, version, manifest_sha)


def named(home: Path, version: str | None) -> InputSet:
    """The inputs a frozen snapshot says it was made with (None: the stored ones)."""
    return built(home, version) if version else InputSet(home)


# ---------------------------------------------------------------------------
# The corrections, kept as the runs read them


def pack(c: oc.Corrections) -> dict[str, Any]:
    return {
        "daily": {t: {str(d): list(v) for d, v in sorted(by.items())} for t, by in sorted(c.daily.items())},
        "premarket": {t: {str(d): list(v) for d, v in sorted(by.items())} for t, by in sorted(c.premarket.items())},
        "shares": {t: [[str(d), v] for d, v in rows] for t, rows in sorted(c.shares.items())},
        "remove": [[t, str(a), str(b)] for t, a, b in c.remove],
        "periods": [[i, t, str(a), str(b) if b else None] for i, t, a, b in c.periods],
    }


def unpack(doc: dict[str, Any]) -> oc.Corrections:
    from lab import outlook_corrected as oc

    day = dt.date.fromisoformat
    return oc.Corrections(
        daily={t: {day(d): (v[0], v[1], v[2]) for d, v in by.items()} for t, by in doc["daily"].items()},
        premarket={t: {day(d): (v[0], v[1], v[2]) for d, v in by.items()} for t, by in doc["premarket"].items()},
        shares={t: [(day(d), v) for d, v in rows] for t, rows in doc["shares"].items()},
        remove=[(t, day(a), day(b)) for t, a, b in doc["remove"]],
        periods=[(i, t, day(a), day(b) if b else None) for i, t, a, b in doc["periods"]],
    )


def load_inputs(conn: Any, v: InputSet | None, events: dict[str, set[dt.date]], through: dt.date | None = None, **how: Any) -> of.Inputs:
    """``outlook_features.load_inputs`` on the inputs of ``v``."""
    from lab import outlook_corrected as oc
    from lab import outlook_features as of

    fix = v.corrections() if v else None
    if fix is None:
        return of.load_inputs(conn, events, through, **how)
    try:
        inp = of.load_inputs(conn, events, through, correct=fix.apply, **how)
        return fix.complete(inp, oc.unpriced_periods(conn, fix.missing()))
    except SystemExit as e:
        raise NotReady(f"the corrected members do not fit the store's member list: {e}") from e


def load_lake(conn: Any, v: InputSet, through: str, next_day: dt.date) -> tuple[ol.Lake, oc.Corrections | None]:
    """The snapshot's lake on the inputs of ``v``, and the corrections that made it (for the
    pre-market of a day a version is fitted on)."""
    from lab import outlook_corrected as oc
    from lab import outlook_features as of

    fix = v.corrections()
    if fix is None:
        return of.filed_counts_only(ol.load_lake(conn, through, next_day=next_day)), None
    try:
        lake = of.filed_counts_only(ol.load_lake(conn, through, next_day=next_day, correct=fix.apply))
        return fix.complete_lake(lake, oc.unpriced_periods(conn, fix.missing())), fix
    except SystemExit as e:
        raise NotReady(f"the corrected members do not fit the store's member list: {e}") from e


# ---------------------------------------------------------------------------
# Building the version


def month_version(inp: of.Inputs, suffix: str) -> dict[str, Any]:
    """The baselines the next session's snapshot would fit first (``outlook_live.snapshot``)."""
    from lab import outlook_features as of
    from lab import outlook_live as lv

    dates = inp.lake.dates
    day = of.next_session(dates[-1])
    through = lv.month_end_before(day)
    events = set().union(*inp.events.values()) if inp.events else set()
    return {
        "version": lv.version_name(day, suffix), "code_version": ol.CODE_VERSION, "fit_through": str(through),
        "fitted_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "indexes": {i: lv.fit_baselines([d for d in lv.index_context(inp.lake, i, inp.series, events, dates[-2])["history"](inp.premarket) if d.day <= through])
                    for i in ol.INDEXES},
    }


def corrected_table(v: InputSet, events: Path, folder: Path) -> tuple[dict[str, Any], of.Inputs, oc.Corrections]:
    """The feature table on the version's corrections and the store as it is now, read only."""
    import psycopg

    from lab import outlook_corrected as oc
    from lab import outlook_features as of

    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        conn.execute("set default_transaction_read_only = on")
        applied = v.corrections()
        assert applied is not None
        inp = of.load_inputs(conn, of.load_events(events), correct=applied.apply)
        inp = applied.complete(inp, oc.unpriced_periods(conn, applied.missing()))
    return of.write(of.build(inp), folder, None, of.build_history(inp), version=f"{of.FEATURE_VERSION}, {NAME}"), inp, applied


def table(home: Path, events: Path) -> int:
    """The monthly rebuild (reading 51), for ``table-diff`` and ``parity``; no fit reads it."""
    v = built(home, VERSION)
    work = v.root / f".building-{LATER_TABLE}"
    shutil.rmtree(work, ignore_errors=True)
    made, _, _ = corrected_table(v, events, work)
    shutil.rmtree(v.root / LATER_TABLE, ignore_errors=True)
    work.rename(v.root / LATER_TABLE)
    print(f"{VERSION}: table through {made['last']}, sha256 {made['data_sha256']}, in {v.root / LATER_TABLE}")
    return 0


def build(a: argparse.Namespace, home: Path) -> int:
    from lab import outlook_corrected as oc
    from lab import outlook_discovery as disc
    from lab import outlook_live_model as lm
    from lab import outlook_model as m
    from lab import outlook_preclose as pre

    t0 = time.time()
    folder = ol.outlook_dir(home) / VERSION
    if folder.exists():
        raise SystemExit(f"{folder} is there already: a version is built once")
    code = m.code_commit(Path(__file__).resolve().parent.parent)
    if not code[1]:
        raise SystemExit(f"the trainer's files differ from commit {code[0][:12]}; a version names a clean commit")
    daily, minutes, shares = (Path(f).expanduser() for f in (a.daily, a.minutes, a.shares))
    precommit = Path(a.precommit).expanduser()
    pc_bytes = precommit.read_bytes()
    pc_sha, pc = sha_of(pc_bytes), json.loads(pc_bytes)
    stage3 = json.loads((disc.discovery_dir(home) / "stage3.json").read_text())
    wf_doc = json.loads(m.wf_outputs(lm.live_dir(home), pc_sha)["result"].read_text())
    v1 = json.loads((InputSet(home).features_dir / MANIFEST).read_text())
    fix = oc.read_corrections(daily, minutes, a.remove, shares, a.ticker, a.period)
    done, folder = folder, folder.with_name(f".building-{VERSION}")
    shutil.rmtree(folder, ignore_errors=True)  # what a build that stopped left behind
    folder.mkdir(parents=True)

    def keep(name: str, doc: Any) -> str:
        body = (json.dumps(doc, indent=1, sort_keys=True, default=m._plain) + "\n").encode()
        (folder / name).write_bytes(body)
        return sha_of(body)

    files = {CORRECTIONS: keep(CORRECTIONS, pack(fix))}
    v = InputSet(home, VERSION, files, folder)
    table, inp, applied = corrected_table(v, Path(a.events), v.features_dir)
    for name in ("features.parquet", "history.parquet", MANIFEST):
        if (v.features_dir / name).exists():
            files[f"features/{name}"] = sha_of((v.features_dir / name).read_bytes())
    ol.emit(stage="corrected-inputs", part="table", seconds=round(time.time() - t0, 1))

    data = oc.as_v1(disc.load(v.features_dir), v1)
    live = lm.live_doc(oc.fit_models(data, pc, stage3, wf_doc), pc_sha, wf_doc, data) | {
        "model_version": f"{m.MODEL_VERSION}, {NAME}", "code_commit": code[0]}
    name = lm.live_path(home, pc_sha).name
    files[name] = keep(name, live)
    # As the runs read it back, so the check beside the file is of the file's own numbers.
    files[lm.fit_missing_path(folder, files[name]).name] = keep(lm.fit_missing_path(folder, files[name]).name, lm.fit_missing(data, live))
    before = pre.write_fit(pre.build_fit(data) | {"code_version": PRECLOSE_CODE}, folder)
    files[before.name] = sha_of(before.read_bytes())
    month = month_version(inp, v.suffix)
    v.versions_dir.mkdir()
    first = v.versions_dir / f"{month['version']}.json"
    first.write_text(json.dumps(month, indent=1))
    files[f"versions/{first.name}"] = sha_of(first.read_bytes())
    manifest = keep(MANIFEST, {
        "version": VERSION, "code_commit": code[0], "built_at": dt.datetime.now(dt.timezone.utc).isoformat(), "precommit_sha256": pc_sha,
        "made_from": {f.name: sha_of(f.read_bytes()) for f in (daily, minutes, shares)}, "corrections": applied.summary(),
        "members_without_a_weight": oc.without_a_weight(inp.lake), "features_sha256": table["data_sha256"],
        "history_sha256": table.get("history", {}).get("data_sha256"), "last_session": table["last"], "files": files,
    })
    folder.rename(done)
    print(f"{VERSION} built in {done}: table {table['data_sha256']} through {table['last']}")
    for name, sha in files.items():
        print(f"  {name}  sha256 {sha}")
    print(f"manifest sha256 {manifest}; not in use until `use --version {VERSION}`; {time.time() - t0:.0f} s")
    return 0


# ---------------------------------------------------------------------------
# Held to the trial's refit


def fits_in_use(v: InputSet) -> dict[str, Any]:
    """The fits of a version as ``outlook_corrected`` compares them."""
    from lab import outlook_live as lv
    from lab import outlook_preclose as pre

    path, reason = lv.live_model_file(v.home, v.model_dir)
    if path is None:
        raise SystemExit(f"{v.version or STORED}: {reason}")
    months = sorted(v.versions_dir.glob("baselines-*.json"))
    return {"models": json.loads(path.read_text())["series"], "preclose": pre.read_fit(v.home, v)[0], "month": json.loads(months[-1].read_text()) if months else None}


def published(models: dict[str, Any], preclose: dict[str, Any]) -> dict[tuple[str, str], str]:
    """The numbers a member sees: (series, source) -> what it is. The evening series stopped on
    2026-12-28 (reading 64)."""
    out = {}
    for key, s in models.items():
        if s["snapshot"] == "preopen":
            out[key, s["best_baseline"]] = "leads"
            out[key, f"model {s['champion']}"] = "shown model"
    for index, ix in preclose["indexes"].items():
        out[f"{index}-co-preclose", ix["chosen"]] = "leads"
    return out


def check(home: Path, refit: Path) -> int:
    from lab import outlook_corrected as oc
    from lab import outlook_discovery as disc
    from lab.tolerances import same_feature, same_probability, text

    v = built(home, VERSION)
    for name in v.files:
        v.check(name)
    manifest = json.loads((v.root / MANIFEST).read_text())
    report = json.loads((refit / "report.json").read_text())
    v1 = json.loads((InputSet(home).features_dir / MANIFEST).read_text())
    ours, theirs = fits_in_use(v), json.loads((refit / "fits.json").read_text())["corrected"]
    tables = {"ours": oc.as_v1(disc.load(v.features_dir), v1), "refit": oc.as_v1(disc.load(refit / "corrected"), v1)}
    first, last = report["sessions"]
    sources = {n: h for n, h in manifest["made_from"].items() if report["files"].get(n) != h}
    print(f"Files the version was made from: {'the same as the refit' if not sources and len(report['files']) == len(manifest['made_from']) else f'NOT the refit: {sources}'}")
    same_table = {k: tables["ours"].inputs.get(k) == tables["refit"].inputs.get(k) for k in ("features_sha256", "history_sha256")}
    print(f"Feature table equal to the refit's: {'yes' if all(same_table.values()) else 'no (the store has moved since, or holds another session)'}")
    until = {k: (f["month"] or {}).get("fit_through") for k, f in (("refit", theirs), ("ours", ours))}
    if until["refit"] != until["ours"]:
        print(f"ANOTHER MONTH: the refit's baselines end {until['refit']}, the version's {until['ours']}; rerun the refit trial as the reference, this is no failure of the version")

    def numbers(fits: dict[str, Any], data: disc.Data) -> dict[tuple[str, str, str], float]:
        days = [str(d) for d in data.frames["spx"].days]
        return {(r["day"], r["series"], r["source"]): r["p"] for r in oc.probabilities(fits, data, len(days) - days.index(first)) if r["day"] <= last}

    a, b = numbers(theirs, tables["refit"]), numbers(ours, tables["ours"])
    beyond = [k for k in sorted(a.keys() | b.keys()) if k not in a or k not in b or not same_probability(a[k], b[k])]
    largest = max((abs(a[k] - b[k]) for k in a.keys() & b.keys()), default=0.0)
    fa, fb = ({(s, k): x for s, d in oc.fitted_numbers(f).items() for k, x in d.items()} for f in (theirs, ours))
    moved = [k for k in sorted(fa.keys() | fb.keys()) if fa.get(k) != fb.get(k)]
    wide = [k for k in moved if not (isinstance(fa.get(k), float) and isinstance(fb.get(k), float) and same_feature(fa[k], fb[k]))]
    print(text("t3"))
    print(f"{'PASSES' if not beyond and a else 'STOPS'}  {len(a)} probabilities of {first} to {last} against the refit's; exact: {'yes' if a == b else 'no'}; "
          f"{len(beyond)} beyond tolerance, largest difference {100 * largest:.4f} points")
    for k in beyond[:20]:
        print(f"    {' '.join(k)}: {a.get(k)} -> {b.get(k)}")
    print(f"{len(fa)} fitted numbers; exact: {'yes' if not moved else 'no'}; {len(wide)} apart by over 0.1% (listed, not gated)")
    for k in wide[:20]:
        print(f"    {' '.join(k)}: {fa.get(k)} -> {fb.get(k)}")

    shown = published(ours["models"], ours["preclose"])
    changed, rows = [], []
    import csv

    with (refit / "probabilities.csv").open(newline="") as f:
        for r in csv.DictReader(f):
            what = shown.get((r["series"], r["source"]))
            if r["stored"] and r["corrected"]:
                p, q = float(r["stored"]), float(r["corrected"])
                if what:
                    rows.append((abs(q - p), what, r, p, q))
                if (p > 0.5) != (q > 0.5):
                    changed.append((what or "not shown", r, p, q))
    print(f"Published numbers, today's against corrected, {first} to {last} (from the refit):")
    for what in ("leads", "shown model"):
        got = [x for x in rows if x[1] == what]
        if got:
            d, _, r, p, q = max(got, key=lambda x: x[0])
            print(f"  {what}: {sum(x[0] > 0 for x in got)} of {len(got)} move, at most {100 * d:.2f} points ({r['series']} {r['source']} {r['day']}: {p:.4f} -> {q:.4f})")
    sides = [c for c in changed if c[0] != "not shown"]
    print(f"Changes of side: {len(sides)} published, {len(changed) - len(sides)} never shown")
    for what, r, p, q in changed:
        print(f"    {what}: {r['day']} {r['series']} {r['source']} {p:.4f} -> {q:.4f}")
    if sides:
        print("A PUBLISHED NUMBER CHANGES SIDE: stop for the reviewer and the owner before any install.")
    result = {
        "manifest_sha256": sha_of((v.root / MANIFEST).read_bytes()), "at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "refit": str(refit), "refit_report_sha256": sha_of((refit / "report.json").read_bytes()), "sessions": [first, last],
        "within_t3": bool(a) and not beyond, "exact": a == b, "probabilities": len(a), "beyond": len(beyond), "largest_points": round(100 * largest, 4),
        "published_changes_of_side": [f"{r['day']} {r['series']} {r['source']} {p:.4f} -> {q:.4f}" for _, r, p, q in sides],
    }
    (v.root / CHECK).write_text(json.dumps(result, indent=1) + "\n")
    return 0 if result["within_t3"] and not sides else 1


def checked(v: InputSet, accept_sides: str | None) -> dict[str, Any]:
    """The version's passed check, for the ledger; without one it is not taken into use. Published
    numbers on another side need the reviewer's and the owner's word, named in ``accept_sides``."""
    path = v.root / CHECK
    if not path.exists():
        raise NotReady(f"{v.version} has not been checked: run `check --refit` first")
    try:
        got = json.loads(path.read_text())
        mine, passed, sides = got["manifest_sha256"], got["within_t3"], got["published_changes_of_side"]
    except (ValueError, KeyError, TypeError) as e:
        raise NotReady(f"{v.version}/{CHECK} cannot be read: {type(e).__name__}: {e}") from e
    if mine != sha_of((v.root / MANIFEST).read_bytes()):
        raise NotReady(f"the check of {v.version} was of another manifest ({mine[:12]}): run `check --refit` again")
    if passed is not True:
        raise NotReady(f"{v.version} did not pass its check: {got.get('beyond')} probabilities beyond T3")
    if sides and not accept_sides:
        raise NotReady(f"{len(sides)} published number(s) change side ({'; '.join(sides[:5])}): needs the reviewer's and the owner's word, given with --accept-sides")
    return {**got, **({"sides_accepted": accept_sides} if sides else {})}


# ---------------------------------------------------------------------------


def show(home: Path) -> str:
    v = in_force(home)
    if not v.version:
        return "The outlook reads the stored inputs."
    doc = json.loads(pointer(home).read_text())
    return f"The outlook reads {v.version} since {doc['since']} (manifest sha256 {doc['manifest_sha256']})."


def use(home: Path, version: str, accept_sides: str | None = None) -> int:
    """Takes a checked version into use, or goes back to the stored inputs, which needs no check.
    Changes one small file."""
    path, now = pointer(home), dt.datetime.now(dt.timezone.utc).isoformat()
    if version == STORED:
        path.unlink(missing_ok=True)
        entry: dict[str, Any] = {"version": STORED, "since": now}
    else:
        v = built(home, version)
        for name in v.files:
            v.check(name)
        check_of = checked(v, accept_sides)
        entry = {"version": version, "manifest_sha256": sha_of((v.root / MANIFEST).read_bytes()), "since": now, "check": check_of}
        tmp = path.with_name(f".tmp-{POINTER}")
        tmp.write_text(json.dumps(entry, indent=1) + "\n")
        tmp.rename(path)
    with (path.parent / "inputs_ledger.jsonl").open("a") as f:
        f.write(json.dumps(entry) + "\n")
    print(show(home))
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="lab.outlook_inputs")
    p.add_argument("stage", choices=("build", "check", "use", "show", "table"))
    p.add_argument("--home", required=True)
    p.add_argument("--events", help="build, table: JSON {FOMC|CPI|NFP: [days]}")
    p.add_argument("--precommit", help="build: the live models' pre-commit file")
    p.add_argument("--daily", help="build: corrected daily bars (lab.outlook_corrected)")
    p.add_argument("--minutes", help="build: the same members' raw 1-minute bars")
    p.add_argument("--shares", help="build: filed share counts of members the store has none for")
    p.add_argument("--ticker", action="append", default=[], help="build: take only this ticker from the files (repeat)")
    p.add_argument("--remove", action="append", default=[], help="build: TICKER:FROM:TO, a membership that must not count")
    p.add_argument("--period", action="append", default=[], help="build: INDEX:TICKER:FROM:TO, a member the store's list lacks (TO is the first day out)")
    p.add_argument("--refit", help="check: the trial's folder")
    p.add_argument("--version", choices=(VERSION, STORED), help="use: what the live runs read from now on")
    p.add_argument("--accept-sides", help="use: who accepted the published numbers that change side, and when")
    a = p.parse_args(argv)
    home = Path(a.home)
    needs = {"build": ("events", "precommit", "daily", "minutes", "shares"), "check": ("refit",), "use": ("version",), "show": (), "table": ("events",)}[a.stage]
    gone = [f"--{n}" for n in needs if not getattr(a, n)]
    if gone:
        p.error(f"{a.stage} needs {', '.join(gone)}")
    try:
        if a.stage in ("build", "check"):
            from lab.model import lightgbm

            lightgbm()  # its first load restarts the process on the Mac
        if a.stage == "build":
            return build(a, home)
        if a.stage == "check":
            return check(home, Path(a.refit).expanduser())
        if a.stage == "table":
            return table(home, Path(a.events))
        if a.stage == "use":
            return use(home, a.version, a.accept_sides)
        print(show(home))
    except NotReady as e:
        raise SystemExit(str(e)) from e
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
