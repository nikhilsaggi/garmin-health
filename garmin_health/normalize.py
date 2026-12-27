"""Turn raw Garmin responses into tidy records. Pure functions, no I/O.

A value Garmin did not record is None, never 0. Names and units are defined in
metrics.json, which the connector reads too.
"""

from __future__ import annotations

import re
from typing import Any


def _r(value: Any, digits: int = 1) -> float | int | None:
    if value is None:
        return None
    return round(value, digits)


def _hours(seconds: Any) -> float | None:
    return None if seconds is None else round(seconds / 3600, 2)


def _score(value: Any) -> Any:
    """Garmin uses negative numbers for 'not measured' in stress figures."""
    return None if value is None or value < 0 else value


def _text(value: Any) -> str | None:
    """Garmin sends a placeholder word when there is nothing to report."""
    return None if value in (None, "", "NONE", "NO_STATUS") else value


def _pace(speed_mps: Any) -> int | None:
    return round(1000 / speed_mps) if speed_mps else None


def _morning(entries: Any) -> dict[str, Any]:
    """Readiness is recalculated during the day; use the wake-up value."""
    entries = entries or []
    for entry in entries:
        if entry.get("inputContext") == "AFTER_WAKEUP_RESET":
            return entry
    return min(entries, key=lambda e: e.get("timestamp") or "", default={})


def _device_entry(by_device: Any) -> dict[str, Any]:
    """Pick the primary watch from a map keyed by device id."""
    entries = list((by_device or {}).values())
    return next((e for e in entries if e.get("primaryTrainingDevice")), entries[0] if entries else {})


AGE_PARTS = {"vigorous_days": "vigorousDaysAvg", "vigorous_min": "vigorousMinutesAvg", "rhr": "rhr", "bmi": "bmi"}


def _age_parts(age: Any) -> dict[str, Any]:
    """What fitness age is built from. Garmin sends a target only while it is missed."""
    parts = (age or {}).get("components") or {}
    out = {}
    for name, key in AGE_PARTS.items():
        part = parts.get(key) or {}
        out[f"fitness_age_{name}"] = _r(part.get("value"))
        out[f"fitness_age_{name}_target"] = _r(part.get("targetValue"))
    return out


def daily(raw: dict[str, Any]) -> dict[str, Any]:
    """Build one day's record from the raw responses held for that day."""
    s = raw.get("summary") or {}
    sleep = (raw.get("sleep") or {}).get("values") or {}
    hrv = raw.get("hrv") or {}
    base = hrv.get("baseline") or {}
    ready = _morning(raw.get("readiness"))
    status = raw.get("status") or {}
    vo2 = (status.get("mostRecentVO2Max") or {}).get("generic") or {}
    st = _device_entry((status.get("mostRecentTrainingStatus") or {}).get("latestTrainingStatusData"))
    load = st.get("acuteTrainingLoadDTO") or {}
    race = raw.get("race") or {}
    phrase = st.get("trainingStatusFeedbackPhrase")
    recovery = ready.get("recoveryTime")
    need = sleep.get("sleepNeed")
    rec = {
        "body_battery_high": s.get("bodyBatteryHighestValue"),
        "body_battery_low": s.get("bodyBatteryLowestValue"),
        "body_battery_at_wake": s.get("bodyBatteryAtWakeTime"),
        "body_battery_charged": s.get("bodyBatteryChargedValue"),
        "body_battery_drained": s.get("bodyBatteryDrainedValue"),
        "stress_avg": _score(s.get("averageStressLevel")),
        "stress_max": _score(s.get("maxStressLevel")),
        "resting_hr": s.get("restingHeartRate"),
        "hrv_last_night": hrv.get("lastNightAvg"),
        "hrv_weekly_avg": hrv.get("weeklyAvg"),
        "hrv_baseline_low": base.get("balancedLow"),
        "hrv_baseline_high": base.get("balancedUpper"),
        "hrv_status": _text(hrv.get("status")),
        "training_readiness": ready.get("score"),
        "training_readiness_level": _text(ready.get("level")),
        "recovery_time_h": None if recovery is None else round(recovery / 60, 1),
        "sleep_score": sleep.get("sleepScore"),
        "sleep_h": _hours(sleep.get("totalSleepTimeInSeconds")),
        "sleep_need_h": None if need is None else round(need / 60, 2),
        "sleep_deep_h": _hours(sleep.get("deepTime")),
        "sleep_rem_h": _hours(sleep.get("remTime")),
        "sleep_light_h": _hours(sleep.get("lightTime")),
        "sleep_awake_h": _hours(sleep.get("awakeTime")),
        "sleep_avg_hr": sleep.get("avgHeartRate"),
        "sleep_respiration": _r(sleep.get("respiration")),
        "training_status": _text(re.sub(r"_\d+$", "", phrase or "")),
        "acute_load": load.get("dailyTrainingLoadAcute"),
        "chronic_load": load.get("dailyTrainingLoadChronic"),
        "load_ratio": load.get("dailyAcuteChronicWorkloadRatio"),
        "vo2max": vo2.get("vo2MaxPreciseValue"),
        "fitness_age": _r((raw.get("fitness_age") or {}).get("fitnessAge")),
        **_age_parts(raw.get("fitness_age")),
        "race_5k_s": race.get("time5K"),
        "race_10k_s": race.get("time10K"),
        "race_half_s": race.get("timeHalfMarathon"),
        "race_marathon_s": race.get("timeMarathon"),
        "steps": s.get("totalSteps"),
        "intensity_moderate_min": s.get("moderateIntensityMinutes"),
        "intensity_vigorous_min": s.get("vigorousIntensityMinutes"),
    }
    return rec


def _effort(d: dict[str, Any]) -> dict[str, Any]:
    """Fields a whole run and a lap have in common."""
    return {
        "distance_km": None if d.get("distance") is None else round(d["distance"] / 1000, 2),
        "duration_s": _r(d.get("duration"), 0),
        "pace_s_per_km": _pace(d.get("averageSpeed")),
        "grade_adjusted_pace_s_per_km": _pace(d.get("avgGradeAdjustedSpeed")),
        "avg_hr": d.get("averageHR"),
        "max_hr": d.get("maxHR"),
        "cadence_spm": _r(d.get("averageRunCadence")),
        "stride_length_cm": _r(d.get("strideLength")),
        "ground_contact_ms": _r(d.get("groundContactTime")),
        "vertical_oscillation_cm": _r(d.get("verticalOscillation")),
        "vertical_ratio_pct": _r(d.get("verticalRatio")),
        "power_w": d.get("averagePower"),
        "elevation_gain_m": d.get("elevationGain"),
    }


def run(activity: dict[str, Any], zones: Any) -> dict[str, Any]:
    """Build one run's record. Title, place and coordinates are left out."""
    d = activity.get("summaryDTO") or {}
    rpe = d.get("directWorkoutRpe")
    by_zone = {z.get("zoneNumber"): z.get("secsInZone") for z in zones or []}
    return {
        "start_local": (d.get("startTimeLocal") or "")[:16].replace("T", " "),
        "type": (activity.get("activityTypeDTO") or {}).get("typeKey"),
        **_effort(d),
        "training_effect_aerobic": _r(d.get("trainingEffect")),
        "training_effect_anaerobic": _r(d.get("anaerobicTrainingEffect")),
        "training_effect_label": d.get("trainingEffectLabel"),
        "training_load": _r(d.get("activityTrainingLoad"), 0),
        "effort_rpe": None if rpe is None else round(rpe / 10),
        "body_battery_change": d.get("differenceBodyBattery"),
        **{f"hr_zone_{n}_s": _r(by_zone.get(n), 0) for n in range(1, 6)},
    }


def laps(splits: Any) -> list[dict[str, Any]]:
    """Build the lap records of one run, in order."""
    out = []
    for i, lap in enumerate((splits or {}).get("lapDTOs") or [], 1):
        out.append({"lap": lap.get("lapIndex") or i, "kind": lap.get("intensityType"), **_effort(lap)})
    return out


def ride(a: dict[str, Any]) -> dict[str, Any]:
    """Build one ride's record from the activity list. Title and place are left out."""
    km, moving, top = a.get("distance"), a.get("movingDuration"), a.get("maxSpeed")
    return {
        "start_local": (a.get("startTimeLocal") or "")[:16],
        "type": (a.get("activityType") or {}).get("typeKey"),
        "distance_km": None if km is None else round(km / 1000, 2),
        "duration_s": _r(moving, 0),
        "elapsed_s": _r(a.get("elapsedDuration"), 0),
        "speed_kmh": round(km / moving * 3.6, 1) if km and moving else None,
        "max_speed_kmh": round(top * 3.6, 1) if top else None,
        "avg_hr": a.get("averageHR") or None,
        "max_hr": a.get("maxHR") or None,
        "elevation_gain_m": _r(a.get("elevationGain"), 0),
        "calories": _r(a.get("calories"), 0),
        "training_effect_aerobic": _r(a.get("aerobicTrainingEffect")),
        "training_effect_anaerobic": _r(a.get("anaerobicTrainingEffect")),
        "training_load": _r(a.get("activityTrainingLoad"), 0),
        "body_battery_change": a.get("differenceBodyBattery"),
        **{f"hr_zone_{n}_s": _r(a.get(f"hrTimeInZone_{n}"), 0) for n in range(1, 6)},
    }
