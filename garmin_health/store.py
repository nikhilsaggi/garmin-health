"""Local SQLite: raw responses as fetched, and tidy tables rebuilt from them."""

from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any

from garmin_health import normalize

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = ROOT / "data" / "garmin.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS raw (
  kind TEXT NOT NULL, key TEXT NOT NULL, day TEXT NOT NULL,
  fetched_on TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (kind, key));
CREATE TABLE IF NOT EXISTS daily (
  date TEXT PRIMARY KEY, complete INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS laps (
  run_id TEXT NOT NULL, lap INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, lap));
CREATE TABLE IF NOT EXISTS rides (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

DAY_KINDS = ("summary", "readiness", "status", "sleep", "hrv", "race", "fitness_age")
RUN_KINDS = ("run", "splits", "zones")


def connect(path: Path = DEFAULT_DB) -> sqlite3.Connection:
    """Open the database, readable only by its owner."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not path.exists():
        os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
    db = sqlite3.connect(path)
    db.executescript(SCHEMA)
    return db


def put(db: sqlite3.Connection, kind: str, key: str, day: str, fetched_on: str, body: Any) -> None:
    db.execute(
        "INSERT OR REPLACE INTO raw VALUES (?,?,?,?,?)", (kind, key, day, fetched_on, json.dumps(body))
    )


def get(db: sqlite3.Connection, kind: str, key: str) -> Any:
    row = db.execute("SELECT body FROM raw WHERE kind=? AND key=?", (kind, key)).fetchone()
    return json.loads(row[0]) if row else None


def fetched_on(db: sqlite3.Connection, kind: str) -> dict[str, str]:
    return dict(db.execute("SELECT key, fetched_on FROM raw WHERE kind=?", (kind,)))


def set_meta(db: sqlite3.Connection, key: str, value: str) -> None:
    db.execute("INSERT OR REPLACE INTO meta VALUES (?,?)", (key, value))


def get_meta(db: sqlite3.Connection, key: str) -> str | None:
    row = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row[0] if row else None


def rebuild(db: sqlite3.Connection) -> None:
    """Recreate the tidy tables from raw, in one transaction."""
    with db:
        for table in ("daily", "runs", "laps", "rides"):
            db.execute(f"DELETE FROM {table}")
        for day, fetched in fetched_on(db, "summary").items():
            rec = normalize.daily({k: get(db, k, day) for k in DAY_KINDS})
            if all(v is None for v in rec.values()):
                continue
            # A day fetched before it ended has partial totals.
            db.execute("INSERT INTO daily VALUES (?,?,?)", (day, int(fetched > day), json.dumps(rec)))
        for run_id, day in db.execute("SELECT key, day FROM raw WHERE kind='run'").fetchall():
            rec = normalize.run(get(db, "run", run_id), get(db, "zones", run_id))
            db.execute("INSERT INTO runs VALUES (?,?,?)", (run_id, day, json.dumps(rec)))
            for lap in normalize.laps(get(db, "splits", run_id)):
                db.execute("INSERT INTO laps VALUES (?,?,?)", (run_id, lap["lap"], json.dumps(lap)))
        for ride_id, day, body in db.execute("SELECT key, day, body FROM raw WHERE kind='ride'").fetchall():
            rec = normalize.ride(json.loads(body))
            db.execute("INSERT INTO rides VALUES (?,?,?)", (ride_id, day, json.dumps(rec)))
