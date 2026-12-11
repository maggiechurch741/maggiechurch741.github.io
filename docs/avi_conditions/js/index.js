document.addEventListener('DOMContentLoaded', () => {

///////////////////////
// Location config

const LOCATIONS = {
  'cameron-pass': {
    label:         'Cameron Pass',
    coords:        '40.52°N 105.89°W · 10,276 ft',
    lat:           40.5208,
    lon:           -105.8925,
    snotelStation: '551:CO:SNTL',
    snotelName:    'Joe Wright Reservoir',
    snotelLatLon:  [40.53285, -105.88747],   // 10,140 ft
    // Elevation from NRCS; slope/aspect computed from USGS 3DEP (30 m window) — NRCS doesn't publish them
    snotelSite:    { elevFt: 10140, aspect: 'WNW', slope: 6 },
    webcams: [   // same CDOT camera, two directions; keep in sync with capture_webcam.py
      { id: 'west', label: 'Looking west', url: 'https://cocam.carsprogram.org/Cellular/001E00000CAM2POR-W.jpg' },
      { id: 'east', label: 'Looking east', url: 'https://cocam.carsprogram.org/Cellular/001E00000CAM2POR-E.jpg' },
    ],
    // COtrip road-condition segments (id from the cotrip.org/events/<id> URL)
    roadSegments:  ['COSEG-587999'],   // CO 14 over Cameron Pass
  },
  'hidden-valley': {
    label:         'Hidden Valley',
    coords:        '40.40°N 105.71°W · 9,840 ft',
    lat:           40.398,
    lon:           -105.706,
    snotelStation: '322:CO:SNTL',
    snotelName:    'Bear Lake',
    snotelLatLon:  [40.31176, -105.6467],   // 9,490 ft
    snotelSite:    { elevFt: 9490, aspect: 'ENE', slope: 9 },
    webcams:       [],
  },
  'allenspark': {
    label:         'Allenspark',
    coords:        '40.17°N 105.56°W · 10,540 ft',
    lat:           40.1654,
    lon:           -105.5574,
    snotelStation: '1251:CO:SNTL',
    snotelName:    'Sawtooth',
    snotelLatLon:  [40.13632, -105.58486],   // 9,640 ft
    snotelSite:    { elevFt: 9640, aspect: 'NNE', slope: 10 },
    webcams:       [],
  },
};

let webcamInterval = null;

///////////////////////
// Conditions-report survey → Google Form
//
// GitHub Pages can't store anything, so submissions go to a Google Form you own
// (responses land in its linked Google Sheet). Setup:
//  1. Make a Google Form with these questions, titled exactly as below:
//       Location (short answer) · Date observed (short answer) · Area / route (short answer)
//       Signs of instability (checkboxes: Recent avalanches, Shooting cracks,
//         Collapsing / whumpfing, None observed)
//       Snow surface (multiple choice: Powder, Wind-affected, Crust, Wet / corn, Mixed)
//       Notes (paragraph) · Name (short answer)
//     Option text must match the page's options exactly. Turn off "Collect email".
//  2. ⋮ → "Get pre-filled link", fill every field, copy the link: each
//     "entry.123456789" in it is a field id below; formId is the part after /d/e/.
//  3. Optional, to list recent reports on the page: in the response Sheet,
//     File → Share → Publish to web → the responses sheet as CSV; paste the URL.
//     Anything submitted then shows publicly, so check the Sheet now and then.
// Until formId is filled in, the form shows but is disabled.

const REPORT_FORM = {
  formId: '',
  fields: {
    location: 'entry.',
    date:     'entry.',
    area:     'entry.',
    signs:    'entry.',
    surface:  'entry.',
    notes:    'entry.',
    name:     'entry.',
  },
  sheetCsvUrl: '',
  recentCount: 5,
};

///////////////////////
// CAIC helpers

function pointInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInMultiPolygon(lat, lon, coordinates) {
  return coordinates.some(polygon => pointInRing(lat, lon, polygon[0]));
}

async function getCAICProduct(lat, lon, zonesFile, productsFile) {
  const [zonesRes, productsRes] = await Promise.all([
    fetch(zonesFile, { cache: 'no-cache' }), fetch(productsFile, { cache: 'no-cache' }),
  ]);
  if (!zonesRes.ok || !productsRes.ok) {
    throw new Error(`Data not found — run the GitHub Action first (zones ${zonesRes.status}, products ${productsRes.status})`);
  }
  const zonesData = await zonesRes.json();
  const products  = await productsRes.json();

  const matchingZone = zonesData.features.find(f =>
    pointInMultiPolygon(lat, lon, f.geometry.coordinates)
  );
  if (!matchingZone) return null;
  // includeExpired=true can return older issues too — take the newest
  return products
    .filter(p => p.areaId === matchingZone.id)
    .sort((x, y) => new Date(y.issueDateTime) - new Date(x.issueDateTime))[0] || null;
}

const getCAICForecast = (lat, lon) =>
  getCAICProduct(lat, lon, 'data/caic-zones.json', 'data/caic-products.json');
const getCAICDiscussion = (lat, lon) =>
  getCAICProduct(lat, lon, 'data/caic-discussion-zones.json', 'data/caic-discussion-products.json');

// Photo strip for a CAIC product's media.Images
function cloudinarySized(url, width) {
  return url.replace(/^http:/, 'https:').replace('/image/upload/', `/image/upload/w_${width},c_limit,f_auto/`);
}

// Forecast + discussion photos, deduped, newest first
function displayPhotos(products) {
  const el = document.getElementById('caic-photos');
  if (!el) return;
  const seen = new Set();
  const images = products
    .flatMap(p => p?.media?.Images || [])
    .filter(img => !img.isArchived && !seen.has(img.url) && seen.add(img.url))
    .sort((a, b) => new Date(b.dateTaken || 0) - new Date(a.dateTaken || 0));
  document.getElementById('caic-photos-container').style.display = images.length ? '' : 'none';
  el.innerHTML = photosHtml(images);
}

function photosHtml(images) {
  if (!images.length) return '';
  const esc = t => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const toText = html => { const d = document.createElement('div'); d.innerHTML = html || ''; return d.textContent.trim(); };
  const cards = images.map(img => {
    const caption = toText(img.caption);
    const meta = [
      img.dateTaken ? new Date(img.dateTaken).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '',
      img.credit ? `📷 ${img.credit}` : '',
    ].filter(Boolean).join(' · ');
    return `
      <figure class="caic-photo">
        <a href="${esc(cloudinarySized(img.url, 2000))}" target="_blank" rel="noopener">
          <img src="${esc(cloudinarySized(img.url, 600))}" alt="${esc(img.altText || caption)}" loading="lazy">
        </a>
        <figcaption>
          ${meta ? `<span class="caic-photo-meta">${esc(meta)}</span>` : ''}
          ${esc(caption)}
        </figcaption>
      </figure>`;
  }).join('');
  return `<div class="caic-photos">${cards}</div>`;
}

function displayDiscussion(discussion) {
  const el = document.getElementById('caic-discussion');
  if (!el) return;
  if (!discussion) { el.textContent = 'Discussion not available.'; return; }
  document.querySelector('#caic-discussion-container h2').textContent =
    discussion.publicTitle || 'CAIC Forecast Discussion';
  el.innerHTML = `
    <p class="caic-issued">Issued ${new Date(discussion.issueDateTime).toLocaleString()}</p>
    ${discussion.message || ''}
  `;
}

const DANGER_COLORS = {
  low:          '#78c83f',
  moderate:     '#f7b731',
  considerable: '#f4901d',
  high:         '#e63e1a',
  extreme:      '#000000',
};

// Small rose per avalanche problem — highlights specific aspect/elevation segments
function drawProblemRose(aspectElevations) {
  const cx = 70, cy = 70, size = 140;
  const rings   = { alp: [44, 60], tln: [28, 43], btl: [13, 27] };
  const aspects = ['n','ne','e','se','s','sw','w','nw'];

  function seg(r1, r2, i) {
    const toR = d => (d - 90) * Math.PI / 180;
    const start = i * 45 - 22.5 + 1.5, end = i * 45 + 22.5 - 1.5;
    const a1 = toR(start), a2 = toR(end);
    const x1 = cx + r1*Math.cos(a1), y1 = cy + r1*Math.sin(a1);
    const x2 = cx + r2*Math.cos(a1), y2 = cy + r2*Math.sin(a1);
    const x3 = cx + r2*Math.cos(a2), y3 = cy + r2*Math.sin(a2);
    const x4 = cx + r1*Math.cos(a2), y4 = cy + r1*Math.sin(a2);
    return `M${x1},${y1} L${x2},${y2} A${r2},${r2} 0 0,1 ${x3},${y3} L${x4},${y4} A${r1},${r1} 0 0,0 ${x1},${y1}Z`;
  }

  let paths = '';
  Object.entries(rings).forEach(([elev, [r1, r2]]) => {
    aspects.forEach((asp, i) => {
      const key = `${asp}_${elev}`;
      const active = aspectElevations.includes(key);
      paths += `<path d="${seg(r1, r2, i)}" fill="${active ? '#e07b39' : '#e8ecf0'}" stroke="white" stroke-width="0.5"/>`;
    });
  });

  let labels = '';
  ['N','NE','E','SE','S','SW','W','NW'].forEach((asp, i) => {
    const angle = (i * 45 - 90) * Math.PI / 180;
    const r = 68;
    labels += `<text x="${cx + r*Math.cos(angle)}" y="${cy + r*Math.sin(angle)}"
      text-anchor="middle" dominant-baseline="middle"
      font-size="7" font-family="system-ui" fill="#6b7a8d">${asp}</text>`;
  });

  return `<svg viewBox="0 0 ${size} ${size}" style="width:100%;max-width:${size}px">
    ${paths}${labels}
    <circle cx="${cx}" cy="${cy}" r="12" fill="white" stroke="#ddd" stroke-width="0.5"/>
  </svg>`;
}

function drawDangerRose(forecast) {
  const today = forecast.dangerRatings?.days[0];
  if (!today) return '';

  const cx = 120, cy = 120;
  const rings = [
    { key: 'btl', label: 'BTL', r1: 28, r2: 55 },
    { key: 'tln', label: 'TLN', r1: 57, r2: 84 },
    { key: 'alp', label: 'ALP', r1: 86, r2: 113 },
  ];
  const aspects = ['N','NE','E','SE','S','SW','W','NW'];

  function seg(cx, cy, r1, r2, startDeg, endDeg) {
    const toR = d => (d - 90) * Math.PI / 180;
    const a1 = toR(startDeg), a2 = toR(endDeg);
    const x1 = cx + r1*Math.cos(a1), y1 = cy + r1*Math.sin(a1);
    const x2 = cx + r2*Math.cos(a1), y2 = cy + r2*Math.sin(a1);
    const x3 = cx + r2*Math.cos(a2), y3 = cy + r2*Math.sin(a2);
    const x4 = cx + r1*Math.cos(a2), y4 = cy + r1*Math.sin(a2);
    return `M${x1},${y1} L${x2},${y2} A${r2},${r2} 0 0,1 ${x3},${y3} L${x4},${y4} A${r1},${r1} 0 0,0 ${x1},${y1}Z`;
  }

  let paths = '';
  rings.forEach(({ key, r1, r2 }) => {
    const color = DANGER_COLORS[today[key]] || '#ccc';
    aspects.forEach((_, i) => {
      const start = i * 45 - 22.5 + 1;
      const end   = i * 45 + 22.5 - 1;
      paths += `<path d="${seg(cx, cy, r1, r2, start, end)}" fill="${color}" stroke="white" stroke-width="1"/>`;
    });
  });

  let labels = '';
  aspects.forEach((asp, i) => {
    const angle = (i * 45 - 90) * Math.PI / 180;
    const r = 128;
    labels += `<text x="${cx + r*Math.cos(angle)}" y="${cy + r*Math.sin(angle)}"
      text-anchor="middle" dominant-baseline="middle"
      font-size="11" font-weight="${asp === 'N' ? 'bold' : 'normal'}"
      font-family="system-ui">${asp}</text>`;
  });

  let elevLabels = '';
  rings.forEach(({ key, label, r1, r2 }) => {
    const r = (r1 + r2) / 2;
    const textColor = (today[key] === 'high' || today[key] === 'extreme') ? '#fff' : '#000';
    elevLabels += `<text x="${cx}" y="${cy - r}"
      text-anchor="middle" dominant-baseline="middle"
      font-size="9" fill="${textColor}" font-family="system-ui">${label}</text>`;
  });

  return `<svg viewBox="0 0 240 240" style="width:100%;max-width:240px;display:block;margin:0 auto">
    ${paths}${labels}${elevLabels}
    <circle cx="${cx}" cy="${cy}" r="26" fill="white" stroke="#ddd" stroke-width="1"/>
  </svg>`;
}

function displayForecastInfo(forecast) {
  const container = document.getElementById('caic-forecast');
  if (!container) return;

  const today = forecast.dangerRatings?.days[0];
  const date  = today ? new Date(today.date).toLocaleDateString() : '';

  const problems = forecast.avalancheProblems?.days[0] || [];
  const problemsHtml = problems.length
    ? problems.map(p => `
        <div style="margin-bottom:0.75rem">
          <strong style="text-transform:capitalize">${p.type?.replace(/([A-Z])/g, ' $1').trim() || '—'}</strong>
          <span style="color:#9aa5b4; font-size:0.8rem; margin-left:0.5rem">
            ${p.likelihood || ''} · size ${p.expectedSize?.min}–${p.expectedSize?.max}
          </span>
          ${drawProblemRose(p.aspectElevations || [])}
        </div>`).join('')
    : '<p>No specific avalanche problems listed.</p>';

  const rawSummary = forecast.avalancheSummary?.days[0]?.content || '';
  const summaryEl = document.createElement('div');
  summaryEl.innerHTML = rawSummary;
  summaryEl.querySelectorAll('p').forEach(p => {
    if (p.textContent.includes('McCammon')) p.remove();
  });

  container.innerHTML = `
    <p style="font-size:0.82rem; color:#9aa5b4;">
      Issued ${new Date(forecast.issueDateTime).toLocaleString()} &mdash;
      expires ${new Date(forecast.expiryDateTime).toLocaleString()}
    </p>
    <h3>Danger for ${date}</h3>
    ${drawDangerRose(forecast)}
    <h3>Avalanche Problems</h3>
    ${problemsHtml}
    <h3>Summary</h3>
    ${summaryEl.innerHTML}
  `;
}

///////////////////////
// Weather forecast

async function get_weather_forcast(lat, lon) {
  const pointsRes  = await fetch(`https://api.weather.gov/points/${lat},${lon}`);
  const pointsData = await pointsRes.json();
  const forecastRes = await fetch(pointsData.properties.forecast);
  return await forecastRes.json();
}


///////////////////////
// Webcam

///////////////////////
// Road conditions — live from COtrip's public 511 API (CORS-open, no key)

let roadInterval = null;
const COTRIP_EVENT = id => `https://api-511x-co.carsprogram.org/events/events/${id}?eventClassifications=winterDriving`;

const ROAD_ICONS = {
  snow: '<path d="M12 2v20M3.3 7l17.4 10M20.7 7L3.3 17M9 4l3 2 3-2M9 20l3-2 3 2M4 10.5l1-3.5-3.5-1M20 13.5l-1 3.5 3.5 1M4 13.5l1 3.5-3.5 1M20 10.5l-1-3.5 3.5-1"/>',
  road: '<path d="M8 2L4 22M16 2l4 20M12 4v3M12 10.5v3M12 17v3"/>',
};

function timeAgo(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

async function setupRoadConditions(segments) {
  if (roadInterval) clearInterval(roadInterval);
  const el = document.getElementById('road-conditions');
  if (!el) return;
  if (!segments?.length) { el.innerHTML = ''; el.style.display = 'none'; return; }
  el.style.display = '';

  const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  async function refresh() {
    const rows = await Promise.all(segments.map(async id => {
      try {
        const res = await fetch(COTRIP_EVENT(id));
        if (!res.ok) throw new Error(res.status);
        const p = (await res.json()).properties;
        const r = p.eventReport || {};
        const desc = r.eventDescription || {};
        const agency = r.agencyAttribution || {};
        const isSnow = /snow|ice|icy/i.test(`${p.icon} ${desc.headlinePhrase}`);
        return `
          <div class="road-row">
            <svg class="road-icon" viewBox="0 0 24 24" style="color:${esc(p.iconColor || '#1c7ee2')}"
                 fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
              ${isSnow ? ROAD_ICONS.snow : ROAD_ICONS.road}
            </svg>
            <div>
              <a class="road-headline" href="https://www.cotrip.org/events/${esc(id)}" target="_blank" rel="noopener">
                ${esc(desc.headlinePhrase || p.title || 'Road report')}</a>
              <div class="road-meta">${esc(p.route || '')}${desc.descriptionBrief ? ` · ${esc(desc.descriptionBrief)}` : ''}</div>
              <div class="road-meta">Updated ${timeAgo(p.updated)} by
                <a href="${esc(agency.agencyURL || 'https://www.codot.gov/')}" target="_blank" rel="noopener">${esc(agency.agencyName || p.agency || 'CDOT')}</a></div>
            </div>
          </div>`;
      } catch {
        return `<div class="road-row road-meta">No current road report — <a href="https://www.cotrip.org/events/${esc(id)}" target="_blank" rel="noopener">check COtrip</a></div>`;
      }
    }));
    el.innerHTML = rows.join('');
  }
  await refresh();
  roadInterval = setInterval(refresh, 5 * 60_000);
}

// Live webcam by day; from ~30 min before sunset until sunrise show the latest
// frame saved by .github/scripts/capture_webcam.py (the live image is black).
// After sunset the live image is never shown, even if no frame was saved.
const DUSK_LEAD_MS = 30 * 60 * 1000;

function setupWebcam(key, lat, lon, webcams) {
  if (webcamInterval) clearInterval(webcamInterval);

  const strip      = document.getElementById("webcam-strip");
  const webcamTime = document.getElementById("webcam-time");
  const section    = document.getElementById('webcam');

  if (!webcams?.length) {
    section.style.display = 'none';
    return;
  }
  section.style.display = '';
  strip.innerHTML = webcams.map(cam => `
    <figure class="webcam-view">
      <img data-cam="${cam.id}" alt="Webcam ${cam.label.toLowerCase()}">
      <figcaption>${cam.label}</figcaption>
    </figure>`).join('');
  const imgFor = cam => strip.querySelector(`img[data-cam="${cam.id}"]`);

  const fmtTime = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  function showLive() {
    webcams.forEach(cam => {
      const img = imgFor(cam);
      img.style.display = '';
      img.src = `${cam.url}?t=${Date.now()}`;
    });
    webcamTime.textContent = `Live · fetched at ${fmtTime(new Date())}`;
  }

  async function loadFrame() {
    try {
      const res = await fetch(`data/webcam/${key}-dusk.json`, { cache: 'no-cache' });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  }

  function showFrame(meta, sunrise) {
    const until = `live again at sunrise, ${fmtTime(sunrise)}`;
    webcams.forEach(cam => {
      const img = imgFor(cam);
      const has = meta?.views?.includes(cam.id);
      img.style.display = has ? '' : 'none';
      const src = has && `data/webcam/${key}-${cam.id}-dusk.jpg?v=${encodeURIComponent(meta.captured)}`;
      if (!has) img.removeAttribute('src');
      else if (img.getAttribute('src') !== src) img.src = src;
    });
    if (!meta) {
      webcamTime.textContent = `No daylight snapshot available · ${until}`;
      return;
    }
    const captured = new Date(meta.captured);
    const date = captured.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    webcamTime.textContent = `Pinned: ${date} at ${fmtTime(captured)} · ${until}`;
  }

  // Re-checked every minute rather than on a long timer: long timers stall while
  // the computer sleeps, which would leave a tab on the live feed after dark.
  let tickId = 0;
  async function tick() {
    const id    = ++tickId;
    const now   = new Date();
    const today = SunCalc.getTimes(now, lat, lon);
    if (now >= today.sunrise && now < today.sunset - DUSK_LEAD_MS) return showLive();

    const meta = await loadFrame();
    // Superseded by a newer tick, or by a location switch
    if (id !== tickId || !strip.contains(firstImg)) return;
    const beforeSunset = now >= today.sunrise && now < today.sunset;
    const fresh = meta && new Date(meta.captured) >= today.sunset - DUSK_LEAD_MS;
    if (beforeSunset && !fresh) return showLive();   // still light; frame not in yet
    const sunrise = now < today.sunrise
      ? today.sunrise
      : SunCalc.getTimes(new Date(now.getTime() + 864e5), lat, lon).sunrise;
    showFrame(meta, sunrise);
  }
  const firstImg = imgFor(webcams[0]);
  tick();
  webcamInterval = setInterval(tick, 60_000);
}

///////////////////////
// SNOTEL

const AWDB = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data';

// Last ~3 days of hourly snow depth, live from NRCS AWDB (CORS-open, no key).
// Times are "YYYY-MM-DD HH:MM" in the station's data time zone, which for
// SNOTEL is UTC-8 year-round (dataTimeZone: -8 in the station metadata).
const SNOTEL_TZ = '-08:00';

async function getHourlyDepth(station) {
  const fmt = d => d.toISOString().slice(0, 10);
  const end = new Date(Date.now() + 864e5), begin = new Date(Date.now() - 3 * 864e5);
  const url = `${AWDB}?stationTriplets=${station}&elements=SNWD&duration=HOURLY` +
              `&beginDate=${fmt(begin)}%2000:00&endDate=${fmt(end)}%2000:00`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(res.status);
  return ((await res.json())[0]?.data?.[0]?.values || []).filter(v => v.value != null);
}

// Each tab switch bumps this; responses for an older tab are dropped, so a
// slow request can't overwrite the station you're looking at now.
let snotelRequest = 0;

async function loadSnotel(station) {
  const my = ++snotelRequest;
  const id = station.split(':')[0];
  const el = document.getElementById('snotel');
  el.innerHTML = '<p class="snotel-asof">Loading…</p>';

  // 1) daily file (fast, same origin): numbers + chart right away
  const daily = await fetch(`data/snotel-${id}.json`, { cache: 'no-cache' }).then(r => r.json());
  if (my !== snotelRequest) return;
  displaySnotel({ snowDepth: daily, hourly: null });

  // 2) live hourly reading (slower, NRCS): refine the numbers when it arrives
  const hourly = await getHourlyDepth(station).catch(() => null);
  if (my !== snotelRequest || !hourly?.length) return;
  displaySnotel({ snowDepth: daily, hourly }, { numbersOnly: true });
}

let snotelChart;

function displaySnotel(data, { numbersOnly = false } = {}) {
  const container = document.getElementById("snotel");
  if (!container) return;

  const depthValues = data.snowDepth[0].data[0].values;
  const vals = depthValues.map(v => v.value);

  let currentDepth = vals[vals.length - 1];
  let snow24 = Math.max(0, vals[vals.length - 1] - vals[vals.length - 2]);
  let snow48 = Math.max(0, vals[vals.length - 1] - vals[vals.length - 3]);
  let asOf = `${new Date(depthValues[depthValues.length - 1].date + 'T12:00')
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} (daily)`;

  // Prefer the live hourly reading; 24h/48h compare against the same hour earlier
  const hourly = data.hourly;
  if (hourly?.length) {
    const t = v => new Date(v.date.replace(' ', 'T') + SNOTEL_TZ).getTime();
    const last = hourly[hourly.length - 1];
    const back = hrs => hourly.find(v => t(v) === t(last) - hrs * 3600e3);
    currentDepth = last.value;
    const d24 = back(24), d48 = back(48);
    if (d24) snow24 = Math.max(0, last.value - d24.value);
    if (d48) snow48 = Math.max(0, last.value - d48.value);
    // Show the reading time in the viewer's clock (UTC-8 station time → e.g. MST)
    const when = new Date(t(last));
    const hh = when.getHours(), mm = when.getMinutes();
    const clock = `${(hh % 12) || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''}${hh < 12 ? 'am' : 'pm'}`;
    const isToday = when.toDateString() === new Date().toDateString();
    asOf = isToday ? `today ${clock}` :
      `${when.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${clock}`;
  }

  container.innerHTML = `
    <p><strong>Current Snow Depth:</strong> ${currentDepth} in</p>
    <p><strong>New Snow (24h):</strong> ${snow24} in</p>
    <p><strong>New Snow (48h):</strong> ${snow48} in</p>
    <div class="snotel-asof">${asOf}</div>
  `;

  if (numbersOnly) return;

  // Chart the current snow season from Oct 1
  const now = new Date();
  const seasonStart = `${now.getMonth() >= 9 ? now.getFullYear() : now.getFullYear() - 1}-10-01`;
  const season = depthValues.filter(v => v.date.slice(0, 10) >= seasonStart);
  const dates = season.map(v =>
    new Date(v.date + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  );

  // A flat line at 0 looks like a broken chart — say so explicitly
  const note = document.getElementById('snotel-note');
  if (note) note.textContent = season.length && Math.max(...season.map(v => v.value ?? 0)) === 0
    ? `No lasting snow on the ground at this station since ${new Date(seasonStart + 'T12:00')
        .toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`
    : '';

  if (snotelChart) snotelChart.destroy();
  snotelChart = new Chart(document.getElementById("snotel-chart"), {
    type: "line",
    data: {
      labels: dates,
      datasets: [{
        label: "Snow Depth (in)",
        data: season.map(v => v.value),
        borderColor: "steelblue",
        backgroundColor: "rgba(70,130,180,0.15)",
        fill: true,
        pointRadius: 0,
        tension: 0.3
      }]
    },
    options: {
      scales: {
        x: { ticks: { maxTicksLimit: 8 } },
        y: { min: 0, title: { display: true, text: "inches" } }
      },
      plugins: { legend: { display: false } }
    }
  });
}

///////////////////////
// Sentinel-2 map — imagery is pre-clipped by .github/scripts/fetch_sentinel.py
// (data/sentinel/manifest.json); routes come from data/routes/<location>.geojson
// if present, plus any GPX/GeoJSON the viewer drops on the map.

let s2Map = null;
let s2Image = null;
let s2Routes = null;
let s2Snotel = null;
let s2Manifest = null;

const ROUTE_STYLE = { color: '#ff3b30', weight: 3, opacity: 0.9 };

function copernicusUrl(lat, lon) {
  const now  = new Date();
  const from = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  return `https://browser.dataspace.copernicus.eu/?zoom=13&lat=${lat}&lng=${lon}&themeId=DEFAULT-THEME&datasetId=S2_L2A_CDAS&fromTime=${from.toISOString()}&toTime=${now.toISOString()}`;
}

function gpxToGeoJSON(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const toCoords = pts => [...pts].map(p => [+p.getAttribute('lon'), +p.getAttribute('lat')]);
  const features = [];
  doc.querySelectorAll('trkseg').forEach(seg => features.push(toCoords(seg.querySelectorAll('trkpt'))));
  doc.querySelectorAll('rte').forEach(rte => features.push(toCoords(rte.querySelectorAll('rtept'))));
  return {
    type: 'FeatureCollection',
    features: features.filter(c => c.length > 1).map(c => ({
      type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c },
    })),
  };
}

function addRoutes(geojson) {
  const layer = L.geoJSON(geojson, {
    style: ROUTE_STYLE,
    onEachFeature: (f, l) => f.properties?.name && l.bindTooltip(f.properties.name),
  });
  layer.addTo(s2Routes);
  return layer;
}

function initSentinelMap() {
  s2Map = L.map('sentinel-map', { zoomSnap: 0.25 });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17, attribution: 'Map © OpenTopoMap (CC-BY-SA), © OpenStreetMap contributors',
  }).addTo(s2Map);
  // Imagery gets its own pane under overlayPane so routes/markers always draw on top
  s2Map.createPane('s2image').style.zIndex = 350;
  s2Routes = L.featureGroup().addTo(s2Map);
  s2Snotel = L.featureGroup().addTo(s2Map);
  L.control.layers({ 'Topo': topo }, { 'Routes': s2Routes, 'SNOTEL': s2Snotel }, { collapsed: true }).addTo(s2Map);

  document.getElementById('sentinel-opacity').addEventListener('input', e => {
    if (s2Image) s2Image.setOpacity(+e.target.value);
  });

  // Drag-and-drop GPX / GeoJSON
  const el = document.getElementById('sentinel-map');
  el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('dragging'); });
  el.addEventListener('dragleave', () => el.classList.remove('dragging'));
  el.addEventListener('drop', async e => {
    e.preventDefault();
    el.classList.remove('dragging');
    for (const file of e.dataTransfer.files) {
      const text = await file.text();
      try {
        const gj = /\.gpx$/i.test(file.name) ? gpxToGeoJSON(text) : JSON.parse(text);
        const layer = addRoutes(gj);
        if (layer.getLayers().length) s2Map.fitBounds(layer.getBounds(), { padding: [20, 20] });
      } catch (err) {
        alert(`Couldn't read ${file.name}: ${err.message}`);
      }
    }
  });
}

function showScene(locKey, scene) {
  const loc = s2Manifest.locations[locKey];
  if (s2Image) s2Map.removeLayer(s2Image);
  s2Image = L.imageOverlay(`data/sentinel/${scene.file}`, loc.bounds, {
    opacity: +document.getElementById('sentinel-opacity').value,
    attribution: 'Contains modified Copernicus Sentinel data',
    pane: 's2image',
  }).addTo(s2Map);
  s2Routes.bringToFront();
  document.querySelectorAll('#sentinel-dates button').forEach(b =>
    b.classList.toggle('active', b.dataset.file === scene.file));
  const daysAgo = Math.round((Date.now() - new Date(scene.date + 'T18:00:00Z')) / 864e5);
  document.getElementById('sentinel-meta').textContent =
    `${scene.date} (${daysAgo} day${daysAgo === 1 ? '' : 's'} ago) · ${scene.platform || 'Sentinel-2'} · ` +
    `${Math.round(scene.local_cloud * 100)}% cloud in view` +
    (scene.local_cloud > 0.25 ? ' — no clearer recent pass' : '');
}

async function loadSentinel(locKey, loc) {
  if (!s2Map) initSentinelMap();
  document.getElementById('sentinel-copernicus').href = copernicusUrl(loc.lat, loc.lon);
  s2Routes.clearLayers();
  s2Snotel.clearLayers();
  if (loc.snotelLatLon) {
    L.circleMarker(loc.snotelLatLon, {
      radius: 8, color: '#5c4400', weight: 2, fillColor: '#ffd60a', fillOpacity: 1,
    }).bindTooltip(`SNOTEL — ${loc.snotelName}`, { direction: 'top', offset: [0, -8] })
      .addTo(s2Snotel);
  }
  const datesEl = document.getElementById('sentinel-dates');
  datesEl.innerHTML = '';

  if (!s2Manifest) {
    try {
      const r = await fetch('data/sentinel/manifest.json', { cache: 'no-cache' });
      s2Manifest = r.ok ? await r.json() : null;
    } catch { s2Manifest = null; }
  }
  const entry = s2Manifest?.locations?.[locKey];
  if (entry) {
    // Zoom out to include the SNOTEL station if it sits outside the imagery
    const view = L.latLngBounds(entry.bounds);
    if (loc.snotelLatLon) view.extend(loc.snotelLatLon);
    s2Map.fitBounds(view, { paddingTopLeft: [20, 20], paddingBottomRight: [20, 50] });
  } else {
    s2Map.setView([loc.lat, loc.lon], 13);
  }
  if (!entry || !entry.scenes.length) {
    if (s2Image) { s2Map.removeLayer(s2Image); s2Image = null; }
    document.getElementById('sentinel-meta').textContent = s2Manifest
      ? 'No Sentinel-2 imagery found for this location in the last 45 days.'
      : 'Imagery not fetched yet — run the "Fetch Sentinel-2 imagery" GitHub Action.';
  } else {
    entry.scenes.forEach(scene => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'date-button';
      b.dataset.file = scene.file;
      b.textContent = scene.date.slice(5);
      b.title = scene.platform || 'Sentinel-2';
      b.onclick = () => showScene(locKey, scene);
      datesEl.appendChild(b);
    });
    showScene(locKey, entry.scenes[0]);
  }

  // Saved routes for this location (optional file)
  fetch(`data/routes/${locKey}.geojson`)
    .then(r => (r.ok ? r.json() : null))
    .then(gj => gj && addRoutes(gj))
    .catch(() => {});
}

///////////////////////
// Snow-depth estimate — grids are made by .github/scripts/estimate_snow_depth.py
// (data/snowdepth/manifest.json + <location>.png colour overlay and
// <location>_values.png, whose grey level is the depth in whole inches).

let sdMap = null, sdOverlay = null, sdRoutes = null, sdStations = null;
let sdManifest = null, sdValues = null, sdTip = null;

function sdInitMap() {
  sdMap = L.map('snowdepth-map', { zoomSnap: 0.25 });
  L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17, attribution: 'Map © OpenTopoMap (CC-BY-SA), © OpenStreetMap contributors',
  }).addTo(sdMap);
  sdMap.createPane('snowdepth').style.zIndex = 350;
  sdRoutes = L.featureGroup().addTo(sdMap);
  sdStations = L.featureGroup().addTo(sdMap);
  sdTip = L.tooltip({ direction: 'top', offset: [0, -6], className: 'sd-tip' });
  sdMap.on('mousemove', e => {
    const v = sdValueAt(e.latlng);
    if (v == null) { sdMap.closeTooltip(sdTip); return; }
    sdTip.setLatLng(e.latlng).setContent(v === 0 ? 'little or none' : `~${v} in`);
    if (!sdMap.hasLayer(sdTip)) sdTip.addTo(sdMap);
  });
  sdMap.on('mouseout', () => sdMap.closeTooltip(sdTip));
}

// Depth under a map position, read from the values PNG (null = outside the grid)
function sdValueAt(latlng) {
  if (!sdValues) return null;
  const { ctx, w, h, nw, se } = sdValues;
  const p = L.CRS.EPSG3857.project(latlng);
  const col = Math.floor((p.x - nw.x) / (se.x - nw.x) * w);
  const row = Math.floor((p.y - nw.y) / (se.y - nw.y) * h);
  if (col < 0 || row < 0 || col >= w || row >= h) return null;
  const v = ctx.getImageData(col, row, 1, 1).data[0];
  return v === 255 ? null : v;
}

function sdLoadValues(locKey, bounds) {
  sdValues = null;
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    sdValues = {
      ctx, w: img.width, h: img.height,
      nw: L.CRS.EPSG3857.project(L.latLng(bounds[1][0], bounds[0][1])),
      se: L.CRS.EPSG3857.project(L.latLng(bounds[0][0], bounds[1][1])),
    };
  };
  img.src = `data/snowdepth/${locKey}_values.png?v=${encodeURIComponent(sdManifest.generated)}`;
}

function sdLegend(legend) {
  const { breaks_in: b, colors } = legend;
  const label = i => (i === b.length - 1 ? `${b[i]}+` : `${i === 0 ? '<' + b[1] : b[i] + '–' + b[i + 1]}`);
  document.getElementById('snowdepth-legend').innerHTML =
    '<span class="sd-legend-title">inches</span>' +
    colors.map((c, i) => `<span class="sd-key"><i style="background:${c}"></i>${label(i)}</span>`).join('');
}

function sdMethod(entry) {
  const st = entry.stations;
  const loo = entry.loo || {};
  const fmt = k => loo[k] ? `±${loo[k].rmse_in} in` : '—';
  const rose = Object.entries(entry.wind.rose).sort((a, b) => b[1] - a[1]);
  const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(+d / 45) % 8];
  const topWinds = rose.filter(([, p]) => p >= 0.15).map(([d, p]) => `${compass(d)} ${Math.round(p * 100)}%`).join(', ');
  const s2 = entry.sentinel2 || {};
  const s2Text = !s2.date ? 'No clear Sentinel-2 pass in the last 20 days, so no satellite check was applied.'
    : s2.used ? `Open ground that the ${s2.date} Sentinel-2 pass saw as bare is set to zero (SNOTEL shows ${s2.network_change_since_in} in change since then).`
    : `The ${s2.date} Sentinel-2 pass was not applied: SNOTEL shows ${s2.network_change_since_in ?? '?'} in of change since, so it is out of date.`;
  document.getElementById('snowdepth-method-body').innerHTML = `
    <p><b>1. Elevation.</b> Depth at the ${st.length} SNOTEL sites within ${entry.radius_km} km is
      fitted against elevation (${entry.trend.in_per_1000ft} in more per 1,000 ft today, weighted toward nearer
      sites). That gives the depth a flat, sheltered clearing would hold at each spot's elevation; above
      ${entry.trend.capped_above_ft.toLocaleString()} ft it is held flat rather than extrapolated.</p>
    <p><b>2. Local differences.</b> What the trend misses at each site is spread out by distance, fading
      to nothing ~15 km from any site.</p>
    <p><b>3. Wind and terrain.</b> In open terrain, lee slopes and gullies gain snow and ridges and windward
      slopes lose it, using a shelter index (Winstral's Sx) and this season's snow-moving winds
      (${topWinds || 'mostly westerly'}). Forest gets a small interception loss instead, and slopes steeper
      than ~30° shed snow. These adjustments are educated guesses, not calibrated.</p>
    <p><b>4. Satellite check.</b> ${s2Text}</p>
    <p><b>Check.</b> Predicting each SNOTEL from the others: this model ${fmt('model')}, the nearest
      site ${fmt('nearest')}, a plain distance average ${fmt('idw')} (typical error, inches). That tests steps
      1–2 only; nothing measures the wind adjustment.</p>
    <p class="sd-warn">A rough guide to where the snow is, not a measurement. It can't see
      a wind slab or a weak layer: read the CAIC forecast.</p>`;
}

async function loadSnowDepth(locKey, loc) {
  if (!sdMap) sdInitMap();
  sdRoutes.clearLayers();
  sdStations.clearLayers();
  if (sdOverlay) { sdMap.removeLayer(sdOverlay); sdOverlay = null; }
  sdValues = null;
  const meta = document.getElementById('snowdepth-meta');
  const tbody = document.querySelector('#snowdepth-routes tbody');
  tbody.innerHTML = '';

  if (!sdManifest) {
    try {
      const r = await fetch('data/snowdepth/manifest.json', { cache: 'no-cache' });
      sdManifest = r.ok ? await r.json() : null;
    } catch { sdManifest = null; }
  }
  const entry = sdManifest?.locations?.[locKey];
  if (!entry) {
    sdMap.setView([loc.lat, loc.lon], 12);
    meta.textContent = sdManifest
      ? 'No estimate for this location yet.'
      : 'Not computed yet — run the "Estimate snow depth" GitHub Action.';
    return;
  }

  const v = encodeURIComponent(sdManifest.generated);
  sdOverlay = L.imageOverlay(`data/snowdepth/${locKey}.png?v=${v}`, entry.bounds, {
    pane: 'snowdepth', opacity: 0.85,
    attribution: 'Depth from NRCS SNOTEL; terrain Copernicus DEM; ESA WorldCover; wind Open-Meteo',
  }).addTo(sdMap);
  sdLoadValues(locKey, entry.bounds);
  sdMap.fitBounds(entry.bounds);
  sdLegend(sdManifest.legend);

  entry.stations.forEach(s => {
    if (!L.latLngBounds(entry.bounds).pad(0.15).contains([s.lat, s.lon])) return;
    L.circleMarker([s.lat, s.lon], {
      radius: 6, color: '#5c4400', weight: 2, fillColor: '#ffd60a', fillOpacity: 1,
    }).bindTooltip(`SNOTEL ${s.name} · ${Math.round(s.elev_ft).toLocaleString()} ft · ${Math.round(s.depth_in)} in`,
      { direction: 'top', offset: [0, -6] }).addTo(sdStations);
  });

  fetch(`data/routes/${locKey}.geojson`)
    .then(r => (r.ok ? r.json() : null))
    .then(gj => gj && L.geoJSON(gj, {
      style: { color: '#ff3b30', weight: 3, opacity: 0.9 },
      onEachFeature: (f, l) => f.properties?.name && l.bindTooltip(f.properties.name, { sticky: true }),
    }).addTo(sdRoutes))
    .catch(() => {});

  entry.routes.forEach(r => {
    const row = document.createElement('tr');
    row.innerHTML = `<td>${escHtml(r.name)}<br><span class="sd-sub">${r.elev_ft[0].toLocaleString()}–${r.elev_ft[1].toLocaleString()} ft</span></td>
      <td>${r.median_in} in</td><td>${r.p10_in}–${r.p90_in} in</td><td>${r.max_in} in</td>
      <td class="sd-sub">${r.flat_median_in} in</td>`;
    tbody.appendChild(row);
  });

  const asOf = entry.stations.map(s => s.as_of).filter(Boolean).sort().pop() || '';
  const hoursAgo = Math.round((Date.now() - new Date(sdManifest.generated)) / 36e5);
  meta.textContent = `From ${entry.stations.length} SNOTEL sites (latest reading ${asOf.slice(5, 16)}) · ` +
    `updated ${hoursAgo < 1 ? 'within the hour' : hoursAgo + ' h ago'} · hover the map for a value. ` +
    '"Flat clearing" is the same spot before the wind and terrain adjustment.';
  sdMethod(entry);
}

///////////////////////
// Conditions reports

let reportLocation = null;
let reportRowsP = null;   // published sheet, fetched once per page view

const escHtml = t => String(t ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Minimal CSV parser (quoted fields may hold commas, quotes and newlines)
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map(r => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
}

async function showRecentReports(loc) {
  const el = document.getElementById('recent-reports');
  if (!REPORT_FORM.sheetCsvUrl) { el.innerHTML = ''; return; }
  el.innerHTML = '<p class="reports-empty">Loading reports…</p>';
  reportRowsP ??= fetch(REPORT_FORM.sheetCsvUrl)
    .then(r => { if (!r.ok) throw new Error(r.status); return r.text(); })
    .then(parseCsv);
  try {
    const rows = await reportRowsP;
    if (reportLocation !== loc) return;   // tab changed while loading
    const mine = rows.filter(r => r['Location'] === loc.label).reverse().slice(0, REPORT_FORM.recentCount);
    el.innerHTML = mine.length
      ? mine.map(r => `
          <div class="report-card">
            <div class="report-meta">${escHtml(r['Date observed'])}${r['Area / route'] ? ` · ${escHtml(r['Area / route'])}` : ''}${r['Name'] ? ` · ${escHtml(r['Name'])}` : ''}</div>
            ${r['Signs of instability'] ? `<div class="report-signs${r['Signs of instability'] === 'None observed' ? ' none' : ''}">${escHtml(r['Signs of instability'])}</div>` : ''}
            ${r['Snow surface'] ? `<div class="report-meta">Surface: ${escHtml(r['Snow surface'])}</div>` : ''}
            ${r['Notes'] ? `<p>${escHtml(r['Notes'])}</p>` : ''}
          </div>`).join('')
      : `<p class="reports-empty">No reports yet for ${escHtml(loc.label)}.</p>`;
  } catch {
    if (reportLocation === loc) el.innerHTML = '<p class="reports-empty">Couldn\'t load recent reports.</p>';
  }
}

function setupReports(loc) {
  reportLocation = loc;
  document.getElementById('reports-location').textContent = loc.label;
  const form = document.getElementById('report-form');
  if (!form.date.value) form.date.value = new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD
  if (REPORT_FORM.formId) document.getElementById('report-status').textContent = '';
  showRecentReports(loc);
}

(function initReportForm() {
  const form = document.getElementById('report-form');
  const status = document.getElementById('report-status');
  if (!form) return;
  if (!REPORT_FORM.formId) {
    form.querySelectorAll('input, select, textarea, button').forEach(x => x.disabled = true);
    status.textContent = 'Reports aren\'t open yet.';
    return;
  }
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (form.website.value) return;   // honeypot tripped
    const f = REPORT_FORM.fields;
    const body = new URLSearchParams();
    body.append(f.location, reportLocation.label);
    body.append(f.date, form.date.value);
    body.append(f.area, form.area.value.trim());
    form.querySelectorAll('input[name="signs"]:checked').forEach(cb => body.append(f.signs, cb.value));
    if (form.surface.value) body.append(f.surface, form.surface.value);
    body.append(f.notes, form.notes.value.trim());
    body.append(f.name, form.reporter.value.trim());

    const button = form.querySelector('button');
    button.disabled = true;
    status.textContent = 'Sending…';
    try {
      // Google Forms sends no CORS headers, so the reply can't be read;
      // a network error is the only failure we can detect.
      await fetch(`https://docs.google.com/forms/d/e/${REPORT_FORM.formId}/formResponse`,
                  { method: 'POST', mode: 'no-cors', body });
      form.reset();
      form.date.value = new Date().toLocaleDateString('en-CA');
      status.textContent = 'Thanks! Your report should appear here within a few minutes.';
    } catch {
      status.textContent = 'Couldn\'t send — check your connection and try again.';
    } finally {
      button.disabled = false;
    }
  });
})();

///////////////////////
// Load a location

function loadLocation(loc) {
  const { lat, lon, snotelStation, snotelName, webcams } = loc;

  // Update SNOTEL heading
  document.querySelector('#snotel-container h2').textContent = `SNOTEL — ${snotelName}`;
  const site = loc.snotelSite;
  document.getElementById('snotel-site').textContent = site
    ? `${site.elevFt.toLocaleString()} ft · ${site.aspect}-facing`
    : '';
  document.getElementById('location-info').textContent = `${loc.label} · ${loc.coords}`;

  // CAIC
  const forecastP = getCAICForecast(lat, lon);
  const discussionP = getCAICDiscussion(lat, lon);
  forecastP
    .then(f => f ? displayForecastInfo(f) : (document.getElementById('caic-forecast').textContent = 'Forecast not available.'))
    .catch(err => { document.getElementById('caic-forecast').textContent = `Error: ${err.message}`; });
  discussionP
    .then(displayDiscussion)
    .catch(err => { document.getElementById('caic-discussion').textContent = `Error: ${err.message}`; });
  Promise.allSettled([forecastP, discussionP])
    .then(results => displayPhotos(results.map(r => r.value)));

  // Weather iframe + table + chart
  document.getElementById("forecast-caption").textContent = `7-Day Weather Forecast — ${loc.label}`;

  const iframe = document.getElementById("forecast-frame");
  if (iframe) {
    // Cross-origin iframe can't be scrolled directly, so it renders at full
    // height inside a scroll box; start the box at the graph (~570px down).
    const box = document.getElementById("forecast-scroll");
    iframe.onload = () => { if (box) box.scrollTop = 570; };
    iframe.src = `https://forecast.weather.gov/MapClick.php?lat=${lat}&lon=${lon}&unit=0&lg=english&FcstType=graphical`;
  }

  get_weather_forcast(lat, lon).then(data => {
    const tbody = document.querySelector('#forecast tbody');
    if (tbody) {
      tbody.innerHTML = "";
      data.properties.periods.forEach(period => {
        const row = document.createElement('tr');
        row.innerHTML = `
          <td>${period.name}</td>
          <td>${period.temperature}°F</td>
          <td>${period.shortForecast}</td>
          <td><img src="${period.icon}" alt="${period.shortForecast}"></td>
        `;
        tbody.appendChild(row);
      });
    }
  });

  // Sentinel-2 map
  const locKey = Object.keys(LOCATIONS).find(k => LOCATIONS[k] === loc);
  loadSentinel(locKey, loc);
  loadSnowDepth(locKey, loc);

  // Webcam
  setupWebcam(locKey, lat, lon, webcams);
  setupRoadConditions(loc.roadSegments);

  // Viewer conditions reports
  setupReports(loc);

  // SNOTEL
  loadSnotel(snotelStation)
    .catch(err => { document.getElementById('snotel').textContent = `Error: ${err.message}`; });
}

///////////////////////
// Page title

document.querySelector("h1").textContent = "Avalanche Conditions";

///////////////////////
// Weather tab switching (Chart / Table)

document.querySelectorAll('.tabs .tab-button').forEach(button => {
  button.addEventListener('click', () => {
    const target = button.dataset.tab;
    document.querySelectorAll('.tabs .tab-button').forEach(b => b.classList.remove('active'));
    button.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach(panel => {
      panel.classList.toggle('active', panel.id === target);
    });
  });
});

///////////////////////
// Location tab switching — build tabs from LOCATIONS config

const tabNav = document.getElementById('location-tabs');
Object.entries(LOCATIONS).forEach(([key, loc], i) => {
  const btn = document.createElement('button');
  btn.className = 'location-tab' + (i === 0 ? ' active' : '');
  btn.dataset.location = key;
  btn.textContent = loc.label;
  btn.addEventListener('click', () => {
    document.querySelectorAll('.location-tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
    loadLocation(loc);
  });
  tabNav.appendChild(btn);
});

///////////////////////
// Initial load

loadLocation(LOCATIONS['cameron-pass']);

});
