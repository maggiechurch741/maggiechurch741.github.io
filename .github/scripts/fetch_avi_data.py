"""Fetch CAIC forecasts and SNOTEL snow depth into avi_conditions/data/ (and docs/).

Each file is fetched on its own: if one source is down or slow, the others are
still saved and the failed one keeps its last good copy. Failures are reported
as GitHub warnings rather than failing the job, so the commit step still runs.
"""
import os
import time
from datetime import datetime, timedelta, timezone

import requests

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

print("Done." if not failures else f"Done, {len(failures)} not updated: {', '.join(failures)}")
