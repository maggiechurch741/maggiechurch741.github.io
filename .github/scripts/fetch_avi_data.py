"""Fetch CAIC forecasts and SNOTEL snow depth into avi_conditions/data/ (and docs/).

Each file is fetched on its own: if one source is down or slow, the others are
still saved and the failed one keeps its last good copy. Failures are reported
as GitHub warnings rather than failing the job, so the commit step still runs.
"""
import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

import requests

from caic_hs import hs_readings, report_text

OUT_DIRS = ['avi_conditions/data', 'docs/avi_conditions/data']
for d in OUT_DIRS:
    os.makedirs(d, exist_ok=True)

session = requests.Session()
failures = []


def fetch(name, url, timeout=60, tries=3):
    """GET url, check it is JSON, write {name}.json to both data dirs. Keeps the old file on failure."""
    for attempt in range(1, tries + 1):
        try:
            r = session.get(url, timeout=timeout)
            r.raise_for_status()
            r.json()  # fail loudly if a site serves an HTML page instead of data
            for d in OUT_DIRS:
                with open(f'{d}/{name}.json', 'w') as f:
                    f.write(r.text)
            print(f"Fetched {name}")
            return
        except (requests.RequestException, ValueError) as exc:
            print(f"  {name}: attempt {attempt} failed ({exc})")
            if attempt < tries:
                time.sleep(10 * attempt)
    failures.append(name)
    print(f"::warning::{name} not updated; keeping the previous file")


# CAIC moved off /api-proxy/avid?_api_proxy_uri=… (now a 404 page) in fall 2026;
# these are the endpoints avalanche.state.co.us itself calls.
CAIC_BASE = "https://avalanche.state.co.us/avid"
for name, path in [
    ('caic-zones',               '/products/all/area?productType=avalancheforecast&includeExpired=true'),
    ('caic-products',            '/products/all?productType=avalancheforecast&includeExpired=true'),
    ('caic-discussion-zones',    '/products/all/area?productType=regionaldiscussion&includeExpired=true'),
    ('caic-discussion-products', '/products/all?productType=regionaldiscussion&includeExpired=true'),
]:
    fetch(name, CAIC_BASE + path)

# SNOTEL. NRCS AWDB can take minutes to answer, so allow a long read timeout.
# Times in the hourly series are station time, UTC-8 year-round.
SNOTEL_BASE = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data"
now = datetime.now(timezone.utc) - timedelta(hours=8)
season = f"{now.year if now.month >= 10 else now.year - 1}-10-01"
h_begin = (now - timedelta(days=3)).strftime("%Y-%m-%d %H:00")
h_end = (now + timedelta(hours=1)).strftime("%Y-%m-%d %H:00")

for station in ["551:CO:SNTL", "322:CO:SNTL", "1251:CO:SNTL"]:
    sid = station.split(':')[0]
    base = f"{SNOTEL_BASE}?stationTriplets={station}&elements=SNWD"
    # Daily: whole season, for the chart
    fetch(f'snotel-{sid}', f"{base}&beginDate={season}&endDate={now:%Y-%m-%d}", timeout=(15, 180))
    # Hourly: last 3 days, for the current depth and 24 h / 48 h change
    fetch(f'snotel-{sid}-hourly',
          f"{base}&duration=HOURLY&beginDate={h_begin}&endDate={h_end}", timeout=(15, 180))

# CAIC field reports near each location this season, slimmed for the reports table.
# Their public feed only has reports CAIC has reviewed and approved.
CAIC_REPORTS = "https://api.avalanche.state.co.us/api/v2/reports"
REPORT_AREAS = {   # location point; keep in sync with LOCATIONS in js/index.js
    'cameron-pass':  (40.5208, -105.8925),
    'hidden-valley': (40.398, -105.706),
    'allenspark':    (40.1654, -105.5574),
}
REPORT_HALF_DEG = (0.12, 0.16)   # ~13 km each way
LEVEL = {None: 0, '': 0, 'None': 0, 'Minor': 1, 'Isolated': 1, 'Moderate': 1, 'Widespread': 2, 'Rapid': 2}


def plain(t, n):
    t = re.sub(r"<(?:/p|br\s*/?)>", "\n", t or "")
    t = re.sub(r"<[^>]+>", " ", t).strip().split("\n")[0]
    first = re.split(r"(?<=[.!?])\s", re.sub(r"\s+", " ", t).strip(), maxsplit=1)[0]
    return first if len(first) <= n else first[:n - 1].rstrip() + "…"


def notes_text(rep, n=1500):
    """The observer's snowpack notes (else their general notes), capped at n characters."""
    obs = rep.get("snowpack_observations") or []
    texts = [(rep.get("snowpack_detail") or {}).get("description")]
    texts += [(o.get("snowpack_detail") or {}).get("description") for o in obs]
    texts.append(rep.get("description"))
    t = next((x for x in texts if x and re.sub(r"<[^>]+>", "", x).strip()), "")
    t = re.sub(r"<(?:/p|br\s*/?)>", "\n", t)
    t = re.sub(r"[ \t]+", " ", re.sub(r"<[^>]+>", " ", t))
    t = "\n".join(line.strip() for line in t.splitlines() if line.strip())
    return t if len(t) <= n else t[:n].rsplit(" ", 1)[0].rstrip(",;:") + "…"


def slim(rep):
    obs = rep.get("snowpack_observations") or []
    worst = lambda k: max((o.get(k) for o in obs), key=lambda v: LEVEL.get(v, 1), default=None)
    signs = [s for s, on in [("Caught in avalanche", rep.get("caught_in_avalanche")),
                             ("Triggered avalanche", rep.get("triggered_avalanche")),
                             ("Saw avalanche", rep.get("saw_avalanche"))] if on]
    for label, k in [("cracking", "cracking"), ("collapsing", "collapsing")]:
        v = worst(k)
        if LEVEL.get(v, 1) > 0 and v:
            signs.append(f"{label.capitalize()} ({v.lower()})")
    return {
        "date": (rep.get("observed_at") or "")[:10],
        "observer": "Anonymous" if rep.get("is_anonymous") else (rep.get("firstname") or "").strip(),
        "where": plain(rep.get("route") or rep.get("area") or rep.get("landmark"), 110),
        "hs": hs_readings(report_text(rep)),
        "notes": notes_text(rep),
        "signs": signs,
        "lat": None if rep.get("is_anonymous_location") else rep.get("latitude"),
        "lon": None if rep.get("is_anonymous_location") else rep.get("longitude"),
        "url": (rep.get("related_report_links") or {}).get("external_canonical_report"),
    }


report_season = f"{season}T00:00:00Z"
for key, (lat, lon) in REPORT_AREAS.items():
    dlat, dlon = REPORT_HALF_DEG
    q = urlencode({"per": 250, "r[observed_at_gteq]": report_season, "r[s]": "observed_at desc",
                   "r[latitude_gteq]": lat - dlat, "r[latitude_lteq]": lat + dlat,
                   "r[longitude_gteq]": lon - dlon, "r[longitude_lteq]": lon + dlon}, safe="[]:")
    name = f"caic-reports-{key}"
    try:
        r = session.get(f"{CAIC_REPORTS}?{q}", timeout=60)
        r.raise_for_status()
        rows = [slim(x) for x in r.json()]
        for d in OUT_DIRS:
            with open(f"{d}/{name}.json", "w") as f:
                json.dump(rows, f, indent=1)
        print(f"Fetched {name} ({len(rows)})")
    except (requests.RequestException, ValueError) as exc:
        failures.append(name)
        print(f"::warning::{name} not updated ({exc}); keeping the previous file")

print("Done." if not failures else f"Done, {len(failures)} not updated: {', '.join(failures)}")
