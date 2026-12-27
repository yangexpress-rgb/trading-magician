"""Old against new outlook trials, on T3's tolerance (N884, ADR 0225).

The comparison before a companion install: the printed JSON of ``ml-outlook <evening|preopen|outcome>
--trial`` from two commits, with only the time fields removed. Until N884 it asked for identical
output (``compare_trials.py`` in the project files); now a run passes when

- every probability is within 0.5 points and on the same side of 50% (a figure between 0 and 1
  that is not a whole number is read as a probability),
- every other number is within T3's feature tolerance (0.1%, or 0.000001 near zero),
- every text, yes/no, whole number and list length is equal, and both runs say ``ready``.

The daily bars' source (``bars``, reading 69) is printed for each side and not compared: a trial on
the market store against one on lab.bar is held to the same tolerance.

Whether the two were identical is still said ("exact"). A refit after price histories were read
again is not gated by this: its report gives the control's own move beside the change's.
Reads files, writes nothing.

    python -m lab.outlook_compare OLD_DIR NEW_DIR      (same file names in both)
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any, Iterator

from .tolerances import same_feature, same_probability, text

TIMES = {"frozenAt", "fitted_at", "seconds"}
_GONE = object()


def read(path: Path) -> Any:
    lines = path.read_text().splitlines()
    start = next(i for i, x in enumerate(lines) if x == "{")
    end = max(i for i, x in enumerate(lines) if x == "}")
    return json.loads("\n".join(lines[start : end + 1]))


def leaves(value: Any, at: str = "", dropped: list[str] | None = None) -> Iterator[tuple[str, Any]]:
    dropped = [] if dropped is None else dropped
    if isinstance(value, dict):
        for k in sorted(value):
            if k in TIMES:
                dropped.append(f"{at}/{k}")
            else:
                yield from leaves(value[k], f"{at}/{k}", dropped)
        if not value:
            yield at, {}
    elif isinstance(value, list):
        yield f"{at}#", len(value)
        for i, v in enumerate(value):
            yield from leaves(v, f"{at}/{i}", dropped)
    else:
        yield at, value


def _number(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def same_leaf(a: Any, b: Any) -> bool:
    """One value of two runs, by T3."""
    if repr(a) == repr(b):
        return True
    if not (_number(a) and _number(b)) or (isinstance(a, int) and isinstance(b, int)):
        return False
    if 0 <= a <= 1 and 0 <= b <= 1:
        return same_probability(float(a), float(b))
    return same_feature(float(a), float(b))


def source_of(doc: Any) -> str:
    """The daily bars a run read, as its result names them (none: lab.bar, the switch off)."""
    bars = (doc.get("bars") if isinstance(doc, dict) else None) or {}
    return f"market store version {bars['version']}" if bars.get("source") == "market_store" else f"lab.bar{', not the store: ' + bars['reason'] if bars.get('reason') else ''}"


def compare(ja: Any, jb: Any) -> dict[str, Any]:
    sources = [source_of(x) for x in (ja, jb)]
    ja, jb = ({k: v for k, v in x.items() if k != "bars"} if isinstance(x, dict) else x for x in (ja, jb))
    da: list[str] = []
    db: list[str] = []
    a, b = dict(leaves(ja, dropped=da)), dict(leaves(jb, dropped=db))
    keys = sorted(a.keys() | b.keys())
    differ = [k for k in keys if repr(a.get(k, _GONE)) != repr(b.get(k, _GONE))]
    beyond = [k for k in differ if not same_leaf(a.get(k, _GONE), b.get(k, _GONE))]
    ready = isinstance(ja, dict) and isinstance(jb, dict) and ja.get("ready") is True and jb.get("ready") is True
    largest = max(
        (abs(float(a[k]) - float(b[k])) for k in differ if k in a and k in b and _number(a[k]) and _number(b[k])),
        default=0.0,
    )
    return {
        "passed": not beyond and da == db and ready,
        "exact": not differ and da == db,
        "ready": ready,
        "sources": sources,
        "values": len(a),
        "timesLeftOut": len(da),
        "within": [k for k in differ if k not in beyond],
        "beyond": beyond,
        "largest": largest,
        "hashes": [hashlib.sha256(json.dumps(sorted(x.items()), default=str).encode()).hexdigest()[:12] for x in (a, b)],
        "a": a,
        "b": b,
    }


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 2:
        print(__doc__.strip().splitlines()[-1].strip(), file=sys.stderr)
        return 2
    old, new = Path(args[0]), Path(args[1])
    names = sorted(p.name for p in old.glob("*.txt"))
    if not names or names != sorted(p.name for p in new.glob("*.txt")):
        print("The two folders do not hold the same files", file=sys.stderr)
        return 2
    bad = 0
    print(text("t3"))
    for name in names:
        r = compare(read(old / name), read(new / name))
        bad += not r["passed"]
        verdict = "PASSES" if r["passed"] else "STOPS"
        print(f"{verdict}  {name}  exact: {'yes' if r['exact'] else 'no'}  ready {r['ready']}  {r['values']} values, "
              f"{len(r['within'])} within tolerance, {len(r['beyond'])} beyond, largest difference {r['largest']:.6g}, "
              f"{r['timesLeftOut']} time fields left out  {r['hashes'][0]} / {r['hashes'][1]}")
        if r["sources"] != ["lab.bar", "lab.bar"]:
            print(f"    daily bars: {r['sources'][0]} / {r['sources'][1]}")
        for k in r["beyond"][:20]:
            print(f"    {k}: {r['a'].get(k)!r} -> {r['b'].get(k)!r}")
    print("All within tolerance, times aside." if not bad else f"{bad} of {len(names)} beyond tolerance or not ready.")
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
