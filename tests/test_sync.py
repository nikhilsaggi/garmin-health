"""Sync and conversion tests on made-up data; nothing here talks to Garmin."""

import json
import stat
import sys
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from garmin_health import normalize, store, sync

METRICS = json.loads((Path(__file__).parent.parent / "metrics.json").read_text())


class FakeGarmin:
    def __init__(self, first="2026-01-01", fail_after=None):
        self.first, self.fail_after = first, fail_after
        self.days, self.run_calls, self.age_calls = [], [], []
        self.runs = [("11", "2026-01-03", "running"), ("12", "2026-01-04", "cycling")]
        self.steps = 1000

    def _span(self, a, b):
        d, end = date.fromisoformat(max(a, self.first)), date.fromisoformat(b)
        while d <= end:
            yield d.isoformat()
            d += timedelta(days=1)

    def get_activities_by_date(self, start):
        return [
            {"activityId": int(i), "startTimeLocal": f"{d} 23:50:00", "activityName": "Secret Street", "startLatitude": 1.5,
             "distance": 10000.0, "movingDuration": 1800.0, "duration": 2400.0, "averageHR": 0, "activityType": {"typeKey": t}}
            for i, d, t in self.runs if d >= start
        ]

    def get_sleep_daily(self, a, b):
        return [{"calendarDate": d, "values": {"sleepScore": 80, "totalSleepTimeInSeconds": 27000}} for d in self._span(a, b)]

    def get_hrv_data_range(self, a, b):
        return None

    def get_race_predictions(self, a, b, kind):
        return [{"calendarDate": d, "time5K": 1300} for d in self._span(a, b)]

    def get_user_summary(self, day):
        if self.fail_after is not None and len(self.days) >= self.fail_after:
            raise RuntimeError("429")
        self.days.append(day)
        return {"totalSteps": self.steps, "averageStressLevel": -1}

    def get_training_readiness(self, day):
        return []

    def get_training_status(self, day):
        return {}

    def get_fitnessage_data(self, day):
        self.age_calls.append(day)
        return {"chronologicalAge": 40, "fitnessAge": 35.1234}

    def get_activity(self, i):
        self.run_calls.append(i)
        return {
            "activityName": "Secret Street Running", "locationName": "Secret",
            "activityTypeDTO": {"typeKey": "running"},
            "summaryDTO": {"startTimeLocal": "2026-01-03T23:50:00.0", "distance": 5000.0, "duration": 1500.0,
                           "averageSpeed": 3.3333, "startLatitude": 1.5, "startLongitude": 2.5},
        }

    def get_activity_splits(self, i):
        return {"lapDTOs": [{"lapIndex": 1, "distance": 1000.0, "averageSpeed": 0.0}]}

    def get_activity_hr_in_timezones(self, i):
        return [{"zoneNumber": 2, "secsInZone": 600.4}]


@pytest.fixture
def db(tmp_path):
    db = store.connect(tmp_path / "d" / "t.db")
    db.execute("PRAGMA synchronous=OFF")  # throwaway data, so skip the disk flushes
    return db


def go(client, db, today):
    sync.Syncer(client, db, date.fromisoformat(today), pause=0).sync(365)
    store.rebuild(db)


def rows(db, table):
    return db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()


def test_fitness_age_fills_in_days_already_stored(db):
    go(FakeGarmin(), db, "2026-01-20")
    with db:
        db.execute("DELETE FROM raw WHERE kind='fitness_age'")
    client = FakeGarmin()
    go(client, db, "2026-01-20")
    assert len(client.age_calls) == 20 and "2026-01-01" not in client.days
    data = json.loads(db.execute("SELECT data FROM daily WHERE date='2026-01-01'").fetchone()[0])
    assert data["fitness_age"] == 35.1 and "chronologicalAge" not in data


def test_fitness_age_parts_keep_a_missing_target_empty():
    rec = normalize.daily({"fitness_age": {"components": {
        "vigorousDaysAvg": {"value": 1.83, "targetValue": 3}, "rhr": {"value": 64}}}})
    assert (rec["fitness_age_vigorous_days"], rec["fitness_age_vigorous_days_target"]) == (1.8, 3)
    assert (rec["fitness_age_rhr"], rec["fitness_age_rhr_target"], rec["fitness_age_bmi"]) == (64, None, None)


def test_records_match_metric_list():
    assert set(normalize.daily({})) == set(METRICS["daily"])
    assert set(normalize.ride({})) - {"start_local", "type"} == set(METRICS["ride"])
    assert set(normalize.run({}, [])) - {"start_local", "type"} == set(METRICS["run"])


def test_missing_values_stay_missing():
    assert all(v is None for v in normalize.daily({}).values())
    assert normalize.daily({"summary": {"averageStressLevel": -1, "totalSteps": 0}})["stress_avg"] is None
    assert normalize.daily({"summary": {"totalSteps": 0}})["steps"] == 0


def test_placeholder_words_are_missing_values():
    status = {"mostRecentTrainingStatus": {"latestTrainingStatusData": {"1": {"trainingStatusFeedbackPhrase": "NO_STATUS_2"}}}}
    rec = normalize.daily({"readiness": [{"level": "NONE"}], "hrv": {"status": "NONE"}, "status": status})
    assert all(v is None for v in rec.values())


def test_readiness_uses_the_wake_up_value():
    entries = [
        {"timestamp": "2026-01-01T20:00", "score": 20, "inputContext": "UPDATE"},
        {"timestamp": "2026-01-01T08:00", "score": 70, "inputContext": "AFTER_WAKEUP_RESET", "recoveryTime": 102},
    ]
    rec = normalize.daily({"readiness": entries})
    assert (rec["training_readiness"], rec["recovery_time_h"]) == (70, 1.7)


def test_first_sync_starts_where_history_does(db):
    c = FakeGarmin()
    go(c, db, "2026-01-05")
    assert sorted(c.days) == [f"2026-01-0{i}" for i in range(1, 6)]
    assert [r[0] for r in rows(db, "daily")] == sorted(c.days)
    assert [r[1] for r in rows(db, "daily")] == [1, 1, 1, 1, 0], "today is marked partial"


def test_repeat_sync_only_refetches_unsettled_days(db):
    go(FakeGarmin(), db, "2026-01-20")
    c = FakeGarmin()
    c.steps = 2000
    go(c, db, "2026-01-21")
    assert min(c.days) == "2026-01-14"
    assert c.run_calls == []
    assert len(rows(db, "daily")) == 21


def test_partial_day_is_settled_after_a_long_gap(db):
    go(FakeGarmin(), db, "2026-01-05")
    c = FakeGarmin()
    go(c, db, "2026-03-01")
    assert "2026-01-05" in c.days
    assert all(r[1] == 1 for r in rows(db, "daily")[:-1])


def test_interrupted_backfill_resumes(db):
    with pytest.raises(RuntimeError):
        sync.Syncer(FakeGarmin(fail_after=4), db, date(2026, 1, 30), pause=0).sync(365)
    c = FakeGarmin()
    go(c, db, "2026-01-30")
    # 23 settled days; 4 newest were saved but are recent, so they are taken again.
    assert len(rows(db, "daily")) == 30
    assert store.get_meta(db, "first_day") == "2026-01-01"


def test_only_runs_are_kept_on_their_local_date(db):
    go(FakeGarmin(), db, "2026-01-05")
    (run_id, day, data), = rows(db, "runs")
    assert (run_id, day) == ("11", "2026-01-03"), "a 23:50 run stays on its own day"
    rec = json.loads(data)
    assert (rec["pace_s_per_km"], rec["hr_zone_2_s"], rec["hr_zone_1_s"]) == (300, 600, None)
    assert "Secret" not in data and "atitude" not in data
    assert json.loads(rows(db, "laps")[0][2])["pace_s_per_km"] is None, "a standing lap has no pace"


def test_deleted_run_disappears(db):
    go(FakeGarmin(), db, "2026-01-05")
    c = FakeGarmin()
    c.runs = []
    go(c, db, "2026-01-06")
    assert rows(db, "runs") == [] and rows(db, "laps") == []


def test_rides_are_stored_from_the_list_and_deleted_with_it(db):
    c = FakeGarmin()
    go(c, db, "2026-01-05")
    (ride_id, day, data), = rows(db, "rides")
    rec = json.loads(data)
    assert (ride_id, day, rec["speed_kmh"], rec["avg_hr"]) == ("12", "2026-01-04", 20.0, None)
    assert "Secret" not in data and "atitude" not in data
    c.runs = c.runs[:1]
    go(c, db, "2026-01-06")
    assert rows(db, "rides") == [] and len(rows(db, "runs")) == 1


def test_a_ride_that_never_moved_has_no_speed():
    assert normalize.ride({"distance": 0.0, "movingDuration": 0.0})["speed_kmh"] is None


def test_database_is_private(db, tmp_path):
    assert stat.S_IMODE((tmp_path / "d" / "t.db").stat().st_mode) == 0o600


@pytest.mark.parametrize("error", ["GarminConnectTooManyRequestsError", "GarminConnectConnectionError"])
@pytest.mark.parametrize("saves, code", [(True, sync.EXIT_PARTIAL), (False, sync.EXIT_NOTHING)])
def test_an_early_stop_says_whether_anything_was_saved(tmp_path, monkeypatch, error, saves, code):
    names = ("GarminConnectAuthenticationError", "GarminConnectConnectionError", "GarminConnectTooManyRequestsError")
    errors = {n: type(n, (Exception,), {}) for n in names}

    def fake_sync(self, days):
        if saves:
            with self.db:
                self._put("summary", "2026-01-01", "2026-01-01", {"totalSteps": 5})
        raise errors[error]("stopped")

    client = SimpleNamespace(login=lambda path: None)
    monkeypatch.setitem(sys.modules, "garminconnect", SimpleNamespace(Garmin=lambda: client, **errors))
    monkeypatch.setattr(sync.Syncer, "sync", fake_sync)
    path = tmp_path / "t.db"
    monkeypatch.setattr(sys, "argv", ["sync", "--db", str(path)])
    assert sync.main() == code
    assert len(rows(store.connect(path), "daily")) == int(saves)
