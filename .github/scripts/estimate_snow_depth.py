"""Estimate current snow depth across each avi_conditions location's route area.

SNOTEL sites sit in flat, sheltered clearings, mostly below the terrain we ski,
so a single station under-reads what is on the routes. This script spreads the
nearby SNOTEL network over a 30 m terrain grid in four steps:

  1. Elevation. Depth at every SNOTEL within ~50 km is regressed on elevation
     (distance-weighted toward the location). That trend is the snow a flat,
     sheltered clearing would hold at each cell's elevation. Above the highest
     station the trend is held flat (ELEV_CAP_M above it) rather than extrapolated,
     because above treeline wind, not elevation, decides depth.
  2. Station residuals. What the trend misses at each station (one side of the
     Divide got more, a station sits in a snow pocket) is spread with an inverse
     distance weighting that shrinks back to zero ~15 km from any station.
  3. Wind redistribution (open terrain only). Winstral's Sx shelter index is
     computed for 8 upwind directions and weighted by this season's snow-transport
     wind rose (ridge-level 650 hPa wind from Open-Meteo, counting strong-wind hours
     with fresh snow available). Lee slopes and gullies gain, ridges and windward
     slopes lose, normalised so the open terrain as a whole neither gains nor
     loses snow. Forest cover (ESA WorldCover) turns this off and adds a small
     canopy-interception loss. Slopes steeper than ~30° shed progressively.
  4. Sentinel-2 check. On the latest clear Sentinel-2 pass, open ground that the
     scene classifies as bare is set to zero, but only while the SNOTEL network
     shows no meaningful new snow since that pass.

Steps 1-2 are checked by leaving each station out in turn (printed and saved in
the manifest). Step 3's coefficients are judgement, not calibrated: no depth
observations exist in the route areas to fit them to.

Output: avi_conditions/data/snowdepth/{location}.png        colour overlay (Web Mercator)
        avi_conditions/data/snowdepth/{location}_values.png depth in whole inches (255 = no data)
        avi_conditions/data/snowdepth/{location}_surface.png snow-surface layer (colour overlay)
        avi_conditions/data/snowdepth/{location}_sharks.png  shark-potential layer (colour overlay)
        avi_conditions/data/snowdepth/{location}_classes.png R = surface class, G = shark class
        avi_conditions/data/snowdepth/manifest.json         bounds, stations, wind, routes, checks
        (mirrored into docs/avi_conditions/data/snowdepth/)
"""
import json
import math
import os
import shutil
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

import numpy as np
import rasterio
import requests
from PIL import Image

from caic_hs import hs_readings, report_text
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform, transform_bounds

OUT_DIRS = ["avi_conditions/data/snowdepth", "docs/avi_conditions/data/snowdepth"]

# Keep in sync with LOCATIONS in avi_conditions/js/index.js
LOCATIONS = {
    "cameron-pass":  {"lat": 40.5208, "lon": -105.8925},
    "hidden-valley": {"lat": 40.398,  "lon": -105.706},
    "allenspark":    {"lat": 40.1654, "lon": -105.5574},
}

AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
OPEN_METEO = "https://api.open-meteo.com/v1/forecast"
EARTH_SEARCH = "https://earth-search.aws.element84.com/v1/search"
CAIC_REPORTS = "https://api.avalanche.state.co.us/api/v2/reports"
# USGS 3DEP 1/3 arc-second (~10 m) bare-earth DEM, one tile per degree named by its NW corner
USGS_3DEP = ("https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/13/TIFF/current/"
             "n{n:02d}w{w:03d}/USGS_13_n{n:02d}w{w:03d}.tif")
COP_DEM = ("https://copernicus-dem-30m.s3.amazonaws.com/"
           "Copernicus_DSM_COG_10_{ns}{lat:02d}_00_{ew}{lon:03d}_00_DEM/"
           "Copernicus_DSM_COG_10_{ns}{lat:02d}_00_{ew}{lon:03d}_00_DEM.tif")
WORLDCOVER = ("https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/"
              "ESA_WorldCover_10m_2021_v200_{ns}{lat:02d}{ew}{lon:03d}_Map.tif")

ROUTE_MARGIN_DEG = 0.015   # ~1.5 km of terrain around the routes
MIN_HALF_DEG = 0.02        # never smaller than ~2 km each way (single-route areas)
PIXEL_M = 40               # Web Mercator metres; ~30 m on the ground at 40°N

STATION_RADIUS_KM = 50     # widened to 80 km if fewer than MIN_STATIONS fall inside
MIN_STATIONS = 5
TREND_SCALE_KM = 30        # Gaussian distance weight for the elevation regression
ELEV_CAP_M = 250           # hold the trend flat this far above the highest station
IDW_SOFT_KM = 2.0          # IDW weight 1/(d² + soft²): no spike at a station
IDW_SHRINK_KM = 15.0       # residual fades to 0 this far from all stations

SX_DMAX_M = 300            # upwind search distance for Sx
SX_HALF_WINDOW = 15        # degrees either side of the wind direction
SX_RAY_STEP = 5
SX_GAIN = 0.03             # depth multiplier exp(SX_GAIN·Sx): +20° → ×1.8, −15° → ×0.6
SX_CLIP = (-20.0, 30.0)
WIND_SECTORS = 8
TRANSPORT_THRESHOLD_MS = 7.0   # 650 hPa wind speed below which little snow moves
FRESH_SNOW_HOURS = 48

CANOPY_INTERCEPTION = 0.2  # depth under full canopy = (1 − this) × open depth
SLOPE_SHED_START = 30.0    # degrees; depth factor falls linearly from here…
SLOPE_SHED_PER_DEG = 0.02  # …by this much per degree…
SLOPE_SHED_FLOOR = 0.3     # …to no less than this

# Route table: alpine top vs below-treeline ride-out
TREELINE_FOREST_CANOPY = 0.5   # cells this wooded define where forest grows…
TREELINE_PCTL = 97             # …and treeline is this percentile of their elevation
ALPINE_MAX_CANOPY = 0.15       # alpine = nearly treeless and at/above treeline
TREELINE_BAND_FT = 200
ALPINE_BUFFER_PX = 5           # alpine depth is read within ~150 m of the route
TREELINE_FALLBACK_FT = 11400   # Front Range treeline if WorldCover is unavailable
SURFACE_WIND_MS = 10.0         # 650 hPa wind that strips and packs the alpine surface
SHARK_HIGH_BELOW_IN = 18       # thinnest tenth of the ride-out below this: sharks likely
SHARK_LOW_ABOVE_IN = 36        # …above this: most rocks and logs covered

# New snow for the surface layer: measured at SNOTEL, because the weather model can
# miss most of a storm and converts all its snow at a fixed 7:1 snow-to-water ratio.
NEW_SNOW_HOURS = 72
NEW_SNOW_SMOOTH_H = 3          # depth noise (±1–2 in): median of readings within ±3 h
NEW_SNOW_MIN_READINGS = 48     # of the 72 h, or the station is left out
NEW_SNOW_MIN_STATIONS = 3      # fewer than this: fall back to the weather model
SLR_MIN_GAIN_IN = 2.0          # only stations with this much new snow inform density
SLR_MIN_WATER_IN = 0.3         # and their water gains (0.1 in resolution) must add to this

# Snow-surface layer: the weather rules above, per 30 m cell. Temperature follows
# elevation (rain or snow, melt or not); terrain decides wind and sun effects.
LAPSE_C_PER_M = 0.0065         # air cools ~6.5 °C per km of height
SURFACE_BIN_FT = 250           # weather worked out once per 250 ft band
SX_EXPOSED = -3.0              # Sx below this: wind-exposed (ridges, windward slopes)
SX_LEE = 4.0                   # Sx above this: lee / loading
SUN_ASPECT = (120, 240)        # aspects (°) that get strong winter sun…
SUN_MIN_SLOPE = 15             # …on slopes at least this steep
SUN_WM2 = 500                  # shortwave radiation that counts as strong sun
SURFACE_CLASSES = [            # index 0 = no snow (transparent)
    ("No snow", None),
    ("Powder", "#2f7fd8"),
    ("Dense new snow", "#7fb2e5"),
    ("Thin new snow over old", "#b9d3ec"),
    ("Settled / faceting", "#c8c0a4"),
    ("Wind-packed", "#b48fd6"),
    ("Wind-loaded", "#7b4fb0"),
    ("Wind-scoured", "#e0b04a"),
    ("Sun crust", "#f08a3c"),
    ("Melt-freeze crust", "#d6452f"),
    ("Rain crust", "#8c2424"),
]
SURF = {name: i for i, (name, _) in enumerate(SURFACE_CLASSES)}
SHARK_CLASSES = [("No snow", None), ("High", "#c2570c"), ("Moderate", "#f5c242"), ("Low", "#6fae6a")]

S2_LOOKBACK_DAYS = 20
S2_MAX_LOCAL_CLOUD = 0.25
S2_NEW_SNOW_TOLERANCE_IN = 2.0
SCL_BARE = {4, 5}          # vegetation, not-vegetated
SCL_SNOW = {11}

# Legend classes (inches) and Web Mercator colours: one blue ramp, light → dark
# Fixed depth colour scale (inches → colour); the page uses the same stops
CLASS_BREAKS_IN = [0.5, 6, 12, 18, 24, 36, 48, 66, 84, 102, 120]
CLASS_COLORS = ["#f4f8fc", "#d6e7f5", "#a9cdec", "#5f9bdc", "#2c46c4", "#4b2ec4",
                "#7a17c0", "#b70fb5", "#b01a6f", "#9a2343", "#8b4444"]
OVERLAY_ALPHA = 200

session = requests.Session()
session.headers["User-Agent"] = "maggiechurch741.github.io avi_conditions snow-depth estimate"


# ---------------------------------------------------------------- geometry

def km_between(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (math.sin((p2 - p1) / 2) ** 2 +
         math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2)
    return 12742 * math.asin(math.sqrt(a))


def route_lines(name):
    path = f"avi_conditions/data/routes/{name}.geojson"
    if not os.path.exists(path):
        return []
    with open(path) as fh:
        features = json.load(fh).get("features", [])
    out = []
    for f in features:
        g = f["geometry"]
        parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
        for part in parts:
            out.append((f.get("properties", {}).get("name") or "Route", part))
    return out


def route_bbox(loc, lines):
    pts = [p for _, line in lines for p in line]
    w = min([p[0] for p in pts] + [loc["lon"] - MIN_HALF_DEG]) - ROUTE_MARGIN_DEG
    e = max([p[0] for p in pts] + [loc["lon"] + MIN_HALF_DEG]) + ROUTE_MARGIN_DEG
    s = min([p[1] for p in pts] + [loc["lat"] - MIN_HALF_DEG]) - ROUTE_MARGIN_DEG
    n = max([p[1] for p in pts] + [loc["lat"] + MIN_HALF_DEG]) + ROUTE_MARGIN_DEG
    return w, s, e, n


class Grid:
    """A north-up Web Mercator grid, optionally padded so Sx can see upwind terrain."""

    def __init__(self, bbox_ll, pad_px=0):
        x0, y0, x1, y1 = transform_bounds("EPSG:4326", "EPSG:3857", *bbox_ll)
        x0 = math.floor(x0 / PIXEL_M) * PIXEL_M - pad_px * PIXEL_M
        y0 = math.floor(y0 / PIXEL_M) * PIXEL_M - pad_px * PIXEL_M
        x1 = math.ceil(x1 / PIXEL_M) * PIXEL_M + pad_px * PIXEL_M
        y1 = math.ceil(y1 / PIXEL_M) * PIXEL_M + pad_px * PIXEL_M
        self.bounds_merc = (x0, y0, x1, y1)
        self.width = int(round((x1 - x0) / PIXEL_M))
        self.height = int(round((y1 - y0) / PIXEL_M))
        self.transform = from_origin(x0, y1, PIXEL_M, PIXEL_M)
        self.pad = pad_px
        lat_c = transform_bounds("EPSG:3857", "EPSG:4326", *self.bounds_merc)
        self.true_px = PIXEL_M * math.cos(math.radians((lat_c[1] + lat_c[3]) / 2))

    def read(self, href, resampling, nodata, scale=1):
        """Warp one raster onto this grid (scale>1 reads a finer grid, scale× denser)."""
        tr = from_origin(self.bounds_merc[0], self.bounds_merc[3], PIXEL_M / scale, PIXEL_M / scale)
        with rasterio.open(href) as src, WarpedVRT(
                src, crs="EPSG:3857", transform=tr, width=self.width * scale,
                height=self.height * scale, resampling=resampling,
                src_nodata=src.nodata if src.nodata is not None else nodata,
                nodata=nodata) as vrt:
            return vrt.read(1)

    def latlon_to_rc(self, lat, lon):
        xs, ys = transform("EPSG:4326", "EPSG:3857", np.atleast_1d(lon), np.atleast_1d(lat))
        col = (np.asarray(xs) - self.bounds_merc[0]) / PIXEL_M
        row = (self.bounds_merc[3] - np.asarray(ys)) / PIXEL_M
        return row, col

    def leaflet_bounds(self, crop):
        x0, y0, x1, y1 = self.bounds_merc
        c = crop * PIXEL_M
        w, s, e, n = transform_bounds("EPSG:3857", "EPSG:4326", x0 + c, y0 + c, x1 - c, y1 - c)
        return [[round(s, 6), round(w, 6)], [round(n, 6), round(e, 6)]]


def one_degree_tiles(bbox_ll):
    w, s, e, n = bbox_ll
    for lat in range(math.floor(s), math.floor(n) + 1):
        for lon in range(math.floor(w), math.floor(e) + 1):
            yield lat, lon


def read_dem(grid, bbox_ll):
    """Ground elevation (m) on the grid: USGS 3DEP bare earth averaged from 10 m, or
    Copernicus 30 m where a 3DEP tile can't be read."""
    dem = np.full((grid.height, grid.width), np.nan, dtype="float32")
    sources = set()
    for lat, lon in one_degree_tiles(bbox_ll):
        try:
            href = USGS_3DEP.format(n=lat + 1, w=-lon)
            tile = grid.read(href, Resampling.average, nodata=-999999).astype("float32")
            sources.add("3DEP")
        except Exception as exc:   # noqa: BLE001 — fall back tile by tile
            print(f"  3DEP tile n{lat + 1}w{-lon} unavailable ({exc}); using Copernicus")
            href = COP_DEM.format(ns="N" if lat >= 0 else "S", lat=abs(lat),
                                  ew="E" if lon >= 0 else "W", lon=abs(lon))
            tile = grid.read(href, Resampling.bilinear, nodata=-32767).astype("float32")
            sources.add("Copernicus")
        tile[tile <= -1000] = np.nan
        dem = np.where(np.isnan(dem), tile, dem)
    if np.isnan(dem).any():
        raise RuntimeError("DEM has gaps over this area")
    return dem, sorted(sources)


def read_canopy(grid, bbox_ll):
    """Fraction of each cell under tree cover (WorldCover class 10), from the 10 m map."""
    scale = 4
    w, s, e, n = bbox_ll
    trees = np.zeros((grid.height * scale, grid.width * scale), dtype="float32")
    seen = np.zeros_like(trees, dtype=bool)
    for lat in range(math.floor(s / 3) * 3, math.floor(n / 3) * 3 + 1, 3):
        for lon in range(math.floor(w / 3) * 3, math.floor(e / 3) * 3 + 1, 3):
            href = WORLDCOVER.format(ns="N" if lat >= 0 else "S", lat=abs(lat),
                                     ew="E" if lon >= 0 else "W", lon=abs(lon))
            cls = grid.read(href, Resampling.nearest, nodata=0, scale=scale)
            got = cls > 0
            trees[got & ~seen] = (cls[got & ~seen] == 10)
            seen |= got
    return trees.reshape(grid.height, scale, grid.width, scale).mean(axis=(1, 3))


# ---------------------------------------------------------------- terrain

def aspect_deg(dem, px):
    """Compass direction each cell faces (downslope), 0 = north, 90 = east. Rows run north→south."""
    gy, gx = np.gradient(dem, px)          # gy: per row (southward), gx: per column (eastward)
    return (np.degrees(np.arctan2(-gx, gy)) + 360) % 360


def slope_deg(dem, px):
    gy, gx = np.gradient(dem, px)
    return np.degrees(np.arctan(np.hypot(gx, gy)))


def sx_index(dem, px, wind_from_deg):
    """Winstral et al. (2002) Sx: mean over a ±15° fan of the steepest upwind horizon angle.

    Positive = terrain upwind stands above the cell (sheltered, snow deposits);
    negative = the cell looks down on everything upwind (exposed, snow strips).
    """
    steps = int(math.ceil(SX_DMAX_M / px))
    h, w = dem.shape
    padded = np.pad(dem, steps, mode="edge")
    rays = []
    for az in np.arange(wind_from_deg - SX_HALF_WINDOW, wind_from_deg + SX_HALF_WINDOW + 1, SX_RAY_STEP):
        dx, dy = math.sin(math.radians(az)), math.cos(math.radians(az))   # towards the wind source
        best = np.full(dem.shape, -90.0, dtype="float32")
        for s in range(1, steps + 1):
            dc, dr = int(round(s * dx)), int(round(-s * dy))
            if dc == 0 and dr == 0:
                continue
            dist = px * math.hypot(dc, dr)
            if dist > SX_DMAX_M:
                break
            upwind = padded[steps + dr: steps + dr + h, steps + dc: steps + dc + w]
            np.maximum(best, np.degrees(np.arctan((upwind - dem) / dist)), out=best)
        rays.append(best)
    return np.mean(rays, axis=0)


# ---------------------------------------------------------------- data

def awdb(path, tries=4, **params):
    """GET from NRCS AWDB, which often answers 5xx or very slowly: retry with backoff.

    AWDB answers 503 when the wildcard in stationTriplets arrives encoded (%2A),
    so the query is built with * : , left as they are.
    """
    query = urlencode(params, safe="*:,")
    for attempt in range(1, tries + 1):
        try:
            r = session.get(f"{AWDB}/{path}?{query}", timeout=(15, 180))
            r.raise_for_status()
            return r.json()
        except (requests.RequestException, ValueError) as exc:
            if attempt == tries:
                raise
            print(f"  AWDB {path}: attempt {attempt} failed ({exc}); retrying")
            time.sleep(15 * attempt)


def snotel_stations():
    """Active SNOTEL sites in CO and WY. (AWDB answers 5xx when this call also
    filters by elements=SNWD; sites without a depth sensor drop out later, in
    current_depths, because they return no SNWD data.)"""
    meta = awdb("stations", stationTriplets="*:CO:SNTL,*:WY:SNTL", activeOnly="true")
    return [{"triplet": m["stationTriplet"], "name": m["name"].title(),
             "lat": float(m["latitude"]), "lon": float(m["longitude"]),
             "elev_ft": float(m["elevation"])}
            for m in meta if m.get("latitude") and m.get("elevation")]


def snotel_values(triplets, duration, begin, end, element="SNWD", tries=4):
    out = {}
    for i in range(0, len(triplets), 25):
        chunk = triplets[i:i + 25]
        for st in awdb("data", tries=tries, stationTriplets=",".join(chunk), elements=element,
                       duration=duration, beginDate=begin, endDate=end):
            vals = [(v["date"], float(v["value"])) for v in (st.get("data") or [{}])[0].get("values", [])
                    if v.get("value") is not None]
            out[st["stationTriplet"]] = vals
    return out


def station_time(text):
    """SNOTEL timestamp (UTC−8 all year) → aware datetime."""
    return datetime.fromisoformat(text).replace(tzinfo=timezone(timedelta(hours=-8)))


def smoothed(readings):
    """[(time, value)] → same times, median of the readings within ±NEW_SNOW_SMOOTH_H."""
    reach = timedelta(hours=NEW_SNOW_SMOOTH_H)
    return [(t, float(np.median([v for u, v in readings if abs(u - t) <= reach])))
            for t, _ in readings]


def new_snow(depth, water, now):
    """New snow at one station over the last NEW_SNOW_HOURS, or None with too few readings.

    Depth now minus the lowest depth in the window, so settling before a storm
    doesn't hide it. Settling since isn't added back: this is what is left of it.
    """
    start = now - timedelta(hours=NEW_SNOW_HOURS)
    d = smoothed([(t, v) for t, v in depth if start <= t <= now])
    if len(d) < NEW_SNOW_MIN_READINGS:
        return None
    i_low = min(range(len(d)), key=lambda i: (d[i][1], -i))     # last time it was this low
    i_top = max(range(i_low, len(d)), key=lambda i: (d[i][1], -i))
    out = {"gain_in": d[-1][1] - d[i_low][1], "ended": d[i_top][0], "water_in": None}
    w = smoothed([(t, v) for t, v in water if start <= t <= now])
    before = [v for t, v in w if t <= d[i_low][0]]
    if before:
        out["water_in"] = max(0.0, w[-1][1] - before[-1])
    return out


def current_depths(stations):
    """Depth now: median of the last 6 hourly readings (sensor noise is ±1–2 in),
    falling back to the latest daily value. Daily series kept for the S2 check."""
    now = datetime.now(timezone.utc) - timedelta(hours=8)   # SNOTEL clocks are UTC−8
    trip = [s["triplet"] for s in stations]
    season = f"{now.year if now.month >= 10 else now.year - 1}-10-01"
    daily = snotel_values(trip, "DAILY", season, now.strftime("%Y-%m-%d"))
    span = ((now - timedelta(hours=NEW_SNOW_HOURS)).strftime("%Y-%m-%d %H:00"),
            (now + timedelta(hours=1)).strftime("%Y-%m-%d %H:00"))
    recent = snotel_values(trip, "HOURLY", *span)
    try:
        water = snotel_values(trip, "HOURLY", *span, element="WTEQ", tries=2)
    except (requests.RequestException, ValueError) as exc:   # only costs the density
        print(f"  SNOTEL snow water unavailable ({exc})")
        water = {}
    day_ago = (now - timedelta(days=1)).strftime("%Y-%m-%d %H:00")
    hourly = {k: [(t, v) for t, v in vals if t >= day_ago] for k, vals in recent.items()}
    for s in stations:
        readings = {k: [(station_time(t), v) for t, v in src.get(s["triplet"], []) if 0 <= v < 400]
                    for k, src in (("depth", recent), ("water", water))}
        s["new"] = new_snow(readings["depth"], readings["water"], datetime.now(timezone.utc))
        h = [v for _, v in hourly.get(s["triplet"], []) if 0 <= v < 400][-6:]
        d = [(t, v) for t, v in daily.get(s["triplet"], []) if 0 <= v < 400]
        if h:
            s["depth_in"], s["as_of"] = float(np.median(h)), hourly[s["triplet"]][-1][0]
        elif d and d[-1][0] >= (now - timedelta(days=2)).strftime("%Y-%m-%d"):
            s["depth_in"], s["as_of"] = d[-1][1], d[-1][0]
        else:
            s["depth_in"] = None
        s["daily"] = dict(d)
    return [s for s in stations if s["depth_in"] is not None]


def wind_rose(lat, lon):
    """Share of this season's snow transport coming from each of 8 sectors.

    Transport ~ U³ above a threshold, counted fully when snow fell in the previous
    48 h and at a fifth otherwise (older snow is bonded and moves far less).
    """
    now = datetime.now(timezone.utc)
    season_start = datetime(now.year if now.month >= 10 else now.year - 1, 10, 1, tzinfo=timezone.utc)
    past_days = min(92, (now - season_start).days + 1)
    r = session.get(OPEN_METEO, params={
        "latitude": lat, "longitude": lon, "past_days": past_days, "forecast_days": 1,
        "hourly": "wind_speed_650hPa,wind_direction_650hPa,snowfall",
        "wind_speed_unit": "ms", "timezone": "UTC"}, timeout=60)
    r.raise_for_status()
    hr = r.json()["hourly"]
    times = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in hr["time"]]
    u = np.array([np.nan if v is None else v for v in hr["wind_speed_650hPa"]], dtype=float)
    d = np.array([np.nan if v is None else v for v in hr["wind_direction_650hPa"]], dtype=float)
    snow = np.array([0 if v is None else v for v in hr["snowfall"]], dtype=float)
    past = np.array([t <= now for t in times])
    fresh = np.zeros_like(snow, dtype=bool)
    last_snow = -10 ** 9
    for i, sf in enumerate(snow):
        if sf >= 0.1:
            last_snow = i
        fresh[i] = i - last_snow <= FRESH_SNOW_HOURS
    ok = past & ~np.isnan(u) & ~np.isnan(d)
    weight = np.where(ok & (u >= TRANSPORT_THRESHOLD_MS), np.nan_to_num(u) ** 3, 0.0)
    weight *= np.where(fresh, 1.0, 0.2)
    width = 360 / WIND_SECTORS
    sector = (np.round(np.nan_to_num(d) / width) % WIND_SECTORS).astype(int)
    rose = np.bincount(sector[weight > 0], weights=weight[weight > 0], minlength=WIND_SECTORS)
    if rose.sum() == 0:
        rose[round(270 / width) % WIND_SECTORS] = 1.0   # no transport yet: assume westerly
    rose = rose / rose.sum()
    strong_hours = int((ok & (u >= TRANSPORT_THRESHOLD_MS) & fresh).sum())
    return rose, strong_hours, int(snow[past].sum())


def s2_scl(grid, lat, lon):
    """SCL band of the latest Sentinel-2 pass that is clear over this grid."""
    now = datetime.now(timezone.utc)
    r = session.post(EARTH_SEARCH, json={
        "collections": ["sentinel-2-l2a"],
        "intersects": {"type": "Point", "coordinates": [lon, lat]},
        "datetime": f"{(now - timedelta(days=S2_LOOKBACK_DAYS)).isoformat()}/{now.isoformat()}",
        "query": {"eo:cloud_cover": {"lt": 80}},
        "sortby": [{"field": "properties.datetime", "direction": "desc"}],
        "limit": 20}, timeout=60)
    r.raise_for_status()
    for item in r.json()["features"]:
        scl = grid.read(item["assets"]["scl"]["href"], Resampling.nearest, nodata=0)
        valid = scl > 0
        if valid.mean() < 0.9:
            continue
        if np.isin(scl[valid], [3, 8, 9, 10]).mean() > S2_MAX_LOCAL_CLOUD:
            continue
        return item["properties"]["datetime"][:10], item["id"], scl
    return None, None, None


# CAIC field reports: total snow depth (HS) only appears in the observer's notes.
# Take a report only when it gives exactly one HS, as a single value or a tight
# range; several HS readings can't be placed.
GENERIC_SPOT_DEG = 0.0005   # reports placed exactly on a location's pass point aren't pit locations


def caic_pits(bbox_ll):
    """This season's CAIC field reports inside bbox_ll that give one usable snow depth."""
    w, s, e, n = bbox_ll
    now = datetime.now(timezone.utc)
    season = datetime(now.year if now.month >= 10 else now.year - 1, 10, 1, tzinfo=timezone.utc)
    reports, page = [], 1
    while True:
        r = session.get(f"{CAIC_REPORTS}?" + urlencode({
            "page": page, "per": 250, "r[observed_at_gteq]": season.isoformat(),
            "r[latitude_gteq]": s, "r[latitude_lteq]": n,
            "r[longitude_gteq]": w, "r[longitude_lteq]": e}, safe="[]:"), timeout=60)
        r.raise_for_status()
        reports += r.json()
        if page >= int(r.headers.get("total-pages", 1)):
            break
        page += 1
    pits = []
    for rep in reports:
        if rep.get("is_anonymous_location"):
            continue
        obs = (rep.get("snowpack_observations") or [{}])[0]
        lat, lon = obs.get("latitude") or rep.get("latitude"), obs.get("longitude") or rep.get("longitude")
        if lat is None or lon is None or any(
                abs(lat - l["lat"]) < GENERIC_SPOT_DEG and abs(lon - l["lon"]) < GENERIC_SPOT_DEG
                for l in LOCATIONS.values()):
            continue
        hs = hs_readings(report_text(rep))
        if len(hs) != 1:
            continue
        lo, hi = hs[0]["lo_in"], hs[0]["hi_in"]
        if hi - lo > max(6, 0.35 * (lo + hi) / 2):   # too variable to compare with one cell
            continue
        pits.append({"date": rep["observed_at"][:10], "lat": lat, "lon": lon,
                     "hs_in": round((lo + hi) / 2, 1), "hs_text": hs[0]["text"],
                     "url": (rep.get("related_report_links") or {}).get("external_canonical_report")})
    return pits


def surface_weather(lat, lon, elev_m):
    """Last week of hourly Open-Meteo weather at one reference elevation."""
    now = datetime.now(timezone.utc)
    r = session.get(OPEN_METEO, params={
        "latitude": lat, "longitude": lon, "elevation": round(elev_m), "past_days": 7, "forecast_days": 1,
        "hourly": "temperature_2m,snowfall,rain,precipitation,wind_speed_650hPa,shortwave_radiation",
        "wind_speed_unit": "ms", "timezone": "UTC"}, timeout=60)
    r.raise_for_status()
    hr = r.json()["hourly"]
    times = [datetime.fromisoformat(t).replace(tzinfo=timezone.utc) for t in hr["time"]]
    keep = [i for i, t in enumerate(times) if t <= now]
    arr = lambda k: np.array([np.nan if hr[k][i] is None else hr[k][i] for i in keep], dtype=float)
    w = {k: arr(k) for k in ("temperature_2m", "snowfall", "rain", "precipitation",
                             "wind_speed_650hPa", "shortwave_radiation")}
    for k in ("snowfall", "rain", "precipitation", "shortwave_radiation"):
        w[k] = np.nan_to_num(w[k])
    w["elev_m"] = elev_m
    w["times"] = [times[i] for i in keep]
    return w


def measured_new_snow(stations, lat, lon):
    """New snow from the SNOTEL network around one location: gain by elevation, when it
    stopped falling and its snow-to-water ratio. None with too few reporting stations."""
    got = [s for s in stations if s.get("new")]
    if len(got) < NEW_SNOW_MIN_STATIONS:
        return None
    gains = [s | {"depth_in": s["new"]["gain_in"]} for s in got]
    snowed = [s for s in got if s["new"]["gain_in"] >= 1]
    nearest = min(snowed, key=lambda s: km_between(lat, lon, s["lat"], s["lon"]), default=None)
    dense = [(s["new"]["gain_in"], s["new"]["water_in"]) for s in snowed
             if s["new"]["gain_in"] >= SLR_MIN_GAIN_IN and s["new"]["water_in"]]
    water = sum(x for _, x in dense)
    return {
        "gain_in": lambda elev_ft: float(predict_flat(gains, lat, lon, [lat], [lon],
                                                      np.array([elev_ft]))[0][0]),
        "ended": nearest["new"]["ended"] if nearest else None,
        "slr": sum(g for g, _ in dense) / water if water >= SLR_MIN_WATER_IN else None,
    }


def band_stats(w, elev_m):
    """The surface rules' inputs at one elevation: temperature shifted by the lapse rate,
    and precipitation falling as snow or rain by that temperature. New snow is SNOTEL's
    (w["measured"]) when there is one, else the weather model's."""
    temp = w["temperature_2m"] - LAPSE_C_PER_M * (elev_m - w["elev_m"])
    cold = np.nan_to_num(temp, nan=0.0) <= 0.5
    snow = np.where(cold, w["snowfall"] + w["rain"], 0.0)          # cm; rain mm at 10:1 is the same number
    rain = np.where(cold, 0.0, w["precipitation"])
    n = len(temp)
    snowing = np.flatnonzero(snow >= 0.1)
    since = snowing[-1] + 1 if len(snowing) else 0                 # hours after the last snowfall
    new_cm, slr = float(snow[max(0, n - NEW_SNOW_HOURS):].sum()), None
    measured = w.get("measured")
    if measured:
        new_cm, slr = 2.54 * measured["gain_in"](elev_m * 3.281), measured["slr"]
        if new_cm >= 2.5 and measured["ended"]:                    # snow the model may have missed
            since = max(since, sum(t <= measured["ended"] for t in w["times"]))
    return {
        "new72_cm": new_cm,
        "slr": slr,
        "source": "nearby SNOTEL" if measured else "modelled",
        "warm_h": int(np.nansum(temp[since:] > 0.5)),
        "rained": float(rain[since:].sum()) > 0.5,
        "windy_since": int(np.nansum(w["wind_speed_650hPa"][since:] >= SURFACE_WIND_MS)),
        "windy_week": int(np.nansum(w["wind_speed_650hPa"] >= SURFACE_WIND_MS)),
        "sun_h": int(np.nansum((w["shortwave_radiation"][since:] >= SUN_WM2) & (temp[since:] > -8))),
    }


def classify_surface(st, cover, sunny):
    """Surface class for a band's weather and a cell's terrain.
    cover: forest (sheltered), open, exposed (ridge/windward) or lee (loading)."""
    windy_cover = cover != "forest"
    wind_kind = {"exposed": "Wind-scoured", "lee": "Wind-loaded"}.get(cover, "Wind-packed")
    if st["rained"]:
        return "Rain crust"
    if st["warm_h"] >= 3:
        return "Melt-freeze crust"
    if sunny and st["sun_h"] >= 3:
        return "Sun crust"
    if st["new72_cm"] >= 2.5 and windy_cover and st["windy_since"] >= 6:
        return wind_kind
    if st["new72_cm"] >= 10:
        return "Powder" if st["slr"] and st["slr"] >= 13 else "Dense new snow"
    if st["new72_cm"] >= 2.5:
        return "Thin new snow over old"
    if windy_cover and st["windy_week"] >= 12:
        return wind_kind
    return "Settled / faceting"


def surface_why(kind, st):
    new = f"{st['new72_cm'] / 2.54:.0f}\""
    recent = f"{new} in 3 days ({st['source']})"
    ratio = f"about {st['slr']:.0f}:1 snow-to-water" if st["slr"] else None
    return {
        "Rain crust": "rain since the last snow",
        "Melt-freeze crust": f"{st['warm_h']} h above freezing since the last snow",
        "Sun crust": f"{st['sun_h']} h of strong sun on sunny slopes since the last snow",
        "Powder": f"{recent}, light ({ratio})",
        "Dense new snow": f"{recent}, " + (f"heavier ({ratio})" if ratio else "density unknown"),
        "Thin new snow over old": recent,
        "Settled / faceting": f'<1" new in 3 days ({st["source"]}); likely faceting',
    }.get(kind, f"{max(st['windy_since'], st['windy_week'])} h strong wind" +
          (f" this week, {recent}" if st["new72_cm"] >= 2.5 else " this week"))


def surface_grid(w, elev_ft, canopy, sx, aspect, slope, depth_in):
    """Per-cell surface class (index into SURFACE_CLASSES) and each band's weather stats."""
    cover = np.full(elev_ft.shape, "open", dtype=object)
    cover[sx <= SX_EXPOSED] = "exposed"
    cover[sx >= SX_LEE] = "lee"
    cover[canopy >= ALPINE_MAX_CANOPY] = "forest"
    sunny = (aspect >= SUN_ASPECT[0]) & (aspect <= SUN_ASPECT[1]) & (slope >= SUN_MIN_SLOPE)
    band = np.floor(elev_ft / SURFACE_BIN_FT).astype(int)
    out = np.zeros(elev_ft.shape, dtype="uint8")
    stats = {}
    for b in np.unique(band):
        st = stats[b] = band_stats(w, (b + 0.5) * SURFACE_BIN_FT / 3.281)
        inb = band == b
        for cv in ("forest", "open", "exposed", "lee"):
            for sn in (False, True):
                m = inb & (cover == cv) & (sunny == sn)
                if m.any():
                    out[m] = SURF[classify_surface(st, cv, sn)]
    out[depth_in < 1] = 0
    return out, stats


# ---------------------------------------------------------------- statistics

def fit_trend(stations, lat, lon):
    """Distance-weighted least squares: depth = a + b·(elevation − mean)."""
    z = np.array([s["elev_ft"] for s in stations])
    y = np.array([s["depth_in"] for s in stations])
    d = np.array([km_between(lat, lon, s["lat"], s["lon"]) for s in stations])
    w = np.exp(-0.5 * (d / TREND_SCALE_KM) ** 2) + 1e-3
    zm = np.average(z, weights=w)
    X = np.column_stack([np.ones_like(z), z - zm])
    W = np.diag(w)
    a, b = np.linalg.solve(X.T @ W @ X + np.diag([0, 1e-3]), X.T @ W @ y)
    b = float(np.clip(b, 0.0, 0.04))        # in per ft: snow never shrinks with height here
    a = float(np.average(y - b * (z - zm), weights=w))
    return {"a": a, "b": b, "z_mean": float(zm), "z_cap": float(z.max() + ELEV_CAP_M * 3.281)}


def trend_at(trend, elev_ft):
    return trend["a"] + trend["b"] * (np.minimum(elev_ft, trend["z_cap"]) - trend["z_mean"])


def idw(stations, values, lats, lons):
    """Soft inverse-distance weighting that relaxes to zero away from every station."""
    lats, lons = np.asarray(lats, float), np.asarray(lons, float)
    num = np.zeros(lats.shape)
    den = np.full(lats.shape, 1.0 / IDW_SHRINK_KM ** 2)
    kx = 111.32 * math.cos(math.radians(float(np.mean(lats))))
    for s, v in zip(stations, values):
        d2 = ((lats - s["lat"]) * 111.32) ** 2 + ((lons - s["lon"]) * kx) ** 2
        wgt = 1.0 / (d2 + IDW_SOFT_KM ** 2)
        num += wgt * v
        den += wgt
    return num / den


def predict_flat(stations, lat, lon, lats, lons, elev_ft):
    trend = fit_trend(stations, lat, lon)
    resid = [s["depth_in"] - trend_at(trend, s["elev_ft"]) for s in stations]
    return np.maximum(trend_at(trend, elev_ft) + idw(stations, resid, lats, lons), 0), trend


def leave_one_out(stations, lat, lon):
    """Predict each station from the others: nearest station, plain IDW, and this model."""
    near = [s for s in stations if km_between(lat, lon, s["lat"], s["lon"]) <= STATION_RADIUS_KM]
    errs = {"nearest": [], "idw": [], "model": []}
    for i, s in enumerate(near):
        others = [o for j, o in enumerate(stations) if o is not s]
        if len(others) < 3:
            continue
        nearest = min(others, key=lambda o: km_between(s["lat"], s["lon"], o["lat"], o["lon"]))
        errs["nearest"].append(nearest["depth_in"] - s["depth_in"])
        # plain IDW of depth (no elevation term, no shrink): a pure station average
        kx = 111.32 * math.cos(math.radians(s["lat"]))
        wts = [1 / ((((o["lat"] - s["lat"]) * 111.32) ** 2 + ((o["lon"] - s["lon"]) * kx) ** 2) + 1e-6)
               for o in others]
        plain = float(np.dot(wts, [o["depth_in"] for o in others]) / np.sum(wts))
        errs["idw"].append(plain - s["depth_in"])
        pred, _ = predict_flat(others, lat, lon, [s["lat"]], [s["lon"]], np.array([s["elev_ft"]]))
        errs["model"].append(float(pred[0]) - s["depth_in"])
    return {k: {"rmse_in": round(float(np.sqrt(np.mean(np.square(v)))), 1),
                "bias_in": round(float(np.mean(v)), 1), "n": len(v)}
            for k, v in errs.items() if v}


# ---------------------------------------------------------------- output

def hex_rgb(h):
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def colourise(depth):
    """Depth → RGBA, blending smoothly between CLASS_COLORS anchored at CLASS_BREAKS_IN
    (under 0.5 in: transparent; beyond the last anchor: its colour)."""
    stops = np.array(CLASS_BREAKS_IN, dtype=float)
    rgb = np.array([hex_rgb(c) for c in CLASS_COLORS], dtype=float)
    rgba = np.zeros(depth.shape + (4,), dtype="uint8")
    for ch in range(3):
        rgba[..., ch] = np.round(np.interp(depth, stops, rgb[:, ch]))
    rgba[..., 3] = np.where(depth >= stops[0], OVERLAY_ALPHA, 0)
    return rgba


def paint(cls, classes):
    """Class grid → RGBA overlay using each class's colour (no colour = transparent)."""
    rgba = np.zeros(cls.shape + (4,), dtype="uint8")
    for i, (_, col) in enumerate(classes):
        if col:
            m = cls == i
            rgba[m, :3] = hex_rgb(col)
            rgba[m, 3] = OVERLAY_ALPHA
    return rgba


def sample_line(grid, line, crop, values, elev_ft):
    """Values every ~20 m along a route."""
    pts = []
    for (x0, y0), (x1, y1) in zip(line[:-1], line[1:]):
        n = max(1, int(km_between(y0, x0, y1, x1) * 1000 / 20))
        pts += [(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t) for t in np.arange(n) / n]
    pts.append(tuple(line[-1]))
    lon, lat = np.array(pts).T
    r, c = grid.latlon_to_rc(lat, lon)
    r = np.clip(np.floor(r).astype(int) - crop, 0, values.shape[0] - 1)
    c = np.clip(np.floor(c).astype(int) - crop, 0, values.shape[1] - 1)
    return values[r, c], elev_ft[r, c], r, c


def run_location(name, loc, all_stations):
    lines = route_lines(name)
    bbox_ll = route_bbox(loc, lines)
    sx_pad = int(math.ceil(SX_DMAX_M / (PIXEL_M * 0.75))) + 1
    grid = Grid(bbox_ll, pad_px=sx_pad)
    big_bbox = transform_bounds("EPSG:3857", "EPSG:4326", *grid.bounds_merc)

    # Stations
    radius = STATION_RADIUS_KM
    while True:
        stations = [s for s in all_stations
                    if km_between(loc["lat"], loc["lon"], s["lat"], s["lon"]) <= radius]
        if len(stations) >= MIN_STATIONS or radius >= 80:
            break
        radius = 80
    if len(stations) < 3:
        raise RuntimeError(f"only {len(stations)} SNOTEL stations with data within {radius} km")

    # Terrain
    dem, dem_sources = read_dem(grid, big_bbox)
    px = grid.true_px
    rose, strong_hours, season_snow_cm = wind_rose(loc["lat"], loc["lon"])
    sx = np.zeros_like(dem)
    for k, share in enumerate(rose):
        if share > 0.01:
            sx += share * sx_index(dem, px, k * 360 / WIND_SECTORS)
    sx = sx / max(rose[rose > 0.01].sum(), 1e-9)
    crop = slice(sx_pad, -sx_pad)
    dem, sx = dem[crop, crop], sx[crop, crop]
    elev_ft = dem * 3.281
    slope = slope_deg(dem, px)
    aspect = aspect_deg(dem, px)
    try:
        canopy = read_canopy(grid, big_bbox)[crop, crop]
    except Exception as exc:   # noqa: BLE001 — fall back to "open everywhere" rather than fail
        print(f"  {name}: WorldCover unavailable ({exc}); treating all terrain as open")
        canopy = np.zeros_like(dem)
    open_frac = 1.0 - canopy

    # 1–2: elevation trend + station residuals (what a sheltered clearing would hold)
    rows, cols = np.mgrid[0:dem.shape[0], 0:dem.shape[1]]
    xs = grid.bounds_merc[0] + (cols + sx_pad + 0.5) * PIXEL_M
    ys = grid.bounds_merc[3] - (rows + sx_pad + 0.5) * PIXEL_M
    lons, lats = transform("EPSG:3857", "EPSG:4326", xs.ravel(), ys.ravel())
    lats, lons = np.reshape(lats, dem.shape), np.reshape(lons, dem.shape)
    flat, trend = predict_flat(stations, loc["lat"], loc["lon"], lats, lons, elev_ft)

    # 3: wind redistribution in open terrain, canopy interception, steep-slope shedding
    w_raw = np.exp(SX_GAIN * np.clip(sx, *SX_CLIP))
    w_open = w_raw / (np.sum(open_frac * w_raw) / max(np.sum(open_frac), 1e-9))
    wind = 1 + open_frac * (w_open - 1)
    shed = np.clip(1 - SLOPE_SHED_PER_DEG * (slope - SLOPE_SHED_START), SLOPE_SHED_FLOOR, 1)
    forest = 1 - CANOPY_INTERCEPTION * canopy
    depth = flat * wind * shed * forest

    # 4: Sentinel-2 bare ground, if nothing has fallen since
    s2 = {"used": False}
    try:
        inner = Grid(bbox_ll)
        date, scene_id, scl = s2_scl(inner, loc["lat"], loc["lon"])
        if date:
            scl = scl[:depth.shape[0], :depth.shape[1]]
            gain = [s["depth_in"] - s["daily"][date] for s in stations if date in s["daily"]]
            new_snow = float(np.median(gain)) if gain else float("nan")
            bare = np.isin(scl, list(SCL_BARE)) & (canopy < 0.4)
            seen = np.isin(scl, list(SCL_BARE | SCL_SNOW)) & (canopy < 0.4)
            predicted_snow = depth >= 2
            s2 = {"date": date, "id": scene_id,
                  "network_change_since_in": None if math.isnan(new_snow) else round(new_snow, 1),
                  "open_seen_bare_pct": round(100 * float(bare.sum() / max(seen.sum(), 1)), 1),
                  "model_snow_but_s2_bare_pct": round(
                      100 * float((bare & predicted_snow).sum() / max((seen & predicted_snow).sum(), 1)), 1)}
            if not math.isnan(new_snow) and new_snow < S2_NEW_SNOW_TOLERANCE_IN:
                depth = np.where(bare, 0.0, depth)
                s2["used"] = True
    except Exception as exc:   # noqa: BLE001 — the check is optional
        print(f"  {name}: Sentinel-2 check skipped ({exc})")
        s2["error"] = str(exc)[:200]

    depth_in = np.clip(np.round(depth), 0, 254).astype("uint8")

    # Treeline from the land cover: high percentile of the elevations where forest grows
    forest_z = elev_ft[canopy >= TREELINE_FOREST_CANOPY]
    treeline_ft = (float(np.percentile(forest_z, TREELINE_PCTL)) if forest_z.size >= 50
                   else TREELINE_FALLBACK_FT)
    alpine = (canopy < ALPINE_MAX_CANOPY) & (elev_ft >= treeline_ft - TREELINE_BAND_FT)

    def stats(v):
        return None if v.size == 0 else {
            "median_in": int(np.median(v)), "p10_in": int(np.percentile(v, 10)),
            "p90_in": int(np.percentile(v, 90))}

    # Routes: the alpine top (terrain within ~150 m of the route's alpine part) and
    # the ride out (the route below treeline), where thin snow means sharks
    routes, ride_z, ride_v = [], [], []
    for rname, line in lines:
        v, z, r, c = sample_line(grid, line, sx_pad, depth_in, elev_ft)
        up = alpine[r, c]
        near = np.zeros_like(alpine)
        near[r[up], c[up]] = True
        b = ALPINE_BUFFER_PX
        padded = np.pad(near, b)
        near = np.zeros_like(alpine)
        for dr in range(-b, b + 1):
            for dc in range(-b, b + 1):
                if dr * dr + dc * dc <= b * b:
                    near |= padded[b + dr: b + dr + alpine.shape[0], b + dc: b + dc + alpine.shape[1]]
        top = stats(depth_in[near & alpine])
        ride = stats(v[~up])
        ride_z += list(z[~up])
        ride_v += list(v[~up])
        if ride:
            thin = ride["p10_in"]
            ride["sharks"] = ("High" if thin < SHARK_HIGH_BELOW_IN else
                              "Moderate" if thin < SHARK_LOW_ABOVE_IN else "Low")
        routes.append({"name": rname, "elev_ft": [int(z.min()), int(z.max())],
                       "alpine": top, "ride_out": ride,
                       "median_in": int(np.median(v)), "max_in": int(v.max())})

    # Check against CAIC pit depths. Steps 1-2 are recomputed from the SNOTEL readings on
    # the day of each report; the wind and terrain step is the same factor the map uses.
    terrain = wind * shed * forest
    pits = []
    try:
        for pit in caic_pits(bbox_ll):
            r, c = grid.latlon_to_rc(pit["lat"], pit["lon"])
            r, c = int(np.floor(r[0])) - sx_pad, int(np.floor(c[0])) - sx_pad
            if not (0 <= r < depth.shape[0] and 0 <= c < depth.shape[1]):
                continue
            then = [s | {"depth_in": s["daily"][pit["date"]]} for s in stations if pit["date"] in s["daily"]]
            if len(then) < 3:
                continue
            f, _ = predict_flat(then, loc["lat"], loc["lon"], [pit["lat"]], [pit["lon"]],
                                np.array([elev_ft[r, c]]))
            pits.append(pit | {"location": name, "elev_ft": int(elev_ft[r, c]),
                               "flat_in": round(float(f[0]), 1),
                               "model_in": round(float(f[0] * terrain[r, c]), 1)})
    except Exception as exc:   # noqa: BLE001 — optional
        print(f"  {name}: CAIC check skipped ({exc})")

    # Shark potential for the area: the thinnest tenth of all the routes' ride outs
    sharks = None
    if ride_v:
        thin = float(np.percentile(ride_v, 10))
        sharks = ("High" if thin < SHARK_HIGH_BELOW_IN else
                  "Moderate" if thin < SHARK_LOW_ABOVE_IN else "Low")

    # Snow surface per cell, and one summary per zone: the most common surface there
    surface, surf_cls = {}, None
    try:
        w = surface_weather(loc["lat"], loc["lon"], float(np.median(dem)))
        w["measured"] = measured_new_snow(stations, loc["lat"], loc["lon"])
        surf_cls, band = surface_grid(w, elev_ft, canopy, sx, aspect, slope, depth_in)

        def summary(mask, z_ft):
            v = surf_cls[mask & (surf_cls > 0)]
            if v.size == 0:
                return None
            kind = SURFACE_CLASSES[int(np.bincount(v).argmax())][0]
            st = band.get(int(z_ft // SURFACE_BIN_FT)) or band_stats(w, z_ft / 3.281)
            return {"type": kind, "why": surface_why(kind, st), "elev_ft": int(z_ft)}

        if alpine.any():
            surface["alpine"] = summary(alpine, float(np.median(elev_ft[alpine])))
        below = np.zeros_like(alpine)
        for rname, line in lines:
            v, z, r, c = sample_line(grid, line, sx_pad, depth_in, elev_ft)
            below[r[~alpine[r, c]], c[~alpine[r, c]]] = True
        if below.any():
            surface["below"] = summary(below, float(np.median(elev_ft[below])))
        surface = {k: x for k, x in surface.items() if x}
    except Exception as exc:   # noqa: BLE001 — optional
        print(f"  {name}: snow-surface layer skipped ({exc})")
        surf_cls = None

    # Shark potential per cell, from depth alone
    shark_cls = np.where(depth_in < 1, 0,
                         np.where(depth_in < SHARK_HIGH_BELOW_IN, 1,
                                  np.where(depth_in < SHARK_LOW_ABOVE_IN, 2, 3))).astype("uint8")

    # Files
    Image.fromarray(colourise(depth_in.astype(float))).save(os.path.join(OUT_DIRS[0], f"{name}.png"))
    Image.fromarray(depth_in).save(os.path.join(OUT_DIRS[0], f"{name}_values.png"))
    Image.fromarray(paint(shark_cls, SHARK_CLASSES)).save(os.path.join(OUT_DIRS[0], f"{name}_sharks.png"))
    classes = np.zeros(depth_in.shape + (3,), dtype="uint8")    # R: surface class, G: shark class
    classes[..., 1] = shark_cls
    if surf_cls is not None:
        Image.fromarray(paint(surf_cls, SURFACE_CLASSES)).save(os.path.join(OUT_DIRS[0], f"{name}_surface.png"))
        classes[..., 0] = surf_cls
    Image.fromarray(classes).save(os.path.join(OUT_DIRS[0], f"{name}_classes.png"))

    loo = leave_one_out(stations, loc["lat"], loc["lon"])
    width = 360 / WIND_SECTORS
    print(f"{name}: {len(stations)} stations ≤{radius} km · trend {trend['b'] * 1000:.1f} in/1000 ft · "
          f"treeline {int(treeline_ft)} ft · LOO {loo}")
    for r in routes:
        print(f"    {r['name']}: alpine {r['alpine']} · ride out {r['ride_out']}")
    print(f"    surface {surface}")
    return {
        "bounds": grid.leaflet_bounds(sx_pad),
        "size": [int(depth_in.shape[1]), int(depth_in.shape[0])],
        "radius_km": radius,
        "stations": [{k: s[k] for k in ("triplet", "name", "lat", "lon", "elev_ft", "depth_in", "as_of")}
                     | {"km": round(km_between(loc["lat"], loc["lon"], s["lat"], s["lon"]), 1),
                        "trend_in": round(float(trend_at(trend, s["elev_ft"])), 1)}
                     for s in sorted(stations, key=lambda s: km_between(loc["lat"], loc["lon"], s["lat"], s["lon"]))],
        "trend": {"in_per_1000ft": round(trend["b"] * 1000, 1),
                  "capped_above_ft": int(trend["z_cap"])},
        "wind": {"rose": {f"{int(k * width)}": round(float(p), 3) for k, p in enumerate(rose)},
                 "strong_fresh_hours": strong_hours, "season_snowfall_cm": season_snow_cm},
        "loo": loo,
        "sentinel2": s2,
        "area": {"median_in": int(np.median(depth_in)), "p90_in": int(np.percentile(depth_in, 90)),
                 "range_in": [int(depth_in[depth_in >= 1].min()) if (depth_in >= 1).any() else 0,
                              int(depth_in.max())],
                 "p2_in": int(np.percentile(depth_in[depth_in >= 1], 2)) if (depth_in >= 1).any() else 0,
                 "p98_in": int(np.percentile(depth_in[depth_in >= 1], 98)) if (depth_in >= 1).any() else 0,
                 "elev_ft": [int(elev_ft.min()), int(elev_ft.max())]},
        "dem": dem_sources,
        "treeline_ft": int(treeline_ft),
        "surface": surface,
        "layers": ["depth"] + (["surface"] if surf_cls is not None else []) + ["sharks"],
        "sharks_in": [SHARK_HIGH_BELOW_IN, SHARK_LOW_ABOVE_IN],
        "sharks": sharks,
        "caic_pits": pits,
        "routes": routes,
    }


def main():
    for d in OUT_DIRS:
        os.makedirs(d, exist_ok=True)
    stations = snotel_stations()
    near_any = [s for s in stations
                if any(km_between(l["lat"], l["lon"], s["lat"], s["lon"]) <= 80 for l in LOCATIONS.values())]
    near_any = current_depths(near_any)
    manifest = {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "legend": {"breaks_in": CLASS_BREAKS_IN, "colors": CLASS_COLORS},
                "surface_classes": [{"name": n, "color": c} for n, c in SURFACE_CLASSES],
                "shark_classes": [{"name": n, "color": c} for n, c in SHARK_CLASSES],
                "locations": {}}
    for name, loc in LOCATIONS.items():
        try:
            manifest["locations"][name] = run_location(name, loc, near_any)
        except Exception as exc:   # noqa: BLE001 — keep other locations going
            print(f"{name}: failed ({exc})")
    # Wind/terrain check across all locations: elevation-only vs the full model at CAIC pits
    pits = [p for loc in manifest["locations"].values() for p in loc.get("caic_pits", [])]
    def err(key):
        e = np.array([p[key] - p["hs_in"] for p in pits])
        return {"rmse_in": round(float(np.sqrt(np.mean(e ** 2))), 1), "bias_in": round(float(e.mean()), 1)}
    manifest["caic_check"] = ({"n": len(pits), "elevation_only": err("flat_in"), "with_terrain": err("model_in")}
                              if pits else {"n": 0})
    print(f"CAIC check: {manifest['caic_check']}")
    with open(os.path.join(OUT_DIRS[0], "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    shutil.rmtree(OUT_DIRS[1], ignore_errors=True)
    shutil.copytree(OUT_DIRS[0], OUT_DIRS[1])


if __name__ == "__main__":
    main()
