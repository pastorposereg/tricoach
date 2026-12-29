"""Garmin Connect Integration Service.
Handles authentication via credentials or persistent tokens (garth),
fetches activities, lap splits, time in HR zones, and comprehensive daily wellness.
"""

from __future__ import annotations

import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, date, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from garminconnect import Garmin

from .config import AppConfig, load_config, save_config

logger = logging.getLogger(__name__)

# Process-wide lock & short backoff so parallel requests don't hammer Garmin when tokens expire
_GARMIN_AUTH_LOCK = threading.Lock()
_GARMIN_AUTH_FAILED_UNTIL: float = 0.0
_GARMIN_AUTH_LAST_ERROR: str = ""


class GarminService:
    def __init__(self, config: Optional[AppConfig] = None):
        self.config = config or load_config()
        self._client: Optional[Garmin] = None

    @staticmethod
    def get_last_auth_error() -> str:
        return _GARMIN_AUTH_LAST_ERROR

    @staticmethod
    def clear_auth_backoff() -> None:
        global _GARMIN_AUTH_FAILED_UNTIL, _GARMIN_AUTH_LAST_ERROR
        _GARMIN_AUTH_FAILED_UNTIL = 0.0
        _GARMIN_AUTH_LAST_ERROR = ""

    def get_client(self) -> Garmin:
        global _GARMIN_AUTH_FAILED_UNTIL, _GARMIN_AUTH_LAST_ERROR
        if self._client is not None:
            return self._client

        with _GARMIN_AUTH_LOCK:
            if self._client is not None:
                return self._client

            now = time.time()
            if now < _GARMIN_AUTH_FAILED_UNTIL and _GARMIN_AUTH_LAST_ERROR:
                raise ConnectionError(_GARMIN_AUTH_LAST_ERROR)

            token_dir = Path(self.config.garmin_token_dir)
            client = Garmin(
                email=self.config.garmin_email or "",
                password=self.config.garmin_password or "",
                return_on_mfa=False,
            )

            # 1. Try to login with saved tokens (primary token_dir, or root fallback)
            saved_token_dir = None
            if token_dir.exists() and (token_dir / "garmin_tokens.json").exists():
                saved_token_dir = token_dir
            else:
                root_dir = Path(__file__).resolve().parent.parent
                if (root_dir / "garmin_tokens.json").exists():
                    saved_token_dir = root_dir

            last_token_err = None
            if saved_token_dir is not None:
                try:
                    client.login(str(saved_token_dir))
                    # Persist any refreshed token state back to disk
                    try:
                        if hasattr(client, "client") and hasattr(client.client, "dump"):
                            token_dir.mkdir(parents=True, exist_ok=True)
                            client.client.dump(str(token_dir))
                    except Exception:
                        pass
                    self._client = client
                    self.config.garmin_connected = True
                    _GARMIN_AUTH_FAILED_UNTIL = 0.0
                    _GARMIN_AUTH_LAST_ERROR = ""
                    try:
                        self.config.garmin_athlete_name = client.get_full_name()
                    except Exception:
                        pass
                    save_config(self.config)
                    return self._client
                except Exception as e:
                    last_token_err = str(e)
                    logger.warning(f"Could not login with saved tokens: {e}")

            # 2. Try email / password
            if self.config.garmin_email and self.config.garmin_password:
                try:
                    client.login()
                    token_dir.mkdir(parents=True, exist_ok=True)
                    if hasattr(client, "client") and hasattr(client.client, "dump"):
                        client.client.dump(str(token_dir))
                    self._client = client
                    self.config.garmin_connected = True
                    _GARMIN_AUTH_FAILED_UNTIL = 0.0
                    _GARMIN_AUTH_LAST_ERROR = ""
                    try:
                        self.config.garmin_athlete_name = client.get_full_name()
                    except Exception:
                        pass
                    save_config(self.config)
                    return self._client
                except Exception as e:
                    logger.error(f"Garmin login failed with email/password: {e}")
                    _GARMIN_AUTH_LAST_ERROR = f"Error al iniciar sesión en Garmin: {e}"
                    _GARMIN_AUTH_FAILED_UNTIL = time.time() + 60.0
                    raise ConnectionError(_GARMIN_AUTH_LAST_ERROR)

            if last_token_err and ("401" in last_token_err or "token rejected" in last_token_err.lower()):
                _GARMIN_AUTH_LAST_ERROR = (
                    "La sesión de Garmin Connect ha caducado (HTTP 401). "
                    "Vuelve a iniciar sesión en Ajustes o actualiza el token."
                )
            else:
                _GARMIN_AUTH_LAST_ERROR = (
                    "No hay sesión activa de Garmin ni credenciales guardadas. "
                    "Introduce tus credenciales en Ajustes."
                )
            _GARMIN_AUTH_FAILED_UNTIL = time.time() + 60.0
            raise ConnectionError(_GARMIN_AUTH_LAST_ERROR)

    def test_connection(self) -> Dict[str, Any]:
        """Test connection and return user profile details."""
        try:
            client = self.get_client()
            name = client.get_full_name()
            return {"status": "success", "athlete_name": name, "connected": True}
        except Exception as e:
            return {"status": "error", "message": str(e), "connected": False}

    def login_with_credentials(self, email: str, password: str) -> Dict[str, Any]:
        """Authenticate with fresh email and password, persisting session."""
        self.config.garmin_email = email
        self.config.garmin_password = password
        self._client = None
        token_dir = Path(self.config.garmin_token_dir)
        token_dir.mkdir(parents=True, exist_ok=True)

        client = Garmin(email=email, password=password, return_on_mfa=False)
        try:
            client.login()
            if hasattr(client, "client") and hasattr(client.client, "dump"):
                client.client.dump(str(token_dir))
            self._client = client
            self.config.garmin_connected = True
            self.clear_auth_backoff()
            try:
                self.config.garmin_athlete_name = client.get_full_name()
            except Exception:
                pass
            save_config(self.config)
            return {"status": "success", "athlete_name": self.config.garmin_athlete_name}
        except Exception as e:
            return {"status": "error", "message": str(e)}

    def get_activities(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Fetch latest activities."""
        client = self.get_client()
        try:
            raw_activities = client.get_activities(0, limit)
            processed = []
            for act in raw_activities:
                processed.append({
                    "activity_id": str(act.get("activityId")),
                    "name": act.get("activityName", "Actividad"),
                    "activity_type": act.get("activityType", {}).get("typeKey", "other"),
                    "sport_type": self._map_sport_type(act.get("activityType", {}).get("typeKey", "")),
                    "start_time": act.get("startTimeLocal", ""),
                    "duration_seconds": act.get("duration", 0.0),
                    "distance_meters": act.get("distance", 0.0),
                    "avg_heart_rate": act.get("averageHR"),
                    "max_heart_rate": act.get("maxHR"),
                    "avg_power": act.get("avgPower"),
                    "max_power": act.get("maxPower"),
                    "normalised_power": act.get("normPower") or act.get("normalizedPower"),
                    "avg_speed_mps": act.get("averageSpeed"),
                    "elevation_gain": act.get("elevationGain"),
                    "calories": act.get("calories"),
                    "training_load": act.get("activityTrainingLoad"),
                    "tss": round(act["activityTrainingLoad"]) if act.get("activityTrainingLoad") is not None else None,
                    "training_effect_aerobic": act.get("aerobicTrainingEffect"),
                    "training_effect_anaerobic": act.get("anaerobicTrainingEffect"),
                })
            return processed
        except Exception as e:
            logger.error(f"Error fetching activities: {e}")
            return []

    def get_activity_details(self, activity_id: str) -> Dict[str, Any]:
        """Fetch detailed activity info including lap splits, HR zones, and gear in parallel."""
        client = self.get_client()
        try:
            def _safe_call(fn, *args):
                try:
                    return fn(*args)
                except Exception:
                    return None

            with ThreadPoolExecutor(max_workers=4) as pool:
                f_det = pool.submit(client.get_activity, activity_id)
                f_splits = pool.submit(_safe_call, client.get_activity_splits, activity_id)
                f_hrz = pool.submit(_safe_call, client.get_activity_hr_in_timezones, activity_id)
                f_gear = pool.submit(_safe_call, self.get_activity_gear, str(activity_id))

                details = f_det.result()
                splits_data = f_splits.result()
                hr_zones_data = f_hrz.result()
                raw_gear = f_gear.result() or []

            # Extract summary
            summary = details.get("summaryDTO", {})
            activity_type = (
                details.get("activityTypeDTO", {}).get("typeKey")
                or summary.get("activityType", {}).get("typeKey", "other")
            )
            activity_name = details.get("activityName") or summary.get("activityName", "Actividad")
            sport_type = self._map_sport_type(activity_type)

            # Process splits for decoupling & per-lap telemetry (preserving exact elapsed start offset for stream alignment)
            def _parse_iso_gmt(ts_str: Optional[str]) -> Optional[datetime]:
                if not ts_str or not isinstance(ts_str, str):
                    return None
                try:
                    return datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                except Exception:
                    return None

            act_start_gmt = summary.get("startTimeGMT")
            t_act0 = _parse_iso_gmt(act_start_gmt)

            splits = []
            if splits_data and "lapDTOs" in splits_data:
                cum_offset = 0.0
                for lap in splits_data["lapDTOs"]:
                    lap_dur = float(lap.get("duration") or 0.0)
                    lap_elapsed = float(lap.get("elapsedDuration") or lap_dur)
                    lap_start_gmt = lap.get("startTimeGMT")
                    t_lap = _parse_iso_gmt(lap_start_gmt)
                    if t_act0 is not None and t_lap is not None:
                        start_offset = max(0.0, round((t_lap - t_act0).total_seconds(), 1))
                    else:
                        start_offset = round(cum_offset, 1)
                    cum_offset = start_offset + lap_elapsed

                    splits.append({
                        "lap_index": lap.get("lapIndex", 1),
                        "start_time_gmt": lap_start_gmt,
                        "start_offset_seconds": start_offset,
                        "elapsed_seconds": round(lap_elapsed, 1),
                        "distance_meters": lap.get("distance", 0.0),
                        "duration_seconds": lap_dur,
                        "avg_heart_rate": lap.get("averageHR"),
                        "max_heart_rate": lap.get("maxHR"),
                        "avg_speed_mps": lap.get("averageSpeed"),
                        "avg_power": lap.get("averagePower"),
                        "normalised_power": lap.get("normalizedPower") or lap.get("normPower"),
                        "max_power": lap.get("maxPower"),
                        "avg_cadence": lap.get("averageRunCadence") or lap.get("averageBikeCadence"),
                        "elevation_gain_meters": lap.get("elevationGain", 0.0),
                    })

            # Process HR zones
            hr_zones = []
            if isinstance(hr_zones_data, list):
                for z in hr_zones_data:
                    hr_zones.append({
                        "zone_number": z.get("zoneNumber"),
                        "seconds_in_zone": z.get("secsInZone", 0),
                        "zone_low_boundary": z.get("zoneLowBoundary"),
                    })

            # If swimming, enrich with detailed lengths, intervals and 100m splits
            swim_intervals = []
            swim_lengths = []
            if sport_type == "swimming":
                try:
                    swim_intervals, swim_lengths = self._parse_swim_details(client, str(activity_id))
                    # Match splits with intervals to attach splits_100m
                    if swim_intervals and splits:
                        active_splits = [s for s in splits if (s.get("distance_meters") or 0) > 0]
                        for s_idx, s in enumerate(active_splits):
                            if s_idx < len(swim_intervals):
                                matching_iv = swim_intervals[s_idx]
                                s["splits_100m"] = matching_iv.get("splits_100m", [])
                                s["pace_100m_formatted"] = matching_iv.get("pace_100m_formatted")
                except Exception as swim_err:
                    logger.warning(f"Could not parse swim details for {activity_id}: {swim_err}")

            # Attach already-fetched Garmin Connect gear (only for cycling & running)
            assigned_gear: List[Dict[str, Any]] = raw_gear if sport_type in ("cycling", "running") else []

            return {
                "activity_id": str(activity_id),
                "name": activity_name,
                "activity_type": activity_type,
                "sport_type": sport_type,
                "start_time": summary.get("startTimeLocal"),
                "duration_seconds": summary.get("duration", 0.0),
                "distance_meters": summary.get("distance", 0.0),
                "avg_heart_rate": summary.get("averageHR"),
                "max_heart_rate": summary.get("maxHR"),
                "avg_power": summary.get("averagePower"),
                "max_power": summary.get("maxPower"),
                "normalised_power": summary.get("normalizedPower") or summary.get("normPower"),
                "avg_speed_mps": summary.get("averageSpeed"),
                "calories": summary.get("calories"),
                "elevation_gain_meters": summary.get("elevationGain"),
                "elevation_loss_meters": summary.get("elevationLoss"),
                "training_load": summary.get("activityTrainingLoad"),
                "tss": round(summary["activityTrainingLoad"]) if summary.get("activityTrainingLoad") is not None else None,
                "training_effect_aerobic": summary.get("aerobicTrainingEffect"),
                "training_effect_anaerobic": summary.get("anaerobicTrainingEffect"),
                "avg_run_cadence": summary.get("averageRunningCadenceInStepsPerMinute"),
                "avg_bike_cadence": summary.get("averageBikeCadenceInRevPerMinute"),
                "avg_swim_swolf": summary.get("averageSwolf"),
                "avg_swim_strokes": summary.get("averageStrokes"),
                "gear": assigned_gear,
                "splits": splits,
                "hr_zones": hr_zones,
                "swim_intervals": swim_intervals,
                "swim_lengths_count": len(swim_lengths),
            }
        except Exception as e:
            logger.error(f"Error getting activity details for {activity_id}: {e}")
            raise

    def get_activities_by_date_range(self, start_date: str, end_date: str) -> List[Dict[str, Any]]:
        """Fetches raw activities in a specific date range (YYYY-MM-DD)."""
        client = self.get_client()
        try:
            acts = client.get_activities_by_date(start_date, end_date)
            return acts or []
        except Exception as e:
            logger.warning(f"Error fetching activities between {start_date} and {end_date}: {e}")
            return []

    def _parse_swim_details(self, client: Garmin, activity_id: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        """Extracts individual lengths and active intervals with 100m splits for pool swimming."""
        try:
            swim_data = client.get_activity_swim_details(activity_id)
            if not swim_data or "activityDetailMetrics" not in swim_data:
                return [], []

            desc_map = {d.get("key"): d.get("metricsIndex") for d in swim_data.get("metricDescriptors", [])}

            lengths = []
            for m in swim_data.get("activityDetailMetrics", []):
                vals = m.get("metrics", [])
                dur = vals[desc_map["sumDuration"]] if "sumDuration" in desc_map and desc_map["sumDuration"] < len(vals) else 0
                dist = vals[desc_map["sumDistance"]] if "sumDistance" in desc_map and desc_map["sumDistance"] < len(vals) else 25
                hr = vals[desc_map["weightedMeanHeartRate"]] if "weightedMeanHeartRate" in desc_map and desc_map["weightedMeanHeartRate"] < len(vals) else None
                strokes = vals[desc_map["sumStrokes"]] if "sumStrokes" in desc_map and desc_map["sumStrokes"] < len(vals) else None
                swolf = vals[desc_map["weightedMeanSwolf"]] if "weightedMeanSwolf" in desc_map and desc_map["weightedMeanSwolf"] < len(vals) else None
                active = vals[desc_map["directActive"]] if "directActive" in desc_map and desc_map["directActive"] < len(vals) else 0
                lengths.append({
                    "duration": dur,
                    "distance": dist,
                    "hr": hr,
                    "strokes": strokes,
                    "swolf": swolf,
                    "active": active == 1.0,
                })

            raw_intervals = []
            curr_iv = []
            for l in lengths:
                if l["active"]:
                    curr_iv.append(l)
                else:
                    if curr_iv:
                        raw_intervals.append(curr_iv)
                        curr_iv = []
            if curr_iv:
                raw_intervals.append(curr_iv)

            parsed_intervals = []
            lengths_per_100 = 4  # standard 25m pool lengths per 100m
            for idx, iv_lengths in enumerate(raw_intervals):
                total_dist = sum(l["distance"] for l in iv_lengths)
                total_dur = sum(l["duration"] for l in iv_lengths)
                valid_hrs = [l["hr"] for l in iv_lengths if l["hr"]]
                avg_hr = round(sum(valid_hrs) / len(valid_hrs)) if valid_hrs else None
                valid_strokes = [l["strokes"] for l in iv_lengths if l["strokes"] is not None]
                avg_strokes = round(sum(valid_strokes) / len(valid_strokes), 1) if valid_strokes else None

                splits_100m = []
                for p in range(0, len(iv_lengths), lengths_per_100):
                    chunk = iv_lengths[p : p + lengths_per_100]
                    chunk_dist = sum(l["distance"] for l in chunk)
                    chunk_dur = sum(l["duration"] for l in chunk)
                    chunk_hrs = [l["hr"] for l in chunk if l["hr"]]
                    chunk_hr = round(sum(chunk_hrs) / len(chunk_hrs)) if chunk_hrs else None
                    chunk_strokes = [l["strokes"] for l in chunk if l["strokes"] is not None]
                    c_strokes = round(sum(chunk_strokes) / len(chunk_strokes), 1) if chunk_strokes else None
                    cm = int(chunk_dur // 60)
                    cs = chunk_dur % 60
                    pace_chunk = (chunk_dur / chunk_dist) * 100 if chunk_dist > 0 else 0
                    pcm = int(pace_chunk // 60)
                    pcs = pace_chunk % 60
                    sp_idx = (p // lengths_per_100) + 1
                    time_fmt = f"{cm}:{cs:05.2f}"
                    pace_fmt = f"{pcm}:{pcs:04.1f}/100m"
                    splits_100m.append({
                        "split_index": sp_idx,
                        "split_num": sp_idx,
                        "distance_meters": chunk_dist,
                        "duration_seconds": round(chunk_dur, 2),
                        "time_formatted": time_fmt,
                        "duration_formatted": time_fmt,
                        "pace_formatted": pace_fmt,
                        "avg_heart_rate": chunk_hr,
                        "avg_strokes_per_length": c_strokes,
                        "lengths_seconds": [round(l["duration"], 2) for l in chunk]
                    })

                im = int(total_dur // 60)
                isec = total_dur % 60
                pace_100 = (total_dur / total_dist) * 100 if total_dist > 0 else 0
                pm = int(pace_100 // 60)
                ps = pace_100 % 60

                parsed_intervals.append({
                    "interval_index": idx + 1,
                    "distance_meters": total_dist,
                    "duration_seconds": round(total_dur, 2),
                    "duration_formatted": f"{im}:{isec:05.2f}",
                    "pace_100m_formatted": f"{pm}:{ps:04.1f}/100m",
                    "avg_heart_rate": avg_hr,
                    "avg_strokes_per_length": avg_strokes,
                    "splits_100m": splits_100m
                })

            return parsed_intervals, lengths
        except Exception as e:
            logger.warning(f"Error parsing swim details for {activity_id}: {e}")
            return [], []

    def get_wellness_data(self, target_date: Optional[str] = None) -> Dict[str, Any]:
        """Fetch comprehensive wellness metrics for a given date (defaults to today)."""
        if not target_date:
            target_date = datetime.now().strftime("%Y-%m-%d")

        client = self.get_client()
        wellness: Dict[str, Any] = {
            "date": target_date,
            "resting_hr": None,
            "hrv_status": None,
            "hrv_weekly_avg": None,
            "hrv_last_night_avg": None,
            "sleep_hours": None,
            "sleep_score": None,
            "deep_sleep_minutes": None,
            "rem_sleep_minutes": None,
            "body_battery_charged": None,
            "body_battery_current": None,
            "stress_avg": None,
            "training_readiness_score": None,
            "training_status": None,
            "acute_load": None,
            "chronic_load": None,
            "acwr_ratio": None,
        }

        # Run all 6 Garmin wellness endpoints in parallel (~0.35s total instead of ~1.8s sequential)
        def _safe_w(fn, *args):
            try:
                return fn(*args)
            except Exception:
                return None

        with ThreadPoolExecutor(max_workers=6) as pool:
            f_ts = pool.submit(_safe_w, client.get_training_status, target_date)
            f_hrv = pool.submit(_safe_w, client.get_hrv_data, target_date)
            f_rhr = pool.submit(_safe_w, client.get_rhr_day, target_date)
            f_sleep = pool.submit(_safe_w, client.get_sleep_data, target_date)
            f_ready = pool.submit(_safe_w, client.get_training_readiness, target_date)
            f_bb = pool.submit(_safe_w, client.get_body_battery, target_date)

            ts = f_ts.result()
            hrv_data = f_hrv.result()
            rhr_data = f_rhr.result()
            sleep_data = f_sleep.result()
            readiness_data = f_ready.result()
            bb = f_bb.result()

        # 1. Training Status & Load
        if isinstance(ts, dict):
            most_recent = ts.get("mostRecentTrainingStatus", {})
            wellness["training_status"] = most_recent.get("trainingStatusPhrase")
            load_balance = ts.get("mostRecentTrainingLoadBalance", {})
            wellness["acute_load"] = load_balance.get("acuteTrainingLoad")
            wellness["chronic_load"] = load_balance.get("chronicTrainingLoad")

        # 2. HRV
        if isinstance(hrv_data, dict):
            summary = hrv_data.get("hrvSummary", {})
            wellness["hrv_status"] = summary.get("status")
            wellness["hrv_weekly_avg"] = summary.get("weeklyAvg")
            wellness["hrv_last_night_avg"] = summary.get("lastNightAvg")
            if summary.get("lastNightAvg") is not None:
                wellness["hrv_ms"] = summary.get("lastNightAvg")

        # 3. Resting HR
        if isinstance(rhr_data, dict):
            metrics = rhr_data.get("allMetrics", {})
            metrics_list = metrics.get("metricsMap", {}).get("WELLNESS_RESTING_HEART_RATE", [])
            if metrics_list:
                wellness["resting_hr"] = metrics_list[-1].get("value")

        # 4. Sleep
        if isinstance(sleep_data, dict):
            daily_sleep = sleep_data.get("dailySleepDTO", {})
            sleep_secs = daily_sleep.get("sleepTimeSeconds", 0)
            if sleep_secs:
                wellness["sleep_hours"] = round(sleep_secs / 3600, 2)
            wellness["sleep_score"] = daily_sleep.get("sleepScores", {}).get("overall", {}).get("value")
            wellness["deep_sleep_minutes"] = round(daily_sleep.get("deepSleepSeconds", 0) / 60)
            wellness["rem_sleep_minutes"] = round(daily_sleep.get("remSleepSeconds", 0) / 60)

        # 5. Training Readiness
        if isinstance(readiness_data, list) and readiness_data:
            wellness["training_readiness_score"] = readiness_data[-1].get("score")
        elif isinstance(readiness_data, dict):
            wellness["training_readiness_score"] = readiness_data.get("score")

        # 6. Stress & Body Battery
        if isinstance(bb, list) and bb:
            wellness["body_battery_charged"] = bb[0].get("charged")
            wellness["body_battery_current"] = bb[-1].get("bodyBatteryLevel")

        return wellness

    # =========================================================================
    # GARMIN CONNECT GEAR MANAGEMENT (Shoes & Bikes)
    # =========================================================================
    @staticmethod
    def _normalize_gear_item(raw: Dict[str, Any]) -> Dict[str, Any]:
        """Normalizes a Garmin Connect gear item (v2 or v1 schema) into a consistent dict."""
        uuid_raw = str(raw.get("uuid") or "").strip()
        uuid_clean = uuid_raw.replace("-", "").lower()

        raw_type = str(raw.get("gearType") or raw.get("gearTypeName") or "").strip().upper()
        if "SHOE" in raw_type:
            gear_type = "shoes"
        elif "BIKE" in raw_type or "CYCL" in raw_type:
            gear_type = "bike"
        else:
            gear_type = "other"

        # Build clean display name matching Garmin Connect
        custom_name = (raw.get("name") or raw.get("displayName") or "").strip()
        custom_mm = (raw.get("customMakeModel") or "").strip()
        brand = (raw.get("brand") or raw.get("gearMakeName") or "").strip()
        model = (raw.get("model") or raw.get("gearModelName") or "").strip()
        if brand.lower() in ("other", "unknown"):
            brand = ""
        if model.lower() in ("unknown shoes", "unknown bike", "other", "unknown"):
            model = ""

        if custom_name:
            display_name = custom_name
        elif custom_mm:
            display_name = custom_mm
        elif brand and model:
            display_name = model if model.lower().startswith(brand.lower()) else f"{brand} {model}"
        else:
            display_name = brand or model or "Equipo Garmin"

        dist_m = float(raw.get("distanceUsedMeters") or raw.get("totalDistance") or 0.0)
        max_m = float(raw.get("maxUsageDistanceMeters") or raw.get("maximumMeters") or 0.0)
        status = str(raw.get("status") or raw.get("gearStatusName") or "ACTIVE").strip().upper()

        return {
            "uuid": uuid_raw or uuid_clean,
            "uuid_clean": uuid_clean,
            "name": display_name,
            "brand": brand or None,
            "model": model or None,
            "gear_type": gear_type,
            "status": status,
            "distance_meters": round(dist_m, 1),
            "distance_km": round(dist_m / 1000.0, 1),
            "max_distance_km": round(max_m / 1000.0, 1) if max_m > 0 else None,
            "activities_count": raw.get("numActivitiesLinked"),
            "first_use_date": raw.get("firstUseDate") or (str(raw.get("dateBegin") or "")[:10] or None),
        }

    def get_gear_catalog(self, include_retired: bool = False) -> List[Dict[str, Any]]:
        """Fetches all gear (shoes, bikes, etc.) configured in Garmin Connect with live accumulated km.
        Uses v2 endpoint first and falls back to legacy v1 endpoint + gear stats if needed.
        """
        client = self.get_client()
        statuses = ["ACTIVE", "RETIRED"] if include_retired else ["ACTIVE"]

        # 1. Primary v2 endpoint (fast, includes distanceUsedMeters directly)
        try:
            if hasattr(client, "get_gear_list"):
                raw_list = client.get_gear_list(start=0, limit=100, gear_statuses=statuses)
                if isinstance(raw_list, list) and raw_list:
                    items = [self._normalize_gear_item(g) for g in raw_list if isinstance(g, dict) and g.get("uuid")]
                    if items:
                        items.sort(key=lambda x: (0 if x["status"] == "ACTIVE" else 1, x["gear_type"], -x["distance_km"]))
                        return items
        except Exception as e:
            logger.warning(f"Garmin v2 get_gear_list failed, trying v1 fallback: {e}")

        # 2. Fallback to v1 endpoint (get_gear + parallel get_gear_stats)
        try:
            up = client.get_user_profile()
            upn = None
            if isinstance(up, dict):
                upn = up.get("id") or up.get("profileId") or (up.get("userData") or {}).get("profileId")
            if not upn:
                return []

            raw_v1 = client.get_gear(upn)
            if not isinstance(raw_v1, list):
                return []

            items: List[Dict[str, Any]] = []
            for g in raw_v1:
                if not isinstance(g, dict) or not g.get("uuid"):
                    continue
                item = self._normalize_gear_item(g)
                if not include_retired and item["status"] != "ACTIVE":
                    continue
                items.append(item)

            def _fill_stats(it: Dict[str, Any]) -> Dict[str, Any]:
                try:
                    st = client.get_gear_stats(it["uuid_clean"])
                    if isinstance(st, dict) and st.get("totalDistance") is not None:
                        dist_m = float(st["totalDistance"])
                        it["distance_meters"] = round(dist_m, 1)
                        it["distance_km"] = round(dist_m / 1000.0, 1)
                except Exception:
                    pass
                return it

            if items:
                with ThreadPoolExecutor(max_workers=min(6, len(items))) as pool:
                    items = list(pool.map(_fill_stats, items))
                items.sort(key=lambda x: (0 if x["status"] == "ACTIVE" else 1, x["gear_type"], -x["distance_km"]))
            return items
        except Exception as e:
            logger.warning(f"Error fetching Garmin gear catalog (v1 fallback): {e}")
            return []

    def get_activity_gear(self, activity_id: str) -> List[Dict[str, Any]]:
        """Fetches the gear currently assigned to a Garmin activity (with live accumulated km)."""
        client = self.get_client()
        act_id_clean = str(activity_id).strip()
        if not act_id_clean.isdigit():
            return []
        try:
            raw_v2 = client.get_activity_gear_v2(act_id_clean)
            if isinstance(raw_v2, list):
                return [self._normalize_gear_item(g) for g in raw_v2 if isinstance(g, dict) and g.get("uuid")]
        except Exception as e:
            logger.debug(f"get_activity_gear_v2 failed for {act_id_clean}, trying v1: {e}")

        # Fallback to v1 endpoint + gear stats
        try:
            raw_v1 = client.get_activity_gear(act_id_clean)
            if isinstance(raw_v1, list):
                out = []
                for g in raw_v1:
                    if not isinstance(g, dict) or not g.get("uuid"):
                        continue
                    item = self._normalize_gear_item(g)
                    try:
                        st = client.get_gear_stats(item["uuid_clean"])
                        if isinstance(st, dict) and st.get("totalDistance") is not None:
                            dist_m = float(st["totalDistance"])
                            item["distance_meters"] = round(dist_m, 1)
                            item["distance_km"] = round(dist_m / 1000.0, 1)
                    except Exception:
                        pass
                    out.append(item)
                return out
        except Exception as e:
            logger.warning(f"Error fetching activity gear for {act_id_clean}: {e}")
        return []

    def set_activity_gear(self, activity_id: str, target_gear_uuids: List[str]) -> Dict[str, Any]:
        """Links/unlinks gear on a Garmin Connect activity so it matches target_gear_uuids exactly,
        then returns refreshed assigned gear & catalog with updated accumulated km.
        """
        client = self.get_client()
        act_id_clean = str(activity_id).strip()
        if not act_id_clean.isdigit():
            raise ValueError(f"ID de actividad de Garmin inválido: {activity_id}")

        current = self.get_activity_gear(act_id_clean)
        current_by_clean = {g["uuid_clean"]: g for g in current if g.get("uuid_clean")}
        target_clean_list = []
        for u in target_gear_uuids or []:
            uc = str(u or "").strip().replace("-", "").lower()
            if uc and uc not in target_clean_list:
                target_clean_list.append(uc)
        target_set = set(target_clean_list)

        # Unlink removed gear
        for old_u in list(current_by_clean.keys()):
            if old_u not in target_set:
                client.remove_gear_from_activity(old_u, act_id_clean)

        # Link newly added gear
        for new_u in target_clean_list:
            if new_u not in current_by_clean:
                client.add_gear_to_activity(new_u, act_id_clean)

        # Re-fetch fresh live gear & catalog from Garmin Connect so km totals update immediately
        updated_gear = self.get_activity_gear(act_id_clean)
        catalog = self.get_gear_catalog(include_retired=False)

        # Ensure updated_gear reflects target_set even if Garmin v2 has brief propagation lag
        if len(updated_gear) != len(target_clean_list) and catalog:
            cat_map = {g["uuid_clean"]: g for g in catalog}
            rebuilt = [cat_map[uc] for uc in target_clean_list if uc in cat_map]
            if rebuilt or not target_clean_list:
                updated_gear = rebuilt

        return {
            "assigned_gear": updated_gear,
            "catalog": catalog,
            "garmin_synced": True,
        }

    @staticmethod
    def _map_sport_type(activity_type: str) -> str:
        act = (activity_type or "").lower()
        if "swim" in act or "lap_swimming" in act or "open_water" in act:
            return "swimming"
        elif "ride" in act or "cycling" in act or "biking" in act:
            return "cycling"
        elif "run" in act or "running" in act or "treadmill" in act:
            return "running"
        elif "strength" in act or "weight" in act or "fitness" in act or "cross" in act:
            return "strength"
        return "other"
