"""Upload the tidy tables to the connector.

    python -m garmin_health.push

Sends daily, run, lap and ride records only: never raw responses, titles, places,
GPS or the Garmin token. Everything is sent each time (it is small), a window
at a time, and each window replaces what the connector held for those dates.
Reads the address and upload token from data/connector.json.
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from collections.abc import Iterator
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from garmin_health import store

CONFIG = store.ROOT / "data" / "connector.json"
WINDOW_DAYS = 120


def windows(first: date, last: date) -> Iterator[tuple[str, str]]:
    while first <= last:
        end = min(first + timedelta(days=WINDOW_DAYS - 1), last)
        yield first.isoformat(), end.isoformat()
        first = end + timedelta(days=1)


def payload(db: Any, since: str, until: str) -> dict[str, Any]:
    span = (since, until)
    q = db.execute
    return {
        "since": since,
        "until": until,
        "daily": [
            {"date": d, "complete": c, "data": json.loads(j)}
            for d, c, j in q("SELECT date, complete, data FROM daily WHERE date BETWEEN ? AND ?", span)
        ],
        "runs": [
            {"id": i, "date": d, "data": json.loads(j)}
            for i, d, j in q("SELECT id, date, data FROM runs WHERE date BETWEEN ? AND ?", span)
        ],
        "laps": [
            {"run_id": i, "lap": n, "data": json.loads(j)}
            for i, n, j in q(
                "SELECT l.run_id, l.lap, l.data FROM laps l JOIN runs r ON r.id=l.run_id WHERE r.date BETWEEN ? AND ?",
                span,
            )
        ],
        "rides": [
            {"id": i, "date": d, "data": json.loads(j)}
            for i, d, j in q("SELECT id, date, data FROM rides WHERE date BETWEEN ? AND ?", span)
        ],
    }


def push(db: Any, url: str, token: str, today: date) -> dict[str, int]:
    first = db.execute("SELECT MIN(date) FROM (SELECT date FROM daily UNION ALL SELECT date FROM runs UNION ALL SELECT date FROM rides)").fetchone()[0]
    total = {"daily": 0, "runs": 0, "laps": 0, "rides": 0}
    if first is None:
        return total
    for since, until in windows(date.fromisoformat(first), today):
        req = urllib.request.Request(
            f"{url}/ingest",
            data=json.dumps(payload(db, since, until)).encode(),
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "garmin-health-sync",
            },
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            for k, n in json.load(resp).items():
                total[k] += n
    return total


def main(config: Path = CONFIG) -> int:
    if not config.exists():
        print("No connector set up yet (data/connector.json is missing); nothing uploaded.")
        return 0
    cfg = json.loads(config.read_text())
    if not cfg["url"].startswith("https://"):
        print("The connector address must use https.", file=sys.stderr)
        return 1
    try:
        total = push(store.connect(), cfg["url"], cfg["token"], date.today())
    except urllib.error.HTTPError as exc:
        print(f"Upload failed: HTTP {exc.code} {exc.read()[:200]!r}", file=sys.stderr)
        return 1
    except urllib.error.URLError as exc:
        print(f"Upload failed: {exc.reason}", file=sys.stderr)
        return 1
    print("Uploaded: {daily} days, {runs} runs, {laps} laps, {rides} rides".format(**total))
    return 0


if __name__ == "__main__":
    sys.exit(main())
