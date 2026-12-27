"""Where the ML and research readers take their daily bars from (N819): the switch, default off.

The settings live in their own small file, ``lab-bars.json`` in the companion's folder (the
folder ``lab`` jobs already run in; override the path with ``TM_LAB_BARS_SETTINGS``). With no
file every reader keeps reading ``lab.bar`` exactly as before:

.. code-block:: json

    {
      "bar_source": "lab",            // or "market_store": model_v2 / meta sims, the VP study
      "outlook_bar_source": "lab",    // or "market_store": the outlook runs and their research
      "market_store": {"dsn": null}   // optional; default: the store's own settings and Keychain
    }

``bar_source`` never moves the outlook runs (09:10, the 12:50/15:50 pre-close, 16:31, 21:30):
only ``outlook_bar_source`` does, so the owner can switch research after the parity check and
leave the outlook on lab.bar.

The store's address comes from the store's own settings (``settings.json`` in its folder: port,
priceDecimals, roundVolume; apps/market-store/src/config.ts) and its password from the macOS
Keychain item ``tm-market-store-postgres`` (read with ``security``, never printed or kept).
``TM_MARKET_STORE_DSN`` or ``market_store.dsn`` replace both (tests, another machine).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from .adjust import Rounding

Source = Literal["lab", "market_store"]
SOURCES: tuple[Source, ...] = ("lab", "market_store")
SETTINGS_FILE = "lab-bars.json"
STORE_DB = "market_store"
STORE_USER = "market_store"
STORE_PORT = 54332
PG_PASSWORD_SERVICE = "tm-market-store-postgres"


class SettingsError(Exception):
    pass


def companion_home(env: dict[str, str] | None = None, platform: str | None = None, home: Path | None = None) -> Path:
    """The companion's folder (apps/companion/src/paths.ts; config.ts companionHome)."""
    env = dict(os.environ) if env is None else env
    platform = platform or sys.platform
    home = home or Path.home()
    if env.get("TM_COMPANION_HOME", "").strip():
        return Path(env["TM_COMPANION_HOME"].strip())
    if platform == "darwin":
        return home / "Library" / "Application Support" / "Trading Magician Companion"
    if platform == "win32":
        return Path(env.get("APPDATA") or home / "AppData" / "Roaming") / "Trading Magician Companion"
    return Path(env.get("XDG_DATA_HOME") or home / ".local" / "share") / "trading-magician-companion"


def store_home(env: dict[str, str] | None = None, platform: str | None = None, home: Path | None = None) -> Path:
    """The market store's folder (apps/market-store/src/config.ts storeHome)."""
    env = dict(os.environ) if env is None else env
    platform = platform or sys.platform
    home = home or Path.home()
    if env.get("TM_MARKET_STORE_HOME", "").strip():
        return Path(env["TM_MARKET_STORE_HOME"].strip())
    if platform == "darwin":
        return home / "Library" / "Application Support" / "Trading Magician Market Store"
    return Path(env.get("XDG_DATA_HOME") or home / ".local" / "share") / "trading-magician-market-store"


@dataclass(frozen=True)
class BarSettings:
    bar_source: Source = "lab"
    outlook_bar_source: Source = "lab"
    store_dsn: str | None = None
    path: Path | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def source_for(self, consumer: Literal["research", "outlook"]) -> Source:
        """The research readers follow ``bar_source``; the outlook runs ``outlook_bar_source`` only."""
        if consumer == "outlook":
            return self.outlook_bar_source
        if consumer == "research":
            return self.bar_source
        raise ValueError(f"Unknown consumer {consumer!r}")


def settings_path(env: dict[str, str] | None = None) -> Path:
    env = dict(os.environ) if env is None else env
    override = env.get("TM_LAB_BARS_SETTINGS", "").strip()
    return Path(override) if override else companion_home(env) / SETTINGS_FILE


def load_settings(path: Path | None = None, env: dict[str, str] | None = None) -> BarSettings:
    """The switch. A missing file means the defaults: everything on lab.bar."""
    env = dict(os.environ) if env is None else env
    p = path or settings_path(env)
    raw: dict[str, Any] = {}
    if p.is_file():
        try:
            raw = json.loads(p.read_text())
        except json.JSONDecodeError as e:
            raise SettingsError(f"{p} is not valid JSON ({e.msg})") from None
        if not isinstance(raw, dict):
            raise SettingsError(f"{p} must hold a JSON object")
    unknown = set(raw) - {"bar_source", "outlook_bar_source", "market_store"}
    if unknown:
        raise SettingsError(f"{p}: unknown settings {', '.join(sorted(unknown))}")
    out = {}
    for key in ("bar_source", "outlook_bar_source"):
        v = raw.get(key, "lab")
        if v not in SOURCES:
            raise SettingsError(f"{p}: {key} must be one of {', '.join(SOURCES)}, not {v!r}")
        out[key] = v
    store = raw.get("market_store") or {}
    if not isinstance(store, dict):
        raise SettingsError(f"{p}: market_store must be an object")
    dsn = env.get("TM_MARKET_STORE_DSN", "").strip() or store.get("dsn") or None
    return BarSettings(out["bar_source"], out["outlook_bar_source"], dsn, p, {"market_store": store})


def write_bar_source(settings: BarSettings, source: Source, key: Literal["bar_source", "outlook_bar_source"] = "bar_source") -> None:
    """Write one switch (the research readers' unless ``key`` says the outlook's), leaving everything else in the file."""
    if settings.path is None:
        raise SettingsError("No settings path")
    raw = json.loads(settings.path.read_text()) if settings.path.is_file() else {}
    raw[key] = source
    settings.path.parent.mkdir(parents=True, exist_ok=True)
    part = settings.path.with_name(settings.path.name + ".part")
    part.write_text(json.dumps(raw, indent=2) + "\n")
    part.replace(settings.path)


def store_settings(env: dict[str, str] | None = None) -> dict[str, Any]:
    """The store's own settings.json (no secrets): port, priceDecimals, roundVolume."""
    p = store_home(env) / "settings.json"
    raw: dict[str, Any] = json.loads(p.read_text()) if p.is_file() else {}
    return raw if isinstance(raw, dict) else {}


def store_rounding(env: dict[str, str] | None = None) -> Rounding:
    """The store's rounding of adjusted bars, as its own reader uses it (config.ts defaults)."""
    s = store_settings(env)
    decimals = s.get("priceDecimals", 4)
    return Rounding(price_decimals=None if decimals is None else int(decimals), round_volume=bool(s.get("roundVolume", True)))


def keychain_password(service: str = PG_PASSWORD_SERVICE) -> str:
    """The store's database password from the macOS Keychain; never printed."""
    if sys.platform != "darwin":
        raise SettingsError("The market store's password is in the macOS Keychain; set TM_MARKET_STORE_DSN elsewhere")
    try:
        out = subprocess.run(["security", "find-generic-password", "-s", service, "-w"], capture_output=True, text=True, check=True)
    except subprocess.CalledProcessError:
        raise SettingsError(f'The Keychain has no item "{service}" (run the store\'s `init` first)') from None
    value = out.stdout.strip()
    if not value:
        raise SettingsError(f'The Keychain item "{service}" is empty')
    return value


def store_conninfo(settings: BarSettings, env: dict[str, str] | None = None) -> str | dict[str, Any]:
    """How to connect to the store: the DSN if one is set, else 127.0.0.1, the store's port and user."""
    if settings.store_dsn:
        return settings.store_dsn
    port = int(store_settings(env).get("port", STORE_PORT))
    return {"host": "127.0.0.1", "port": port, "dbname": STORE_DB, "user": STORE_USER, "password": keychain_password()}
