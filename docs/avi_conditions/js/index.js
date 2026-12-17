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
//       Date observed (date) · Area / route (short answer)
//       Signs of instability (checkboxes: Recent avalanches, Shooting cracks,
//         Collapsing / whumpfing, None observed)
//       Snow surface (multiple choice: Powder, Wind-scoured, Crust, Wet / corn, Mixed)
//       Sharks? (multiple choice: Yes, No) · Probe Depth (short answer)
//     Location is optional: without it, the page puts the location in front of Area / route.
//       Notes (paragraph) · Name (short answer)
//     Option text must match the page's options exactly. Turn off "Collect email".
//  2. ⋮ → "Get pre-filled link", fill every field, copy the link: each
//     "entry.123456789" in it is a field id below; formId is the part after /d/e/.
//  3. Optional, to list recent reports on the page: in the response Sheet,
//     File → Share → Publish to web → the responses sheet as CSV; paste the URL.
//     Anything submitted then shows publicly, so check the Sheet now and then.
// Until formId is filled in, the form shows but is disabled.

const REPORT_FORM = {
  formId: '1FAIpQLSf8oAfo_Q2kD_4p-SpJRxNKrtv9skSZ_fduBT2ibgbeHr8U_w',
  fields: {
    location: '',                  // no Location question: it goes in front of Area / route instead
    date:     'entry.1544336853',  // a Date question: sent as _year/_month/_day
    area:     'entry.1245823483',
    signs:    'entry.791880231',
    surface:  'entry.1984154923',
    sharks:   'entry.426362460',
    probe:    'entry.1438704155',
    notes:    'entry.196207185',
    name:     'entry.697582357',
  },
  // Response sheet shared as "anyone with the link can view"; this export URL allows cross-site reads
  sheetCsvUrl: 'https://docs.google.com/spreadsheets/d/1f0WollMyi1je1NPzdtHaGu-wfjJK9_2zsxeW4L0IttA/export?format=csv',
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
  // Same ring order as CAIC's rose: above treeline in the center, below treeline outside
  const rings   = { alp: [13, 27], tln: [28, 43], btl: [44, 60] };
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

  return `<svg viewBox="-6 -6 ${size + 12} ${size + 12}" style="width:100%;max-width:${size}px">
    ${paths}${labels}
    <circle cx="${cx}" cy="${cy}" r="12" fill="white" stroke="#ddd" stroke-width="0.5"/>
  </svg>`;
}

function drawDangerRose(forecast) {
  const today = forecast.dangerRatings?.days[0];
  if (!today) return '';

  const cx = 120, cy = 120;
  const rings = [
    { key: 'alp', label: 'ALP', r1: 28, r2: 55 },
    { key: 'tln', label: 'TLN', r1: 57, r2: 84 },
    { key: 'btl', label: 'BTL', r1: 86, r2: 113 },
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

  return `<svg viewBox="-18 -18 276 276" style="width:100%;max-width:240px;display:block;margin:0 auto">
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

// Daily (season) and hourly (last 3 days) snow depth, cached from NRCS AWDB by
// the "Fetch avalanche data" GitHub Action (.github/scripts/fetch_avi_data.py).
// The cached numbers show right away; the latest hourly readings then come live
// from NRCS (CORS-open, no key), since GitHub often runs the Action late.
// Hourly times are "YYYY-MM-DD HH:MM" in station time, UTC-8 year-round.
const SNOTEL_TZ = '-08:00';
const AWDB = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data';

const hourlyValues = raw => (raw?.[0]?.data?.[0]?.values || []).filter(v => v.value != null);

async function getLiveHourly(station) {
  const day = ms => new Date(Date.now() + ms).toISOString().slice(0, 10);
  const r = await fetch(`${AWDB}?stationTriplets=${station}&elements=SNWD&duration=HOURLY` +
                        `&beginDate=${day(-3 * 864e5)}&endDate=${day(864e5)}`,
                        { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(r.status);
  return hourlyValues(await r.json());
}

const getJson = url => fetch(url, { cache: 'no-cache' }).then(r => {
  if (!r.ok) throw new Error(r.status);
  return r.json();
});

// Each tab switch bumps this; responses for an older tab are dropped, so a
// slow request can't overwrite the station you're looking at now.
let snotelRequest = 0;

async function loadSnotel(station) {
  const my = ++snotelRequest;
  const id = station.split(':')[0];
  const el = document.getElementById('snotel');
  el.innerHTML = '<p class="snotel-asof">Loading…</p>';

  const [daily, hourlyRaw] = await Promise.all([
    getJson(`data/snotel-${id}.json`),
    getJson(`data/snotel-${id}-hourly.json`).catch(() => null),
  ]);
  if (my !== snotelRequest) return;
  const hourly = hourlyValues(hourlyRaw);
  displaySnotel({ snowDepth: daily, hourly });

  // NRCS can be slow or down; if so, the cached numbers stay
  const live = await getLiveHourly(station).catch(() => null);
  if (my !== snotelRequest || !live?.length) return;
  if (hourly.length && live.at(-1).date < hourly.at(-1).date) return;
  displaySnotel({ snowDepth: daily, hourly: live }, { live: true });
}

let snotelChart;

function displaySnotel(data, { live = false } = {}) {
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
    // Live and still hours old: the station itself has gone quiet
    if (live && Date.now() - when > 4 * 3600e3) asOf += ' · station hasn’t reported since';
  }

  container.innerHTML = `
    <p><strong>Current Snow Depth:</strong> ${currentDepth} in</p>
    <p><strong>New Snow (24h):</strong> ${snow24} in</p>
    <p><strong>New Snow (48h):</strong> ${snow48} in</p>
    <div class="snotel-asof">${asOf}</div>
  `;
  if (live) return;   // the season chart uses the daily file, already drawn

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
let sdHoverRoute = null;   // name of the route under the pointer, if any
let sdRequest = 0;         // bumped per tab switch; stale responses are dropped
let sdLayer = 'depth';     // which map layer is showing: depth, surface or sharks
let sdClasses = null;      // surface and shark class per cell, for the hover text
let sdDepthRange = null;   // [shallowest, deepest] on this map, for the depth legend
let sdLocKey = null;

function sdInitMap() {
  sdMap = L.map('snowdepth-map', { zoomSnap: 0.25 });
  L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17, attribution: 'Map © OpenTopoMap (CC-BY-SA), © OpenStreetMap contributors',
  }).addTo(sdMap);
  sdMap.createPane('snowdepth').style.zIndex = 350;
  sdRoutes = L.featureGroup().addTo(sdMap);
  sdStations = L.featureGroup().addTo(sdMap);
  sdTip = L.tooltip({ direction: 'top', offset: [0, -6], className: 'sd-tip' });
  // One tooltip for both: the route name (as on the Sentinel map) and the depth here
  sdMap.on('mousemove', e => {
    const v = sdValueAt(e.latlng);
    const depth = v == null ? null : (v === 0 ? 'little or none' : `~${v}"`);
    const k = sdClassAt(e.latlng);
    const extra = !k ? null
      : sdLayer === 'surface' && k[0] ? sdManifest.surface_classes[k[0]].name
      : sdLayer === 'sharks' && k[1] ? `sharks: ${sdManifest.shark_classes[k[1]].name.toLowerCase()}` : null;
    const text = [sdHoverRoute && escHtml(sdHoverRoute), depth, extra].filter(Boolean).join(' · ');
    if (!text) { sdMap.closeTooltip(sdTip); return; }
    sdTip.setLatLng(e.latlng).setContent(text);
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

// Surface and shark class under a map position, from the classes PNG (R, G)
function sdClassAt(latlng) {
  if (!sdClasses) return null;
  const { ctx, w, h, nw, se } = sdClasses;
  const p = L.CRS.EPSG3857.project(latlng);
  const col = Math.floor((p.x - nw.x) / (se.x - nw.x) * w);
  const row = Math.floor((p.y - nw.y) / (se.y - nw.y) * h);
  if (col < 0 || row < 0 || col >= w || row >= h) return null;
  const d = ctx.getImageData(col, row, 1, 1).data;
  return [d[0], d[1]];
}

// Reads a PNG into a canvas for lookups; calls back with {ctx, w, h, nw, se, px}
function sdReadPng(src, bounds, done) {
  const my = sdRequest;
  const img = new Image();
  img.onload = () => {
    if (my !== sdRequest) return;
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    done({
      ctx, w: img.width, h: img.height,
      px: ctx.getImageData(0, 0, img.width, img.height).data,
      nw: L.CRS.EPSG3857.project(L.latLng(bounds[1][0], bounds[0][1])),
      se: L.CRS.EPSG3857.project(L.latLng(bounds[0][0], bounds[1][1])),
    });
  };
  img.src = src;
}

function sdLoadValues(locKey, bounds) {
  sdValues = null; sdClasses = null; sdDepthRange = null;
  const v = encodeURIComponent(sdManifest.generated);
  sdReadPng(`data/snowdepth/${locKey}_values.png?v=${v}`, bounds, t => {
    // Depth legend covers only the depths on this map (grey level = inches; 255 = no data)
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < t.px.length; i += 4) {
      const d = t.px[i];
      if (d === 255 || d < 0.5) continue;
      if (d < lo) lo = d;
      if (d > hi) hi = d;
    }
    sdDepthRange = [lo, hi];
    sdValues = t;
    if (sdLayer === 'depth') sdShowLayer(sdManifest.locations[locKey]);
    else sdShowLegend();
  });
  sdReadPng(`data/snowdepth/${locKey}_classes.png?v=${v}`, bounds, t => {
    sdClasses = t;
    sdShowLegend();
  });
}

// Legend for the layer showing: depth classes, or the surface / shark classes on this map
function sdShowLegend() {
  const el = document.getElementById('snowdepth-legend');
  if (sdLayer === 'depth') {
    sdLegend();
    return;
  }
  const list = sdLayer === 'surface' ? sdManifest.surface_classes : sdManifest.shark_classes;
  if (!sdClasses || !list) { el.innerHTML = ''; return; }
  const seen = new Set();
  const ch = sdLayer === 'surface' ? 0 : 1;
  for (let i = ch; i < sdClasses.px.length; i += 4) seen.add(sdClasses.px[i]);
  el.innerHTML = `<span class="sd-legend-title">${sdLayer === 'surface' ? 'surface' : 'sharks'}</span>` +
    list.map((c, i) => (c.color && seen.has(i)
      ? `<span class="sd-key"><i style="background:${c.color}"></i>${escHtml(c.name)}</span>` : '')).join('');
}

// Show one layer's image over the base map
function sdShowLayer(entry) {
  if (sdOverlay) { sdMap.removeLayer(sdOverlay); sdOverlay = null; }
  if (!entry) return;
  const layers = (entry.layers || ['depth']).filter(l => l !== 'sharks');   // sharks layer not shown
  if (!layers.includes(sdLayer)) sdLayer = 'depth';
  document.querySelectorAll('#snowdepth-layers button').forEach(b => {
    b.classList.toggle('active', b.dataset.layer === sdLayer);
    b.disabled = !layers.includes(b.dataset.layer);
  });
  const src = sdLayer === 'depth'
    ? sdDepthImage()   // null until the values image has loaded; sdLoadValues calls back
    : `data/snowdepth/${sdLocKey}_${sdLayer}.png?v=${encodeURIComponent(sdManifest.generated)}`;
  if (!src) { sdShowLegend(); return; }
  sdOverlay = L.imageOverlay(src, entry.bounds, {
    pane: 'snowdepth', opacity: 0.85,
    attribution: 'Depth from NRCS SNOTEL; terrain USGS 3DEP; ESA WorldCover; weather Open-Meteo',
  }).addTo(sdMap);
  sdShowLegend();
}

document.getElementById('snowdepth-layers').addEventListener('click', e => {
  const b = e.target.closest('button[data-layer]');
  if (!b || b.disabled) return;
  sdLayer = b.dataset.layer;
  sdShowLayer(sdManifest?.locations?.[sdLocKey]);
});

// Depth colours run the full blue scale from the shallowest to the deepest spot across
// all sites, so the same colour means the same depth on every tab.
// Fixed depth scale (inches → colour), the same at every site and in every season:
// white → light blue to 18", darker blues to 24", then purple → magenta → crimson to 120", brown beyond.
const DEPTH_STOPS = [
  [0, '#f4f8fc'], [6, '#d6e7f5'], [12, '#a9cdec'], [18, '#5f9bdc'], [24, '#2c46c4'],
  [36, '#4b2ec4'], [48, '#7a17c0'], [66, '#b70fb5'], [84, '#b01a6f'], [102, '#9a2343'], [120, '#8b4444'],
].map(([v, c]) => [v, [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))]);
const DEPTH_MAX = DEPTH_STOPS[DEPTH_STOPS.length - 1][0];

function sdRamp(v) {   // → [r, g, b]
  if (v <= 0) return DEPTH_STOPS[0][1];
  if (v >= DEPTH_MAX) return DEPTH_STOPS[DEPTH_STOPS.length - 1][1];
  const i = DEPTH_STOPS.findIndex(([x], k) => v >= x && v < DEPTH_STOPS[k + 1][0]);
  const [x0, c0] = DEPTH_STOPS[i], [x1, c1] = DEPTH_STOPS[i + 1];
  const f = (v - x0) / (x1 - x0);
  return c0.map((c, k) => Math.round(c + f * (c1[k] - c)));
}

// Colour the depth grid in the page from the values image
function sdDepthImage() {
  if (!sdValues) return null;
  const { w, h, px } = sdValues;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < px.length; i += 4) {
    const d = px[i];
    if (d === 255 || d < 1) continue;            // no data / no snow: transparent
    const [r, g, b] = sdRamp(d);
    img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = 210;
  }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL();
}

// Gradient bar for the fixed scale, ticks at the colour changes
function sdLegend() {
  const pct = v => (100 * v / DEPTH_MAX).toFixed(1);
  const steps = [];
  for (let v = 0; v <= DEPTH_MAX; v += 2) steps.push(`rgb(${sdRamp(v).join(',')}) ${pct(v)}%`);
  const ticks = [[0, '0'], [18, '18"'], [48, '48"'], [84, '84"'], [120, '120"+']];
  document.getElementById('snowdepth-legend').innerHTML =
    `<span class="sd-legend-title">inches</span>
     <span class="sd-ramp"><i style="background:linear-gradient(to right, ${steps.join(', ')})"></i>
       <span class="sd-ramp-ticks">${ticks.map(([v, t]) => `<span style="left:${pct(v)}%">${t}</span>`).join('')}</span></span>`;
}

// CAIC field reports that give a snow depth (HS) are the only measurements away from
// SNOTEL. Compare depth at elevation alone vs with wind and terrain at those spots.
function caicCheck(chk, pits) {
  if (!chk || !chk.n) return 'No CAIC field report in these areas has given a usable snow depth yet this season.';
  const one = p => `${p.hs_in}" (${escHtml(p.hs_text)}, ${p.date}) where the model said ${Math.round(p.model_in)}"` +
    ` (${Math.round(p.flat_in)}" from elevation alone)`;
  const here = (pits || []).map(one).join('; ');
  if (chk.n < 5) return `So far ${chk.n} CAIC field report${chk.n === 1 ? '' : 's'} in these areas gave a usable
    snow depth${here ? `: here, ${here}` : ''}. Too few to judge; this fills in as the season goes.`;
  const e = chk.elevation_only, t = chk.with_terrain;
  return `Against ${chk.n} snow depths from CAIC field reports this season, elevation alone was off by ${e.rmse_in}"
    on average and with wind and terrain by ${t.rmse_in}". ${t.rmse_in < e.rmse_in ? 'So the adjustment helps.'
    : 'So the adjustment is not helping yet.'} Pits are dug where observers choose, so treat this as a rough check.`;
}

function sdMethod(entry) {
  const st = entry.stations;
  const rose = Object.entries(entry.wind.rose).sort((a, b) => b[1] - a[1]);
  const compass = d => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(+d / 45) % 8];
  const topWinds = rose.filter(([, p]) => p >= 0.15).map(([d, p]) => `${compass(d)} ${Math.round(p * 100)}%`).join(', ');
  const [sharkHigh, sharkLow] = entry.sharks_in || [18, 36];
  const near = st[0];   // stations are sorted nearest first
  const miss = Math.round(near.depth_in) - Math.round(near.trend_in);
  document.getElementById('snowdepth-method-body').innerHTML = `
    <p><b>1. Depth at elevation.</b> Depth at the ${st.length} SNOTEL sites within ${entry.radius_km} km is
      fitted against elevation (${entry.trend.in_per_1000ft}" more per 1,000 ft today, weighted toward nearer
      sites): what a flat, sheltered clearing would hold at each spot's elevation. We don't extrapolate depth
      above ${entry.trend.capped_above_ft.toLocaleString()} ft. We then apply a local correction: the fit was off
      by ${Math.abs(miss)}" at ${near.name} SNOTEL (${Math.round(near.depth_in)}" measured,
      ${Math.round(near.trend_in)}" predicted), so we ${miss < 0 ? `take ${-miss}" off` : `add ${miss}"`} nearby,
      less with distance (half by ~15 km).</p>
    <p><b>2. Wind and terrain.</b> In open terrain, lee slopes and gullies gain snow and ridges and windward
      slopes lose it, using a shelter index (Winstral's Sx) and this season's snow-moving winds
      (${topWinds || 'mostly westerly'}). Forest gets a small interception loss instead, and slopes steeper
      than ~30° shed snow. Elevation, slope, aspect and the shelter index come from the USGS 3DEP 10 m
      bare-earth elevation model (mostly airborne lidar), averaged to the map's ~30 m cells, and forest cover
      from the ESA WorldCover 10 m land-cover map. These adjustments are educated guesses.</p>
    ${sdManifest.caic_check ? `<p><b>Checking wind and terrain.</b> ${caicCheck(sdManifest.caic_check, entry.caic_pits)}</p>` : ''}
    <p><b>The table.</b> Treeline here is taken as ~${(entry.treeline_ft || 0).toLocaleString()} ft, where the
      ESA WorldCover satellite land-cover map stops showing forest. <i>Alpine</i> is the depth on treeless
      terrain within ~150 m of the route above treeline, and <i>Below treeline</i> the depth along the route below
      treeline. <i>Shark potential</i> (rocks and logs just under
      the surface) uses the thinnest tenth of all the routes' ride outs: under ${sharkHigh}" high, ${sharkHigh}–${sharkLow}"
      moderate, over ${sharkLow}" low. These are rules of thumb.</p>
    <p><b>Snow surface</b> is a guess. New snow over 3 days and how light it was (snow-to-water ratio) come from
      the depth and water gained at nearby SNOTEL sites, adjusted for elevation; if too few report, new snow is
      modelled and the line says so. Strong ridge-top wind, strong sun, and any hours above freezing or rain
      since it fell are modelled (Open-Meteo). The same things OpenSnow's Powder Quality looks at, as simple rules. Temperature is adjusted for
      elevation every 250 ft, so rain and melt can stop partway up. On the map, terrain then decides the wind and
      sun effects: forest is sheltered, ridges and windward slopes are scoured, lee slopes loaded (the same
      shelter index as step 2), and south-facing slopes over 15° can get a sun crust. The lines above the
      table give the most common surface in each zone.</p>
    <p><b>Sharks</b> on the map uses depth alone, with the same thresholds as the table. It can't see how
      rocky or brushy the ground is underneath.</p>
    <p class="sd-warn">A rough guide to where the snow is, not a measurement. It can't see
      a wind slab or a weak layer: read the CAIC forecast.</p>`;
}

async function loadSnowDepth(locKey, loc) {
  if (!sdMap) sdInitMap();
  const my = ++sdRequest;
  sdLocKey = locKey;
  sdRoutes.clearLayers();
  sdHoverRoute = null;
  sdStations.clearLayers();
  if (sdOverlay) { sdMap.removeLayer(sdOverlay); sdOverlay = null; }
  sdValues = null;
  const meta = document.getElementById('snowdepth-meta');
  const tbody = document.querySelector('#snowdepth-routes tbody');
  tbody.innerHTML = '';
  document.getElementById('snowdepth-surface').innerHTML = '';
  document.getElementById('snowdepth-legend').innerHTML = '';

  // Same saved routes, red line and hover name as the Sentinel map, shown
  // whether or not an estimate exists yet
  fetch(`data/routes/${locKey}.geojson`)
    .then(r => (r.ok ? r.json() : null))
    .then(gj => gj && my === sdRequest && L.geoJSON(gj, {
      style: ROUTE_STYLE,
      onEachFeature: (f, l) => l.on({
        mouseover: () => { sdHoverRoute = f.properties?.name || null; },
        mouseout:  () => { sdHoverRoute = null; },
      }),
    }).addTo(sdRoutes))
    .catch(() => {});

  if (!sdManifest) {
    try {
      const r = await fetch('data/snowdepth/manifest.json', { cache: 'no-cache' });
      sdManifest = r.ok ? await r.json() : null;
    } catch { sdManifest = null; }
  }
  if (my !== sdRequest) return;
  const entry = sdManifest?.locations?.[locKey];
  if (!entry) {
    sdMap.setView([loc.lat, loc.lon], 12);
    meta.textContent = sdManifest
      ? 'No estimate for this location yet.'
      : 'Not computed yet — run the "Estimate snow depth" GitHub Action.';
    return;
  }

  sdShowLayer(entry);
  sdLoadValues(locKey, entry.bounds);
  sdMap.fitBounds(entry.bounds);

  entry.stations.forEach(s => {
    if (!L.latLngBounds(entry.bounds).pad(0.15).contains([s.lat, s.lon])) return;
    L.circleMarker([s.lat, s.lon], {
      radius: 6, color: '#5c4400', weight: 2, fillColor: '#ffd60a', fillOpacity: 1,
    }).bindTooltip(`SNOTEL ${s.name} · ${Math.round(s.elev_ft).toLocaleString()} ft · ${Math.round(s.depth_in)}"`,
      { direction: 'top', offset: [0, -6] }).addTo(sdStations);
  });

  // Thinnest to deepest tenth (10th–90th percentile), not a single typical value
  const cell = (z, none) => z ? `${z.p10_in}–${z.p90_in}"` : `<span class="sd-sub">${none}</span>`;
  entry.routes.forEach(r => {
    const row = document.createElement('tr');
    row.innerHTML = `<td>${escHtml(r.name)}<br><span class="sd-sub">${r.elev_ft[0].toLocaleString()}–${r.elev_ft[1].toLocaleString()} ft</span></td>
      <td>${cell(r.alpine, 'no open alpine')}</td>
      <td>${cell(r.ride_out, 'all above treeline')}</td>`;
    tbody.appendChild(row);
  });

  // Snow surface, one best guess per elevation band
  const surf = entry.surface || {};
  const band = (label, x) => x && `<div class="sd-surface-band"><span class="sd-sub">${label}:</span>
    <b>${escHtml(x.type)}</b> <span class="sd-sub">· ${escHtml(x.why)}</span></div>`;
  const sharks = entry.sharks && `<div class="sd-surface-band"><span class="sd-sub">Shark potential on the ride out:</span>
    <b>${entry.sharks}</b></div>`;
  document.getElementById('snowdepth-surface').innerHTML = (surf.alpine || surf.below || sharks)
    ? [band('Alpine', surf.alpine), band('Below treeline', surf.below), sharks].filter(Boolean).join('')
    : '';

  const asOf = entry.stations.map(s => s.as_of).filter(Boolean).sort().pop() || '';
  const hoursAgo = Math.round((Date.now() - new Date(sdManifest.generated)) / 36e5);
  meta.textContent = `From ${entry.stations.length} SNOTEL sites (latest reading ${asOf.slice(5, 16)}) · ` +
    `updated ${hoursAgo < 1 ? 'within the hour' : hoursAgo + ' h ago'} · hover the map or a route for a value.`;
  sdMethod(entry);
}

///////////////////////
// Conditions reports

let reportLocation = null;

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

// One table per location: CAIC field reports (cached hourly by the fetch job) plus
// reports sent through this page's form, newest first.
const reportCache = {};
function getReports(url, parse) {
  return reportCache[url] ??= fetch(url, { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(r.status); return r.text(); }).then(parse);
}

// Place names that tell which location a report is about, when it doesn't say
const PLACE_NAMES = {
  'Cameron Pass':  /cameron|montgomery|monty|diamond|zimmerman|joe wright|nokhu|seven utes|mr\.? big|ruby jewel|michigan ditch|lake agnes/i,
  'Hidden Valley': /hidden valley|bear lake|flattop|dream lake|emerald lake|tyndall|hallett|trail ridge|sprague|odessa|fern lake|bierstadt/i,
  'Allenspark':    /allenspark|wild basin|st\.? vrain|copeland|ouzel|meadow mountain|rock creek|ski road|finch lake|st\.? vrain/i,
};
const guessLocation = text => Object.keys(PLACE_NAMES).find(l => PLACE_NAMES[l].test(text)) || null;

// Long notes: the opening, then "more" to show the rest in place
const NOTE_SHORT = 160;
function noteHtml(text) {
  if (!text) return '<span class="report-sub">–</span>';
  if (text.length <= NOTE_SHORT + 40) return escHtml(text);
  const cut = text.slice(0, NOTE_SHORT).replace(/\s+\S*$/, '');
  return `<span class="note-short">${escHtml(cut)}… </span><span class="note-full">${escHtml(text)} </span>` +
    `<button type="button" class="note-toggle">more</button>`;
}

// The form's sign options, worded like CAIC's
const SITE_SIGNS = {
  'Recent avalanches': 'Saw avalanche',
  'Shooting cracks': 'Cracking (shooting)',
  'Collapsing / whumpfing': 'Collapsing',
};

// Sheets writes dates as M/D/YYYY; CAIC as YYYY-MM-DD
const isoDate = d => {
  const m = String(d || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : String(d || '');
};

const fmtReportDate = d => {
  const t = new Date(`${d}T12:00:00`);
  return isNaN(t) ? escHtml(d) : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};

// HS readings → one range in inches, e.g. [6–12, 16–26] → 6–26"
function hsCell(hs) {
  if (!hs || !hs.length) return '';
  const lo = Math.round(Math.min(...hs.map(h => h.lo_in)));
  const hi = Math.round(Math.max(...hs.map(h => h.hi_in)));
  return `<span title="${escHtml(hs.map(h => h.text).join('; '))}">${lo === hi ? lo : `${lo}–${hi}`}"</span>`;
}

async function showRecentReports(loc) {
  const body = document.querySelector('#reports-table tbody');
  const note = document.getElementById('reports-note');
  const key = Object.keys(LOCATIONS).find(k => LOCATIONS[k] === loc);
  body.innerHTML = '';
  note.textContent = 'Loading reports…';
  const [caic, mine] = await Promise.all([
    getReports(`data/caic-reports-${key}.json`, JSON.parse).catch(() => null),
    REPORT_FORM.sheetCsvUrl ? getReports(REPORT_FORM.sheetCsvUrl, parseCsv).catch(() => null) : [],
  ]);
  if (reportLocation !== loc) return;   // tab changed while loading
  const rows = [
    ...(caic || []).map(r => ({
      date: r.date,
      where: `${escHtml(r.where || 'No route given')}`,
      who: `${escHtml(r.observer || 'Anonymous')} · ${r.url ? `<a href="${escHtml(r.url)}" target="_blank" rel="noopener">CAIC</a>` : 'CAIC'}`,
      depth: hsCell(r.hs),
      signs: r.signs || [],
      notes: r.notes || '',
    })),
    ...(mine || []).map(r => {
      // Location is its own column, or the start of Area / route ("Cameron Pass · Monty Bowl")
      // when sent from this page, or guessed from place names when sent to the Google Form directly
      const area = r['Area / route'] || '';
      const [first, ...rest] = area.split(' · ');
      if (r['Location']) return { at: r['Location'], route: area, r };
      if (Object.values(LOCATIONS).some(l => l.label === first)) return { at: first, route: rest.join(' · '), r };
      return { at: guessLocation(area), route: area, r };
    }).filter(x => x.at === loc.label).map(({ route, r }) => {
      const probe = parseFloat(r['Probe Depth']);
      return {
        date: isoDate(r['Date observed']),
        where: escHtml(route || 'No route given'),
        who: `${escHtml(r['Name'] || 'Anonymous')} · Site report`,
        depth: probe >= 0 ? `${Math.round(probe)}"` : '',
        signs: (r['Signs of instability'] || '').split(',').map(x => x.trim())
          .filter(x => x && x !== 'None observed').map(x => SITE_SIGNS[x] || x),
        notes: [r['Sharks?'] && `Sharks: ${r['Sharks?'].toLowerCase()}.`,
                r['Snow surface'] && `Surface: ${r['Snow surface']}.`, r['Notes']].filter(Boolean).join(' '),
      };
    }),
  ].sort((a, b) => String(b.date).localeCompare(String(a.date)));

  body.innerHTML = rows.map(r => `
    <tr>
      <td class="nowrap">${fmtReportDate(r.date)}</td>
      <td>${r.where}<div class="report-sub">${r.who}</div></td>
      <td class="nowrap">${r.depth || '<span class="report-sub">–</span>'}</td>
      <td>${r.signs.length ? `<span class="report-signs">${r.signs.map(escHtml).join(', ')}</span>` : '<span class="report-sub">None noted</span>'}</td>
      <td class="report-notes">${noteHtml(r.notes)}</td>
    </tr>`).join('');
  note.textContent = rows.length ? '' :
    caic === null ? 'Couldn\'t load reports.' : `No reports near ${loc.label} yet this season.`;
}

function setupReports(loc) {
  reportLocation = loc;
  document.getElementById('reports-location').textContent = loc.label;
  const form = document.getElementById('report-form');
  if (!form.date.value) form.date.value = new Date().toLocaleDateString('en-CA');   // YYYY-MM-DD
  if (REPORT_FORM.formId) document.getElementById('report-status').textContent = '';
  showRecentReports(loc);
}

document.getElementById('reports-table').addEventListener('click', e => {
  const btn = e.target.closest('.note-toggle');
  if (!btn) return;
  const open = btn.parentElement.classList.toggle('note-open');
  btn.textContent = open ? 'less' : 'more';
});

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
    const area = form.area.value.trim();
    if (f.location) {
      body.append(f.location, reportLocation.label);
      body.append(f.area, area);
    } else {
      body.append(f.area, `${reportLocation.label}${area ? ` · ${area}` : ''}`);
    }
    const [y, m, d] = form.date.value.split('-');
    body.append(`${f.date}_year`, y);
    body.append(`${f.date}_month`, String(+m));
    body.append(`${f.date}_day`, String(+d));
    form.querySelectorAll('input[name="signs"]:checked').forEach(cb => body.append(f.signs, cb.value));
    if (form.surface.value) body.append(f.surface, form.surface.value);
    if (form.sharks.value) body.append(f.sharks, form.sharks.value);
    if (form.probe.value) body.append(f.probe, form.probe.value);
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
      status.textContent = 'Thanks! Your report should appear in the table within a few minutes.';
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

  // Past avalanches
  avalancheArea = locKey;
  if (document.getElementById('avh-box').open) showAvalanches();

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
// CAIC avalanche history — built when the box is open, for the location that is showing

let avalancheArea = null, avalancheShown = null;
function showAvalanches() {
  if (avalancheShown === avalancheArea) return;
  const area = avalancheShown = avalancheArea, box = document.getElementById('avh');
  const folder = area === 'cameron-pass' ? '' : `${area}/`;
  AvalancheHistory.mount(box, { url: `data/avalanche-history/${folder}slides.json`, tiles: true, how: document.getElementById('avh-how') })
    .catch(err => { if (avalancheShown === area) { box.textContent = `Couldn't load the avalanche history: ${err.message}`; avalancheShown = null; } });
}
document.getElementById('avh-box').addEventListener('toggle', e => { if (e.target.open) showAvalanches(); });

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
