"""Intervals.icu Integration Service.
Handles authentication via API Key, fetches planned workouts (events),
thresholds, zones, and Performance Management Chart (PMC) wellness data.
"""

from __future__ import annotations

import base64
import logging
import re
import time
from datetime import datetime, date, timedelta
from typing import Any, Dict, List, Optional, Tuple
import requests
from requests.adapters import HTTPAdapter

from .config import AppConfig, load_config, save_config

logger = logging.getLogger(__name__)

INTERVALS_BASE_URL = "https://intervals.icu/api/v1"

DEFAULT_BIKE_POWER_ZONE_PCTS = [55.0, 75.0, 90.0, 105.0, 120.0, 150.0, 999.0]
DEFAULT_PACE_ZONE_PCTS = [77.5, 87.7, 94.3, 100.0, 103.4, 111.5, 999.0]


def _format_pace_secs(sec: Optional[float]) -> Optional[str]:
    if sec is None or sec <= 0:
        return None
    m = int(sec // 60)
    s = int(round(sec % 60))
    if s >= 60:
        m += 1
        s = 0
    return f"{m}:{s:02d}"


def _build_pace_zone_table(
    threshold_speed_mps: Optional[float],
    raw_pcts: Optional[List[float]],
    raw_names: Optional[List[str]],
    dist_unit: float,
) -> List[Dict[str, Any]]:
    """Builds Intervals.icu 7-zone pace table dynamically from threshold speed (m/s) and % boundaries."""
    pcts = [float(p) for p in raw_pcts] if raw_pcts else list(DEFAULT_PACE_ZONE_PCTS)
    names = raw_names or [f"Z{i + 1}" for i in range(len(pcts))]
    tp = float(threshold_speed_mps) if (threshold_speed_mps and threshold_speed_mps > 0) else 0.0

    zones: List[Dict[str, Any]] = []
    for idx, pct_max in enumerate(pcts):
        pct_min = 0.0 if idx == 0 else float(pcts[idx - 1])
        name = names[idx] if idx < len(names) else f"Z{idx + 1}"
        min_spd = (tp * (pct_min / 100.0)) if (tp > 0 and pct_min > 0) else 0.0
        max_spd = (tp * (pct_max / 100.0)) if (tp > 0 and pct_max < 900.0) else None

        slow_str = _format_pace_secs(dist_unit / min_spd) if min_spd > 0 else None
        fast_str = _format_pace_secs(dist_unit / max_spd) if (max_spd and max_spd > 0) else None

        if idx == 0 and fast_str:
            range_label = f"> {fast_str}"
        elif fast_str is None and slow_str:
            range_label = f"< {slow_str}"
        elif fast_str and slow_str:
            range_label = f"{fast_str}-{slow_str}"
        else:
            range_label = f"Z{idx + 1}"

        zones.append({
            "zone": idx + 1,
            "id": f"Z{idx + 1}",
            "name": name,
            "percent_min": pct_min,
            "percent_max": pct_max,
            "min_speed_mps": round(min_spd, 4),
            "max_speed_mps": round(max_spd, 4) if max_spd else None,
            "fast_pace": fast_str,
            "slow_pace": slow_str,
            "range_label": range_label,
        })
    return zones


class IntervalsService:
    def __init__(self, config: Optional[AppConfig] = None):
        self.config = config or load_config()
        self._last_threshold_sync_ts: float = 0.0
        self._season_events_cache: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
        self._races_cache: Optional[Tuple[float, List[Dict[str, Any]]]] = None
        self._wellness_range_cache: Dict[str, Tuple[float, Dict[str, Dict[str, Any]]]] = {}
        self._session = requests.Session()
        adapter = HTTPAdapter(pool_connections=12, pool_maxsize=24)
        self._session.mount("https://", adapter)
        self._session.mount("http://", adapter)

    def _get_auth_header(self) -> Dict[str, str]:
        if not self.config.intervals_api_key:
            return {}
        # Intervals.icu uses HTTP Basic Auth: API_KEY:your_key
        token = base64.b64encode(f"API_KEY:{self.config.intervals_api_key}".encode()).decode()
        return {
            "Authorization": f"Basic {token}",
            "Accept": "application/json",
        }

    def _get_athlete_id(self) -> str:
        aid = (self.config.intervals_athlete_id or "").strip()
        if not aid or "@" in aid:
            return "0"
        return aid

    def test_connection(self) -> Dict[str, Any]:
        """Test API Key connection with Intervals.icu and sync thresholds."""
        if not self.config.intervals_api_key:
            return {"status": "not_configured", "message": "No se ha configurado API Key de Intervals.icu"}

        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}"
        try:
            resp = self._session.get(url, headers=self._get_auth_header(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                self.config.intervals_connected = True
                if "id" in data and not self.config.intervals_athlete_id:
                    self.config.intervals_athlete_id = str(data["id"])
                
                # Automatically extract and synchronize athlete thresholds from Intervals.icu
                thresholds = self.parse_and_apply_thresholds(data, save=True)

                return {
                    "status": "success",
                    "athlete_name": data.get("name", "Atleta Intervals"),
                    "athlete_id": data.get("id"),
                    "ftp": self.config.ftp,
                    "css_pace": self.config.css_pace,
                    "run_threshold_pace": self.config.run_threshold_pace,
                    "max_hr": self.config.max_hr,
                    "resting_hr": self.config.rest_hr_baseline,
                    "lthr": self.config.lthr,
                    "connected": True,
                    "thresholds": thresholds,
                }
            elif resp.status_code == 401:
                return {"status": "error", "message": "API Key inválida o no autorizada (401)"}
            else:
                return {"status": "error", "message": f"Error {resp.status_code}: {resp.text}"}
        except Exception as e:
            return {"status": "error", "message": f"Fallo de conexión con Intervals.icu: {str(e)}"}

    def parse_and_apply_thresholds(self, athlete_data: Dict[str, Any], save: bool = True) -> Dict[str, Any]:
        """Parses athlete settings & sportSettings from Intervals.icu,
        updates config athletic baselines, and returns the structured thresholds.
        """
        sport_settings = athlete_data.get("sportSettings", [])
        
        # 1. Baseline parameters from athlete profile
        if athlete_data.get("icu_resting_hr"):
            self.config.rest_hr_baseline = int(athlete_data["icu_resting_hr"])
        if athlete_data.get("icu_weight"):
            self.config.weight = float(athlete_data["icu_weight"])

        disciplines: Dict[str, Any] = {}

        for ss in sport_settings:
            types = [t.lower() for t in ss.get("types", [])]
            is_bike = any(x in types for x in ["ride", "virtualride", "mountainbikeride", "gravelride", "cyclocross"])
            is_run = any(x in types for x in ["run", "virtualrun", "trailrun"])
            is_swim = any(x in types for x in ["swim", "openwaterswim"])

            if is_bike:
                if ss.get("ftp"):
                    self.config.ftp = int(ss["ftp"])
                if ss.get("max_hr"):
                    self.config.max_hr = max(self.config.max_hr, int(ss["max_hr"]))
                if ss.get("lthr"):
                    self.config.lthr = int(ss["lthr"])

                # Build bike power zones in Watts dynamically from Intervals.icu FTP & power_zones %
                raw_pz = [float(p) for p in (ss.get("power_zones") or DEFAULT_BIKE_POWER_ZONE_PCTS)]
                pz_names = ss.get("power_zone_names") or ["Z1", "Z2", "Z3", "Z4", "Z5", "Z6", "Z7"]
                watt_zones = []
                prev_w = 0
                prev_pct = 0.0
                for idx, pct in enumerate(raw_pz):
                    name = pz_names[idx] if idx < len(pz_names) else f"Z{idx+1}"
                    is_open_top = pct >= 900
                    max_w = int(round(self.config.ftp * (pct / 100.0))) if not is_open_top else 9999
                    if idx == 0:
                        r_lbl = f"<{max_w}W"
                    elif is_open_top:
                        r_lbl = f">{prev_w - 1}W"
                    else:
                        r_lbl = f"{prev_w}-{max_w}W"
                    watt_zones.append({
                        "zone": idx + 1,
                        "id": f"Z{idx + 1}",
                        "name": name,
                        "percent_min": prev_pct,
                        "percent_max": pct,
                        "min_watts": prev_w,
                        "max_watts": max_w,
                        "range_label": r_lbl,
                    })
                    prev_w = max_w + 1
                    prev_pct = pct

                disciplines["cycling"] = {
                    "ftp": self.config.ftp,
                    "lthr": ss.get("lthr", self.config.lthr),
                    "max_hr": ss.get("max_hr", self.config.max_hr),
                    "hr_zones": ss.get("hr_zones", []),
                    "hr_zone_names": ss.get("hr_zone_names", []),
                    "power_zone_pcts": raw_pz,
                    "power_zone_names": pz_names,
                    "power_zones": watt_zones,
                }

            elif is_run:
                tp = ss.get("threshold_pace")
                if tp and tp > 0:
                    sec_km = 1000.0 / tp
                    m = int(sec_km // 60)
                    s = int(round(sec_km % 60))
                    if s >= 60:
                        m += 1
                        s = 0
                    self.config.run_threshold_pace = f"{m}:{s:02d}"

                if ss.get("max_hr"):
                    self.config.max_hr = max(self.config.max_hr, int(ss["max_hr"]))

                run_pz_pcts = [float(p) for p in (ss.get("pace_zones") or DEFAULT_PACE_ZONE_PCTS)]
                run_pz_names = ss.get("pace_zone_names") or [f"Z{i+1}" for i in range(len(run_pz_pcts))]
                run_pace_zones = _build_pace_zone_table(tp, run_pz_pcts, run_pz_names, 1000.0)

                disciplines["running"] = {
                    "threshold_pace": self.config.run_threshold_pace,
                    "threshold_speed_mps": round(float(tp), 4) if tp else None,
                    "lthr": ss.get("lthr", self.config.lthr),
                    "max_hr": ss.get("max_hr", self.config.max_hr),
                    "hr_zones": ss.get("hr_zones", []),
                    "hr_zone_names": ss.get("hr_zone_names", []),
                    "pace_zone_pcts": run_pz_pcts,
                    "pace_zone_names": run_pz_names,
                    "pace_zones": run_pace_zones,
                }

            elif is_swim:
                tp = ss.get("threshold_pace")
                if tp and tp > 0:
                    sec_100m = 100.0 / tp
                    m = int(sec_100m // 60)
                    s = round(sec_100m % 60, 1)
                    if s >= 60.0:
                        m += 1
                        s = 0.0
                    self.config.css_pace = f"{m}:{s:04.1f}" if (s % 1 != 0) else f"{m}:{int(s):02d}.0"

                swim_pz_pcts = [float(p) for p in (ss.get("pace_zones") or DEFAULT_PACE_ZONE_PCTS)]
                swim_pz_names = ss.get("pace_zone_names") or [f"Z{i+1}" for i in range(len(swim_pz_pcts))]
                swim_pace_zones = _build_pace_zone_table(tp, swim_pz_pcts, swim_pz_names, 100.0)

                disciplines["swimming"] = {
                    "css_pace": self.config.css_pace,
                    "threshold_speed_mps": round(float(tp), 4) if tp else None,
                    "lthr": ss.get("lthr", self.config.lthr),
                    "max_hr": ss.get("max_hr", self.config.max_hr),
                    "hr_zones": ss.get("hr_zones", []),
                    "hr_zone_names": ss.get("hr_zone_names", []),
                    "pace_zone_pcts": swim_pz_pcts,
                    "pace_zone_names": swim_pz_names,
                    "pace_zones": swim_pace_zones,
                }

        self.config.thresholds_source = "intervals.icu"
        self.config.thresholds_last_sync = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.config.disciplines_thresholds = disciplines

        if save:
            save_config(self.config)
        self._last_threshold_sync_ts = time.time()

        return {
            "ftp": self.config.ftp,
            "css_pace": self.config.css_pace,
            "run_threshold_pace": self.config.run_threshold_pace,
            "max_hr": self.config.max_hr,
            "rest_hr": self.config.rest_hr_baseline,
            "lthr": self.config.lthr,
            "weight": self.config.weight,
            "disciplines": disciplines,
            "source": "intervals.icu",
            "last_sync": self.config.thresholds_last_sync,
        }

    def ensure_fresh_thresholds(self, max_age_seconds: int = 300) -> Dict[str, Any]:
        """Ensures disciplines_thresholds contains live power/pace zone definitions from Intervals.icu,
        refreshing automatically when stale or missing so threshold changes take effect immediately.
        """
        disc = self.config.disciplines_thresholds or {}
        has_full = (
            isinstance(disc.get("cycling"), dict) and bool(disc["cycling"].get("power_zone_pcts"))
            and isinstance(disc.get("running"), dict) and bool(disc["running"].get("pace_zone_pcts"))
            and isinstance(disc.get("swimming"), dict) and bool(disc["swimming"].get("pace_zone_pcts"))
        )
        now = time.time()
        if not has_full or (now - self._last_threshold_sync_ts) >= max_age_seconds:
            if self.config.intervals_api_key:
                self.sync_athlete_thresholds(save=True)
        return self.config.disciplines_thresholds or {}

    def sync_athlete_thresholds(self, save: bool = True) -> Dict[str, Any]:
        """Fetches live athlete profile and sport settings from Intervals.icu
        and updates app config with the latest thresholds.
        """
        if not self.config.intervals_api_key:
            return self._default_thresholds()

        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}"
        try:
            resp = self._session.get(url, headers=self._get_auth_header(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                self.config.intervals_connected = True
                return self.parse_and_apply_thresholds(data, save=save)
            else:
                logger.warning(f"Error fetching athlete settings: {resp.status_code} {resp.text}")
        except Exception as e:
            logger.warning(f"Failed to sync thresholds from Intervals: {e}")

        return self._default_thresholds()

    def get_athlete_thresholds(self) -> Dict[str, Any]:
        """Fetch athlete thresholds (FTP, CSS, Pace Thresholds, HR zones)."""
        if self.config.intervals_api_key and self.config.intervals_connected:
            return self.sync_athlete_thresholds(save=True)
        return self._default_thresholds()

    def _format_event_response(self, ev: Dict[str, Any]) -> Dict[str, Any]:
        """Normalizes an Intervals.icu calendar event (WORKOUT or NOTE) to app format."""
        category = ev.get("category", "")
        ev_type = ev.get("type") or ""
        sport = self._map_sport_type(ev_type)
        return {
            "id": str(ev.get("id")),
            "date": ev.get("start_date_local", "")[:10],
            "start_time": ev.get("start_date_local", ""),
            "name": ev.get("name", "Entrenamiento planificado"),
            "sport_type": sport,
            "category": category,
            "is_note": category == "NOTE",
            "is_workout": category == "WORKOUT",
            "planned_duration_seconds": ev.get("moving_time") or ev.get("duration") or 0,
            "planned_distance_meters": ev.get("distance") or 0,
            "planned_load": ev.get("icu_training_load") or 0,
            "description": ev.get("description") or "",
            "target_zones": self._extract_target_zones(ev),
            "target_zones_meters": self._extract_swim_target_zones_meters(ev) if sport == "swimming" else None,
            "workout_doc": ev.get("workout_doc"),
        }

    def get_event_detail(self, event_id: str) -> Optional[Dict[str, Any]]:
        """Fetch full single planned workout or note details from Intervals.icu."""
        if not self.config.intervals_api_key:
            return None
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events/{event_id}"
        try:
            resp = self._session.get(url, headers=self._get_auth_header(), timeout=8)
            if resp.status_code == 200:
                return self._format_event_response(resp.json())
        except Exception as e:
            logger.warning(f"Error fetching event {event_id}: {e}")
        return None

    def update_event(
        self,
        event_id: str,
        new_date: Optional[str] = None,
        name: Optional[str] = None,
        description: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Updates date, title, and/or text description of a planned workout or NOTE
        directly in Intervals.icu and returns the freshly parsed event detail.
        """
        if not self.config.intervals_api_key:
            return None
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events/{event_id}"
        headers = self._get_auth_header()

        # Fetch current event to preserve time suffix and unchanged fields
        cur_ev: Dict[str, Any] = {}
        time_suffix = "T00:00:00"
        try:
            cur_resp = self._session.get(url, headers=headers, timeout=8)
            if cur_resp.status_code == 200:
                cur_ev = cur_resp.json()
                cur_start = str(cur_ev.get("start_date_local") or "")
                if len(cur_start) >= 19 and "T" in cur_start:
                    time_suffix = cur_start[10:19]
        except Exception as e:
            logger.warning(f"Could not read existing event {event_id} before update: {e}")

        payload: Dict[str, Any] = {}
        if new_date and len(new_date.strip()) >= 10:
            payload["start_date_local"] = f"{new_date.strip()[:10]}{time_suffix}"
        if name is not None and name.strip():
            payload["name"] = name.strip()
        if description is not None:
            payload["description"] = description

        if not payload:
            return self._format_event_response(cur_ev) if cur_ev else None

        try:
            resp = self._session.put(url, headers=headers, json=payload, timeout=12)
            if resp.status_code in (200, 201):
                updated_ev = resp.json()
                return self._format_event_response(updated_ev)
            else:
                logger.error(f"Failed to update event {event_id} in Intervals: {resp.status_code} - {resp.text}")
        except Exception as e:
            logger.error(f"Error updating event {event_id} in Intervals: {e}")
        return None

    def update_event_date(self, event_id: str, new_date: str) -> Optional[Dict[str, Any]]:
        """Updates the scheduled date of an event/workout directly in Intervals.icu."""
        return self.update_event(event_id, new_date=new_date)

    def get_activity_intervals(self, icu_id: str) -> List[Dict[str, Any]]:
        """Fetches Intervals.icu detected intervals (including intra-interval decoupling, zone, max_watts, WORK/RECOVERY)."""
        if not self.config.intervals_api_key or not icu_id:
            return []
        try:
            ri = self._session.get(
                f"{INTERVALS_BASE_URL}/activity/{icu_id}/intervals",
                headers=self._get_auth_header(),
                timeout=10,
            )
            if ri.status_code != 200:
                return []
            iv_data = ri.json()
            raw_ivs = iv_data.get("icu_intervals", []) if isinstance(iv_data, dict) else (iv_data if isinstance(iv_data, list) else [])
            parsed: List[Dict[str, Any]] = []
            for idx, iv in enumerate(raw_ivs):
                if not isinstance(iv, dict):
                    continue
                dur = float(iv.get("moving_time") or iv.get("elapsed_time") or 0.0)
                dist = float(iv.get("distance") or 0.0)
                spd = float(iv.get("average_speed") or (dist / dur if dur > 0 else 0.0))
                dec_val = iv.get("decoupling")
                parsed.append({
                    "interval_index": idx + 1,
                    "type": str(iv.get("type") or "WORK").upper(),
                    "label": iv.get("label") or "",
                    "zone": iv.get("zone"),
                    "start_time_sec": round(float(iv.get("start_time") or 0.0), 1) if iv.get("start_time") is not None else None,
                    "end_time_sec": round(float(iv.get("end_time") or 0.0), 1) if iv.get("end_time") is not None else None,
                    "duration_seconds": round(dur, 1),
                    "elapsed_seconds": round(float(iv.get("elapsed_time") or dur), 1),
                    "distance_meters": round(dist, 1),
                    "avg_speed_mps": round(spd, 4) if spd else None,
                    "gap_mps": round(float(iv["gap"]), 4) if iv.get("gap") else None,
                    "avg_power": round(float(iv["average_watts"]), 1) if iv.get("average_watts") is not None else None,
                    "weighted_power": round(float(iv["weighted_average_watts"]), 1) if iv.get("weighted_average_watts") is not None else None,
                    "max_power": round(float(iv["max_watts"]), 1) if iv.get("max_watts") is not None else None,
                    "avg_heart_rate": round(float(iv["average_heartrate"]), 1) if iv.get("average_heartrate") is not None else None,
                    "max_heart_rate": round(float(iv["max_heartrate"]), 1) if iv.get("max_heartrate") is not None else None,
                    "avg_cadence": round(float(iv["average_cadence"]), 1) if iv.get("average_cadence") is not None else None,
                    "decoupling_percent": round(float(dec_val), 2) if dec_val is not None else None,
                    "training_load": round(float(iv["training_load"]), 1) if iv.get("training_load") is not None else None,
                })
            return parsed
        except Exception as e:
            logger.warning(f"Error fetching Intervals.icu intervals for {icu_id}: {e}")
            return []

    def get_wellness_range(self, oldest: str, newest: str, ttl_seconds: int = 180) -> Dict[str, Dict[str, Any]]:
        """Fetches daily wellness (RHR, HRV, sleep, readiness) for a date range in ONE single
        Intervals.icu API call (~0.2s), replacing dozens of sequential Garmin wellness calls.
        """
        if not self.config.intervals_api_key:
            return {}
        key = f"{oldest}:{newest}"
        now = time.time()
        cached = self._wellness_range_cache.get(key)
        if cached and (now - cached[0]) < ttl_seconds:
            return cached[1]
        athlete_id = self._get_athlete_id()
        try:
            resp = self._session.get(
                f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/wellness",
                headers=self._get_auth_header(),
                params={"oldest": oldest, "newest": newest},
                timeout=10,
            )
            if resp.status_code != 200:
                return {}
            raw = resp.json()
            if not isinstance(raw, list):
                return {}
            by_day: Dict[str, Dict[str, Any]] = {}
            for row in raw:
                if not isinstance(row, dict):
                    continue
                ds = str(row.get("id") or "")[:10]
                if len(ds) != 10:
                    continue
                sleep_secs = row.get("sleepSecs") or 0
                hrv_v = row.get("hrv")
                rhr_v = row.get("restingHR")
                by_day[ds] = {
                    "date": ds,
                    "resting_hr": round(float(rhr_v)) if rhr_v is not None else None,
                    "hrv_ms": round(float(hrv_v)) if hrv_v is not None else None,
                    "hrv_last_night_avg": round(float(hrv_v)) if hrv_v is not None else None,
                    "hrv_status": "BALANCED" if hrv_v else None,
                    "sleep_hours": round(float(sleep_secs) / 3600.0, 2) if sleep_secs else None,
                    "sleep_score": row.get("sleepScore"),
                    "training_readiness_score": row.get("readiness"),
                    "ctl": round(float(row["ctl"]), 1) if row.get("ctl") is not None else None,
                    "atl": round(float(row["atl"]), 1) if row.get("atl") is not None else None,
                }
            self._wellness_range_cache[key] = (now, by_day)
            return by_day
        except Exception as e:
            logger.debug(f"Error fetching Intervals.icu wellness range {oldest}..{newest}: {e}")
            return {}

    def _fetch_raw_events_cached(self, oldest: str, newest: str, ttl_seconds: int = 300) -> List[Dict[str, Any]]:
        """Fetches raw Intervals.icu calendar events with short TTL caching."""
        if not self.config.intervals_api_key:
            return []
        key = f"{oldest}:{newest}"
        now = time.time()
        cached = self._season_events_cache.get(key)
        if cached and (now - cached[0]) < ttl_seconds:
            return cached[1]
        athlete_id = self._get_athlete_id()
        try:
            resp = self._session.get(
                f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events",
                headers=self._get_auth_header(),
                params={"oldest": oldest, "newest": newest},
                timeout=12,
            )
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data, list):
                    self._season_events_cache[key] = (now, data)
                    return data
        except Exception as e:
            logger.warning(f"Error fetching raw Intervals.icu events ({oldest}..{newest}): {e}")
        return []

    def _get_upcoming_races_cached(self, ref_date: date) -> List[Dict[str, Any]]:
        """Fetches upcoming RACE_A / RACE_B / RACE_C / TARGET events in the next 180 days."""
        if not self.config.intervals_api_key:
            return []
        now = time.time()
        if self._races_cache and (now - self._races_cache[0]) < 1800:
            raw_races = self._races_cache[1]
        else:
            start_s = (date.today() - timedelta(days=30)).strftime("%Y-%m-%d")
            end_s = (date.today() + timedelta(days=210)).strftime("%Y-%m-%d")
            evs = self._fetch_raw_events_cached(start_s, end_s, ttl_seconds=1800)
            raw_races = [
                e for e in evs
                if isinstance(e, dict) and str(e.get("category") or "").upper() in ("RACE_A", "RACE_B", "RACE_C", "TARGET")
            ]
            self._races_cache = (now, raw_races)

        out: List[Dict[str, Any]] = []
        for r in raw_races:
            ds = str(r.get("start_date_local") or "")[:10]
            if len(ds) != 10:
                continue
            try:
                rd = datetime.strptime(ds, "%Y-%m-%d").date()
            except Exception:
                continue
            delta_days = (rd - ref_date).days
            if -3 <= delta_days <= 180:
                out.append({
                    "name": (r.get("name") or "").strip(),
                    "category": str(r.get("category") or "RACE"),
                    "date": ds,
                    "days_until": delta_days,
                    "weeks_until": round(delta_days / 7.0, 1),
                })
        out.sort(key=lambda x: x["days_until"])
        return out[:5]

    def get_season_phase_context(self, activity_date_str: str) -> Dict[str, Any]:
        """Reads the live Intervals.icu week-spanning period note (for_week=True, e.g. 'Base 2 1/4',
        'base 4/4', 'Base 1. 3/4', 'Prep 2', 'Específico 1/4', 'Taper') for the week of activity_date_str,
        along with previous/next week phases, same-day notes, weekly zone targets, and upcoming races.
        """
        ds = (activity_date_str or "")[:10]
        try:
            act_d = datetime.strptime(ds, "%Y-%m-%d").date()
        except Exception:
            act_d = date.today()
            ds = act_d.strftime("%Y-%m-%d")

        week_mon = act_d - timedelta(days=act_d.weekday())
        week_sun = week_mon + timedelta(days=6)
        prev_mon = week_mon - timedelta(days=7)
        prev_sun = week_mon - timedelta(days=1)
        next_mon = week_mon + timedelta(days=7)
        next_sun = next_mon + timedelta(days=6)

        events = self._fetch_raw_events_cached(
            prev_mon.strftime("%Y-%m-%d"),
            next_sun.strftime("%Y-%m-%d"),
            ttl_seconds=300,
        )

        phase_keywords = (
            "base", "prep", "build", "construc", "espec", "peak", "pico",
            "taper", "afin", "comp", "desc", "recup", "trans", "meso", "carga", "impacto", "general"
        )

        def _extract_week_phase(w_mon: date, w_sun: date) -> Tuple[Optional[str], str, Optional[str]]:
            """Returns (phase_name, phase_desc, weekly_zones_note_text) for ISO week [w_mon..w_sun]."""
            week_notes: List[Dict[str, Any]] = []
            for e in events:
                if not isinstance(e, dict):
                    continue
                if str(e.get("category") or "").upper() != "NOTE":
                    continue
                s_str = str(e.get("start_date_local") or "")[:10]
                e_str = str(e.get("end_date_local") or s_str)[:10]
                if len(s_str) != 10:
                    continue
                try:
                    sd = datetime.strptime(s_str, "%Y-%m-%d").date()
                    ed = datetime.strptime(e_str, "%Y-%m-%d").date()
                except Exception:
                    continue
                is_for_week = bool(e.get("for_week"))
                spans_week = (ed - sd).days >= 5 and sd <= w_sun and ed > w_mon
                if (is_for_week and w_mon <= sd <= w_sun) or spans_week:
                    week_notes.append(e)

            zones_note_text: Optional[str] = None
            phase_candidates: List[Tuple[int, str, str]] = []
            for n in week_notes:
                nm = (n.get("name") or "").strip()
                desc = (n.get("description") or "").strip()
                nm_low = nm.lower()
                if nm_low in ("zonas", "zona") or nm_low.startswith("zonas "):
                    zones_note_text = desc or nm
                    continue
                score = 0
                if re.search(r"\b\d+\s*/\s*\d+\b", nm_low):
                    score += 10
                if any(k in nm_low for k in phase_keywords):
                    score += 8
                if bool(n.get("for_week")):
                    score += 3
                if nm:
                    phase_candidates.append((score, nm, desc))

            phase_candidates.sort(key=lambda x: x[0], reverse=True)
            if phase_candidates:
                _, p_name, p_desc = phase_candidates[0]
                return p_name, p_desc, zones_note_text
            return None, "", zones_note_text

        cur_phase, cur_desc, cur_zones_note = _extract_week_phase(week_mon, week_sun)
        prev_phase, _, _ = _extract_week_phase(prev_mon, prev_sun)
        next_phase, _, _ = _extract_week_phase(next_mon, next_sun)

        # Same-day athlete notes (not week-spanning)
        day_notes: List[str] = []
        for e in events:
            if not isinstance(e, dict) or str(e.get("category") or "").upper() != "NOTE":
                continue
            if bool(e.get("for_week")):
                continue
            s_str = str(e.get("start_date_local") or "")[:10]
            if s_str == ds:
                nm = (e.get("name") or "").strip()
                dc = (e.get("description") or "").strip()
                txt = f"{nm}: {dc}" if (nm and dc) else (nm or dc)
                if txt:
                    day_notes.append(txt[:280])

        week_in_block: Optional[int] = None
        total_weeks_in_block: Optional[int] = None
        if cur_phase:
            m_frac = re.search(r"(\d+)\s*/\s*(\d+)", cur_phase)
            if m_frac:
                week_in_block = int(m_frac.group(1))
                total_weeks_in_block = int(m_frac.group(2))

        upcoming_races = self._get_upcoming_races_cached(act_d)

        return {
            "activity_date": ds,
            "week_range": f"{week_mon.strftime('%Y-%m-%d')} → {week_sun.strftime('%Y-%m-%d')}",
            "phase_name": cur_phase or self.config.athlete_phase or "Periodo de Base",
            "phase_description": cur_desc[:400] if cur_desc else "",
            "week_in_block": week_in_block,
            "total_weeks_in_block": total_weeks_in_block,
            "prev_week_phase": prev_phase,
            "next_week_phase": next_phase,
            "weekly_zones_note": cur_zones_note[:500] if cur_zones_note else None,
            "day_notes": day_notes[:5],
            "upcoming_races": upcoming_races,
            "source": "intervals.icu_week_note" if cur_phase else "config_fallback",
        }

    def _compute_stream_profile(
        self,
        smap: Dict[str, List[Any]],
        sport_type: str,
        disciplines_thresholds: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        """Computes a comprehensive 1 Hz second-by-second physiological & mechanical fingerprint
        directly from Intervals.icu raw streams:
        - Rolling Mean Maximal Efforts (MMP power / best rolling pace with exact timestamps & HR)
        - True 1 Hz Zone Distributions (Power/Pace Z1-Z7 + HR zones + time above LTHR thresholds)
        - Percentiles (P10..P99) & Coasting/Pause ratios
        - Contiguous Effort Surge Detector (catches un-lapped spikes, climbs, sprints, surges)
        - Chronological Quartiles (Q1->Q4) & 8-segment evolution ribbon with Q1->Q4 drift
        - Biomechanics (Cycling cadence/torque/coasting; Running GCT/VO/VR/step length/elevation; Swim cadence)
        - Post-peak HR Recovery (HRR-60s)
        """
        t_arr = smap.get("time") or []
        n = len(t_arr)
        if n < 15:
            return None

        w_arr = smap.get("watts") or []
        hr_arr = smap.get("heartrate") or []
        v_arr = smap.get("velocity_smooth") or []
        cad_arr = smap.get("cadence") or []
        alt_arr = smap.get("altitude") or []
        trq_arr = smap.get("torque") or []
        resp_arr = smap.get("respiration") or []
        gct_arr = smap.get("stance_time") or []
        vo_arr = smap.get("vertical_oscillation") or []
        vr_arr = smap.get("vertical_ratio") or []
        sl_arr = smap.get("step_length") or []

        disc = disciplines_thresholds or self.config.disciplines_thresholds or {}
        bike_cfg = disc.get("cycling") or {}
        run_cfg = disc.get("running") or {}
        swim_cfg = disc.get("swimming") or {}

        ftp = float(bike_cfg.get("ftp") or self.config.ftp or 348.0)
        bike_pcts = [float(p) for p in (bike_cfg.get("power_zone_pcts") or DEFAULT_BIKE_POWER_ZONE_PCTS)]
        run_tp = float(run_cfg.get("threshold_speed_mps") or 4.5455)
        run_pcts = [float(p) for p in (run_cfg.get("pace_zone_pcts") or DEFAULT_PACE_ZONE_PCTS)]
        swim_tp = float(swim_cfg.get("threshold_speed_mps") or 1.1236)
        swim_pcts = [float(p) for p in (swim_cfg.get("pace_zone_pcts") or DEFAULT_PACE_ZONE_PCTS)]
        lthr = float(
            (bike_cfg.get("lthr") if sport_type == "cycling" else (run_cfg.get("lthr") if sport_type == "running" else swim_cfg.get("lthr")))
            or self.config.lthr or 159.0
        )
        hr_zones_bounds = (
            (bike_cfg.get("hr_zones") if sport_type == "cycling" else (run_cfg.get("hr_zones") if sport_type == "running" else swim_cfg.get("hr_zones")))
            or []
        )

        def _fmt_t(sec: float) -> str:
            s = int(round(max(0.0, sec)))
            return f"{s // 60}:{s % 60:02d}"

        def _fmt_p_run(spd: float) -> str:
            return (_format_pace_secs(1000.0 / spd) or "--:--") + "/km" if spd > 0.2 else "--:--/km"

        def _fmt_p_swim(spd: float) -> str:
            if spd <= 0.15:
                return "--:--/100m"
            sec_100 = 100.0 / spd
            return f"{int(sec_100 // 60)}:{sec_100 % 60:04.1f}/100m"

        def _safe_f(arr: List[Any], i: int) -> Optional[float]:
            if i < len(arr) and arr[i] is not None:
                try:
                    return float(arr[i])
                except Exception:
                    return None
            return None

        def _pct_of_sorted(sorted_vals: List[float], p: float) -> Optional[float]:
            if not sorted_vals:
                return None
            idx = int(round((len(sorted_vals) - 1) * p))
            idx = max(0, min(len(sorted_vals) - 1, idx))
            return sorted_vals[idx]

        # 1. Build clean time axis & detect pauses
        t_clean: List[float] = []
        active_secs = 0.0
        paused_secs = 0.0
        pause_count = 0
        for i in range(n):
            tv = _safe_f(t_arr, i)
            if tv is None:
                tv = (t_clean[-1] + 1.0) if t_clean else 0.0
            if i > 0:
                dt = tv - t_clean[-1]
                if dt > 5.0:
                    paused_secs += dt
                    pause_count += 1
                elif dt > 0:
                    active_secs += dt
            t_clean.append(tv)

        # Normalize running cadence (single-foot -> total spm)
        cad_mult = 1.0
        if sport_type == "running" and cad_arr:
            nonzero_cad = sorted([float(x) for x in cad_arr if x is not None and float(x) > 30])
            if nonzero_cad and _pct_of_sorted(nonzero_cad, 0.5) < 125.0:
                cad_mult = 2.0

        # Helper to classify zone 1..7 from 1 Hz value
        def _z_power(w: float) -> int:
            pct = (w / ftp) * 100.0 if ftp > 0 else 0.0
            for idx_z, bound in enumerate(bike_pcts):
                if pct <= bound:
                    return idx_z + 1
            return len(bike_pcts)

        def _z_speed(v: float, tp: float, pcts: List[float]) -> int:
            pct = (v / tp) * 100.0 if tp > 0 else 0.0
            for idx_z, bound in enumerate(pcts):
                if pct <= bound:
                    return idx_z + 1
            return len(pcts)

        def _z_hr(hr: float) -> int:
            if hr_zones_bounds:
                for idx_z, bound in enumerate(hr_zones_bounds):
                    try:
                        if hr <= float(bound):
                            return idx_z + 1
                    except Exception:
                        pass
                return len(hr_zones_bounds) + 1
            # Fallback % LTHR 5-zone model
            pct = (hr / lthr) * 100.0 if lthr > 0 else 0.0
            if pct < 81:
                return 1
            if pct < 89:
                return 2
            if pct < 94:
                return 3
            if pct < 100:
                return 4
            return 5

        # 2. Best rolling mean maximal efforts via O(N) sliding window on actual timestamps
        def _best_rolling_windows(
            val_arr: List[Any],
            windows: List[int],
            min_valid_val: Optional[float] = None,
        ) -> List[Dict[str, Any]]:
            if not val_arr:
                return []
            results: List[Dict[str, Any]] = []
            for win_s in windows:
                if active_secs < win_s * 0.9:
                    continue
                l_ptr = 0
                sum_v = 0.0
                cnt_v = 0
                sum_hr = 0.0
                cnt_hr = 0
                sum_w = 0.0
                cnt_w = 0
                best_avg = -1.0
                best_t0 = 0.0
                best_hr = None
                best_w = None

                for r_ptr in range(n):
                    vr = _safe_f(val_arr, r_ptr)
                    if vr is not None and (min_valid_val is None or vr >= min_valid_val):
                        sum_v += vr
                        cnt_v += 1
                    hrr = _safe_f(hr_arr, r_ptr)
                    if hrr is not None and hrr > 35:
                        sum_hr += hrr
                        cnt_hr += 1
                    wr = _safe_f(w_arr, r_ptr)
                    if wr is not None and wr >= 0:
                        sum_w += wr
                        cnt_w += 1

                    while l_ptr < r_ptr and (t_clean[r_ptr] - t_clean[l_ptr]) >= (win_s - 1):
                        span = t_clean[r_ptr] - t_clean[l_ptr]
                        # Ensure no big pause inside the rolling window
                        if span <= win_s + max(8, int(win_s * 0.08)) and cnt_v >= max(3, int(win_s * 0.80)):
                            avg_v = sum_v / cnt_v
                            if avg_v > best_avg:
                                best_avg = avg_v
                                best_t0 = t_clean[l_ptr]
                                best_hr = round(sum_hr / cnt_hr, 1) if cnt_hr >= max(2, int(win_s * 0.5)) else None
                                best_w = round(sum_w / cnt_w, 1) if cnt_w >= max(2, int(win_s * 0.5)) else None
                        vl = _safe_f(val_arr, l_ptr)
                        if vl is not None and (min_valid_val is None or vl >= min_valid_val):
                            sum_v -= vl
                            cnt_v -= 1
                        hrl = _safe_f(hr_arr, l_ptr)
                        if hrl is not None and hrl > 35:
                            sum_hr -= hrl
                            cnt_hr -= 1
                        wl = _safe_f(w_arr, l_ptr)
                        if wl is not None and wl >= 0:
                            sum_w -= wl
                            cnt_w -= 1
                        l_ptr += 1

                if best_avg > 0:
                    w_lbl = f"{win_s}s" if win_s < 60 else f"{win_s // 60}min"
                    if sport_type == "cycling":
                        results.append({
                            "window": w_lbl,
                            "watts": round(best_avg, 1),
                            "pct_ftp": round((best_avg / ftp) * 100.0, 1) if ftp > 0 else None,
                            "at_time": _fmt_t(best_t0),
                            "avg_hr": best_hr,
                        })
                    elif sport_type == "running":
                        results.append({
                            "window": w_lbl,
                            "pace": _fmt_p_run(best_avg),
                            "speed_mps": round(best_avg, 3),
                            "pct_threshold": round((best_avg / run_tp) * 100.0, 1) if run_tp > 0 else None,
                            "watts": best_w,
                            "at_time": _fmt_t(best_t0),
                            "avg_hr": best_hr,
                        })
                    elif sport_type == "swimming":
                        results.append({
                            "window": w_lbl,
                            "pace_100m": _fmt_p_swim(best_avg),
                            "speed_mps": round(best_avg, 3),
                            "pct_css": round((best_avg / swim_tp) * 100.0, 1) if swim_tp > 0 else None,
                            "at_time": _fmt_t(best_t0),
                            "avg_hr": best_hr,
                        })
            return results

        if sport_type == "cycling":
            best_efforts = _best_rolling_windows(w_arr, [5, 15, 30, 60, 180, 300, 600, 1200, 1800, 3600], min_valid_val=0.0)
        elif sport_type == "running":
            best_efforts = _best_rolling_windows(v_arr, [30, 60, 180, 300, 600, 1200], min_valid_val=0.5)
        elif sport_type == "swimming":
            best_efforts = _best_rolling_windows(v_arr, [30, 60, 180, 300, 600], min_valid_val=0.35)
        else:
            best_efforts = []

        # 3. Second-by-second distributions, zones, percentiles, coasting, and surge detection
        out_zones: Dict[str, int] = {f"Z{z}": 0 for z in range(1, 8)}
        hr_zones: Dict[str, int] = {}
        hr_above_85 = 0
        hr_above_90 = 0
        hr_above_95 = 0
        hr_above_100 = 0
        hr_valid_vals: List[float] = []
        w_valid_vals: List[float] = []
        w_active_vals: List[float] = []
        v_active_vals: List[float] = []
        coasting_secs = 0
        active_out_secs = 0

        # Surge detector helper (bridges micro-dips <= 3s)
        def _detect_surges(threshold_fn, min_dur_s: int, val_arr_s: List[Any]) -> Dict[str, Any]:
            episodes: List[Dict[str, Any]] = []
            in_ep = False
            ep_start_i = 0
            ep_last_hit_i = 0
            ep_vals: List[float] = []
            ep_hrs: List[float] = []
            for idx_i in range(n):
                vv = _safe_f(val_arr_s, idx_i)
                hit = (vv is not None) and threshold_fn(vv)
                if hit:
                    if not in_ep:
                        in_ep = True
                        ep_start_i = idx_i
                        ep_vals = []
                        ep_hrs = []
                    ep_last_hit_i = idx_i
                    ep_vals.append(vv)
                    hh = _safe_f(hr_arr, idx_i)
                    if hh and hh > 35:
                        ep_hrs.append(hh)
                elif in_ep:
                    gap = t_clean[idx_i] - t_clean[ep_last_hit_i]
                    if gap > 3.0:
                        dur_ep = max(1.0, t_clean[ep_last_hit_i] - t_clean[ep_start_i] + 1.0)
                        if dur_ep >= min_dur_s and ep_vals:
                            episodes.append({
                                "start_time": _fmt_t(t_clean[ep_start_i]),
                                "duration_s": int(round(dur_ep)),
                                "avg_val": round(sum(ep_vals) / len(ep_vals), 2),
                                "peak_val": round(max(ep_vals), 2),
                                "avg_hr": round(sum(ep_hrs) / len(ep_hrs), 1) if ep_hrs else None,
                            })
                        in_ep = False
            if in_ep and ep_vals:
                dur_ep = max(1.0, t_clean[ep_last_hit_i] - t_clean[ep_start_i] + 1.0)
                if dur_ep >= min_dur_s:
                    episodes.append({
                        "start_time": _fmt_t(t_clean[ep_start_i]),
                        "duration_s": int(round(dur_ep)),
                        "avg_val": round(sum(ep_vals) / len(ep_vals), 2),
                        "peak_val": round(max(ep_vals), 2),
                        "avg_hr": round(sum(ep_hrs) / len(ep_hrs), 1) if ep_hrs else None,
                    })
            if not episodes:
                return {"count": 0, "total_secs": 0}
            return {
                "count": len(episodes),
                "total_secs": sum(e["duration_s"] for e in episodes),
                "longest_s": max(e["duration_s"] for e in episodes),
                "peak_val": max(e["peak_val"] for e in episodes),
                "avg_val": round(sum(e["avg_val"] * e["duration_s"] for e in episodes) / max(1, sum(e["duration_s"] for e in episodes)), 2),
                "sample_times": [f"{e['start_time']}({e['duration_s']}s)" for e in episodes[:8]],
            }

        for i in range(n):
            dt = 1.0
            if i > 0:
                raw_dt = t_clean[i] - t_clean[i - 1]
                dt = raw_dt if (0 < raw_dt <= 5.0) else 0.0
            if dt <= 0:
                continue
            dt_i = int(round(dt))

            hrv = _safe_f(hr_arr, i)
            if hrv is not None and hrv > 35:
                hr_valid_vals.append(hrv)
                hz = f"Z{_z_hr(hrv)}"
                hr_zones[hz] = hr_zones.get(hz, 0) + dt_i
                if hrv >= lthr * 0.85:
                    hr_above_85 += dt_i
                if hrv >= lthr * 0.90:
                    hr_above_90 += dt_i
                if hrv >= lthr * 0.95:
                    hr_above_95 += dt_i
                if hrv >= lthr:
                    hr_above_100 += dt_i

            if sport_type == "cycling":
                wv = _safe_f(w_arr, i)
                if wv is not None and wv >= 0:
                    w_valid_vals.append(wv)
                    active_out_secs += dt_i
                    if wv < 30.0:
                        coasting_secs += dt_i
                    else:
                        w_active_vals.append(wv)
                    out_zones[f"Z{_z_power(wv)}"] += dt_i
            elif sport_type == "running":
                vv = _safe_f(v_arr, i)
                if vv is not None and vv > 1.2:
                    v_active_vals.append(vv)
                    active_out_secs += dt_i
                    out_zones[f"Z{_z_speed(vv, run_tp, run_pcts)}"] += dt_i
                wv = _safe_f(w_arr, i)
                if wv is not None and wv > 50:
                    w_valid_vals.append(wv)
            elif sport_type == "swimming":
                vv = _safe_f(v_arr, i)
                if vv is not None and vv > 0.35:
                    v_active_vals.append(vv)
                    active_out_secs += dt_i
                    out_zones[f"Z{_z_speed(vv, swim_tp, swim_pcts)}"] += dt_i

        # Surge detection per sport
        surges: Dict[str, Any] = {}
        if sport_type == "cycling" and w_arr:
            z3_min = ftp * (bike_pcts[1] / 100.0) if len(bike_pcts) > 1 else ftp * 0.75
            z4_min = ftp * (bike_pcts[2] / 100.0) if len(bike_pcts) > 2 else ftp * 0.90
            z6_min = ftp * (bike_pcts[4] / 100.0) if len(bike_pcts) > 4 else ftp * 1.20
            surges["neuromuscular_z6_plus"] = _detect_surges(lambda w: w >= z6_min, 4, w_arr)
            surges["threshold_vo2_z4_plus"] = _detect_surges(lambda w: w >= z4_min, 15, w_arr)
            surges["tempo_z3_plus"] = _detect_surges(lambda w: w >= z3_min, 30, w_arr)
        elif sport_type == "running" and v_arr:
            z3_min_v = run_tp * (run_pcts[1] / 100.0) if len(run_pcts) > 1 else run_tp * 0.877
            z5_min_v = run_tp * (run_pcts[3] / 100.0) if len(run_pcts) > 3 else run_tp * 1.0
            surges["vo2_anaerobic_z5_plus"] = _detect_surges(lambda v: v >= z5_min_v, 10, v_arr)
            surges["tempo_threshold_z3_plus"] = _detect_surges(lambda v: v >= z3_min_v, 30, v_arr)
            for sk, sv in surges.items():
                if sv.get("count", 0) > 0:
                    sv["avg_pace"] = _fmt_p_run(sv["avg_val"])
                    sv["peak_pace"] = _fmt_p_run(sv["peak_val"])
        elif sport_type == "swimming" and v_arr:
            z3_min_sv = swim_tp * (swim_pcts[1] / 100.0) if len(swim_pcts) > 1 else swim_tp * 0.877
            surges["threshold_fast_z3_plus"] = _detect_surges(lambda v: v >= z3_min_sv, 15, v_arr)
            if surges["threshold_fast_z3_plus"].get("count", 0) > 0:
                surges["threshold_fast_z3_plus"]["avg_pace_100m"] = _fmt_p_swim(surges["threshold_fast_z3_plus"]["avg_val"])
                surges["threshold_fast_z3_plus"]["peak_pace_100m"] = _fmt_p_swim(surges["threshold_fast_z3_plus"]["peak_val"])

        # Percentiles
        percentiles: Dict[str, Any] = {}
        if hr_valid_vals:
            hs = sorted(hr_valid_vals)
            percentiles["hr_bpm"] = {
                "p10": round(_pct_of_sorted(hs, 0.10), 1),
                "p50_median": round(_pct_of_sorted(hs, 0.50), 1),
                "p90": round(_pct_of_sorted(hs, 0.90), 1),
                "p95": round(_pct_of_sorted(hs, 0.95), 1),
                "max": round(hs[-1], 1),
            }
        if sport_type == "cycling" and w_active_vals:
            ws = sorted(w_active_vals)
            percentiles["power_w_pedaling"] = {
                "p10": round(_pct_of_sorted(ws, 0.10), 1),
                "p25": round(_pct_of_sorted(ws, 0.25), 1),
                "p50_median": round(_pct_of_sorted(ws, 0.50), 1),
                "p75": round(_pct_of_sorted(ws, 0.75), 1),
                "p90": round(_pct_of_sorted(ws, 0.90), 1),
                "p95": round(_pct_of_sorted(ws, 0.95), 1),
                "p99": round(_pct_of_sorted(ws, 0.99), 1),
                "max": round(ws[-1], 1),
            }
        elif sport_type == "running" and v_active_vals:
            vs = sorted(v_active_vals)
            percentiles["pace_active"] = {
                "p10_slow": _fmt_p_run(_pct_of_sorted(vs, 0.10)),
                "p50_median": _fmt_p_run(_pct_of_sorted(vs, 0.50)),
                "p90_fast": _fmt_p_run(_pct_of_sorted(vs, 0.90)),
                "p95_fast": _fmt_p_run(_pct_of_sorted(vs, 0.95)),
                "p99_peak": _fmt_p_run(_pct_of_sorted(vs, 0.99)),
            }
        elif sport_type == "swimming" and v_active_vals:
            vs = sorted(v_active_vals)
            percentiles["pace_100m_active"] = {
                "p25": _fmt_p_swim(_pct_of_sorted(vs, 0.25)),
                "p50_median": _fmt_p_swim(_pct_of_sorted(vs, 0.50)),
                "p90_fast": _fmt_p_swim(_pct_of_sorted(vs, 0.90)),
            }

        # 4. Chronological Quartiles (Q1..Q4) & 8-segment evolution ribbon
        def _slice_summary(i0: int, i1: int, label: str) -> Dict[str, Any]:
            if i1 <= i0:
                return {"label": label}
            w_s = [_safe_f(w_arr, k) for k in range(i0, i1)]
            w_s = [x for x in w_s if x is not None and x >= 0]
            hr_s = [_safe_f(hr_arr, k) for k in range(i0, i1)]
            hr_s = [x for x in hr_s if x is not None and x > 35]
            v_min = 1.2 if sport_type == "running" else (0.35 if sport_type == "swimming" else 0.5)
            v_s = [_safe_f(v_arr, k) for k in range(i0, i1)]
            v_s = [x for x in v_s if x is not None and x > v_min]
            c_s = [_safe_f(cad_arr, k) for k in range(i0, i1)]
            c_s = [x * cad_mult for x in c_s if x is not None and x > 15]
            r_s = [_safe_f(resp_arr, k) for k in range(i0, i1)]
            r_s = [x for x in r_s if x is not None and 5 < x < 90]
            tr_s = [_safe_f(trq_arr, k) for k in range(i0, i1)]
            tr_s = [x for x in tr_s if x is not None and x > 0]
            gct_s = [_safe_f(gct_arr, k) for k in range(i0, i1)]
            gct_s = [x for x in gct_s if x is not None and 100 < x < 500]
            vo_s = [_safe_f(vo_arr, k) for k in range(i0, i1)]
            vo_s = [x / 10.0 for x in vo_s if x is not None and 20 < x < 200]
            sl_s = [_safe_f(sl_arr, k) for k in range(i0, i1)]
            sl_s = [x / 1000.0 for x in sl_s if x is not None and 300 < x < 2500]

            avg_w = round(sum(w_s) / len(w_s), 1) if w_s else None
            avg_hr = round(sum(hr_s) / len(hr_s), 1) if hr_s else None
            avg_v = (sum(v_s) / len(v_s)) if v_s else None
            ef = None
            if avg_hr and avg_hr > 0:
                if sport_type == "cycling" and avg_w and avg_w > 0:
                    ef = round(avg_w / avg_hr, 3)
                elif sport_type in ("running", "swimming") and avg_v and avg_v > 0:
                    ef = round((avg_v * 60.0) / avg_hr, 3)

            seg: Dict[str, Any] = {
                "label": label,
                "time_range": f"{_fmt_t(t_clean[i0])}–{_fmt_t(t_clean[min(n - 1, i1 - 1)])}",
                "avg_hr": avg_hr,
                "ef": ef,
            }
            if sport_type == "cycling":
                seg["avg_power_w"] = avg_w
                seg["max_power_w"] = round(max(w_s), 1) if w_s else None
                if tr_s:
                    seg["avg_torque_nm"] = round(sum(tr_s) / len(tr_s), 1)
            elif sport_type == "running":
                seg["avg_pace"] = _fmt_p_run(avg_v) if avg_v else None
                seg["avg_power_w"] = avg_w
                if gct_s:
                    seg["gct_ms"] = round(sum(gct_s) / len(gct_s), 1)
                if vo_s:
                    seg["vert_osc_cm"] = round(sum(vo_s) / len(vo_s), 2)
                if sl_s:
                    seg["step_len_m"] = round(sum(sl_s) / len(sl_s), 2)
            elif sport_type == "swimming":
                seg["avg_pace_100m"] = _fmt_p_swim(avg_v) if avg_v else None
            if c_s:
                seg["cadence"] = round(sum(c_s) / len(c_s), 1)
            if r_s:
                seg["respiration_rpm"] = round(sum(r_s) / len(r_s), 1)
            return seg

        quartiles = [
            _slice_summary((q * n) // 4, ((q + 1) * n) // 4, f"Q{q + 1}")
            for q in range(4)
        ]
        num_buckets = 8 if active_secs >= 1200 else 6
        timeline = [
            _slice_summary((b * n) // num_buckets, ((b + 1) * n) // num_buckets, f"S{b + 1}")
            for b in range(num_buckets)
        ]

        # Q1 -> Q4 drift deltas
        q_drift: Dict[str, Any] = {}
        q1, q4 = quartiles[0], quartiles[3]
        if q1.get("ef") and q4.get("ef") and q1["ef"] > 0:
            q_drift["ef_q1_to_q4_decoupling_pct"] = round(((q1["ef"] - q4["ef"]) / q1["ef"]) * 100.0, 2)
        if q1.get("avg_hr") and q4.get("avg_hr"):
            q_drift["hr_q1_to_q4_bpm"] = round(q4["avg_hr"] - q1["avg_hr"], 1)
        if q1.get("gct_ms") and q4.get("gct_ms"):
            q_drift["gct_q1_to_q4_ms"] = round(q4["gct_ms"] - q1["gct_ms"], 1)
        if q1.get("step_len_m") and q4.get("step_len_m"):
            q_drift["step_len_q1_to_q4_m"] = round(q4["step_len_m"] - q1["step_len_m"], 2)
        if q1.get("cadence") and q4.get("cadence"):
            q_drift["cadence_q1_to_q4"] = round(q4["cadence"] - q1["cadence"], 1)
        if q1.get("respiration_rpm") and q4.get("respiration_rpm"):
            q_drift["respiration_q1_to_q4_rpm"] = round(q4["respiration_rpm"] - q1["respiration_rpm"], 1)

        # 5. Biomechanics & HRR-60s
        biomechanics: Dict[str, Any] = {}
        if sport_type == "cycling":
            c_pos = [float(x) for x in cad_arr if x is not None and float(x) > 25]
            if c_pos:
                cs = sorted(c_pos)
                tot_c = len(c_pos)
                biomechanics["cadence_rpm"] = {
                    "avg": round(sum(c_pos) / tot_c, 1),
                    "median": round(_pct_of_sorted(cs, 0.50), 1),
                    "p10": round(_pct_of_sorted(cs, 0.10), 1),
                    "p90": round(_pct_of_sorted(cs, 0.90), 1),
                    "pct_low_force_lt75": round(sum(1 for x in c_pos if x < 75) / tot_c * 100.0, 1),
                    "pct_optimal_80_95": round(sum(1 for x in c_pos if 80 <= x <= 95) / tot_c * 100.0, 1),
                    "pct_high_gt95": round(sum(1 for x in c_pos if x > 95) / tot_c * 100.0, 1),
                }
            tr_pos = [float(x) for x in trq_arr if x is not None and float(x) > 0]
            if tr_pos:
                biomechanics["torque_nm"] = {
                    "avg": round(sum(tr_pos) / len(tr_pos), 1),
                    "max": round(max(tr_pos), 1),
                }
            if active_out_secs > 0:
                biomechanics["coasting_pct"] = round((coasting_secs / active_out_secs) * 100.0, 1)
        elif sport_type == "running":
            c_pos = [float(x) * cad_mult for x in cad_arr if x is not None and float(x) > 30]
            if c_pos:
                biomechanics["cadence_spm_avg"] = round(sum(c_pos) / len(c_pos), 1)
            gct_pos = [float(x) for x in gct_arr if x is not None and 100 < float(x) < 500]
            if gct_pos:
                biomechanics["gct_ms_avg"] = round(sum(gct_pos) / len(gct_pos), 1)
            vo_pos = [float(x) / 10.0 for x in vo_arr if x is not None and 20 < float(x) < 200]
            if vo_pos:
                biomechanics["vert_osc_cm_avg"] = round(sum(vo_pos) / len(vo_pos), 2)
            vr_pos = [float(x) for x in vr_arr if x is not None and 2 < float(x) < 20]
            if vr_pos:
                biomechanics["vert_ratio_pct_avg"] = round(sum(vr_pos) / len(vr_pos), 2)
            sl_pos = [float(x) / 1000.0 for x in sl_arr if x is not None and 300 < float(x) < 2500]
            if sl_pos:
                biomechanics["step_len_m_avg"] = round(sum(sl_pos) / len(sl_pos), 2)
            if w_valid_vals:
                biomechanics["run_power_w_avg"] = round(sum(w_valid_vals) / len(w_valid_vals), 1)
                biomechanics["run_power_w_max"] = round(max(w_valid_vals), 1)
            if alt_arr:
                a_clean = [float(x) for x in alt_arr if x is not None]
                if len(a_clean) >= 10:
                    gain = sum(max(0.0, a_clean[k] - a_clean[k - 1]) for k in range(1, len(a_clean)))
                    loss = sum(max(0.0, a_clean[k - 1] - a_clean[k]) for k in range(1, len(a_clean)))
                    biomechanics["elevation_gain_m"] = round(gain, 1)
                    biomechanics["elevation_loss_m"] = round(loss, 1)
        elif sport_type == "swimming":
            c_pos = [float(x) for x in cad_arr if x is not None and float(x) > 10]
            if c_pos:
                biomechanics["stroke_rate_avg"] = round(sum(c_pos) / len(c_pos), 1)
            if active_secs > 0:
                biomechanics["active_swim_pct"] = round(min(100.0, (active_out_secs / active_secs) * 100.0), 1)

        r_all = [float(x) for x in resp_arr if x is not None and 5 < float(x) < 90]
        if r_all:
            biomechanics["respiration_rpm_avg"] = round(sum(r_all) / len(r_all), 1)
            biomechanics["respiration_rpm_max"] = round(max(r_all), 1)

        # Post-peak HRR-60s (check HR drop 60s after session peak HR, ignoring final 60s)
        hrr_60s = None
        if hr_arr and n > 90:
            peak_hr_val = -1.0
            peak_hr_idx = -1
            end_limit_t = t_clean[-1] - 60.0
            for i in range(n):
                if t_clean[i] > end_limit_t:
                    break
                hv = _safe_f(hr_arr, i)
                if hv is not None and hv > peak_hr_val:
                    peak_hr_val = hv
                    peak_hr_idx = i
            if peak_hr_idx >= 0 and peak_hr_val >= 115:
                target_t = t_clean[peak_hr_idx] + 60.0
                for j in range(peak_hr_idx + 1, n):
                    if t_clean[j] >= target_t:
                        hv_after = _safe_f(hr_arr, j)
                        if hv_after is not None and hv_after > 40:
                            drop = round(peak_hr_val - hv_after, 1)
                            if drop >= 3.0:
                                hrr_60s = {
                                    "peak_hr": round(peak_hr_val, 1),
                                    "at_time": _fmt_t(t_clean[peak_hr_idx]),
                                    "hr_after_60s": round(hv_after, 1),
                                    "drop_bpm": drop,
                                }
                        break

        return {
            "samples_1hz": n,
            "active_seconds": int(round(active_secs)),
            "paused_seconds": int(round(paused_secs)),
            "pause_count": pause_count,
            "best_rolling_efforts": best_efforts,
            "stream_output_zones_min": {k: round(v / 60.0, 1) for k, v in out_zones.items() if v >= 3},
            "stream_hr_zones_min": {k: round(v / 60.0, 1) for k, v in sorted(hr_zones.items()) if v >= 3},
            "hr_high_intensity_min": {
                "gte_85pct_lthr": round(hr_above_85 / 60.0, 1),
                "gte_90pct_lthr": round(hr_above_90 / 60.0, 1),
                "gte_95pct_lthr": round(hr_above_95 / 60.0, 1),
                "gte_100pct_lthr": round(hr_above_100 / 60.0, 1),
            },
            "percentiles": percentiles,
            "effort_surges": surges,
            "quartiles": quartiles,
            "timeline_segments": timeline,
            "quartile_drift_q1_to_q4": q_drift,
            "biomechanics": biomechanics,
            "hrr_60s": hrr_60s,
        }

    def enrich_splits_with_streams(
        self,
        icu_id: str,
        splits: List[Dict[str, Any]],
        sport_type: str,
        icu_intervals: Optional[List[Dict[str, Any]]] = None,
        disciplines_thresholds: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        """Fetches full 1 Hz second-by-second streams from Intervals.icu in ONE single API call:
        1) Aligns every exact Garmin device lap (WITHOUT merging) to compute 1st/2nd half splits,
           peak power, and exact intra-lap decoupling (Pw:HR / Pa:HR).
        2) Computes and returns the full 1 Hz forensic `stream_profile` (MMP curve, surges,
           quartiles, timeline, biomechanics, HRR-60s) for deep AI coaching analysis.
        """
        if not self.config.intervals_api_key or not icu_id:
            return None

        try:
            stream_types = "time,watts,heartrate,velocity_smooth,cadence,altitude,torque,respiration,stance_time,vertical_oscillation,vertical_ratio,step_length"
            rs = self._session.get(
                f"{INTERVALS_BASE_URL}/activity/{icu_id}/streams.json?types={stream_types}",
                headers=self._get_auth_header(),
                timeout=15,
            )
            if rs.status_code != 200:
                return None
            raw_streams = rs.json()
            if not isinstance(raw_streams, list):
                return None

            smap = {s.get("type"): s.get("data", []) for s in raw_streams if isinstance(s, dict) and s.get("type")}
            t_arr = smap.get("time") or []
            w_arr = smap.get("watts") or []
            hr_arr = smap.get("heartrate") or []
            v_arr = smap.get("velocity_smooth") or []
            if not t_arr:
                return None

            # 1. Compute full second-by-second stream profile (works for cycling, running, swimming & strength!)
            stream_profile = self._compute_stream_profile(smap, sport_type, disciplines_thresholds)

            # 2. Enrich exact Garmin device laps if cycling/running & splits exist
            if splits and sport_type in ("cycling", "running"):
                def _avg_idx(arr: List[Any], indices: List[int]) -> Optional[float]:
                    vals = [float(arr[i]) for i in indices if i < len(arr) and arr[i] is not None]
                    return (sum(vals) / len(vals)) if vals else None

                def _max_idx(arr: List[Any], indices: List[int]) -> Optional[float]:
                    vals = [float(arr[i]) for i in indices if i < len(arr) and arr[i] is not None]
                    return max(vals) if vals else None

                cum_t = 0.0
                used_icu_iv_idxs = set()
                for sp in splits:
                    dur = float(sp.get("duration_seconds") or 0.0)
                    elap = float(sp.get("elapsed_seconds") or dur)
                    if sp.get("start_offset_seconds") is not None:
                        t0 = float(sp["start_offset_seconds"])
                    else:
                        t0 = cum_t
                    t1 = t0 + max(elap, dur)
                    cum_t = t1
                    sp["start_offset_seconds"] = round(t0, 1)
                    sp["end_offset_seconds"] = round(t1, 1)

                    if dur < 6.0:
                        sp["stream_enriched"] = True
                        continue

                    idxs = [i for i, tv in enumerate(t_arr) if tv is not None and t0 <= float(tv) < t1]
                    if len(idxs) < 4:
                        sp["stream_enriched"] = True
                        continue

                    p_max = _max_idx(w_arr, idxs)
                    if p_max is not None and (sp.get("max_power") is None or p_max > float(sp.get("max_power") or 0)):
                        sp["max_power"] = round(p_max, 1)

                    mid = len(idxs) // 2
                    h1_idx, h2_idx = idxs[:mid], idxs[mid:]
                    hr1 = _avg_idx(hr_arr, h1_idx)
                    hr2 = _avg_idx(hr_arr, h2_idx)

                    if sport_type == "cycling":
                        o1 = _avg_idx(w_arr, h1_idx)
                        o2 = _avg_idx(w_arr, h2_idx)
                        if o1 is not None and o2 is not None and hr1 and hr2 and o1 > 0 and hr1 > 0:
                            ef1 = o1 / hr1
                            ef2 = o2 / hr2
                            dec = round(((ef1 - ef2) / ef1) * 100.0, 2)
                            sp["intra_decoupling_percent"] = dec
                            sp["half_1"] = {"power_w": round(o1, 1), "hr": round(hr1, 1), "ef": round(ef1, 3)}
                            sp["half_2"] = {"power_w": round(o2, 1), "hr": round(hr2, 1), "ef": round(ef2, 3)}
                    else:  # running
                        v1 = _avg_idx(v_arr, h1_idx)
                        v2 = _avg_idx(v_arr, h2_idx)
                        if v1 is not None and v2 is not None and hr1 and hr2 and v1 > 0 and hr1 > 0:
                            ef1 = (v1 * 60.0) / hr1
                            ef2 = (v2 * 60.0) / hr2
                            dec = round(((ef1 - ef2) / ef1) * 100.0, 2)
                            sp["intra_decoupling_percent"] = dec
                            sp["half_1"] = {"speed_mps": round(v1, 3), "hr": round(hr1, 1), "ef": round(ef1, 3)}
                            sp["half_2"] = {"speed_mps": round(v2, 3), "hr": round(hr2, 1), "ef": round(ef2, 3)}

                    if isinstance(icu_intervals, list):
                        for iv_idx, iv in enumerate(icu_intervals):
                            if iv_idx in used_icu_iv_idxs:
                                continue
                            iv_dur = float(iv.get("duration_seconds") or 0)
                            iv_t0 = iv.get("start_time_sec")
                            if iv_dur > 0 and abs(iv_dur - dur) <= max(10.0, dur * 0.08):
                                if iv_t0 is None or abs(float(iv_t0) - t0) <= 20.0:
                                    used_icu_iv_idxs.add(iv_idx)
                                    if iv.get("decoupling_percent") is not None:
                                        sp["icu_decoupling_percent"] = iv["decoupling_percent"]
                                    break

                    sp["stream_enriched"] = True

            return stream_profile
        except Exception as e:
            logger.warning(f"Error enriching/analyzing streams for {icu_id}: {e}")
            return None

    def get_activities_by_range(self, oldest: str, newest: str) -> List[Dict[str, Any]]:
        """Fetches completed activities from Intervals.icu for a date range, including TSS and zone times."""
        if not self.config.intervals_api_key:
            return []
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/activities?oldest={oldest}&newest={newest}"
        try:
            resp = self._session.get(url, headers=self._get_auth_header(), timeout=12)
            if resp.status_code == 200:
                raw_acts = resp.json()
                results = []
                for a in raw_acts:
                    if not isinstance(a, dict):
                        continue
                    atype = a.get("type") or ""
                    sport = self._map_sport_type(atype)
                    load = a.get("icu_training_load")
                    results.append({
                        "icu_activity_id": str(a.get("id")),
                        "activity_id": str(a.get("external_id") or a.get("id")),
                        "external_id": str(a.get("external_id")) if a.get("external_id") else None,
                        "name": a.get("name") or "Actividad",
                        "activity_type": atype,
                        "sport_type": sport,
                        "start_time": a.get("start_date_local") or "",
                        "duration_seconds": float(a.get("moving_time") or a.get("elapsed_time") or 0.0),
                        "distance_meters": float(a.get("distance") or 0.0),
                        "avg_heart_rate": a.get("average_heartrate"),
                        "max_heart_rate": a.get("max_heartrate"),
                        "avg_power": a.get("icu_average_watts"),
                        "max_power": a.get("max_watts") or a.get("p_max"),
                        "normalised_power": a.get("icu_weighted_avg_watts"),
                        "avg_speed_mps": a.get("average_speed"),
                        "elevation_gain": a.get("total_elevation_gain"),
                        "calories": a.get("calories"),
                        "training_load": float(load) if load is not None else None,
                        "tss": round(float(load)) if load is not None else None,
                        "pace_zone_times": a.get("pace_zone_times"),
                        "icu_zone_times": a.get("icu_zone_times"),
                        "icu_hr_zone_times": a.get("icu_hr_zone_times"),
                    })
                return results
        except Exception as e:
            logger.warning(f"Error fetching Intervals.icu activities ({oldest}..{newest}): {e}")
        return []

    def get_activity_detail_by_id(self, icu_id: str) -> Optional[Dict[str, Any]]:
        """Fetches single activity details & lap intervals from Intervals.icu (used as fallback or enrichment)."""
        if not self.config.intervals_api_key:
            return None
        headers = self._get_auth_header()
        try:
            r = self._session.get(f"{INTERVALS_BASE_URL}/activity/{icu_id}", headers=headers, timeout=10)
            if r.status_code != 200:
                return None
            a = r.json()
            atype = a.get("type") or ""
            sport = self._map_sport_type(atype)
            load = a.get("icu_training_load")

            icu_intervals = self.get_activity_intervals(icu_id)
            splits = []
            for idx, iv in enumerate(icu_intervals):
                splits.append({
                    "lap_index": idx + 1,
                    "distance_meters": iv.get("distance_meters") or 0.0,
                    "duration_seconds": iv.get("duration_seconds") or 0.0,
                    "avg_heart_rate": iv.get("avg_heart_rate"),
                    "max_heart_rate": iv.get("max_heart_rate"),
                    "avg_speed_mps": iv.get("avg_speed_mps"),
                    "avg_power": iv.get("avg_power"),
                    "normalised_power": iv.get("weighted_power"),
                    "max_power": iv.get("max_power"),
                    "avg_cadence": iv.get("avg_cadence"),
                    "elevation_gain_meters": 0.0,
                })

            return {
                "activity_id": str(a.get("external_id") or a.get("id")),
                "icu_activity_id": str(a.get("id")),
                "name": a.get("name") or "Actividad",
                "activity_type": atype,
                "sport_type": sport,
                "start_time": a.get("start_date_local") or "",
                "duration_seconds": float(a.get("moving_time") or a.get("elapsed_time") or 0.0),
                "distance_meters": float(a.get("distance") or 0.0),
                "avg_heart_rate": a.get("average_heartrate"),
                "max_heart_rate": a.get("max_heartrate"),
                "avg_power": a.get("icu_average_watts"),
                "max_power": a.get("max_watts") or a.get("p_max"),
                "normalised_power": a.get("icu_weighted_avg_watts"),
                "avg_speed_mps": a.get("average_speed"),
                "calories": a.get("calories"),
                "elevation_gain_meters": a.get("total_elevation_gain"),
                "training_load": float(load) if load is not None else None,
                "tss": round(float(load)) if load is not None else None,
                "pace_zone_times": a.get("pace_zone_times"),
                "icu_zone_times": a.get("icu_zone_times"),
                "icu_hr_zone_times": a.get("icu_hr_zone_times"),
                "icu_intervals": icu_intervals,
                "splits": splits,
                "hr_zones": [],
            }
        except Exception as e:
            logger.warning(f"Error fetching Intervals activity detail {icu_id}: {e}")
        return None

    def create_calendar_note(self, date_str: str, name: str, description: str = "") -> Optional[Dict[str, Any]]:
        """Creates a calendar NOTE event directly in Intervals.icu."""
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events"
        payload = {
            "category": "NOTE",
            "start_date_local": f"{date_str}T09:00:00",
            "name": name,
            "description": description or ""
        }
        try:
            resp = self._session.post(url, headers=self._get_auth_header(), json=payload, timeout=10)
            if resp.status_code in (200, 201):
                ev = resp.json()
                return {
                    "id": str(ev.get("id")),
                    "date": date_str,
                    "name": ev.get("name", name),
                    "description": ev.get("description", description),
                    "category": "NOTE",
                    "is_note": True,
                }
            else:
                logger.error(f"Failed to create note in Intervals: {resp.status_code} - {resp.text}")
        except Exception as e:
            logger.error(f"Error creating note in Intervals: {e}")
        return None

    def delete_calendar_event(self, event_id: str) -> bool:
        """Deletes an event or note from Intervals.icu calendar."""
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events/{event_id}"
        try:
            resp = self._session.delete(url, headers=self._get_auth_header(), timeout=10)
            return resp.status_code in (200, 204)
        except Exception as e:
            logger.error(f"Error deleting event {event_id} in Intervals: {e}")
            return False

    def get_planned_events(self, oldest: str, newest: str) -> List[Dict[str, Any]]:
        """Fetch planned workouts / events for a date range."""
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/events?oldest={oldest}&newest={newest}"
        try:
            if not self.config.intervals_api_key:
                return self._generate_fallback_planned_events(oldest, newest)

            resp = self._session.get(url, headers=self._get_auth_header(), timeout=10)
            if resp.status_code == 200:
                events = resp.json()
                planned = []
                for ev in events:
                    category = ev.get("category", "")
                    ev_type = ev.get("type") or ""
                    sport = self._map_sport_type(ev_type)

                    planned.append({
                        "id": str(ev.get("id")),
                        "date": ev.get("start_date_local", "")[:10],
                        "start_time": ev.get("start_date_local", ""),
                        "name": ev.get("name", "Entrenamiento planificado"),
                        "sport_type": sport,
                        "is_note": category == "NOTE",
                        "is_workout": category == "WORKOUT",
                        "planned_duration_seconds": ev.get("moving_time") or ev.get("duration") or 0,
                        "planned_distance_meters": ev.get("distance") or 0,
                        "planned_load": ev.get("icu_training_load") or 0,
                        "description": ev.get("description", ""),
                        "target_zones": self._extract_target_zones(ev),
                        "target_zones_meters": self._extract_swim_target_zones_meters(ev) if sport == "swimming" else None,
                        "workout_doc": ev.get("workout_doc"),
                    })
                return planned
        except Exception as e:
            logger.warning(f"Error fetching planned events from Intervals: {e}")

        return self._generate_fallback_planned_events(oldest, newest)

    def get_wellness_pmc(self, oldest: str, newest: str) -> List[Dict[str, Any]]:
        """Fetch PMC daily metrics: CTL, ATL, TSB, HRV, resting HR."""
        athlete_id = self._get_athlete_id()
        url = f"{INTERVALS_BASE_URL}/athlete/{athlete_id}/wellness?oldest={oldest}&newest={newest}"
        try:
            if not self.config.intervals_api_key:
                return []

            resp = self._session.get(url, headers=self._get_auth_header(), timeout=10)
            if resp.status_code == 200:
                data = resp.json()
                results = []
                for day in data:
                    ctl = day.get("ctl", 0)
                    atl = day.get("atl", 0)
                    tsb = round(ctl - atl, 1)
                    results.append({
                        "date": day.get("id"),
                        "ctl": round(ctl, 1),
                        "atl": round(atl, 1),
                        "tsb": tsb,
                        "resting_hr": day.get("restingHR"),
                        "hrv": day.get("hrv"),
                        "sleep_secs": day.get("sleepSecs"),
                        "sleep_score": day.get("sleepScore"),
                        "readiness": day.get("readiness"),
                    })
                return results
        except Exception as e:
            logger.warning(f"Error fetching wellness from Intervals: {e}")
        return []

    def _default_thresholds(self) -> Dict[str, Any]:
        return {
            "ftp": self.config.ftp,
            "css_pace": self.config.css_pace,
            "run_threshold_pace": self.config.run_threshold_pace,
            "resting_hr": self.config.rest_hr_baseline,
            "max_hr": self.config.max_hr,
            "power_zones": [
                {"name": "Z1 Recuperación Activa", "min": 0, "max": int(self.config.ftp * 0.55)},
                {"name": "Z2 Resistencia Aeróbica", "min": int(self.config.ftp * 0.55), "max": int(self.config.ftp * 0.75)},
                {"name": "Z3 Tempo Aeróbico", "min": int(self.config.ftp * 0.76), "max": int(self.config.ftp * 0.90)},
                {"name": "Z4 Umbral Lactato", "min": int(self.config.ftp * 0.91), "max": int(self.config.ftp * 1.05)},
                {"name": "Z5 VO2 Máx", "min": int(self.config.ftp * 1.06), "max": int(self.config.ftp * 1.20)},
            ],
            "hr_zones": [
                {"name": "Z1 Recuperación", "min": 100, "max": 122},
                {"name": "Z2 Aeróbico Base", "min": 123, "max": 141},
                {"name": "Z3 Tempo", "min": 142, "max": 154},
                {"name": "Z4 Umbral", "min": 155, "max": 166},
                {"name": "Z5 Anaeróbico", "min": 167, "max": 182},
            ]
        }

    def _extract_swim_target_zones_meters(self, ev: Dict[str, Any]) -> Dict[str, int]:
        """Extracts planned swimming distance (in meters) per pace zone Z1-Z7 from workout_doc.steps,
        using the athlete's live Intervals.icu CSS threshold speed and pace zone boundaries.
        """
        zones_m: Dict[str, float] = {f"Z{i}": 0.0 for i in range(1, 8)}
        wdoc = ev.get("workout_doc") or {}
        raw_steps = wdoc.get("steps") if isinstance(wdoc, dict) else None

        swim_cfg = (self.config.disciplines_thresholds or {}).get("swimming") or {}
        swim_tp = float(swim_cfg.get("threshold_speed_mps") or 1.1236)
        swim_pcts = [float(p) for p in (swim_cfg.get("pace_zone_pcts") or DEFAULT_PACE_ZONE_PCTS)]

        def classify_step_zone(step: Dict[str, Any]) -> int:
            if step.get("maxeffort"):
                return 7
            pace = step.get("pace")
            if isinstance(pace, dict) and pace.get("units") == "pace_zone" and pace.get("value"):
                return max(1, min(7, int(pace["value"])))
            hr = step.get("hr")
            if isinstance(hr, dict) and hr.get("units") == "hr_zone" and hr.get("value"):
                return max(1, min(7, int(hr["value"])))
            dist = float(step.get("distance") or 0.0)
            dur = float(step.get("duration") or 0.0)
            if dist > 0 and dur > 0 and swim_tp > 0:
                pct = ((dist / dur) / swim_tp) * 100.0
                for idx, p_max in enumerate(swim_pcts[:7]):
                    if pct <= p_max:
                        return idx + 1
                return 7
            return 2

        def walk_steps(steps_list: List[Dict[str, Any]], mult: int = 1):
            for st in steps_list:
                if not isinstance(st, dict):
                    continue
                if st.get("reps") and isinstance(st.get("steps"), list):
                    walk_steps(st["steps"], mult * int(st.get("reps") or 1))
                else:
                    dist = float(st.get("distance") or 0.0)
                    if dist > 0:
                        z_num = classify_step_zone(st)
                        zones_m[f"Z{z_num}"] += dist * mult

        if isinstance(raw_steps, list) and len(raw_steps) > 0:
            walk_steps(raw_steps, 1)

        total_from_steps = sum(zones_m.values())
        planned_dist = float(ev.get("distance") or wdoc.get("distance") or 0.0)
        if total_from_steps <= 0 and planned_dist > 0:
            tz = self._extract_target_zones(ev)
            tot_t = float(sum(tz.values()) or 1.0)
            for z_key, secs in tz.items():
                if z_key in zones_m:
                    zones_m[z_key] = planned_dist * (secs / tot_t)

        return {k: int(round(v)) for k, v in zones_m.items()}

    def _extract_target_zones(self, ev: Dict[str, Any]) -> Dict[str, int]:
        """Extracts exact planned zone durations (in seconds, Z1-Z7) from Intervals.icu
        workout_doc.zoneTimes (canonical) or workout_doc.steps. Never invents fake
        interval zones for strength or blank placeholder workouts.
        """
        zones: Dict[str, int] = {f"Z{i}": 0 for i in range(1, 8)}

        if ev.get("category") == "NOTE":
            return zones

        wdoc = ev.get("workout_doc") or {}
        if isinstance(wdoc, dict):
            # 1. Canonical source: Intervals.icu pre-computed workout_doc.zoneTimes (Z1..Z7, excluding overlapping 'SS')
            zone_times = wdoc.get("zoneTimes")
            if isinstance(zone_times, list):
                zt_total = 0
                for z_item in zone_times:
                    if not isinstance(z_item, dict):
                        continue
                    zid = str(z_item.get("id") or "")
                    secs = int(round(float(z_item.get("secs") or 0)))
                    if zid in zones and secs > 0:
                        zones[zid] += secs
                        zt_total += secs
                if zt_total > 0:
                    return zones

            # 2. Secondary source: walk structured workout_doc.steps if zoneTimes wasn't populated
            raw_steps = wdoc.get("steps")
            if isinstance(raw_steps, list) and len(raw_steps) > 0:
                bike_cfg = (self.config.disciplines_thresholds or {}).get("cycling") or {}
                bike_pcts = [float(p) for p in (bike_cfg.get("power_zone_pcts") or DEFAULT_BIKE_POWER_ZONE_PCTS)]

                def _step_zone(step: Dict[str, Any]) -> Optional[int]:
                    pwr = step.get("power")
                    if isinstance(pwr, dict):
                        units = pwr.get("units") or ""
                        if units == "power_zone" and pwr.get("value"):
                            return max(1, min(7, int(pwr["value"])))
                        if units == "%ftp":
                            start_p = float(pwr.get("start") if pwr.get("start") is not None else (pwr.get("value") or 0))
                            end_p = float(pwr.get("end") if pwr.get("end") is not None else start_p)
                            avg_p = (start_p + end_p) / 2.0
                            if avg_p > 0:
                                for idx, p_max in enumerate(bike_pcts[:7]):
                                    if avg_p <= p_max:
                                        return idx + 1
                                return 7
                    pace = step.get("pace")
                    if isinstance(pace, dict) and pace.get("units") == "pace_zone" and pace.get("value"):
                        return max(1, min(7, int(pace["value"])))
                    hr = step.get("hr")
                    if isinstance(hr, dict) and hr.get("units") == "hr_zone" and hr.get("value"):
                        return max(1, min(7, int(hr["value"])))
                    return None

                def _walk(steps_list: List[Dict[str, Any]], mult: int = 1):
                    for st in steps_list:
                        if not isinstance(st, dict):
                            continue
                        if st.get("reps") and isinstance(st.get("steps"), list):
                            _walk(st["steps"], mult * int(st.get("reps") or 1))
                        else:
                            dur = float(st.get("duration") or 0.0)
                            if dur > 0:
                                zn = _step_zone(st)
                                if zn is not None:
                                    zones[f"Z{zn}"] += int(round(dur * mult))

                _walk(raw_steps, 1)
                if sum(zones.values()) > 0:
                    return zones

        # 3. Unstructured workouts (no workout_doc.zoneTimes and no zoned steps)
        moving_time = int(round(float(ev.get("moving_time") or ev.get("duration") or 0)))
        if moving_time <= 0:
            return zones

        sport = self._map_sport_type(ev.get("type") or "")
        if sport == "strength":
            # Gym/strength workouts are non-cardio (Z1 baseline); never invent Z3/Z4 intervals from words like "series"
            zones["Z1"] = moving_time
            return zones

        desc = (ev.get("description") or "").strip().lower()
        if not desc:
            # Blank placeholder workout with no structure yet -> don't fabricate zone minutes
            return zones

        # Fallback only for unstructured cardio with text description (e.g. offline/fallback mode)
        if "z2" in desc or "aerobic" in desc or "aeróbico" in desc or "rodaje" in desc:
            zones["Z1"] = int(moving_time * 0.15)
            zones["Z2"] = int(moving_time * 0.80)
            zones["Z3"] = int(moving_time * 0.05)
        elif "recuperación" in desc or "suave" in desc:
            zones["Z1"] = int(moving_time * 0.70)
            zones["Z2"] = int(moving_time * 0.30)
        elif "umbral" in desc or "interval" in desc:
            zones["Z1"] = int(moving_time * 0.25)
            zones["Z2"] = int(moving_time * 0.35)
            zones["Z3"] = int(moving_time * 0.15)
            zones["Z4"] = int(moving_time * 0.25)
        else:
            zones["Z1"] = int(moving_time * 0.20)
            zones["Z2"] = int(moving_time * 0.70)
            zones["Z3"] = int(moving_time * 0.10)
        return zones

    def _generate_fallback_planned_events(self, oldest: str, newest: str) -> List[Dict[str, Any]]:
        """Fallback triathlon periodized plan when Intervals.icu is not yet authenticated."""
        try:
            start_d = datetime.strptime(oldest, "%Y-%m-%d").date()
            end_d = datetime.strptime(newest, "%Y-%m-%d").date()
        except Exception:
            return []

        # Weekly template for Triatlón (Base Phase)
        # Mon: Swim threshold + Strength
        # Tue: Run Z2 Aerobic Base
        # Wed: Bike Z2 Aerobic + Swim Aerobic
        # Thu: Run Aerobic with strides + Strength
        # Fri: Swim CSS endurance
        # Sat: Bike Long Ride (Tirada Larga Z2)
        # Sun: Run Long Run (Tirada Aeróbica Control) + Active Recovery Swim
        template = [
            # Monday (0)
            [
                {"name": "Natación: Series Umbral CSS", "sport_type": "swimming", "duration": 3600, "distance": 3000, "load": 65, "desc": "Calentamiento + 5x200m a ritmo CSS con 15'' descanso + Técnica"},
                {"name": "Fuerza: Tren Inferior & Core", "sport_type": "strength", "duration": 3000, "distance": 0, "load": 40, "desc": "Sentadillas, peso muerto rumano, trabajo de estabilidad pélvica"}
            ],
            # Tuesday (1)
            [
                {"name": "Carrera: Rodaje Z2 Aeróbico", "sport_type": "running", "duration": 3600, "distance": 11000, "load": 55, "desc": "Rodaje continuo Z2 (<135 bpm) buscando cadencia estable (175-180 spm)"}
            ],
            # Wednesday (2)
            [
                {"name": "Ciclismo: Rodaje Base Z2", "sport_type": "cycling", "duration": 5400, "distance": 45000, "load": 75, "desc": "90 min en Z2 (190-210W) cadencia 88-92 rpm, entrega de potencia fluida"},
                {"name": "Natación: Aeróbico Continuo", "sport_type": "swimming", "duration": 2700, "distance": 2200, "load": 45, "desc": "Bloques de 400m palas/pull buscando deslizamiento y bajo SWOLF"}
            ],
            # Thursday (3)
            [
                {"name": "Carrera: Base + Progresiones", "sport_type": "running", "duration": 3000, "distance": 9000, "load": 50, "desc": "40 min Z2 + 6x100m progresivos en llano recuperando caminando"},
                {"name": "Fuerza: Tren Superior & Estabilidad", "sport_type": "strength", "duration": 2700, "distance": 0, "load": 35, "desc": "Tracción dorsal, gomas rotadores, planchas dinámicas"}
            ],
            # Friday (4)
            [
                {"name": "Natación: Capacidad Aeróbica", "sport_type": "swimming", "duration": 3300, "distance": 2600, "load": 55, "desc": "8x150m Z2/Z3 manteniendo conteo de brazadas (<14 por largo)"}
            ],
            # Saturday (5)
            [
                {"name": "Ciclismo: Tirada Larga Aeróbica", "sport_type": "cycling", "duration": 10800, "distance": 85000, "load": 140, "desc": "3h en Z2 constante. Control de potencia normalizada y desacople Pw:HR < 4%"}
            ],
            # Sunday (6)
            [
                {"name": "Carrera: Tirada Larga de Control", "sport_type": "running", "duration": 4200, "distance": 14000, "load": 70, "desc": "1h 10m ritmo sostenido en base aeróbica, vigilando deriva cardíaca Pa:HR"}
            ]
        ]

        events = []
        cur = start_d
        while cur <= end_d:
            day_idx = cur.weekday()
            day_template = template[day_idx]
            for i, item in enumerate(day_template):
                dur = item["duration"]
                events.append({
                    "id": f"planned-{cur.strftime('%Y%m%d')}-{i}",
                    "date": cur.strftime("%Y-%m-%d"),
                    "start_time": f"{cur.strftime('%Y-%m-%d')}T08:00:00",
                    "name": item["name"],
                    "sport_type": item["sport_type"],
                    "planned_duration_seconds": dur,
                    "planned_distance_meters": item["distance"],
                    "planned_load": item["load"],
                    "description": item["desc"],
                    "target_zones": {
                        "Z1": int(dur * 0.15),
                        "Z2": int(dur * 0.75),
                        "Z3": int(dur * 0.10),
                        "Z4": 0,
                        "Z5": 0,
                    }
                })
            cur += timedelta(days=1)
        return events

    @staticmethod
    def _map_sport_type(t: str) -> str:
        s = (t or "").lower()
        if "swim" in s:
            return "swimming"
        elif "run" in s:
            return "running"
        elif "ride" in s or "bike" in s or "cycling" in s or "virtual" in s:
            return "cycling"
        elif "weight" in s or "strength" in s or "gym" in s or "yoga" in s or "pilates" in s:
            return "strength"
        return "other"
