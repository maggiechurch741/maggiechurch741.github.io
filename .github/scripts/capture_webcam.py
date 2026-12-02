"""Save a "dusk" webcam frame ~30 min before sunset for each location with a webcam.

From shortly before sunset until sunrise the page shows this saved frame instead
of the live (dark) image. GitHub starts scheduled runs hours late, so we can't
rely on one landing near sunset: any run that starts within MAX_WAIT of the
target sleeps until it (--wait), in hops short enough for the 6 h job limit.
Daylight runs also save an interim frame, so there is a fallback for the night.

    python .github/scripts/capture_webcam.py          # capture if useful now
    python .github/scripts/capture_webcam.py --force  # capture now regardless
    python .github/scripts/capture_webcam.py --wait   # sleep until target (one hop)

Output: avi_conditions/data/webcam/<location>-<view>-dusk.jpg + <location>-dusk.json (mirrored to docs/)
"""
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone

import requests
from astral import LocationInfo
from astral.sun import sun

OUT_DIRS = ["avi_conditions/data/webcam", "docs/avi_conditions/data/webcam"]
TZ = "America/Denver"

# Keep in sync with LOCATIONS (webcams) in avi_conditions/js/index.js
WEBCAMS = {
    "cameron-pass": {
        "lat": 40.5208, "lon": -105.8925,
        "views": {
            "west": "https://cocam.carsprogram.org/Cellular/001E00000CAM2POR-W.jpg",
            "east": "https://cocam.carsprogram.org/Cellular/001E00000CAM2POR-E.jpg",
        },
    },
}

LEAD = timedelta(minutes=30)      # target: 30 min before sunset
MAX_WAIT = timedelta(hours=12, minutes=30)   # don't hold a runner longer than this
HOP = timedelta(hours=5, minutes=15)         # one job's share of the wait


def sun_times(name, cam, now):
    loc = LocationInfo(name, "", TZ, cam["lat"], cam["lon"])
    today = now.astimezone(loc.tzinfo).date()
    s = sun(loc.observer, date=today, tzinfo=loc.tzinfo)
    return today, s["sunrise"], s["sunset"]


def have_dusk(name, today):
    path = os.path.join(OUT_DIRS[0], f"{name}-dusk.json")
    if not os.path.exists(path):
        return False
    with open(path) as fh:
        meta = json.load(fh)
    return meta.get("date") == today.isoformat() and meta.get("kind") == "dusk"


def wait():
    """Sleep toward the nearest pending target; report whether another hop is needed."""
    now = datetime.now(timezone.utc)
    targets = []
    for name, cam in WEBCAMS.items():
        today, _, sunset = sun_times(name, cam, now)
        if not have_dusk(name, today) and now < sunset - LEAD:
            targets.append(sunset - LEAD)
    again = False
    if targets and min(targets) - now <= MAX_WAIT:
        left = min(targets) - now
        again = left > HOP
        print(f"waiting {min(left, HOP)} of {left}", flush=True)
        time.sleep(min(left, HOP).total_seconds() + 1)
    else:
        print("nothing to wait for")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as fh:
            fh.write(f"again={'true' if again else 'false'}\n")


def main(force=False):
    now = datetime.now(timezone.utc)
    for d in OUT_DIRS:
        os.makedirs(d, exist_ok=True)

    for name, cam in WEBCAMS.items():
        today_local, sunrise, sunset = sun_times(name, cam, now)
        target = sunset - LEAD
        dusk = target <= now <= sunset
        daylight = sunrise + LEAD <= now < target
        already = have_dusk(name, today_local)
        print(f"{name}: sunset {sunset:%H:%M %Z}, target {target:%H:%M}, "
              f"dusk={dusk}, daylight={daylight}, already={already}")
        if not force and (already or not (dusk or daylight)):
            continue

        frames = {}
        for view, url in cam["views"].items():
            try:
                r = requests.get(url, params={"t": int(now.timestamp())}, timeout=30)
                r.raise_for_status()
                if not r.headers.get("content-type", "").startswith("image/"):
                    raise RuntimeError(f"returned {r.headers.get('content-type')}")
                frames[view] = r.content
            except Exception as exc:   # noqa: BLE001 — keep whichever views worked
                print(f"{name}/{view}: failed ({exc})")
        if not frames:
            raise RuntimeError(f"{name}: no webcam views could be fetched")

        meta = {
            "date": today_local.isoformat(),
            "kind": "dusk" if dusk else "interim",
            "captured": now.isoformat(timespec="seconds"),
            "sunset": sunset.astimezone(timezone.utc).isoformat(timespec="seconds"),
            "views": sorted(frames),
        }
        for d in OUT_DIRS:
            for view, content in frames.items():
                with open(os.path.join(d, f"{name}-{view}-dusk.jpg"), "wb") as fh:
                    fh.write(content)
            with open(os.path.join(d, f"{name}-dusk.json"), "w") as fh:
                json.dump(meta, fh, indent=2)
        print(f"{name}: saved dusk frames {sorted(frames)}")


if __name__ == "__main__":
    if "--wait" in sys.argv:
        wait()
        sys.exit()
    main(force="--force" in sys.argv)
