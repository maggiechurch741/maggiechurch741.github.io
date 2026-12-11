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
        avi_conditions/data/snowdepth/manifest.json         bounds, stations, wind, routes, checks
        (mirrored into docs/avi_conditions/data/snowdepth/)
"""
import json
import math
import os
import shutil
from datetime import datetime, timedelta, timezone

import numpy as np
import rasterio
import requests
from PIL import Image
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

S2_LOOKBACK_DAYS = 20
S2_MAX_LOCAL_CLOUD = 0.25
S2_NEW_SNOW_TOLERANCE_IN = 2.0
SCL_BARE = {4, 5}          # vegetation, not-vegetated
SCL_SNOW = {11}

# Legend classes (inches) and Web Mercator colours: one blue ramp, light → dark
CLASS_BREAKS_IN = [0.5, 6, 12, 24, 36, 48, 60, 80]
CLASS_COLORS = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#257de0",
                "#2370cd", "#1757ac", "#0e3d7e"]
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
    dem = np.full((grid.height, grid.width), np.nan, dtype="float32")
    for lat, lon in one_degree_tiles(bbox_ll):
        href = COP_DEM.format(ns="N" if lat >= 0 else "S", lat=abs(lat),
                              ew="E" if lon >= 0 else "W", lon=abs(lon))
        tile = grid.read(href, Resampling.bilinear, nodata=-32767).astype("float32")
        tile[tile <= -1000] = np.nan
        dem = np.where(np.isnan(dem), tile, dem)
    if np.isnan(dem).any():
        raise RuntimeError("DEM has gaps over this area")
    return dem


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

def awdb(path, **params):
    r = session.get(f"{AWDB}/{path}", params=params, timeout=90)
    r.raise_for_status()
    return r.json()


def snotel_stations():
    """Active SNOTEL sites reporting snow depth in CO and WY."""
    meta = awdb("stations", stationTriplets="*:CO:SNTL,*:WY:SNTL", elements="SNWD",
                activeOnly="true")
    return [{"triplet": m["stationTriplet"], "name": m["name"].title(),
             "lat": float(m["latitude"]), "lon": float(m["longitude"]),
             "elev_ft": float(m["elevation"])}
            for m in meta if m.get("latitude") and m.get("elevation")]


def snotel_values(triplets, duration, begin, end):
    out = {}
    for i in range(0, len(triplets), 25):
        chunk = triplets[i:i + 25]
        for st in awdb("data", stationTriplets=",".join(chunk), elements="SNWD",
                       duration=duration, beginDate=begin, endDate=end):
            vals = [(v["date"], float(v["value"])) for v in (st.get("data") or [{}])[0].get("values", [])
                    if v.get("value") is not None]
            out[st["stationTriplet"]] = vals
    return out


def current_depths(stations):
    """Depth now: median of the last 6 hourly readings (sensor noise is ±1–2 in),
    falling back to the latest daily value. Daily series kept for the S2 check."""
    now = datetime.now(timezone.utc) - timedelta(hours=8)   # SNOTEL clocks are UTC−8
    trip = [s["triplet"] for s in stations]
    season = f"{now.year if now.month >= 10 else now.year - 1}-10-01"
    daily = snotel_values(trip, "DAILY", season, now.strftime("%Y-%m-%d"))
    hourly = snotel_values(trip, "HOURLY", (now - timedelta(days=1)).strftime("%Y-%m-%d %H:00"),
                           (now + timedelta(hours=1)).strftime("%Y-%m-%d %H:00"))
    for s in stations:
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
    rgba = np.zeros(depth.shape + (4,), dtype="uint8")
    cls = np.digitize(depth, CLASS_BREAKS_IN) - 1          # −1 below 0.5 in: transparent
    for i, col in enumerate(CLASS_COLORS):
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
    return values[r, c], elev_ft[r, c]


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
    dem = read_dem(grid, big_bbox)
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

    # Routes
    routes = []
    for rname, line in lines:
        v, z = sample_line(grid, line, sx_pad, depth_in, elev_ft)
        routes.append({"name": rname,
                       "median_in": int(np.median(v)), "p10_in": int(np.percentile(v, 10)),
                       "p90_in": int(np.percentile(v, 90)), "max_in": int(v.max()),
                       "flat_median_in": int(np.median(sample_line(grid, line, sx_pad,
                                                                   np.round(flat), elev_ft)[0])),
                       "elev_ft": [int(z.min()), int(z.max())]})

    # Files
    Image.fromarray(colourise(depth_in.astype(float))).save(os.path.join(OUT_DIRS[0], f"{name}.png"))
    Image.fromarray(depth_in).save(os.path.join(OUT_DIRS[0], f"{name}_values.png"))

    loo = leave_one_out(stations, loc["lat"], loc["lon"])
    width = 360 / WIND_SECTORS
    print(f"{name}: {len(stations)} stations ≤{radius} km · trend {trend['b'] * 1000:.1f} in/1000 ft · "
          f"routes median {[r['median_in'] for r in routes]} in · LOO {loo}")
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
                 "elev_ft": [int(elev_ft.min()), int(elev_ft.max())]},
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
                "locations": {}}
    for name, loc in LOCATIONS.items():
        try:
            manifest["locations"][name] = run_location(name, loc, near_any)
        except Exception as exc:   # noqa: BLE001 — keep other locations going
            print(f"{name}: failed ({exc})")
    with open(os.path.join(OUT_DIRS[0], "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    shutil.rmtree(OUT_DIRS[1], ignore_errors=True)
    shutil.copytree(OUT_DIRS[0], OUT_DIRS[1])


if __name__ == "__main__":
    main()
