// CAIC avalanche history: past slides in one area, drawn on a map.
// Data: slides.json for each area, under data/avalanche-history. Nothing loads until the box is opened.
window.AvalancheHistory = (() => {
  const COLOR = { n: '#2a78d6', p: '#eb6834', u: '#ffd84d' };   // natural, person, not known
  const DANGER = { l: ['Low', '#78c83f'], m: ['Moderate', '#f7b731'], c: ['Considerable', '#f4901d'], h: ['High', '#e63e1a'] };
  const PROBLEM = { p: 'Persistent slab', w: 'Wind slab', l: 'Loose wet', d: 'Loose dry', s: 'Storm slab', e: 'Wet slab', c: 'Cornice fall' };
  const TRIGGER = { Natural: 'natural', Person: 'set off by a person', 'Possibly a person': 'possibly set off by a person', Unknown: 'trigger not known' };
  const ASPECTS = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'], BANDS = ['alp', 'tln', 'btl'], BAND = { Above: 0, Near: 1, Below: 2 };
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const day = s => new Date(s + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const sizeNum = r => r.s ? +r.s.slice(1) : 0;
  const sizeText = r => r.s || 'size not recorded';
  const radius = r => 5 + 3.2 * Math.max(sizeNum(r) - 0.5, 0);
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Rings match CAIC's rose: above treeline in the center, below treeline outside.
  // The outlined segments are where this slide ran.
  function rose(fill, r, outline) {
    const ran = (r.asp || '').toLowerCase().split(', ').filter(Boolean);
    let cells = '', marks = '';
    [[12, 24], [25, 37], [38, 50]].forEach(([a, b], k) => ASPECTS.forEach((asp, i) => {
      const pt = (rad, deg) => { const t = (deg - 90) * Math.PI / 180; return `${(60 + rad * Math.cos(t)).toFixed(1)} ${(60 + rad * Math.sin(t)).toFixed(1)}`; };
      const x = i * 45 - 21, y = i * 45 + 21;
      const d = `M${pt(a, x)}L${pt(b, x)}A${b} ${b} 0 0 1 ${pt(b, y)}L${pt(a, y)}A${a} ${a} 0 0 0 ${pt(a, x)}Z`;
      cells += `<path d="${d}" style="fill:${fill(asp, k)}"/>`;
      if (k === BAND[r.el] && ran.includes(asp)) marks += `<path d="${d}" fill="none" style="stroke:${outline}" stroke-width="3"/>`;
    }));
    const letters = [['N', 60, 8], ['E', 115, 64], ['S', 60, 119], ['W', 5, 64]]
      .map(([t, x, y]) => `<text x="${x}" y="${y}" text-anchor="middle" font-size="11" style="fill:var(--avh-mut)">${t}</text>`).join('');
    return `<svg viewBox="0 0 120 120" aria-hidden="true">${cells}${marks}${letters}</svg>`;
  }

  const frame = (p, box) => `<span class="avh-frame" style="aspect-ratio:${p.w}/${p.h};width:${box(p.w / p.h)}">
    <img src="${esc(p.u)}" alt="${esc(p.c)}" referrerpolicy="no-referrer"></span>`;
  const caption = p => `${esc(p.c)}.`;

  function details(r) {
    const f = r.f, facts = [day(r.d), sizeText(r), TRIGGER[r.t], r.asp && `${r.asp} facing`, r.el && `${r.el.toLowerCase()} treeline`].filter(Boolean).join(' · ');
    const photos = (r.ph || []).map((p, i) => `<button type="button" class="avh-photo" data-photo="${i}" aria-label="Enlarge photo: ${esc(p.c)}">${frame(p, q => `min(100%, ${Math.round(330 * q)}px)`)}</button><p class="avh-cap">${caption(p)} Tap to enlarge.</p>`);
    let h = `<button type="button" class="avh-x" aria-label="Close">×</button>${photos[0] || ''}<div class="avh-body"><h3>${esc(r.w)}</h3><p class="avh-mut">${esc(facts)}</p><p>${esc(r.x)}</p>`;
    if (r.n) h += `<p class="avh-mut">${esc(r.n)}</p>`;
    if (r.src) h += `<p class="avh-mut"><b>Place:</b> ${esc(r.src)}</p>`;
    else if (!r.pin) h += '<p class="avh-mut"><b>Place:</b> An estimate. The report had no usable map point, so this was placed from its description.</p>';
    h += `<p class="avh-mut"><b>Shape:</b> ${r.g ? esc(r.g.z) : r.ng ? esc(r.ng.replace(/^No shape: t/, 'Not drawn. T')) : r.pin ? 'Not drawn. The report doesn\'t give a size.' : 'Not drawn, because the exact place isn\'t known.'}</p>`;
    h += `<div>${r.ids.map((id, i) => `<a href="https://avalanche.state.co.us/report/${id}" target="_blank" rel="noopener">CAIC report${r.ids.length > 1 ? ` ${i + 1}` : ''}</a>`).join('')}</div><h4>Forecast that day</h4>`;
    if (f) {
      const lv = [...f.r].map(c => DANGER[c]);
      h += `<p>${['Above', 'Near', 'Below'].map((n, i) => `${n} <b>${lv[i][0]}</b>`).join(' · ')}</p><div class="avh-roses"><div>${rose((a, k) => lv[k][1], r, 'var(--avh-ink)')}Danger</div>`;
      h += f.p.map(([type, odds, , cells]) => { const on = cells.split(' '); return `<div>${rose((a, k) => on.includes(`${a}_${BANDS[k]}`) ? 'var(--avh-ink)' : 'var(--avh-cell)', r, '#eb6834')}${PROBLEM[type]}, ${esc(odds)}</div>`; }).join('');
      h += `</div><p class="avh-mut">Center of each rose is above treeline.${r.asp && r.el ? ' The outline marks where this slide ran.' : ''}${f.n ? ` ${esc(f.n)}` : ''}</p>`;
    } else h += '<p class="avh-mut">No archived forecast found for this date.</p>';
    return `${h}</div>${photos.slice(1).join('')}`;
  }

  // "How this was made", with the numbers counted from the slides so they stay right as new ones come in
  function method(slides, name) {
    const all = slides.length, few = all < 20, count = f => slides.filter(f).length;
    const share = (f, one, many) => { const n = count(f); return few ? `${n} ${n === 1 ? one : many}` : `${Math.round(100 * n / all)}% ${many}`; };
    const years = slides.map(r => +r.d.slice(0, 4)).sort(), old = years.filter(y => y < 2011), recent = years.filter(y => y >= 2011);
    const list = old.length > 1 ? `${old.slice(0, -1).join(', ')} and ${old.at(-1)}` : old[0];
    const drawn = [[r => r.g?.q === 't', 'is traced', 'are traced', 'from detailed report maps'], [r => r.g?.q === 'r', 'was drawn', 'were drawn', "from a report's measurements or photos"],
      [r => r.g?.q === 'g', 'is a guess', 'are guesses', 'based on size (30 ft for D0.5, 330 ft for D2, about 1,000 ft for D2.5 and up)']].filter(([f]) => count(f)).map(([f, one, many, rest]) => `${share(f, one, many)} ${rest}.`);
    const dots = [[r => r.pin && !r.g && !r.ng, 'more had no size'], [r => r.ng, "had a report location that isn't on the slope that slid"]].filter(([f]) => count(f)).map(([f, t]) => share(f, t, t));
    const first = slides.filter(r => r.f).map(r => r.d).sort()[0];
    return `<p><b>1. The slides.</b> These are ${all} avalanches around ${esc(name)}, from field reports that people sent to CAIC between ${recent[0]} and ${recent.at(-1)}${old.length ? `, plus ${['', 'one', 'two', 'three'][old.length] || old.length} older accident${old.length > 1 ? 's' : ''} (${list})` : ''}. Reports that clearly described the same slide were combined.</p>
      <p><b>2. Where they are.</b> ${share(r => r.pin, 'uses', 'use')} a location from a report. The other ${share(r => !r.pin, 'was', 'were')} placed from the written description and show${count(r => !r.pin) === 1 && few ? 's' : ''} as dots with a dashed ring.</p>
      <p><b>3. The shapes.</b> ${drawn.length ? `${drawn.join(' ')} ${dots.length ? `${dots.join(', and ')}, so they stay as dots.` : ''}` : "None of these could be drawn, because no report gives both a size and an exact spot on the slope. They stay as dots."}</p>
      <p><b>4. Danger and problem roses.</b> These come from CAIC's archived forecast for the date shown, which is sometimes when a slide was seen and not when it ran. ${first ? `Forecasts were found for ${few ? `${count(r => r.f)} of the ${all}` : `${Math.round(100 * count(r => r.f) / all)}% of`} slides, from ${new Date(first + 'T12:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' })} on.` : 'None were found for these dates.'} CAIC's zone boundaries weren't available before late 2025, so for those dates the zone was worked out from places named in the forecasts.</p>`;
  }

  async function mount(root, { url, tiles = false, how = null }) {
    const turn = root.avhTurn = (root.avhTurn || 0) + 1;
    root.avhMap?.remove(); root.avhMap = null; root.textContent = 'Loading…';
    const { name, places, slides, bounds, tiles: grid, routes } = await (await fetch(url, { cache: 'no-cache' })).json();
    if (turn !== root.avhTurn) return null;   // another area was picked while this one loaded
    root.innerHTML = `
      <p class="avh-intro"><span class="avh-count"></span> from CAIC reports around ${esc(name)}. Pick one to see the report, any photos, and that day's forecast.</p>
      <p class="avh-warn">⚠️ Don't get cocky! The record of mapped slides is sparse - there's plenty more than what's shown here.</p>
      <div class="avh-bar">
        <div class="avh-view" role="group" aria-label="Map view"><button type="button" data-view="shapes" aria-pressed="true">Slide shapes</button><button type="button" data-view="dots" aria-pressed="false">Dots</button></div>
        <label>Size<select data-f="s"><option value="0">Any</option><option value="2">D2 or bigger</option></select></label>
        <label>Set off by<select data-f="k"><option value="">Anything</option><option value="p">A person</option><option value="n">Nature</option><option value="u">Not known</option></select></label>
        <label>Photos<select data-f="ph"><option value="">Any</option><option value="1">Has photos</option></select></label>
      </div>
      <div class="avh-stage"><div class="avh-map" role="region" aria-label="Map of past avalanches"></div><div class="avh-card" role="region" aria-label="Selected avalanche" tabindex="-1" hidden></div></div>
      <div class="avh-key">${[['n', 'Natural'], ['p', 'Person'], ['u', 'Not known']].map(([k, t]) => `<span><i class="avh-dot" style="background:${COLOR[k]};width:16px;height:16px"></i>${t}</span>`).join('')}
        <span><i class="avh-dot est" style="background:#c3cbd1;width:16px;height:16px"></i>Location estimated</span>
        ${[['M2 7h30', '', 'Traced'], ['M2 7h30', '8 5', 'Drawn from the report'], ['M2 7h30', '2 5', 'Guess from its size']].map(([d, dash, t]) => `<span><svg width="34" height="14" aria-hidden="true"><path d="M0 7h34" stroke="#46525c" stroke-width="9"/><path d="${d}" stroke="#fff" stroke-width="2.5" stroke-dasharray="${dash}"/></svg>${t}</span>`).join('')}
        <span><svg width="20" height="14" aria-hidden="true"><path d="M2 7h16" stroke="currentColor" stroke-width="6"/></svg>Crown</span></div>
      <dialog class="avh-big"></dialog>`;
    if (how) how.innerHTML = method(slides, name);
    const $ = s => root.querySelector(s), stage = $('.avh-stage'), card = $('.avh-card'), big = $('.avh-big');

    const map = L.map($('.avh-map'), { zoomSnap: 0.25, zoomDelta: 0.5, minZoom: 12, maxZoom: tiles ? 18.5 : 17.5, scrollWheelZoom: false, maxBounds: bounds, maxBoundsViscosity: 1, zoomControl: false });
    root.avhMap = map;
    L.control.zoom({ position: 'topleft' }).addTo(map);
    map.attributionControl.setPrefix(false);
    L.control.scale({ position: 'bottomleft' }).addTo(map);
    // Each background is one image of the whole map plus sharper tiles, fetched as they come into view
    const base = url.replace(/[^/]*$/, ''), merc = L.Projection.SphericalMercator;
    const [sw, ne] = bounds.map(p => merc.project(L.latLng(p))), tw = (ne.x - sw.x) / grid.cols, th = (ne.y - sw.y) / grid.rows;
    const tileBox = k => { const [c, r] = k.split('_').map(Number), at = (x, y) => merc.unproject(L.point(sw.x + x * tw, ne.y - y * th)); return L.latLngBounds(at(c, r + 1), at(c + 1, r)); };
    const background = (name, credit) => {
      const image = (file, box, zIndex) => L.imageOverlay(`${base}${name}/${file}.webp`, box, { zIndex, attribution: credit });
      const group = L.layerGroup([image('full', bounds, 1)]), todo = new Map(grid.sharp.map(k => [k, tileBox(k)]));
      const fill = () => {
        if (!map.hasLayer(group) || !map._loaded || map.getZoom() < 14) return;
        const seen = map.getBounds();
        todo.forEach((box, k) => { if (seen.intersects(box)) { todo.delete(k); group.addLayer(image(k, box, 2)); } });
      };
      map.on('moveend', fill); group.on('add', fill);
      return group;
    };
    const layers = {
      'Infrared photo (NAIP)': background('cir', 'Infrared photo: USDA NAIP').addTo(map),
      'Terrain (3DEP lidar)': background('terrain', 'Terrain: USGS 3DEP'),
    };
    if (tiles) {
      const tile = (u, o) => L.tileLayer(u, { maxZoom: 19, ...o });
      layers['Topo map'] = tile('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxNativeZoom: 17, attribution: 'Map: © OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)' });
    }
    else layers['Topo map'] = background('topo', 'Topo: USGS The National Map');
    L.control.layers(layers, null, { position: 'topleft', collapsed: tiles && innerWidth < 900 }).addTo(map);
    routes.forEach(({ p }) => { L.polyline(p, { color: '#10181d', weight: 6, opacity: 0.7, interactive: false }).addTo(map); L.polyline(p, { color: '#fff', weight: 3, interactive: false }).addTo(map); });
    // Third value: 'spot' has a dot, 'r' sits right of its point. 'near' labels only show up close
    [...(places || []),
      ...routes.map(({ n, p, at }) => [n, ...(at || p[Math.floor(p.length / 2)]), 'r near'])]
      .forEach(([t, a, b, k]) => L.marker([a, b], { interactive: false, keyboard: false, icon: L.divIcon({ className: `avh-name${k.includes('near') ? ' near' : ''}`, iconSize: [0, 0], html: `<i class="${k.replace(/ ?(near|far)/, '')}">${t}</i>` }) }).addTo(map));

    let shown = slides, drawn = [], picked = -1, view = 'shapes', back = null;
    slides.forEach((r, i) => {
      r.i = i; r.R = radius(r);
      const tip = `${day(r.d)} · ${esc(sizeText(r))}`, c = COLOR[r.k];
      r.lead = L.polyline([r.ll, r.ll], { color: '#fff', weight: 1.5, interactive: false });
      r.dot = L.circleMarker(r.ll, { radius: r.R, weight: 2, color: r.pin ? '#fff' : '#1b262c', dashArray: r.pin ? null : '3 3', fillColor: c, fillOpacity: 0.95 }).bindTooltip(tip).on('click', () => pick(i));
      // Only on the map while its slide is picked; the arrow points downhill
      if (r.ski) {
        const [a, b] = r.ski, line = (color, weight) => L.polyline(r.ski, { color, weight, interactive: false });
        const turn = Math.atan2(a[0] - b[0], (b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180)) * 180 / Math.PI;
        r.skiLine = L.layerGroup([line('#10181d', 7), line('#3fe0ff', 4),
          L.marker(b, { interactive: false, keyboard: false, icon: L.divIcon({ className: 'avh-ski', iconSize: [22, 22], html: `<svg viewBox="-11 -11 22 22"><path d="M-7-7L7 0L-7 7Z" transform="rotate(${turn.toFixed(0)})" fill="#3fe0ff" stroke="#10181d" stroke-width="1.5"/></svg>` }) }),
          L.marker([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], { interactive: false, keyboard: false, icon: L.divIcon({ className: 'avh-name', iconSize: [0, 0], html: '<i class="r up">Ski line</i>' }) })]);
      }
      if (!r.g) return;
      r.lines = [[L.polygon(r.g.o, { fill: false, color: '#10181d', opacity: 0.55 }), 4], [L.polygon(r.g.o, { fill: false, color: '#fff', dashArray: { t: null, r: '9 6', g: '2 6' }[r.g.q] }), 2], [L.polyline(r.g.c, { color: '#10181d' }), 8], [L.polyline(r.g.c, { color: c }), 5]];
      r.shape = L.featureGroup([
        L.polygon(r.g.o, { stroke: false, fillColor: c, fillOpacity: 0.32 }),
        ...r.lines.map(([l]) => l),
      ]).bindTooltip(tip, { sticky: true }).on('click', () => pick(i));
    });

    // Push crowded dots apart; a line leads back to the real spot
    function spread() {
      const z = map.getZoom(), k0 = z < 13.75 ? 0.55 : z < 15 ? 0.75 : 1;
      slides.forEach(r => { r.R = radius(r) * k0; r.dot.setRadius(r.R); r.dot.setStyle({ weight: k0 < 1 ? 1.3 : 2, dashArray: r.pin ? null : r.R < 5.5 ? '2 1.5' : '3 3' }); r.lines?.forEach(([l, w]) => l.setStyle({ weight: w * (z < 14.5 ? 0.5 : 1) })); });
      $('.avh-map').classList.toggle('avh-wide', z < 14.5);
      const P = drawn.map((r, i) => { const p = map.project(r.ll, z); return { r, x: p.x + Math.cos(i * 2.4) / 2, y: p.y + Math.sin(i * 2.4) / 2, X: p.x, Y: p.y }; });
      for (let n = 0, moved = true; n < 160 && moved; n++) {
        moved = false;
        for (let i = 0; i < P.length; i++) for (let j = 0; j < i; j++) {
          const a = P[i], b = P[j], dx = a.x - b.x, dy = a.y - b.y, d = Math.hypot(dx, dy) || 0.01, k = (a.r.R + b.r.R + 2 - d) / d / 2;
          if (k > 0) { a.x += dx * k; a.y += dy * k; b.x -= dx * k; b.y -= dy * k; moved = true; }
        }
      }
      P.forEach(p => { const q = map.unproject([p.x, p.y], z); p.r.dot.setLatLng(q); p.r.lead.setLatLngs(Math.hypot(p.x - p.X, p.y - p.Y) > p.r.R ? [p.r.ll, q] : [p.r.ll, p.r.ll]); });
    }
    function paint() {
      slides.forEach(r => { r.dot.remove(); r.lead.remove(); r.shape?.remove(); r.skiLine?.remove(); });
      const one = slides[picked], bySize = [...shown].sort((a, b) => b.R - a.R);
      drawn = bySize.filter(r => one ? !(r === one && r.g) : view === 'dots' || !r.g);
      if (!one) drawn.forEach(r => r.lead.addTo(map));
      drawn.forEach(r => {
        const faded = one && r !== one;
        r.dot.setStyle({ opacity: faded ? 0.25 : 1, fillOpacity: faded ? 0.2 : 0.95 }).addTo(map);
      });
      if (one) { one.shape?.addTo(map); one.skiLine?.addTo(map); } else if (view === 'shapes') bySize.forEach(r => r.shape?.addTo(map));
      if (!one) bySize.forEach(r => map.hasLayer(r.dot) && r.dot.bringToFront());
      spread();
    }
    const home = animate => map.fitBounds(bounds, { animate: animate && !calm });

    function pick(i) {
      const r = slides[i], phone = innerWidth < 600;
      if (picked < 0) back = [map.getCenter(), map.getZoom()];
      picked = i; card.innerHTML = details(r); card.hidden = false; card.scrollTop = 0; stage.classList.add('open');
      map.invalidateSize({ animate: false }); paint();
      const H = stage.clientHeight, b = r.g ? L.latLngBounds([...r.g.o, ...(r.ski || [])]) : L.latLng(r.ll).toBounds(120);
      map.fitBounds(b.pad(0.4), { maxZoom: tiles ? 17.5 : 16.5, animate: !calm, paddingTopLeft: [16, 16], paddingBottomRight: phone ? [16, H * 0.62 + 12] : [Math.min(410, stage.clientWidth * 0.6), 16] });
      card.focus({ preventScroll: true });
    }
    function close() {
      if (picked < 0) return;
      picked = -1; card.hidden = true; stage.classList.remove('open');
      map.invalidateSize({ animate: false }); paint(); map.setView(...back, { animate: !calm });
    }
    function enlarge(k) {
      const ph = slides[picked].ph, p = ph[k];
      big.innerHTML = `${frame(p, q => `min(96vw, calc(80vh * ${q.toFixed(3)}))`)}<p>${caption(p)}</p><nav>${ph.length > 1 ? `<button type="button" data-go="${(k + 1) % ph.length}">Next photo</button>` : ''}<button type="button" data-go="x" autofocus>Close</button></nav>`;
      if (!big.open) big.showModal();
    }
    function filter() {
      close();
      const v = k => $(`[data-f=${k}]`).value;
      shown = slides.filter(r => sizeNum(r) >= +v('s') && (!v('k') || r.k === v('k')) && (!v('ph') || (r.ph || []).length));
      $('.avh-count').textContent = shown.length === slides.length ? `${slides.length} slides` : `${shown.length} of ${slides.length} slides`;
      paint();
    }

    card.addEventListener('click', e => { if (e.target.closest('.avh-x')) close(); const p = e.target.closest('[data-photo]'); if (p) enlarge(+p.dataset.photo); });
    // A photo CAIC no longer serves: drop it and its caption
    card.addEventListener('error', e => { const b = e.target.closest?.('.avh-photo'); if (b) { b.nextElementSibling?.remove(); b.remove(); } }, true);
    big.addEventListener('click', e => { const g = e.target.closest('[data-go]')?.dataset.go; if (g === 'x' || e.target === big) big.close(); else if (g) enlarge(+g); });
    root.addEventListener('keydown', e => { if (e.key === 'Escape' && !big.open) close(); });
    root.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
      picked >= 0 && close(); view = b.dataset.view;
      root.querySelectorAll('[data-view]').forEach(x => x.setAttribute('aria-pressed', x === b)); paint();
    }));

    root.querySelectorAll('[data-f]').forEach(s => s.addEventListener('change', filter));
    home(false); map.on('zoomend', spread); filter();
    return { map, slides };
  }
  return { mount };
})();
