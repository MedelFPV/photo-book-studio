/* Photo Book Studio — layout engine.
   Collage designs for one page (or a whole spread), and the Layout tools: Less, More, Shuffle, pick a design.
   Every change keeps the item ids, so the editor can animate each frame from its old place to its new place.
   Loaded after app.js (shares book, cur, sel, lib, fillCrop, sides, uid ...). */
'use strict';

/* ---------------- photo size helpers ---------------- */
function photoWH(p) {               // pixel size of the photo as shown (90° / 270° rotation swaps w and h)
  const L = libLookup(p && p.file);
  let d = L ? [L.w, L.h] : (p && p.iw && p.ih ? [p.iw, p.ih] : null);
  if (d && p.rot && p.rot % 180) d = [d[1], d[0]];
  return d;
}
const photoDims = photoWH;
function fitCrop(iw, ih, fw, fh) {   // the whole photo inside the frame (bars on two sides)
  const ia = iw / ih, fa = fw / fh;
  if (ia > fa) { const h = ia / fa; return { x: 0, y: -(h - 1) / 2, w: 1, h }; }
  const w = fa / ia; return { x: -(w - 1) / 2, y: 0, w, h: 1 };
}
function cropFor(it, focus, zoom) {   // new crop after the frame or the photo changed
  const p = it.photo; const d = photoWH(p); if (!d) return;
  if (p.fit) { p.crop = fitCrop(d[0], d[1], it.w, it.h); return; }
  const c = p.crop;
  const f = focus || (c && c.w <= 1 && c.h <= 1 ? [c.x + c.w / 2, c.y + c.h / 2] : [0.5, 0.5]);
  p.crop = fillCrop(d[0], d[1], it.w, it.h, f[0], f[1], Math.max(1, zoom || 1));
}
function zoomOf(it) { const p = it.photo; const d = photoWH(p); if (!d || !p.crop) return 1; const b = fillCrop(d[0], d[1], it.w, it.h); return b.w / p.crop.w; }

/* ---------------- sides of a sheet ---------------- */
function sideOf(s, it) {
  const sd = sides(s); const cx = it.x + it.w / 2;
  if (it.x < sd.L[1] - 1 && it.x + it.w > sd.R[0] + 1) return 'both';
  return cx < sd.L[1] ? 'L' : 'R';
}
function contentBox(s, side, margin) {
  const m = margin; const sd = sides(s);
  if (side === 'spread') return { x: m, y: m, w: s.w - 2 * m, h: s.h - 2 * m };
  const [x0, x1] = sd[side];
  return { x: x0 + m, y: m, w: x1 - x0 - 2 * m, h: s.h - 2 * m };
}
/* the page parts that get their own Layout bar: left page, right page, or the whole spread when a photo crosses the middle */
function layoutParts(s) {
  const ph = s.items.filter(i => i.type === 'photo');
  if (ph.some(i => sideOf(s, i) === 'both')) return ['spread'];
  const out = [];
  if (!s.firstSingle) out.push('L');
  if (!s.lastSingle) out.push('R');
  return out;
}
function partPhotos(s, part) {
  return s.items.filter(i => i.type === 'photo' && (part === 'spread' || sideOf(s, i) === part))
    .sort((p, q) => (Math.abs(p.y - q.y) > 5 ? p.y - q.y : p.x - q.x));
}
const partName = p => ({ L: 'left page', R: 'right page', spread: 'spread' }[p] || p);

/* ---------------- collage designs ---------------- */
function partitions(n, maxParts) {
  const out = [];
  const rec = (left, acc) => { if (!left) { out.push(acc.slice()); return; } if (acc.length >= maxParts) return; for (let k = 1; k <= left; k++) { acc.push(k); rec(left - k, acc); acc.pop(); } };
  rec(n, []); return out;
}
/* photos in rows; every row as wide as the box; rows scaled to fill the height. Returns the best few row splits. */
function justifyRowsAll(ars, box, gap, noCrop) {
  const n = ars.length; const res = [];
  const parts = n <= 12 ? partitions(n, Math.min(n, 5)) : null;
  const tryRows = rows => {
    let i = 0; const rh = [];
    for (const k of rows) { const sum = ars.slice(i, i + k).reduce((a, b) => a + b, 0); rh.push((box.w - gap * (k - 1)) / sum); i += k; }
    const nat = rh.reduce((a, b) => a + b, 0), avail = box.h - gap * (rows.length - 1);
    if (avail <= 0) return;
    const sc = avail / nat; const hs = rh.map(h => h * sc);
    const cost = Math.abs(Math.log(sc)) * 2 + Math.log(Math.max(...hs) / Math.min(...hs)) * 0.4 + (rows.some(k => k > 4) ? 0.25 : 0) + (noCrop ? Math.max(0, Math.log(1 / Math.min(1, sc))) * 0.5 : 0);
    res.push({ cost, rows, rh, sc });
  };
  if (parts) parts.forEach(tryRows);
  else { const per = Math.ceil(Math.sqrt(n * box.w / box.h / (ars.reduce((a, b) => a + b, 0) / n))); const rows = []; for (let k = n; k > 0; k -= per) rows.push(Math.min(per, k)); tryRows(rows); }
  res.sort((a, b) => a.cost - b.cost);
  return res.map(best => {
    const out = []; let y = box.y, i = 0;
    const k = noCrop ? Math.min(1, best.sc) : 1;
    const totalH = noCrop ? (best.rh.reduce((a, b) => a + b, 0) * k + gap * (best.rows.length - 1)) : box.h;
    if (noCrop) y = box.y + (box.h - totalH) / 2;
    best.rows.forEach((cnt, r) => {
      const h = noCrop ? best.rh[r] * k : best.rh[r] * best.sc;
      const rowW = noCrop ? (box.w - gap * (cnt - 1)) * k + gap * (cnt - 1) : box.w;
      let x = box.x + (box.w - rowW) / 2;
      for (let j = 0; j < cnt; j++, i++) { const w = noCrop ? ars[i] * best.rh[r] * k : ars[i] * best.rh[r]; out.push({ x, y, w, h }); x += w + gap; }
      y += h + gap;
    });
    return { frames: out, cost: best.cost };
  });
}
function justifyRows(ars, box, gap, noCrop) { return justifyRowsAll(ars, box, gap, noCrop)[0] || null; }
const flipT = f => ({ x: f.y, y: f.x, w: f.h, h: f.w });
function justifyCols(ars, box, gap, noCrop) {
  const b = justifyRows(ars.map(v => 1 / v), flipT(box), gap, noCrop);
  if (b) b.frames = b.frames.map(flipT); return b;
}
function justify(ars, box, gap, noCrop) {
  const a = justifyRows(ars, box, gap, noCrop), b = justifyCols(ars, box, gap, noCrop);
  return !b || (a && a.cost <= b.cost + 0.02) ? a.frames : b.frames;
}
function gridFrames(n, box, gap, ars, cols) {
  const med = ars.slice().sort((a, b) => a - b)[Math.floor(n / 2)] || 1.5;
  let best = null;
  for (let c = 1; c <= n; c++) {
    if (cols && c !== cols) continue;
    const r = Math.ceil(n / c); const cw = (box.w - gap * (c - 1)) / c, ch = (box.h - gap * (r - 1)) / r;
    const cost = Math.abs(Math.log(cw / ch / med)) + (r * c - n) * 0.3;
    if (!best || cost < best.cost) best = { c, r, cw, ch, cost };
  }
  const out = []; const { c, r, ch } = best;
  for (let row = 0; row < r; row++) {
    const cnt = Math.min(c, n - row * c); const cw = (box.w - gap * (cnt - 1)) / cnt;
    for (let j = 0; j < cnt; j++) out.push({ x: box.x + j * (cw + gap), y: box.y + row * (ch + gap), w: cw, h: ch });
  }
  return out;
}
/* one big photo + the rest. where: left | right | top | bottom */
function heroFrames(ars, box, gap, noCrop, where = 'auto', share = 0.6) {
  if (ars.length === 1) return [{ ...box }];
  if (where === 'auto') where = box.w >= box.h ? 'left' : 'top';
  const horiz = where === 'left' || where === 'right';
  const big = horiz ? (box.w - gap) * share : (box.h - gap) * share;
  let hero, rest;
  if (where === 'left') { hero = { x: box.x, y: box.y, w: big, h: box.h }; rest = { x: box.x + big + gap, y: box.y, w: box.w - big - gap, h: box.h }; }
  if (where === 'right') { rest = { x: box.x, y: box.y, w: box.w - big - gap, h: box.h }; hero = { x: rest.x + rest.w + gap, y: box.y, w: big, h: box.h }; }
  if (where === 'top') { hero = { x: box.x, y: box.y, w: box.w, h: big }; rest = { x: box.x, y: box.y + big + gap, w: box.w, h: box.h - big - gap }; }
  if (where === 'bottom') { rest = { x: box.x, y: box.y, w: box.w, h: box.h - big - gap }; hero = { x: box.x, y: rest.y + rest.h + gap, w: box.w, h: big }; }
  const r = ars.slice(1);
  const sub = horiz ? (justifyCols(r, rest, gap, noCrop) || {}).frames : (justifyRows(r, rest, gap, noCrop) || {}).frames;
  return [hero, ...(sub || gridFrames(r.length, rest, gap, r))];
}
/* two equal halves, each its own little collage */
function splitFrames(ars, box, gap, vertical) {
  const k = Math.ceil(ars.length / 2);
  const a = vertical ? { x: box.x, y: box.y, w: (box.w - gap) / 2, h: box.h } : { x: box.x, y: box.y, w: box.w, h: (box.h - gap) / 2 };
  const b = vertical ? { x: a.x + a.w + gap, y: box.y, w: a.w, h: box.h } : { x: box.x, y: a.y + a.h + gap, w: box.w, h: a.h };
  return [...justify(ars.slice(0, k), a, gap), ...justify(ars.slice(k), b, gap)];
}
function customFrames(frames, box, gap) {
  return frames.map(f => {
    const [a, b, c, d] = Array.isArray(f) ? f : [f.x, f.y, f.w, f.h];
    const gl = a > 0.001 ? gap / 2 : 0, gr = a + c < 0.999 ? gap / 2 : 0, gt = b > 0.001 ? gap / 2 : 0, gb = b + d < 0.999 ? gap / 2 : 0;
    return { x: box.x + a * box.w + gl, y: box.y + b * box.h + gt, w: c * box.w - gl - gr, h: d * box.h - gt - gb };
  });
}
/* all designs for these photos (ars = width/height of each photo, in order). Each: {key, name, frames} */
function designList(ars, box, gap) {
  const n = ars.length; const out = [];
  const add = (key, name, frames) => { if (frames && frames.length === n && frames.every(f => f.w > 4 && f.h > 4)) out.push({ key, name, frames }); };
  if (!n) return out;
  if (n === 1) {
    add('full', 'Full', [{ ...box }]);
    const a = ars[0], ba = box.w / box.h; const w = a > ba ? box.w : box.h * a, h = a > ba ? box.w / a : box.h;
    add('whole', 'Whole photo', [{ x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h }]);
    const inset = Math.min(box.w, box.h) * 0.12; add('inset', 'With border', [{ x: box.x + inset, y: box.y + inset, w: box.w - 2 * inset, h: box.h - 2 * inset }]);
    return out;
  }
  justifyRowsAll(ars, box, gap).slice(0, 3).forEach((r, k) => add('rows' + k, k ? 'Rows ' + (k + 1) : 'Rows', r.frames));
  const c = justifyCols(ars, box, gap); if (c) add('cols', 'Columns', c.frames);
  add('grid', 'Grid', gridFrames(n, box, gap, ars));
  for (const w of ['left', 'top', 'right', 'bottom']) add('hero-' + w, 'Big photo ' + w, heroFrames(ars, box, gap, false, w, n === 2 ? 0.62 : 0.58));
  if (n >= 3) { add('split-v', 'Two halves', splitFrames(ars, box, gap, true)); add('split-h', 'Two halves', splitFrames(ars, box, gap, false)); }
  if (n >= 4) add('hero2', 'Big + small', heroFrames(ars, box, gap, false, box.w >= box.h ? 'top' : 'left', 0.5));
  const seen = new Set();   // drop look-alikes
  return out.filter(d => { const sig = sigOf(d.frames, box); if (seen.has(sig)) return false; seen.add(sig); return true; });
}
function sigOf(frames, box) { return frames.map(f => [f.x - box.x, f.y - box.y, f.w, f.h].map(v => Math.round(v / 4)).join(',')).sort().join('|'); }

/* ---------------- apply a design to a page part ---------------- */
/* ---------------- margins + gaps of one page part ----------------
   Read from the photos on the page (so the panel shows what you see), else the values last set for that part,
   else the book defaults. Shuffle / More / Less / Layouts keep them. */
function partRange(s, part) { return part === 'spread' ? [0, s.w] : sides(s)[part]; }
const half = v => Math.round(v * 2) / 2;
function measureSpacing(s, part) {
  const fs = partPhotos(s, part).filter(f => !f.rot); if (!fs.length) return null;
  const [x0, x1] = partRange(s, part); const b = bbox(fs);
  const margin = Math.max(0, half(Math.min(b.x - x0, b.y, x1 - (b.x + b.w), s.h - (b.y + b.h))));
  let gap = Infinity;
  for (const a of fs) for (const c of fs) {
    if (a === c) continue;
    const oy = Math.min(a.y + a.h, c.y + c.h) - Math.max(a.y, c.y), ox = Math.min(a.x + a.w, c.x + c.w) - Math.max(a.x, c.x);
    if (oy > 2) { const g = c.x - (a.x + a.w); if (g > -0.6) gap = Math.min(gap, g); }
    if (ox > 2) { const g = c.y - (a.y + a.h); if (g > -0.6) gap = Math.min(gap, g); }
  }
  return { margin, gap: gap === Infinity ? null : Math.max(0, half(gap)) };
}
function spacingOf(s, part) {
  const st = (s.spacing || {})[part] || {}; const m = measureSpacing(s, part) || {};
  return { margin: m.margin ?? st.margin ?? book.defaults.margin, gap: m.gap ?? st.gap ?? book.defaults.gap };
}
function keepSpacing(s, part, sp) { s.spacing = s.spacing || {}; s.spacing[part] = { margin: sp.margin, gap: sp.gap }; }
function partBox(s, part, sp) { return contentBox(s, part, (sp || spacingOf(s, part)).margin); }
function arsOf(srcs) { return srcs.map(x => { const d = x.L ? [x.L.w, x.L.h] : photoWH(x.photo || x); return d ? d[0] / d[1] : 1.5; }); }
/* put items (kept, so their ids stay) into frames, in the given order */
function placeItems(items, frames) {
  items.forEach((it, k) => {
    const f = frames[k]; const z = zoomOf(it);
    Object.assign(it, { x: f.x, y: f.y, w: f.w, h: f.h, rot: 0 });
    if (it.photo && it.photo.file) cropFor(it, null, z > 1.01 ? z : 1);
  });
}
function currentSig(s, part) { return sigOf(partPhotos(s, part), partBox(s, part)); }
function shuffleArr(a) { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }

/* how much the photos must be cropped to fill these frames (0 = not at all), weighted by frame area */
function cropCost(frames, ars) {
  const A = frames.reduce((a, f) => a + f.w * f.h, 0) || 1;
  return frames.reduce((c, f, k) => c + Math.abs(Math.log(f.w / f.h / ars[k])) * f.w * f.h, 0) / A;
}
const lastShuffle = new Map();   // sheet+part -> last design key, so the next Shuffle looks different
/* Shuffle: a different collage. Tries many photo orders x designs, keeps the ones with little crop, picks one at random. */
function layoutShuffle(s, part) {
  const items = partPhotos(s, part); if (!items.length) return 'No photos on this page.';
  const sp = spacingOf(s, part); keepSpacing(s, part, sp);
  const box = partBox(s, part, sp); const nowGeo = sigOf(items, box); const nowOrder = items.map(x => x.id).join();
  const cands = [];
  for (let t = 0; t < (items.length > 1 ? 16 : 1); t++) {
    const order = t === 0 ? items : shuffleArr(items); const ars = arsOf(order);
    for (const d of designList(ars, box, sp.gap)) {
      const geo = sigOf(d.frames, box);
      if (geo === nowGeo && order.map(x => x.id).join() === nowOrder) continue;
      cands.push({ d, order, geo, cost: cropCost(d.frames, ars) });
    }
  }
  if (!cands.length) return 'No other layout for this page.';
  const min = Math.min(...cands.map(c => c.cost));
  let good = cands.filter(c => c.cost <= min + 0.4);
  const key = s.id + part, last = lastShuffle.get(key);
  const fam = c => c.d.name.replace(/ \d+$/, '');
  const fresh = good.filter(c => c.geo !== nowGeo && fam(c) !== last); if (fresh.length) good = fresh;
  const styles = [...new Set(good.map(fam))]; const style = styles[Math.floor(Math.random() * styles.length)]; good = good.filter(c => fam(c) === style);   // every style has the same chance
  const pick = good[Math.floor(Math.random() * good.length)];
  lastShuffle.set(key, fam(pick));
  placeItems(pick.order, pick.d.frames);
  return `${partName(part)}: ${pick.d.name.toLowerCase()} · ${items.length} photo${items.length > 1 ? 's' : ''}`;
}
/* More: one more photo frame (empty, or with the photo given) */
function layoutMore(s, part, file) {
  const items = partPhotos(s, part); const sp = spacingOf(s, part); keepSpacing(s, part, sp);
  const it = { id: uid(), type: 'photo', x: 0, y: 0, w: 10, h: 10, rot: 0, photo: { file: null } };
  if (file) { const L = libLookup(file); if (L) it.photo = { file: L.rel }; }
  s.items.push(it);
  const all = [...items, it]; const box = partBox(s, part, sp);
  const d = designList(arsOf(all), box, sp.gap)[0];
  placeItems(all, d.frames); if (it.photo.file) cropFor(it);
  return { msg: `${partName(part)}: ${all.length} photo frames`, id: it.id };
}
/* Less: one frame fewer (an empty frame first, else the smallest photo). The photo stays in the library. */
function layoutLess(s, part, id) {
  const items = partPhotos(s, part); if (!items.length) return 'No photo frames on this page.';
  const sp = spacingOf(s, part); keepSpacing(s, part, sp);
  let gone = id ? items.find(x => x.id === id) : null;
  if (!gone) gone = items.find(x => !(x.photo && (x.photo.file || x.photo.placeholder))) || items.slice().sort((a, b) => a.w * a.h - b.w * b.h)[0];
  s.items = s.items.filter(x => x !== gone); if (sel === gone.id) sel = null;
  const rest = items.filter(x => x !== gone);
  if (rest.length) placeItems(rest, designList(arsOf(rest), partBox(s, part, sp), sp.gap)[0].frames);
  return `${partName(part)}: ${rest.length} photo frame${rest.length === 1 ? '' : 's'}`;
}
/* a design picked by key (Layouts panel) */
function layoutApply(s, part, key) {
  const items = partPhotos(s, part); if (!items.length) return 'No photos on this page.';
  const sp = spacingOf(s, part); keepSpacing(s, part, sp);
  const box = partBox(s, part, sp); const d = designList(arsOf(items), box, sp.gap).find(x => x.key === key);
  if (!d) return 'That design does not fit these photos.';
  placeItems(items, d.frames); return `${partName(part)}: ${d.name.toLowerCase()}`;
}

/* new margin / gap for a part, same collage (photos keep order and shape). Falls back to the closest design. */
function respace(s, part, margin, gap) {
  const sp = { margin: Math.max(0, margin), gap: Math.max(0, gap) }; keepSpacing(s, part, sp);
  const items = partPhotos(s, part); if (!items.length) return 'saved for new photos';
  const [x0, x1] = partRange(s, part); const box = { x: x0 + sp.margin, y: sp.margin, w: x1 - x0 - 2 * sp.margin, h: s.h - 2 * sp.margin };
  const fs = items.filter(f => !f.rot); const out = [];
  if (fs.length === items.length && lay(fs, box, out, fs.length > 1 ? sp.gap : 0)) { for (const [f, t] of out) { const ow = f.w, oh = f.h; Object.assign(f, t); refit(f, ow, oh); } return 'margins and gaps set'; }
  const now = sigOf(items, bbox(items)); const ds = designList(arsOf(items), box, sp.gap);
  placeItems(items, (ds.find(d => sigOf(d.frames, bbox(d.frames)) === now) || ds[0]).frames); return 'margins and gaps set (new layout)';
}

/* ---------------- animation: every frame glides from its old place to the new one ---------------- */
function itemsSnapshot(s) { const m = new Map(); s.items.forEach(it => m.set(it.id, JSON.parse(JSON.stringify(it)))); return m; }
function animateFrom(before) {
  const sh = $('#sheet'); if (!sh || !before) return; const s = sheet();
  const live = new Set(s.items.map(i => i.id));
  $$('#sheet > .item').forEach(el => {
    const old = before.get(el.dataset.id);
    if (!old) { el.classList.add('pop-in'); return; }
    const o = itemEl(old, s, zoom, false); const oi = o.querySelector('img'), ni = el.querySelector('img');
    const keys = ['left', 'top', 'width', 'height', 'transform'];
    const now = keys.map(k => el.style[k]), nowImg = ni ? keys.map(k => ni.style[k]) : null;
    if (keys.every((k, j) => o.style[k] === now[j])) return;
    keys.forEach(k => el.style[k] = o.style[k]); if (ni && oi) keys.forEach(k => ni.style[k] = oi.style[k]);
    void el.offsetWidth;
    el.classList.add('glide');
    keys.forEach((k, j) => el.style[k] = now[j]); if (ni && nowImg) keys.forEach((k, j) => ni.style[k] = nowImg[j]);
    setTimeout(() => el.classList.remove('glide'), 520);
  });
  for (const [id, old] of before) if (!live.has(id)) {   // removed frames fade out
    const g = itemEl(old, s, zoom, false); g.classList.add('ghost'); g.style.zIndex = 8000; sh.appendChild(g); setTimeout(() => g.remove(), 420);
  }
  if (typeof drawSelection === 'function') setTimeout(drawSelection, 0);
}

/* ---------------- small mini-map of a design (Layouts panel) ---------------- */
function designSVG(frames, box, w = 96) {
  const k = w / box.w, h = box.h * k;
  return `<svg viewBox="0 0 ${w} ${r1(h)}" width="${w}" height="${r1(h)}">${frames.map(f => `<rect x="${r1((f.x - box.x) * k)}" y="${r1((f.y - box.y) * k)}" width="${r1(Math.max(1, f.w * k))}" height="${r1(Math.max(1, f.h * k))}" rx="1.5"/>`).join('')}</svg>`;
}
