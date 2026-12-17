"""Add new CAIC avalanche reports to the avalanche-history maps (avi_conditions/data/avalanche-history).

Runs after fetch_avi_data.py. For each area it asks CAIC for field reports from the last
30 days inside the area's box, and adds every avalanche record it hasn't seen before as a
slide, with a shape drawn by the same rules as the hand-built ones, photos, and that
day's forecast. Each new slide says it was added automatically.

Records with no usable location (CAIC's default points) are not mapped: they are listed in
pending.json so they can be placed by hand. Only the standard library and requests are used.
"""
import gzip
import json
import math
import os
import struct
import sys
import time
from array import array
from datetime import datetime, timedelta, timezone

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
DIRS = ['avi_conditions/data/avalanche-history', 'docs/avi_conditions/data/avalanche-history']
AREAS = {'cameron-pass': '', 'hidden-valley': 'hidden-valley/', 'allenspark': 'allenspark/'}
API = 'https://api.avalanche.state.co.us/api/v2/reports'
AVID = 'https://avalanche.state.co.us/avid/products/all'
LOOKBACK_DAYS = 30
# CAIC's default map points: a record placed here has no real location
DEFAULT_POINTS = [(40.14328, -105.84075, 2e-4), (38.83853, -106.57729, 2e-4), (40.35296, -105.71999, 2e-4), (40.5208, -105.8925, 5e-4)]

session = requests.Session()
R_EARTH = 6378137


# ── terrain ──────────────────────────────────────────────────────────────
class Dem:
    """Elevation (metres) on a Web Mercator grid, read without numpy."""
    def __init__(self, area):
        meta = json.load(open(f'{HERE}/avalanche_dem/{area}.json'))
        self.rows, self.cols = meta['rows'], meta['cols']
        self.W, self.S, self.E, self.N = meta['merc']
        self.z = array('h')
        self.z.frombytes(gzip.open(f'{HERE}/avalanche_dem/{area}.bin.gz').read())
        if sys.byteorder == 'big':
            self.z.byteswap()

    def __call__(self, p):
        x = math.radians(p[1]) * R_EARTH
        y = math.log(math.tan(math.pi / 4 + math.radians(p[0]) / 2)) * R_EARTH
        c = (x - self.W) / (self.E - self.W) * self.cols - 0.5
        r = (self.N - y) / (self.N - self.S) * self.rows - 0.5
        i, j = min(max(int(r), 0), self.rows - 2), min(max(int(c), 0), self.cols - 2)
        a, b = r - i, c - j
        at = lambda ii, jj: self.z[ii * self.cols + jj]
        return at(i, j) * (1 - a) * (1 - b) + at(i, j + 1) * (1 - a) * b + at(i + 1, j) * a * (1 - b) + at(i + 1, j + 1) * a * b


def off(ll, e, n):
    return [round(ll[0] + math.degrees(n / 6371000), 6), round(ll[1] + math.degrees(e / (6371000 * math.cos(math.radians(ll[0])))), 6)]


# Same rules as the hand-built slides: a typical length for each size, and the shape has to run downhill
TYPICAL = {'D1': 20, 'D1.5': 45, 'D2': 100, 'D2.5': 300, 'D3': 300, 'D3.5': 300, 'D4': 300}
BEARING = {a: i * 45 for i, a in enumerate('N NE E SE S SW W NW'.split())}
OFF_SLOPE = 'No shape: the spot in the report is not on a slope that faces the reported way. It may be where the observer stood.'
FLAT = 'No shape: the spot in the report is too flat to slide. It may be where the observer stood.'


def downhill(z, ll, h):
    gx = (z(off(ll, h, 0)) - z(off(ll, -h, 0))) / (2 * h)
    gy = (z(off(ll, 0, h)) - z(off(ll, 0, -h))) / (2 * h)
    return math.hypot(gx, gy), math.degrees(math.atan2(-gx, -gy)) % 360


def grade(z, ll, b, L):
    s, c = math.sin(math.radians(b)), math.cos(math.radians(b))
    L = max(L, 40)
    up = -L / 2 if L > 120 else 0
    return (z(off(ll, s * up, c * up)) - z(off(ll, s * (up + L), c * (up + L)))) / L


def direction(z, ll, asp, L):
    aspects = [BEARING[a] for a in (asp or '').split(', ') if a in BEARING]
    slope, down = downhill(z, ll, max(20, min(L / 2, 60)))
    for b in aspects:
        if grade(z, ll, b, L) >= 0.25:
            return b, ''
    if slope < 0.3:
        return None, FLAT
    if aspects and min(abs((b - down + 180) % 360 - 180) for b in aspects) > 80:
        return None, OFF_SLOPE
    return down, ' It points straight downhill.' if not aspects else ' It points straight downhill from the reported spot.'


def tongue0(ll, brg, w, L):
    b = math.radians(brg)
    f, s = (math.sin(b), math.cos(b)), (math.cos(b), -math.sin(b))
    P = lambda a, d: off(ll, f[0] * d + s[0] * a, f[1] * d + s[1] * a)
    up = -L / 2 if L > 120 else 0
    crown = [P(w * (t / 10 - 0.5), up - 0.06 * w * (1 - (2 * t / 10 - 1) ** 2) + 0.04 * w) for t in range(11)]
    return dict(c=crown, o=crown + [P(w * 0.43 * u, up + L * (0.62 + 0.38 * math.sqrt(max(0, 1 - abs(u) ** 3)))) for u in (1 - 2 * t / 12 for t in range(13))])


def tongue(z, ll, brg, w, L):
    """Move the shape downhill until its crown sits on the slope, not behind the ridge."""
    fx, fy = math.sin(math.radians(brg)), math.cos(math.radians(brg))
    for k in range(0, int(L / 2 + 120) + 1, 10):
        t = tongue0(off(ll, fx * k, fy * k), brg, w, L)
        st = 25 if L >= 45 else 12
        ok = [(z(p) - z(off(p, fx * st, fy * st))) / st >= 0.25 for p in t['c']]
        if sum(ok) >= 0.7 * len(ok) and z(t['c'][5]) - z(t['o'][len(t['c']) + 6]) > 0.2 * L * 0.9:
            return t
    return None


def feet(m):
    f = m * 3.281
    return f"{round(f / 50) * 50 if f >= 300 else round(f / 10) * 10 if f >= 100 else round(f / 5) * 5 if f >= 30 else max(round(f), 1):,}"


def shape(z, slide, width_m, length_m):
    t = TYPICAL.get(slide['s'])
    if not (width_m or length_m or t):
        return None
    b, why = direction(z, slide['ll'], slide['asp'], max(length_m or t or width_m * 0.6, 8))
    if b is None:
        slide['ng'] = why
        return None
    if width_m or length_m:
        note = 'Drawn from the report: ' + ' and '.join(x for x in (width_m and f'about {feet(width_m)} ft wide', length_m and f'about {feet(length_m)} ft long') if x) + '.'
        if not length_m:
            length_m = t or max(width_m * 0.6, 15)
            note += ' The length is a guess.'
        if not width_m:
            width_m = t or length_m * 0.5
            note += ' The width is a guess.'
        g = tongue(z, slide['ll'], b, max(width_m, 6), max(length_m, 8))
        if not g:
            slide['ng'] = OFF_SLOPE
            return None
        return dict(**g, q='r', z=note + why)
    g = tongue(z, slide['ll'], b, t, t)
    if not g:
        slide['ng'] = OFF_SLOPE
        return None
    return dict(**g, q='g', z=f"A guess. No dimensions were reported, so this is a typical {slide['s']}, about {feet(t)} ft long." + why)


# ── CAIC data ────────────────────────────────────────────────────────────
def get(url, **kw):
    for attempt in range(3):
        try:
            r = session.get(url, timeout=60, **kw)
            r.raise_for_status()
            return r
        except requests.RequestException as exc:
            print(f'  {url[:90]}: attempt {attempt + 1} failed ({exc})')
            time.sleep(5 * (attempt + 1))
    return None


def inside(poly, x, y):
    c = False
    for i in range(len(poly)):
        (a, b), (e, f) = poly[i], poly[i - 1]
        if (b > y) != (f > y) and x < (e - a) * (y - b) / (f - b) + a:
            c = not c
    return c


def in_geometry(g, x, y):
    polys = [g['coordinates']] if g['type'] == 'Polygon' else g['coordinates']
    return any(inside(p[0], x, y) and not any(inside(h, x, y) for h in p[1:]) for p in polys)


PROBLEM = dict(persistentSlab='p', windSlab='w', wetLoose='l', stormSlab='s', wetSlab='e', dryLoose='d', cornice='c')
LIKELY = dict(likely='likely', veryLikely='very likely', possible='possible', unlikely='unlikely', certain='certain')
_forecasts = {}


def forecast(day, ll):
    """That day's forecast for the zone holding the point, in the slides' short form."""
    if day not in _forecasts:
        q = f'?productType=avalancheforecast&datetime={day}T21:30:00.000Z'
        p, a = get(AVID + q), get(AVID + '/area' + q)
        _forecasts[day] = (p.json(), a.json()) if p and a else None
    if not _forecasts[day]:
        return None
    products, zones = _forecasts[day]
    zone = next((f for f in zones.get('features', []) if in_geometry(f['geometry'], ll[1], ll[0])), None)
    prod = zone and next((p for p in products if p.get('areaId') == zone['id']), None)
    if not prod:
        return None
    try:
        dr = prod['dangerRatings']['days'][0]
        rating = ''.join(dr[b][0] for b in ('alp', 'tln', 'btl'))
        if any(c not in 'lmch' for c in rating):
            return None
        size = lambda s: '–'.join(dict.fromkeys(str(s[k]).replace('.0', '') for k in ('min', 'max')))
        probs = [[PROBLEM[x['type']], LIKELY.get(x['likelihood'], x['likelihood']), size(x['expectedSize']), ' '.join(x['aspectElevations'])]
                 for x in (prod['avalancheProblems']['days'][0] or []) if x.get('type') in PROBLEM]
        return dict(r=rating, p=probs, n=None)
    except (KeyError, IndexError, TypeError):
        return None


def image_size(url):
    """Width and height from the first bytes of a JPEG, PNG or WebP, without an imaging library."""
    r = get(url, headers={'Range': 'bytes=0-65535', 'Accept': 'image/jpeg'})
    if not r:
        return None
    b = r.content
    if b[:8] == b'\x89PNG\r\n\x1a\n':
        return struct.unpack('>II', b[16:24])
    if b[:4] == b'RIFF' and b[8:12] == b'WEBP':
        if b[12:16] == b'VP8X':
            return 1 + int.from_bytes(b[24:27], 'little'), 1 + int.from_bytes(b[27:30], 'little')
        if b[12:16] == b'VP8 ':
            return struct.unpack('<HH', b[26:30])[0] & 0x3fff, struct.unpack('<HH', b[26:30])[1] & 0x3fff
    i = 2
    while b[:2] == b'\xff\xd8' and i < len(b) - 9:
        if b[i] != 0xff:
            i += 1
            continue
        marker, size = b[i + 1], struct.unpack('>H', b[i + 2:i + 4])[0]
        if marker in (0xc0, 0xc1, 0xc2):
            h, w = struct.unpack('>HH', b[i + 5:i + 9])
            return w, h
        i += 2 + size
    return None


KIND = dict(HS='hard slab', SS='soft slab', WL='loose wet slide', L='loose snow slide', C='cornice fall', WS='wet slab')
BANDS = {'>TL': 'Above', 'TL': 'Near', '<TL': 'Below'}
TO_FEET = dict(ft=1, m=3.281, yd=3)


def length_ft(v, unit):
    try:
        return float(v) * TO_FEET.get(unit or 'ft', 1) if v else None
    except (TypeError, ValueError):
        return None


def describe(o):
    kind = KIND.get(o.get('type_code'))
    w = length_ft(o.get('width_average') or o.get('width_maximum'), o.get('width_units'))
    v = length_ft(o.get('vertical_average') or o.get('vertical_maximum'), o.get('vertical_units'))
    bits = [x for x in (w and f'{feet(w / 3.281)} ft wide', v and f'{feet(v / 3.281)} ft from top to bottom') if x]
    lead = (kind or 'slide').capitalize() + (', ' + ' and '.join(bits) if bits else '') + '.'
    return ('' if lead == 'Slide.' else lead), w and w / 3.281, v and v * 1.43 / 3.281


def place_name(ll, places, routes, area_name):
    # named places first, then any point along a mapped route
    places = list(places) + [[r['n'], *q] for r in routes for q in r['p'][::5]]

    def d(p):
        return math.hypot((p[1] - ll[0]) * 111000, (p[2] - ll[1]) * 111000 * math.cos(math.radians(ll[0])))
    near = min(places, key=d, default=None)
    return f'Near {near[0]}' if near and d(near) < 1500 else f'Around {area_name}'


# ── one area ─────────────────────────────────────────────────────────────
def update(area, folder):
    path = f'{DIRS[0]}/{folder}slides.json'
    data = json.load(open(path))
    seen_path = f'{DIRS[0]}/{folder}seen.json'
    seen = set(json.load(open(seen_path))) if os.path.exists(seen_path) else set()
    pending_path = f'{DIRS[0]}/{folder}pending.json'
    pending = json.load(open(pending_path)) if os.path.exists(pending_path) else []
    known = {i for s in data['slides'] for i in s['ids']} | seen
    (s, w), (n, e) = data['bounds']
    since = (datetime.now(timezone.utc) - timedelta(days=LOOKBACK_DAYS)).strftime('%Y-%m-%dT00:00:00Z')
    r = get(API, params={'per': 100, 'r[observed_at_gteq]': since, 'r[latitude_gteq]': s, 'r[latitude_lteq]': n, 'r[longitude_gteq]': w, 'r[longitude_lteq]': e})
    if not r:
        print(f'::warning::{area}: CAIC reports not reachable; avalanche history not updated')
        return 0
    z, added = Dem(area), 0
    for rep in r.json():
        if rep['id'] in known or not rep.get('avalanche_observations'):
            continue   # a report with no avalanche records yet may get them later, so it isn't marked seen
        seen.add(rep['id'])
        photos = []
        for a in rep.get('assets') or []:
            if a.get('type') == 'image_asset' and a.get('status') == 'published' and a.get('full_url') and len(photos) < 2:
                size = image_size(a['full_url'])
                if size:
                    photos.append(dict(u=a['full_url'], w=size[0], h=size[1], c='Photo from the report'))
        for o in rep['avalanche_observations']:
            la, lo = o.get('latitude') or rep.get('latitude'), o.get('longitude') or rep.get('longitude')
            day = (o.get('observed_at') or rep['observed_at'])[:10]
            if la is None or any(abs(la - a) < t and abs(lo - b) < t for a, b, t in DEFAULT_POINTS):
                pending.append(dict(id=rep['id'], d=day, where=rep.get('area') or '', note='No usable location'))
                continue
            if not (s <= la <= n and w <= lo <= e):
                continue
            ll = [round(la, 5), round(lo, 5)]
            # the same slide already mapped (another report of it): just add this report to it
            twin = next((x for x in data['slides'] if abs((datetime.fromisoformat(x['d']) - datetime.fromisoformat(day)).days) <= 1
                         and x['s'] == o.get('destructive_size') and math.hypot((x['ll'][0] - la) * 111000, (x['ll'][1] - lo) * 84500) < 150), None)
            if twin:
                twin['ids'].append(rep['id'])
                continue
            trig = o.get('primary_trigger') or ''
            t = 'Person' if trig.startswith('A') else 'Natural' if trig == 'N' else 'Unknown'
            el = BANDS.get((o.get('elevation') or '').replace('&#62;', '>').replace('&#60;', '<').replace('&gt;', '>').replace('&lt;', '<'))
            text, width_m, length_m = describe(o)
            count = o.get('number') or 1
            if count > 1:
                text = f'{count} slides. ' + text
            slide = dict(d=day, a='', w=place_name(ll, data.get('places', []), data.get('routes', []), data['name']), r=o.get('relative_size'), s=o.get('destructive_size'),
                         t=t, k={'Person': 'p', 'Natural': 'n', 'Unknown': 'u'}[t], asp=o.get('aspect') if o.get('aspect') in BEARING else None, el=el,
                         x=text or 'The report has few details.', n='Added automatically from a CAIC report. It hasn\'t been checked by hand yet.',
                         ll=ll, pin=1, ids=[rep['id']], f=forecast(day, ll))
            slide['g'] = shape(z, slide, width_m, length_m)
            if photos:
                slide['ph'] = photos
            data['slides'].append(slide)
            added += 1
    data['slides'].sort(key=lambda x: x['d'], reverse=True)
    J = lambda v: json.dumps(v, ensure_ascii=False, separators=(',', ':'))
    head = ''.join(f'"{k}":{J(v)},\n' for k, v in data.items() if k != 'slides')
    text = '{' + head + '"slides":[\n' + ',\n'.join(J(x) for x in data['slides']) + '\n]}\n'
    for d in DIRS:
        os.makedirs(f'{d}/{folder}', exist_ok=True)
        if added:
            open(f'{d}/{folder}slides.json', 'w').write(text)
        json.dump(sorted(seen), open(f'{d}/{folder}seen.json', 'w'), indent=0)
        json.dump(pending[-200:], open(f'{d}/{folder}pending.json', 'w'), indent=1)
    print(f'{area}: {added} new slides')
    return added


if __name__ == '__main__':
    for area, folder in AREAS.items():
        try:
            update(area, folder)
        except Exception as exc:   # one area failing shouldn't stop the others or the commit
            print(f'::warning::{area}: avalanche history not updated ({exc})')
