"""Fetch new and recently revised Garmin data into the local database.

    python -m garmin_health.sync [--days 365]

Safe to interrupt and re-run: each day and each run is saved as it arrives, and
only what is missing or may still change is fetched. Garmin revises recent
days, so a day is fetched again until a copy taken at least REVISION_DAYS after
it is on file. That also settles days whose last copy predates a long gap.
Stops at the first rate-limit response, because retrying extends the block.

Exit codes: 0 done, 1 stopped with nothing new saved, 2 login needed,
3 stopped early but some data was saved (worth uploading).
"""

from __future__ import annotations

import argparse
import sys
import time
from collections.abc import Callable
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from garmin_health import store

REVISION_DAYS = 7
RANGE_DAYS = 28
PAUSE_S = 0.8
EXIT_NOTHING, EXIT_AUTH, EXIT_PARTIAL = 1, 2, 3


def is_run(activity: dict[str, Any]) -> bool:
    return "running" in ((activity.get("activityType") or {}).get("typeKey") or "")


def is_ride(activity: dict[str, Any]) -> bool:
    kind = activity.get("activityType") or {}
    return 2 in (kind.get("typeId"), kind.get("parentTypeId")) or "cycling" in (kind.get("typeKey") or "")


def needs_fetch(day: str, fetched: str | None) -> bool:
    if fetched is None:
        return True
    return date.fromisoformat(fetched) < date.fromisoformat(day) + timedelta(days=REVISION_DAYS)


class Syncer:
    def __init__(self, client: Any, db: Any, today: date, pause: float = PAUSE_S) -> None:
        self.client, self.db, self.today, self.pause = client, db, today, pause

    def _call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        time.sleep(self.pause)
        return fn(*args, **kwargs)

    def _put(self, kind: str, key: str, day: str, body: Any) -> None:
        store.put(self.db, kind, key, day, self.today.isoformat(), body)

    def _ranges(self, start: date) -> None:
        """Fetch what Garmin serves by date range: sleep, HRV, predictions."""
        while start <= self.today:
            end = min(start + timedelta(days=RANGE_DAYS - 1), self.today)
            a, b = start.isoformat(), end.isoformat()
            hrv = self._call(self.client.get_hrv_data_range, a, b) or {}
            batches = {
                "sleep": self._call(self.client.get_sleep_daily, a, b) or [],
                "hrv": hrv.get("hrvSummaries") or [],
                "race": self._call(self.client.get_race_predictions, a, b, "daily") or [],
            }
            with self.db:
                for kind, rows in batches.items():
                    for row in rows:
                        self._put(kind, row["calendarDate"], row["calendarDate"], row)
            start = end + timedelta(days=1)

    def _day(self, day: str) -> None:
        summary = self._call(self.client.get_user_summary, day)
        ready = self._call(self.client.get_training_readiness, day)
        status = self._call(self.client.get_training_status, day)
        with self.db:
            self._put("summary", day, day, summary)
            self._put("readiness", day, day, ready)
            self._put("status", day, day, status)

    def _fitness_ages(self, days: list[str]) -> int:
        """Tracked apart from the other daily data, so days stored before this was added fill in."""
        have = store.fetched_on(self.db, "fitness_age")
        todo = [d for d in reversed(days) if needs_fetch(d, have.get(d))]
        for day in todo:
            body = self._call(self.client.get_fitnessage_data, day)
            with self.db:
                self._put("fitness_age", day, day, body)
        return len(todo)

    def _runs(self, activities: list[dict[str, Any]], start: date) -> int:
        listed = {str(a["activityId"]): a["startTimeLocal"][:10] for a in activities if is_run(a)}
        have = store.fetched_on(self.db, "run")
        # A run deleted in Garmin Connect disappears here too.
        known = self.db.execute(
            "SELECT key FROM raw WHERE kind='run' AND day>=?", (start.isoformat(),)
        ).fetchall()
        with self.db:
            for (run_id,) in known:
                if run_id not in listed:
                    self.db.execute(
                        "DELETE FROM raw WHERE key=? AND kind IN ('run','splits','zones')", (run_id,)
                    )
        todo = [(i, d) for i, d in listed.items() if needs_fetch(d, have.get(i))]
        for run_id, day in todo:
            activity = self._call(self.client.get_activity, run_id)
            splits = self._call(self.client.get_activity_splits, run_id)
            zones = self._call(self.client.get_activity_hr_in_timezones, run_id)
            with self.db:
                self._put("run", run_id, day, activity)
                self._put("splits", run_id, day, splits)
                self._put("zones", run_id, day, zones)
        return len(todo)

    def _rides(self, activities: list[dict[str, Any]], start: date) -> int:
        """Store rides as listed; the list already carries every field we use."""
        rides = [a for a in activities if is_ride(a)]
        with self.db:
            self.db.execute("DELETE FROM raw WHERE kind='ride' AND day>=?", (start.isoformat(),))
            for a in rides:
                self._put("ride", str(a["activityId"]), a["startTimeLocal"][:10], a)
        return len(rides)

    def sync(self, days: int) -> None:
        window = self.today - timedelta(days=days)
        activities = self._call(self.client.get_activities_by_date, window.isoformat()) or []
        first = store.get_meta(self.db, "first_day")
        if first is None:
            first = self._first_day(window, activities)
            with self.db:
                store.set_meta(self.db, "first_day", first)
        start = max(window, date.fromisoformat(first))

        have = store.fetched_on(self.db, "summary")
        span = (self.today - start).days + 1
        all_days = [(start + timedelta(days=i)).isoformat() for i in range(span)]
        todo = [d for d in all_days if needs_fetch(d, have.get(d))]
        print(f"{len(todo)} days to fetch (history starts {first})", flush=True)
        if todo:
            self._ranges(date.fromisoformat(todo[0]))
        # Newest first, so an interrupted backfill leaves the useful end done.
        for n, day in enumerate(reversed(todo), 1):
            self._day(day)
            if n % 20 == 0:
                print(f"  {n}/{len(todo)} days", flush=True)
        print(f"{self._fitness_ages(all_days)} fitness ages fetched", flush=True)
        print(f"{self._rides(activities, window)} rides listed", flush=True)
        print(f"{self._runs(activities, window)} runs fetched", flush=True)

    def _first_day(self, window: date, activities: list[dict[str, Any]]) -> str:
        """Find where history begins, so empty days before it are not requested."""
        sleep = self._call(self.client.get_sleep_daily, window.isoformat(), self.today.isoformat()) or []
        found = [a["startTimeLocal"][:10] for a in activities] + [r["calendarDate"] for r in sleep]
        return min(found, default=self.today.isoformat())


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    parser.add_argument("--days", type=int, default=365)
    parser.add_argument("--db", type=Path, default=store.DEFAULT_DB)
    args = parser.parse_args()

    from garminconnect import (  # imported late so tests need no Garmin library
        Garmin,
        GarminConnectAuthenticationError,
        GarminConnectConnectionError,
        GarminConnectTooManyRequestsError,
    )

    db = store.connect(args.db)
    before = db.total_changes
    code = 0
    try:
        client = Garmin()
        client.login("~/.garminconnect")
        Syncer(client, db, date.today()).sync(args.days)
        with db:
            store.set_meta(db, "last_sync", date.today().isoformat())
    except GarminConnectAuthenticationError as exc:
        print(f"Garmin login failed: {exc}\nRun login.py again.", file=sys.stderr)
        return EXIT_AUTH
    except GarminConnectTooManyRequestsError:
        print("Garmin is rate-limiting. Stopped; what arrived is saved. Try again tomorrow.", file=sys.stderr)
        code = EXIT_PARTIAL if db.total_changes > before else EXIT_NOTHING
    except GarminConnectConnectionError as exc:
        print(f"Garmin could not be reached: {exc}\nStopped; what arrived is saved.", file=sys.stderr)
        code = EXIT_PARTIAL if db.total_changes > before else EXIT_NOTHING
    store.rebuild(db)
    counts = [db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in ("daily", "runs", "laps", "rides")]
    print("Stored: {} days, {} runs, {} laps, {} rides".format(*counts))
    return code


if __name__ == "__main__":
    sys.exit(main())
