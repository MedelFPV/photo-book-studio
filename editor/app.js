/* Photo Book Studio — an offline photobook editor that runs in Chrome.
   Units: millimetres everywhere in the book model. Screen = mm * zoom.
   Files: app.js (editor), layout.js (collage designs + Less / More / Shuffle + animation), live.js (link to Claude). */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const PT_MM = 25.4 / 72;
const BRIDGE_URL = 'http://127.0.0.1:8799';
const icon = (id, cls = '') => `<svg viewBox="0 0 24 24" class="ic ${cls}"><use href="#i-${id}"/></svg>`;

/* ---------- state ---------- */
let book = null;
let cur = 0;                 // current sheet index
let sel = null;              // selected item id
let cropMode = false;        // moving the photo inside its frame
let zoom = 2.4;              // px per mm
let snapOn = true;
let swapFrom = null;         // {sid, id} while choosing the second photo of a swap
let dragging = false;
let layPart = null;          // page part shown in the Layouts tab
const lib = new Map();       // filename -> {url, thumb, w, h, name, rel}
let undoStack = [], redoStack = [];
let fileHandle = null;
const libView = { q: '', f: 'all' };

/* ---------- book helpers ---------- */
function newBook(title = 'New photobook', W = 210, H = 297, pages = 40, spine = 10) {
  const b = { app: 'photo-book-studio', version: 1, title, pageW: W, pageH: H, defaults: { margin: 10, gap: 4 }, sheets: [] };
  b.sheets.push(makeSheet('cover', 'cover', 2 * W + spine, H, spine));
  const p1 = makeSheet('spread', 'page 1', 2 * W, H); p1.firstSingle = true; b.sheets.push(p1);
  for (let p = 2; p < pages; p += 2) b.sheets.push(makeSheet('spread', '', 2 * W, H));
  const last = makeSheet('spread', '', 2 * W, H); last.lastSingle = true; b.sheets.push(last);
  return b;
}
function makeSheet(kind, label, w, h, spine) {
  return { id: uid(), kind, label, w, h, spine: spine || 0, background: { color: '#ffffff', image: null }, items: [] };
}
const sheet = () => book.sheets[cur];
const findItem = id => sheet().items.find(i => i.id === id);
function sides(s) { // page halves in mm
  if (s.kind === 'cover') { const half = (s.w - s.spine) / 2; return { L: [0, half], R: [half + s.spine, s.w] }; }
  return { L: [0, s.w / 2], R: [s.w / 2, s.w] };
}
function relabel() {
  let p = 1;
  book.sheets.forEach((s, i) => {
    if (s.kind === 'cover') { s.label = 'cover'; return; }
    if (i === 1 && s.firstSingle) { s.label = 'page 1'; p = 2; return; }
    if (s.lastSingle) { s.label = 'page ' + p; p += 1; return; }
    s.label = `page ${p}-${p + 1}`; p += 2;
  });
}

/* ---------- undo ---------- */
function snapshot() { undoStack.push(JSON.stringify(book)); if (undoStack.length > 150) undoStack.shift(); redoStack = []; autosave(); }
function restore(json) { book = JSON.parse(json); cur = Math.min(cur, book.sheets.length - 1); sel = null; cropMode = false; }
function undo() { if (!undoStack.length) return; const before = itemsSnapshot(sheet()); const sid = sheet().id; redoStack.push(JSON.stringify(book)); restore(undoStack.pop()); renderAll(); if (sheet().id === sid) animateFrom(before); autosave(); }
function redo() { if (!redoStack.length) return; const before = itemsSnapshot(sheet()); const sid = sheet().id; undoStack.push(JSON.stringify(book)); restore(redoStack.pop()); renderAll(); if (sheet().id === sid) animateFrom(before); autosave(); }
let saveTimer = null;
function autosave() { if (typeof PBS !== 'undefined' && PBS.render) return; clearTimeout(saveTimer); saveTimer = setTimeout(() => { try { localStorage.setItem('pbs-autosave', JSON.stringify(book)); } catch (e) {} }, 600); if (typeof autosaveDisk === 'function') autosaveDisk(); }

/* one user action: undo step + redraw, frames glide to their new place */
function act(fn, msg) {
  const before = itemsSnapshot(sheet()); snapshot();
  const r = fn(); const m = typeof r === 'string' ? r : r && r.msg || msg;
  renderSheet(); animateFrom(before); renderStrip(); renderInspector(); renderLibrary(); renderLayouts();
  if (m) toast(m);
  return r;
}

/* ---------- photo library ---------- */
function libLookup(name) {
  if (!name) return null;
  if (lib.has(name)) return lib.get(name);
  const base = String(name).split(/[\\/]/).pop().toLowerCase();
  for (const v of lib.values()) if (v.name.toLowerCase() === base) return v;
  const stem = base.replace(/\.[^.]+$/, '');
  for (const v of lib.values()) if (v.name.toLowerCase().replace(/\.[^.]+$/, '') === stem) return v;
  return null;
}
async function addFiles(files) {
  const imgs = [...files].filter(f => /\.(jpe?g|png|webp|gif|heic|heif|avif|tiff?)$/i.test(f.name));
  setStatus(`Loading ${imgs.length} photos…`);
  let heic = 0;
  for (const f of imgs) {
    const url = URL.createObjectURL(f);
    const rel = f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name;
    const dim = await imgSize(url);
    if (!dim) { heic++; continue; }
    lib.set(rel, { url, w: dim[0], h: dim[1], name: f.name, rel, file: f });
  }
  setStatus(`${lib.size} photos loaded` + (heic ? ` · ${heic} could not open (HEIC: run convert-heic.command, or use the live app)` : ''));
  renderLibrary(); renderSheet(); renderStrip(); renderInspector(); renderLayouts();
  makeThumbs();
}
/* small copies of each photo for the page strip and the library */
let thumbBusy = false, stripTimer = null;
function stripSoon() { clearTimeout(stripTimer); stripTimer = setTimeout(() => { renderStrip(); renderLibrary(); }, 250); }
async function makeThumbs() {
  if (thumbBusy) return; thumbBusy = true;
  try {
    for (const L of lib.values()) {
      if (L.thumb || !L.file) continue;
      try {
        const k = Math.min(1, 360 / Math.max(L.w, L.h));
        const bm = await createImageBitmap(L.file, { resizeWidth: Math.max(1, Math.round(L.w * k)), resizeHeight: Math.max(1, Math.round(L.h * k)), resizeQuality: 'medium' });
        const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height;
        c.getContext('2d').drawImage(bm, 0, 0); bm.close();
        const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
        if (blob) { L.thumb = URL.createObjectURL(blob); stripSoon(); }
      } catch (e) { L.thumb = L.url; }
    }
  } finally { thumbBusy = false; }
  if ([...lib.values()].some(L => !L.thumb && L.file)) makeThumbs();
}
function imgSize(url) {
  return new Promise(res => { const im = new Image(); im.onload = () => res([im.naturalWidth, im.naturalHeight]); im.onerror = () => res(null); im.src = url; });
}

/* ---------- crop math (crop = visible part of the image, as fractions 0..1; above 1 = whole photo with bars) ---------- */
function fillCrop(iw, ih, fw, fh, cx = 0.5, cy = 0.5, z = 1) {
  const ia = iw / ih, fa = fw / fh;
  let w = 1, h = 1;
  if (ia > fa) w = fa / ia; else h = ia / fa;
  w /= z; h /= z;
  const x = clamp(cx - w / 2, 0, 1 - w), y = clamp(cy - h / 2, 0, 1 - h);
  return { x, y, w, h };
}
function refit(it, oldW, oldH) { // keep zoom + centre after a frame resize
  const p = it.photo; if (!p || !p.crop) return;
  const d = photoWH(p) || [1000, 1000];
  if (p.fit) { p.crop = fitCrop(d[0], d[1], it.w, it.h); return; }
  const before = fillCrop(d[0], d[1], oldW, oldH);
  const z = before.w / p.crop.w || 1;
  p.crop = fillCrop(d[0], d[1], it.w, it.h, p.crop.x + p.crop.w / 2, p.crop.y + p.crop.h / 2, Math.max(1, z));
}
function dpiOf(it) {
  const p = it.photo; const L = libLookup(p && p.file); if (!L || !p.crop) return null; const d = photoWH(p);
  return Math.round(Math.min(d[0] * p.crop.w / (it.w / 25.4), d[1] * p.crop.h / (it.h / 25.4)));
}

/* ---------- rendering ---------- */
function setStatus(t) { $('#status').textContent = t; }
function renderAll() { relabel(); $('#bookTitle').value = book.title || ''; renderLibrary(); renderSheet(); renderStrip(); renderInspector(); renderLayouts(); }

function itemEl(it, s, scale, forPrint, small) {
  const d = document.createElement('div');
  d.className = 'item ' + it.type; d.dataset.id = it.id;
  Object.assign(d.style, { left: it.x * scale + 'px', top: it.y * scale + 'px', width: it.w * scale + 'px', height: it.h * scale + 'px', transform: it.rot ? `rotate(${it.rot}deg)` : '', opacity: it.opacity ?? 1 });
  if (it.type === 'photo') {
    const p = it.photo || {};
    const L = libLookup(p.file);
    const src = L ? (small && L.thumb || L.url) : (p.placeholder || null);
    if (!src) { d.classList.add('empty'); if (!forPrint && !small) d.innerHTML = icon('image') + '<span>Drop a photo</span>'; }
    else {
      if (!L) d.classList.add('placeholder');
      if (p.fit) d.classList.add('fit');
      const img = document.createElement('img');
      img.src = src;
      if (!L && p.placeholder) { // placeholder is already cropped to the frame
        Object.assign(img.style, { left: 0, top: 0, width: '100%', height: '100%' });
      } else {
        const c = p.crop || { x: 0, y: 0, w: 1, h: 1 };
        const W = it.w * scale / c.w, H = it.h * scale / c.h;        // the photo as shown (after rotation)
        let left = -c.x * W, top = -c.y * H, iw = W, ih = H; const r = ((p.rot || 0) % 360 + 360) % 360;
        if (r % 180) { iw = H; ih = W; left += (W - H) / 2; top += (H - W) / 2; }
        Object.assign(img.style, { width: iw + 'px', height: ih + 'px', left: left + 'px', top: top + 'px', transform: ((p.flip ? 'scaleX(-1) ' : '') + (r ? `rotate(${r}deg)` : '')).trim() });
      }
      d.appendChild(img);
      if (!forPrint && !small) {
        const tag = document.createElement('div'); tag.className = 'tag'; tag.textContent = p.file || (p.missing ? 'missing: ' + p.missing : p.slot ? 'slot ' + p.slot : ''); d.appendChild(tag);
        const dpi = dpiOf(it); if (dpi && dpi < 150) { const w = document.createElement('div'); w.className = 'lowres'; w.textContent = dpi + ' dpi'; d.appendChild(w); }
      }
    }
  } else if (it.type === 'text') {
    const t = it.text;
    Object.assign(d.style, { fontFamily: `"${t.font}"`, fontSize: t.sizePt * PT_MM * scale + 'px', color: t.color, textAlign: t.align, fontWeight: t.bold ? 700 : 400, fontStyle: t.italic ? 'italic' : 'normal', display: 'flex', flexDirection: 'column', justifyContent: t.valign === 'bottom' ? 'flex-end' : t.valign === 'middle' ? 'center' : 'flex-start' });
    const span = document.createElement('div'); span.textContent = t.content; d.appendChild(span);
  } else if (it.type === 'art') {
    const img = document.createElement('img'); img.src = it.art.src; if (it.art.flip) img.style.transform = 'scaleX(-1)'; d.appendChild(img);
  }
  return d;
}
function sheetBg(el, s) {
  el.style.background = s.background && s.background.color || '#fff';
  if (s.background && s.background.image) {
    const b = document.createElement('div'); b.className = 'bgimg'; b.style.backgroundImage = `url("${s.background.image}")`;
    if (s.background.side) { const sd = sides(s)[s.background.side]; Object.assign(b.style, { left: sd[0] / s.w * 100 + '%', right: (1 - sd[1] / s.w) * 100 + '%' }); }
    el.appendChild(b);
  }
}
function renderSheet() {
  const s = sheet(); const wrap = $('#sheetwrap');
  let host = $('#sheethost'); if (!host) { wrap.innerHTML = '<div id="sheethost"></div><div id="ptool"></div>'; host = $('#sheethost'); $('#ptool').addEventListener('mousedown', e => e.stopPropagation()); $('#ptool').addEventListener('click', onTool); }
  host.innerHTML = '';
  const el = document.createElement('div'); el.className = 'sheet'; el.id = 'sheet';
  Object.assign(el.style, { width: s.w * zoom + 'px', height: s.h * zoom + 'px' });
  sheetBg(el, s);
  s.items.forEach((it, i) => { const d = itemEl(it, s, zoom, false); d.style.zIndex = i + 1; if (swapFrom && swapFrom.id === it.id) d.classList.add('swapfrom'); el.appendChild(d); });
  if (s.kind === 'cover') { const sp = document.createElement('div'); sp.className = 'spine'; Object.assign(sp.style, { left: (s.w - s.spine) / 2 * zoom + 'px', width: s.spine * zoom + 'px' }); el.appendChild(sp); }
  else { const g = document.createElement('div'); g.className = 'gutter'; g.style.left = s.w / 2 * zoom + 'px'; el.appendChild(g); }
  const ov = document.createElement('div'); ov.id = 'overlay'; el.appendChild(ov);
  host.appendChild(el);
  // Layout bar above each page: Less · More · Shuffle
  for (const part of layoutParts(s)) {
    const sd = sides(s); const [a, b] = part === 'spread' ? [0, s.w] : sd[part]; const n = partPhotos(s, part).length;
    const bar = document.createElement('div'); bar.className = 'lbar'; bar.dataset.part = part; bar.style.left = (a + b) / 2 * zoom + 'px';
    bar.innerHTML = `<span class="lab">${part === 'spread' ? 'Spread' : s.kind === 'cover' ? (part === 'L' ? 'Back' : 'Front') : part === 'L' ? 'Left' : 'Right'}</span>
      <button class="ib" data-act="less" data-tip="One photo frame less" ${n ? '' : 'disabled'}>${icon('minus')}</button><span class="n" data-tip="Photo frames on this page">${n}</span>
      <button class="ib" data-act="more" data-tip="One photo frame more">${icon('plus')}</button>
      <button class="sh" data-act="shuffle" data-tip="A new collage with the same photos" ${n ? '' : 'disabled'}>${icon('shuffle')}Shuffle</button>
      <button class="ib ${spOpen === part ? 'on' : ''}" data-act="space" data-tip="Margins and gaps">${icon('pad')}</button>`;
    if (spOpen === part) {
      const sp = spacingOf(s, part); const pop = document.createElement('div'); pop.className = 'spop'; pop.dataset.part = part; pop.style.left = bar.style.left;
      pop.innerHTML = `<div class="row"><span>Margin</span><input type="range" min="0" max="40" step="0.5" data-k="margin" value="${sp.margin}"><div class="unit" data-u="mm"><input type="number" min="0" step="0.5" data-k="margin" value="${sp.margin}"></div></div>
        <div class="row"><span>Gap</span><input type="range" min="0" max="20" step="0.5" data-k="gap" value="${sp.gap}"><div class="unit" data-u="mm"><input type="number" min="0" step="0.5" data-k="gap" value="${sp.gap}"></div></div>
        <div class="hint">Margin = space to the page edge. Gap = space between photos. Shuffle, More and Less keep them.</div>`;
      host.appendChild(pop); bindSpacing(pop, () => [part]);
    }
    host.appendChild(bar);
  }
  drawSelection();
}
function onLayoutBar(e) {
  const b = e.target.closest('.lbar [data-act]'); if (!b || b.disabled) return;
  const part = b.closest('.lbar').dataset.part; const s = sheet(); layPart = part;
  if (b.dataset.act === 'space') { spOpen = spOpen === part ? null : part; renderSheet(); return; }
  if (b.dataset.act === 'shuffle') act(() => layoutShuffle(s, part));
  if (b.dataset.act === 'more') act(() => layoutMore(s, part));
  if (b.dataset.act === 'less') act(() => layoutLess(s, part, sel && partPhotos(s, part).some(x => x.id === sel) && !(findItem(sel).photo || {}).file ? sel : null));
}
function drawSelection() {
  const ov = $('#overlay'); if (!ov) return; ov.innerHTML = '';
  const it = sel && findItem(sel);
  if (it) {
    const b = document.createElement('div'); b.className = 'selbox' + (cropMode ? ' cropmode' : '');
    Object.assign(b.style, { left: it.x * zoom + 'px', top: it.y * zoom + 'px', width: it.w * zoom + 'px', height: it.h * zoom + 'px', transform: it.rot ? `rotate(${it.rot}deg)` : '' });
    if (!cropMode) for (const h of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) { const d = document.createElement('div'); d.className = 'handle ' + h; d.dataset.h = h; b.appendChild(d); }
    ov.appendChild(b);
  }
  drawTool();
}

/* live margin / gap inputs (page-bar popover and the right panel): every change re-spaces the page at once */
let spOpen = null, spPart = null;
function bindSpacing(root, parts) {
  let snap = false;
  for (const ev of ['mousedown', 'click', 'dblclick', 'wheel']) root.addEventListener(ev, e => e.stopPropagation());
  root.addEventListener('input', e => {
    const k = e.target.dataset.k; if (!k) return; const v = Math.max(0, parseFloat(e.target.value) || 0);
    if (!snap) { snapshot(); snap = true; }
    root.querySelectorAll(`[data-k="${k}"]`).forEach(x => { if (x !== e.target) x.value = v; });
    const s = sheet(); for (const part of parts()) { const sp = spacingOf(s, part); sp[k] = v; respace(s, part, sp.margin, sp.gap); }
    liveDraw(); clearTimeout(bindSpacing.t); bindSpacing.t = setTimeout(() => { snap = false; autosave(); renderStrip(); }, 600);
  });
}
function liveDraw() {   // redraw the page without rebuilding the inputs the user is typing in
  const host = $('#sheethost'); const keep = host && host.querySelector('.spop');
  if (keep) keep.remove(); const r = document.activeElement;
  renderSheet(); if (keep) { const fresh = $('#sheethost .spop'); if (fresh) fresh.replaceWith(keep); }
  if (r && r.isConnected) r.focus();
  const pk = $('#inspector .spcard'); if (pk && !pk.contains(document.activeElement)) renderInspector();
}

/* ---------- floating toolbar of the selected item ---------- */
function drawTool() {
  const t = $('#ptool'); if (!t) return;
  const it = sel && findItem(sel);
  if (!it || swapFrom) { t.classList.remove('on'); t.dataset.for = ''; return; }
  const b = (a, ic, tip, extra = '') => `<button class="ib ${extra}" data-a="${a}" data-tip="${tip}">${icon(ic)}</button>`;
  const sep = '<span class="sep"></span>';
  let h = '';
  if (it.type === 'photo') {
    const p = it.photo || {}; const has = !!libLookup(p.file); const any = has || !!p.placeholder;
    if (any) h += b('clear', 'imgx', 'Remove the photo (keep the frame)');
    h += b('swap', 'swap', 'Swap with another photo');
    if (has) {
      h += sep + b('zout', 'zout', 'Zoom out') + `<span class="zl">${p.fit ? 'Fit' : Math.round(zoomOf(it) * 100) + '%'}</span>` + b('zin', 'zin', 'Zoom in');
      h += b('fit', p.fit ? 'expand' : 'shrink', p.fit ? 'Fill the frame (crop)' : 'Fit the whole photo in the frame', p.fit ? 'on' : '');
      h += b('move', 'move', 'Move the photo inside the frame (or double-click)', cropMode ? 'on' : '');
      h += sep + b('rotl', 'rotl', 'Rotate left') + b('rotr', 'rotr', 'Rotate right') + b('mirror', 'mirror', 'Mirror', p.flip ? 'on' : '');
    }
    h += sep + b('del', 'trash', 'Delete the frame (Delete key)', 'danger');
  } else {
    if (it.type === 'text') { const al = it.text.align || 'left'; h += b('al-left', 'al', 'Align text left', al === 'left' ? 'on' : '') + b('al-center', 'ac', 'Align text centre', al === 'center' ? 'on' : '') + b('al-right', 'ar', 'Align text right', al === 'right' ? 'on' : '') + sep; }
    h += b('irotl', 'rotl', 'Rotate left (90°)') + b('irotr', 'rotr', 'Rotate right (90°)');
    if (it.type === 'art') h += b('mirror', 'mirror', 'Mirror', it.art.flip ? 'on' : '');
    h += b('hcenter', 'hc', 'Centre on the page (left to right)') + b('vcenter', 'vc', 'Centre on the page (top to bottom)') + sep;
    h += b('dup', 'copy', 'Duplicate') + b('front', 'front', 'Bring to front') + b('back', 'back', 'Send to back') + sep + b('del', 'trash', 'Delete (Delete key)', 'danger');
  }
  if (t.dataset.html !== h) { t.innerHTML = h; t.dataset.html = h; }
  t.classList.add('on'); t.style.visibility = dragging ? 'hidden' : '';
  const s = sheet(); const W = t.offsetWidth || 300;
  const ra = (it.rot || 0) * Math.PI / 180, bw = Math.abs(it.w * Math.cos(ra)) + Math.abs(it.h * Math.sin(ra)), bh = Math.abs(it.w * Math.sin(ra)) + Math.abs(it.h * Math.cos(ra));
  const top = it.y + it.h / 2 - bh / 2, bot = top + bh;   // the box as you see it (turned items too)
  let x = (it.x + it.w / 2) * zoom; x = clamp(x, W / 2 + 4, s.w * zoom - W / 2 - 4);
  let y = top * zoom - 52; if (y < 6) y = Math.min(bot * zoom + 10, s.h * zoom - 50); if (y < 6) y = 6;
  t.style.left = x + 'px'; t.style.top = y + 'px';
}
function onTool(e) {
  const b = e.target.closest('[data-a]'); if (!b) return; const it = sel && findItem(sel); if (!it) return;
  const a = b.dataset.a; const p = it.photo;
  const zoomBy = k => { const d = photoWH(p); if (!d) return; if (p.fit) { if (k > 1) { p.fit = false; p.crop = fillCrop(d[0], d[1], it.w, it.h); } return; }
    let z = zoomOf(it) * k; if (z < 0.999 && zoomOf(it) > 1.001) z = 1; if (z < 0.999) { p.fit = true; p.crop = fitCrop(d[0], d[1], it.w, it.h); return; }
    const c = p.crop; p.crop = fillCrop(d[0], d[1], it.w, it.h, c.x + c.w / 2, c.y + c.h / 2, clamp(z, 1, 8)); };
  switch (a) {
    case 'clear': act(() => { it.photo = { file: null }; }, 'Photo removed. The frame stays.'); break;
    case 'swap': swapFrom = { sid: sheet().id, id: it.id }; $('#stage').classList.add('swapping'); $('#swapBanner').classList.add('on'); renderSheet(); break;
    case 'zin': act(() => zoomBy(1.2)); break;
    case 'zout': act(() => zoomBy(1 / 1.2)); break;
    case 'fit': act(() => { p.fit = !p.fit; cropFor(it, [0.5, 0.5]); }); break;
    case 'move': cropMode = !cropMode; if (cropMode && p.fit) { snapshot(); p.fit = false; cropFor(it, [0.5, 0.5]); renderSheet(); } drawSelection(); renderInspector(); break;
    case 'rotl': case 'rotr': act(() => { p.rot = (((p.rot || 0) + (a === 'rotr' ? 90 : -90)) % 360 + 360) % 360; cropFor(it, [0.5, 0.5]); }); break;
    case 'mirror': act(() => { if (it.type === 'art') it.art.flip = !it.art.flip; else p.flip = !p.flip; }); break;
    case 'al-left': case 'al-center': case 'al-right': act(() => { it.text.align = a.slice(3); }); break;
    case 'irotl': case 'irotr': act(() => { let r = (it.rot || 0) + (a === 'irotr' ? 90 : -90); r = ((r % 360) + 540) % 360 - 180; it.rot = r === -180 ? 180 : r; }); break;
    case 'hcenter': act(() => { const s = sheet(); const sd = sides(s); const cx = it.x + it.w / 2; const side = s.kind === 'cover' && Math.abs(cx - s.w / 2) < s.spine ? null : cx < s.w / 2 ? 'L' : 'R';
      const [x0, x1] = side ? sd[side] : [0, s.w]; it.x = (x0 + x1) / 2 - it.w / 2; }, 'Centred on the page'); break;
    case 'vcenter': act(() => { it.y = sheet().h / 2 - it.h / 2; }, 'Centred on the page'); break;
    case 'dup': duplicateSel(); break;
    case 'front': act(() => { const arr = sheet().items; arr.push(arr.splice(arr.indexOf(it), 1)[0]); }); break;
    case 'back': act(() => { const arr = sheet().items; arr.unshift(arr.splice(arr.indexOf(it), 1)[0]); }); break;
    case 'del': deleteSel(); break;
  }
}
function endSwap() { swapFrom = null; $('#stage').classList.remove('swapping'); $('#swapBanner').classList.remove('on'); renderSheet(); }
function doSwap(targetId) {
  const sa = book.sheets.find(x => x.id === swapFrom.sid); const A = sa && sa.items.find(x => x.id === swapFrom.id); const B = findItem(targetId);
  if (!A || !B || A === B || B.type !== 'photo') { endSwap(); return; }
  swapFrom = null; $('#stage').classList.remove('swapping'); $('#swapBanner').classList.remove('on');
  act(() => { const pa = A.photo, pb = B.photo; A.photo = pb; B.photo = pa; for (const it of [A, B]) if (it.photo && it.photo.file) cropFor(it); }, 'Photos swapped');
  sel = B.id; drawSelection();
}

/* ---------- page strip ---------- */
function renderStrip() {
  const st = $('#thumbs'); st.innerHTML = '';
  book.sheets.forEach((s, i) => {
    const t = document.createElement('div'); t.className = 'thumb' + (i === cur ? ' active' : '');
    const k = 64 / s.h; const m = document.createElement('div'); m.className = 'mini';
    Object.assign(m.style, { width: s.w * k + 'px', height: s.h * k + 'px' });
    sheetBg(m, s);
    s.items.forEach((it, j) => { const d = itemEl(it, s, k, false, true); d.style.zIndex = j + 1; m.appendChild(d); });
    if (s.kind !== 'cover') { const g = document.createElement('div'); g.className = 'gutter'; g.style.left = s.w / 2 * k + 'px'; m.appendChild(g); }
    t.appendChild(m); const l = document.createElement('div'); l.textContent = s.label; t.appendChild(l);
    t.onclick = () => goSheet(i);
    st.appendChild(t);
  });
  const a = st.children[cur]; if (a) a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/* ---------- library ---------- */
function usedCounts() { const m = new Map(); for (const s of book.sheets) for (const it of s.items) if (it.type === 'photo' && it.photo && it.photo.file) { const L = libLookup(it.photo.file); if (L) m.set(L.rel, (m.get(L.rel) || 0) + 1); } return m; }
function renderLibrary() {
  const g = $('#libgrid'); g.innerHTML = '';
  const used = usedCounts(); const q = libView.q.toLowerCase();
  const arr = [...lib.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  let shown = 0;
  for (const L of arr) {
    const u = used.get(L.rel) || 0;
    if ((libView.f === 'unused' && u) || (libView.f === 'used' && !u) || (q && !L.rel.toLowerCase().includes(q))) continue;
    shown++;
    const d = document.createElement('div'); d.className = 'libitem' + (u ? ' used' : ''); d.dataset.used = u; d.draggable = true;
    d.style.backgroundImage = `url("${L.thumb || L.url}")`; d.title = `${L.rel}  ·  ${L.w}×${L.h} px\nDrag onto a frame. Double-click: put it in the selected frame.`;
    const n = document.createElement('div'); n.className = 'nm'; n.textContent = L.name; d.appendChild(n);
    d.addEventListener('dragstart', e => { e.dataTransfer.setData('text/pbs-photo', L.rel); e.dataTransfer.effectAllowed = 'copy'; });
    d.addEventListener('dblclick', () => placeInSelected(L));
    g.appendChild(d);
  }
  if (!lib.size) g.innerHTML = `<div class="empty-note">${icon('image')}<br>No photos yet.<br>Click <b>Open folder</b> to load a folder of photos.</div>`;
  else if (!shown) g.innerHTML = '<div class="empty-note">No photos match.</div>';
  $('#libcount').textContent = lib.size ? `${lib.size} photos · ${used.size} used · ${lib.size - used.size} not used` : '';
}
function placeInSelected(L) {
  const it = sel && findItem(sel);
  if (!it || it.type !== 'photo') { toast('Select a photo frame first, or drag the photo onto the page.'); return; }
  act(() => { it.photo = { file: L.rel }; cropFor(it); }, 'Photo placed');
}

/* ---------- layouts tab ---------- */
function renderLayouts() {
  const tab = $('#tabLayouts'); if (!tab || !tab.classList.contains('on') || !book) return;
  const s = sheet(); const parts = layoutParts(s);
  if (!parts.includes(layPart)) { const it = sel && findItem(sel); layPart = it && parts.includes(sideOf(s, it)) ? sideOf(s, it) : parts[parts.length - 1]; }
  $('#layPart').innerHTML = parts.map(p => `<button data-p="${p}" class="${p === layPart ? 'on' : ''}">${p === 'spread' ? 'Whole spread' : s.kind === 'cover' ? (p === 'L' ? 'Back cover' : 'Front cover') : p === 'L' ? 'Left page' : 'Right page'}</button>`).join('');
  const items = layPart ? partPhotos(s, layPart) : [];
  $('#layCount').textContent = `${items.length} photo${items.length === 1 ? '' : 's'}`;
  $('#layLess').disabled = !items.length; $('#layShuffle').disabled = !items.length; $('#layMore').disabled = !layPart;
  const g = $('#laygrid');
  if (!items.length) { g.innerHTML = '<div class="empty-note">This page has no photo frames.<br>Click <b>+</b> to add one, or drag photos onto the page.</div>'; return; }
  const sp = spacingOf(s, layPart); const box = partBox(s, layPart, sp); const now = sigOf(items, box);
  g.innerHTML = designList(arsOf(items), box, sp.gap).map(d => `<div class="design ${sigOf(d.frames, box) === now ? 'on' : ''}" data-k="${d.key}">${designSVG(d.frames, box, Math.min(104, 92 * box.w / box.h))}<span>${d.name}</span></div>`).join('');
}

/* ---------- inspector (right panel) ---------- */
const r1 = v => Math.round(v * 10) / 10;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const SWATCHES = ['#ffffff', '#f6f1e7', '#ece3d3', '#e9e6e1', '#1c1b1a', '#2f4858', '#5fa595', '#c9d8e4', '#f3d9d1', '#d8c3a5'];
const FONTS = ['Londrina Solid Black', 'Open Sans', 'Georgia', 'Helvetica Neue', 'Avenir Next', 'Futura', 'Didot', 'Snell Roundhand', 'Courier New'];
const num = (f, v, u, step = 0.5) => `<div class="field"><label>${f.label}</label><div class="unit" data-u="${u}"><input type="number" step="${step}" data-f="${f.k}" value="${r1(v)}"></div></div>`;
function renderInspector() {
  const p = $('#inspector'); const it = sel && findItem(sel); const s = sheet();
  let h = '';
  if (it) {
    if (it.type === 'photo') {
      const ph = it.photo || {}; const L = libLookup(ph.file); const dpi = dpiOf(it);
      h += `<div class="card"><h3>${icon('image')}Photo</h3>`;
      if (L) {
        const q = dpi < 150 ? ['Too low', 'var(--warn)'] : dpi < 200 ? ['OK', 'var(--amber)'] : dpi < 280 ? ['Good', 'var(--ok)'] : ['Perfect', 'var(--ok)'];
        h += `<div class="fileline"><div class="pv" style="background-image:url('${L.thumb || L.url}')"></div><div><div class="nm">${esc(L.name)}</div><div class="muted small">${L.w} × ${L.h} px${ph.rot ? ' · turned ' + ph.rot + '°' : ''}${ph.flip ? ' · mirrored' : ''}</div></div></div>
          <div class="qline"><span class="muted">Print quality</span><b style="color:${q[1]}">${dpi} dpi · ${q[0]}</b></div><div class="meter"><i style="width:${clamp(dpi / 300 * 100, 4, 100)}%;background:${q[1]}"></i></div>
          <div class="note">150 dpi is the minimum. 300 dpi is perfect.</div>`;
      } else if (ph.file) h += `<div class="note warn">${esc(ph.file)} is not loaded. Open its folder.</div>`;
      else if (ph.placeholder) h += `<div class="note warn">This frame shows an old low-resolution preview${ph.missing ? ` of "${esc(ph.missing)}"` : ''}. Drag a photo onto it.</div>`;
      else h += `<div class="note">Empty frame. Drag a photo from the left onto it, or double-click a photo in the list.</div>`;
      h += `</div>`;
    } else if (it.type === 'text') {
      const t = it.text;
      h += `<div class="card"><h3>${icon('text')}Text</h3><textarea id="tContent" rows="3" style="width:100%">${esc(t.content)}</textarea>
        <div class="fgrid" style="margin-top:8px"><div class="field" style="grid-column:1/-1"><label>Font</label><select id="tFont">${[...new Set([t.font, ...FONTS])].map(f => `<option ${f === t.font ? 'selected' : ''}>${esc(f)}</option>`).join('')}</select></div>
        <div class="field"><label>Size</label><div class="unit" data-u="pt"><input type="number" id="tSize" value="${r1(t.sizePt)}"></div></div>
        <div class="field"><label>Colour</label><div class="swatches"><input type="color" id="tColor" value="${t.color}"></div></div></div>
        <div class="seg" id="tAlign" style="margin-top:10px">${['left', 'center', 'right'].map(a => `<button data-v="${a}" class="${a === t.align ? 'on' : ''}">${a[0].toUpperCase() + a.slice(1)}</button>`).join('')}</div>
        <div class="seg" id="tStyle" style="margin-top:6px"><button data-v="bold" class="${t.bold ? 'on' : ''}"><b>Bold</b></button><button data-v="italic" class="${t.italic ? 'on' : ''}"><i>Italic</i></button></div></div>`;
    } else h += `<div class="card"><h3>${icon('image')}Artwork</h3><div class="note">${esc(baseName(it.art.src))}</div></div>`;
    h += `<div class="card"><h3>Size &amp; position</h3><div class="fgrid">
      ${num({ label: 'X', k: 'x' }, it.x, 'mm')}${num({ label: 'Y', k: 'y' }, it.y, 'mm')}${num({ label: 'Width', k: 'w' }, it.w, 'mm')}${num({ label: 'Height', k: 'h' }, it.h, 'mm')}${num({ label: 'Rotate', k: 'rot' }, it.rot || 0, '°', 1)}
      <div class="field"><label>Opacity</label><div class="unit" data-u="%"><input type="number" step="5" min="0" max="100" id="iOpac" value="${Math.round((it.opacity ?? 1) * 100)}"></div></div></div>
      ${it.type === 'photo' && libLookup(it.photo && it.photo.file) ? '<div class="btnrow" style="margin-top:10px"><button class="btn sm" id="bShape">Frame to photo shape</button></div>' : ''}</div>
      <div class="card"><h3>Arrange</h3><div class="btnrow">
      <button class="btn sm" id="bFront">${icon('front')}Front</button><button class="btn sm" id="bBack">${icon('back')}Back</button><button class="btn sm" id="bDup">${icon('copy')}Duplicate</button><button class="btn sm danger" id="bDel">${icon('trash')}Delete</button></div></div>`;
  } else {
    const ph = s.items.filter(x => x.type === 'photo');
    h += `<div class="card"><div class="big">${esc(s.label[0].toUpperCase() + s.label.slice(1))}</div><div class="muted small">${s.w} × ${s.h} mm${s.kind === 'cover' ? ` · spine ${s.spine} mm` : ''} · ${ph.length} photo frame${ph.length === 1 ? '' : 's'}</div></div>
      <div class="card"><h3>Background</h3><div class="swatches">${SWATCHES.map(c => `<span class="sw ${c === (s.background.color || '').toLowerCase() ? 'on' : ''}" data-c="${c}" style="background:${c}"></span>`).join('')}<input type="color" id="sBg" value="${s.background.color || '#ffffff'}" data-tip="Any colour"></div></div>`;
  }
  { const parts = layoutParts(s); const choices = parts.length > 1 ? [...parts, 'both'] : parts;
    if (!choices.includes(spPart)) spPart = it && parts.includes(sideOf(s, it)) ? sideOf(s, it) : choices[choices.length - 1];
    const tgt = spPart === 'both' ? parts : [spPart]; const vs = tgt.map(k => spacingOf(s, k));
    const same = k => vs.every(v => v[k] === vs[0][k]); const val = k => same(k) ? vs[0][k] : '';
    const nm = k => k === 'both' ? 'Both' : k === 'spread' ? 'Spread' : s.kind === 'cover' ? (k === 'L' ? 'Back' : 'Front') : k === 'L' ? 'Left' : 'Right';
    h += `<div class="card spcard"><h3>Margins &amp; gaps</h3>
    ${choices.length > 1 ? `<div class="seg" id="lSide" style="margin-bottom:10px">${choices.map(k => `<button data-v="${k}" class="${k === spPart ? 'on' : ''}">${nm(k)}</button>`).join('')}</div>` : ''}
    <div class="fgrid"><div class="field"><label>Margin</label><div class="unit" data-u="mm"><input type="number" data-k="margin" value="${val('margin')}" placeholder="mixed" step="0.5" min="0"></div></div>
    <div class="field"><label>Gap</label><div class="unit" data-u="mm"><input type="number" data-k="gap" value="${val('gap')}" placeholder="mixed" step="0.5" min="0"></div></div></div>
    <div class="btnrow" style="margin-top:10px"><button class="btn sm" id="lMG">Make even</button></div>
    <div class="note">The values of this page, read from its photos. Change them and the page follows. Shuffle, More and Less keep them.</div></div>`; }
  if (!it) h += `<div class="card"><h3>Add</h3><div class="btnrow"><button class="btn sm" id="aPhoto">${icon('frame')}Photo frame</button><button class="btn sm" id="aText">${icon('text')}Text</button></div>
    <div class="note">Tips: drag photos from the left onto a frame. <span class="kbd">Double-click</span> a photo to move it in its frame. <span class="kbd">← →</span> change page. <span class="kbd">${MOD} Z</span> undo.</div></div>`;
  p.innerHTML = h;
  bindInspector(it);
}
function bindInspector(it) {
  const on = (id, ev, fn) => { const e = $('#' + id); if (e) e.addEventListener(ev, fn); };
  $$('#inspector [data-f]').forEach(inp => inp.addEventListener('change', () => act(() => {
    const f = inp.dataset.f; const ow = it.w, oh = it.h; it[f] = parseFloat(inp.value) || 0; if (f === 'w' || f === 'h') { it[f] = Math.max(2, it[f]); refit(it, ow, oh); }
  })));
  on('iOpac', 'change', e => act(() => { it.opacity = clamp((parseFloat(e.target.value) || 0) / 100, 0, 1); }));
  on('bShape', 'click', () => act(() => { const d = photoWH(it.photo); const ar = d[0] / d[1]; const cx = it.x + it.w / 2, cy = it.y + it.h / 2; let w = it.w, h = it.w / ar; if (h > it.h) { h = it.h; w = h * ar; } Object.assign(it, { x: cx - w / 2, y: cy - h / 2, w, h }); it.photo.fit = false; cropFor(it, [0.5, 0.5]); }, 'The frame now has the shape of the photo'));
  on('tContent', 'input', e => { it.text.content = e.target.value; renderSheet(); });
  on('tContent', 'focus', () => snapshot());
  on('tContent', 'blur', () => renderStrip());
  on('tFont', 'change', e => act(() => { it.text.font = e.target.value; }));
  on('tSize', 'change', e => act(() => { it.text.sizePt = parseFloat(e.target.value) || 12; }));
  on('tColor', 'change', e => act(() => { it.text.color = e.target.value; }));
  $$('#tAlign button').forEach(b => b.onclick = () => act(() => { it.text.align = b.dataset.v; }));
  $$('#tStyle button').forEach(b => b.onclick = () => act(() => { it.text[b.dataset.v] = !it.text[b.dataset.v]; }));
  on('bFront', 'click', () => act(() => { const a = sheet().items; a.push(a.splice(a.indexOf(it), 1)[0]); }));
  on('bBack', 'click', () => act(() => { const a = sheet().items; a.unshift(a.splice(a.indexOf(it), 1)[0]); }));
  on('bDup', 'click', duplicateSel);
  on('bDel', 'click', deleteSel);
  $$('#inspector .sw').forEach(sw => sw.onclick = () => act(() => { sheet().background.color = sw.dataset.c; }));
  on('sBg', 'change', e => act(() => { sheet().background.color = e.target.value; }));
  const card = $('#inspector .spcard');
  if (card) {
    $$('#lSide button').forEach(b => b.onclick = () => { spPart = b.dataset.v; renderInspector(); });
    const tgt = () => spPart === 'both' ? layoutParts(sheet()) : [spPart];
    bindSpacing(card, tgt);
    on('lMG', 'click', () => act(() => { const s = sheet(); return tgt().map(k => { const sp = spacingOf(s, k); return respace(s, k, sp.margin, sp.gap); })[0]; }, 'Margins and gaps made even'));
  }
  on('aPhoto', 'click', () => addItem('photo'));
  on('aText', 'click', () => addItem('text'));
}

/* ---------- even margins / gaps on an existing grid (guillotine cuts) ---------- */
function bbox(a) { const x = Math.min(...a.map(f => f.x)), y = Math.min(...a.map(f => f.y)); return { x, y, w: Math.max(...a.map(f => f.x + f.w)) - x, h: Math.max(...a.map(f => f.y + f.h)) - y }; }
function findCut(fs, ax) {
  const P = ax, S = ax === 'x' ? 'w' : 'h', T = 1.5;
  const ends = [...new Set(fs.map(f => f[P] + f[S]))].sort((a, b) => a - b);
  for (const c of ends) { const A = fs.filter(f => f[P] + f[S] <= c + T), B = fs.filter(f => f[P] >= c - T); if (A.length && B.length && A.length + B.length === fs.length && !A.some(f => B.includes(f))) return [A, B]; }
  return null;
}
function lay(fs, box, out, gap) {
  if (fs.length === 1) { out.push([fs[0], box]); return true; }
  let cut = findCut(fs, 'x'), ax = 'x'; if (!cut) { cut = findCut(fs, 'y'); ax = 'y'; } if (!cut) return false;
  const [A, B] = cut, a = bbox(A), b = bbox(B);
  if (ax === 'x') { const g = gap ?? Math.max(0, b.x - (a.x + a.w)); const wa = (box.w - g) * a.w / (a.w + b.w); return lay(A, { x: box.x, y: box.y, w: wa, h: box.h }, out, gap) && lay(B, { x: box.x + wa + g, y: box.y, w: box.w - wa - g, h: box.h }, out, gap); }
  const g = gap ?? Math.max(0, b.y - (a.y + a.h)); const ha = (box.h - g) * a.h / (a.h + b.h);
  return lay(A, { x: box.x, y: box.y, w: box.w, h: ha }, out, gap) && lay(B, { x: box.x, y: box.y + ha + g, w: box.w, h: box.h - ha - g }, out, gap);
}
function autoLayout(s, side, mode, margin, gap) {
  const [x0, x1] = sides(s)[side];
  const fs = s.items.filter(it => it.type === 'photo' && !it.rot && it.x + it.w / 2 >= x0 && it.x + it.w / 2 < x1);
  if (!fs.length) return 'no photos';
  if (fs.some(f => f.x < x0 - 1 || f.x + f.w > x1 + 1)) return 'a photo crosses the middle, skipped';
  const box = mode === 'g' ? bbox(fs) : { x: x0 + margin, y: margin, w: x1 - x0 - 2 * margin, h: s.h - 2 * margin };
  const out = []; if (!lay(fs, box, out, mode === 'm' ? null : gap)) return 'not a simple grid, skipped (try Shuffle)';
  for (const [f, t] of out) { const ow = f.w, oh = f.h; Object.assign(f, t); refit(f, ow, oh); }
  return `${fs.length} photos arranged`;
}

/* ---------- add / delete ---------- */
function addItem(type) {
  const s = sheet(); const sd = sides(s)[s.lastSingle ? 'L' : 'R']; const pw = sd[1] - sd[0];
  const it = type === 'photo'
    ? { id: uid(), type: 'photo', x: sd[0] + pw * 0.2, y: s.h * 0.3, w: pw * 0.6, h: s.h * 0.4, rot: 0, photo: { file: null } }
    : { id: uid(), type: 'text', x: sd[0] + pw * 0.1, y: s.h * 0.08, w: pw * 0.8, h: 20, rot: 0, text: { content: 'Your text', font: 'Londrina Solid Black', sizePt: 28, color: '#000000', align: 'center', valign: 'top' } };
  act(() => { s.items.push(it); sel = it.id; });
}
function duplicateSel() { const it = sel && findItem(sel); if (!it) return; act(() => { const c = JSON.parse(JSON.stringify(it)); c.id = uid(); c.x += 5; c.y += 5; sheet().items.push(c); sel = c.id; }); }
function deleteSel() { if (!sel) return; act(() => { const a = sheet().items; a.splice(a.findIndex(i => i.id === sel), 1); sel = null; cropMode = false; }); }

/* ---------- mouse: select, move, resize, crop ---------- */
function mmFromEvent(e) { const r = $('#sheet').getBoundingClientRect(); return [(e.clientX - r.left) / zoom, (e.clientY - r.top) / zoom]; }
function snapLines(s, skip) {
  const xs = [0, s.w], ys = [0, s.h]; const sd = sides(s); const gaps = new Set();
  for (const k of ['L', 'R']) { const sp = spacingOf(s, k), m = sp.margin; gaps.add(sp.gap); xs.push(sd[k][0], sd[k][1], sd[k][0] + m, sd[k][1] - m, (sd[k][0] + sd[k][1]) / 2); ys.push(m, s.h - m); }
  ys.push(s.h / 2);
  for (const it of s.items) if (it.id !== skip && !it.rot) for (const g of gaps) { xs.push(it.x, it.x + it.w, it.x - g, it.x + it.w + g); ys.push(it.y, it.y + it.h, it.y - g, it.y + it.h + g); }
  return { xs, ys };
}
function snapVal(v, lines, th) { let best = null; for (const l of lines) { const d = Math.abs(l - v); if (d < th && (!best || d < best.d)) best = { d, l }; } return best; }
function showGuides(gx, gy) { $$('.guide').forEach(g => g.remove()); const ov = $('#overlay'); for (const x of gx) { const d = document.createElement('div'); d.className = 'guide v'; d.style.left = x * zoom + 'px'; ov.appendChild(d); } for (const y of gy) { const d = document.createElement('div'); d.className = 'guide h'; d.style.top = y * zoom + 'px'; ov.appendChild(d); } }

function onDown(e) {
  if (e.button !== 0) return;
  if (e.target.closest('#ptool, .lbar, #swapBanner')) return;
  if (spOpen) { spOpen = null; renderSheet(); return; }   // a click outside closes the margins popover
  const sh = $('#sheet');
  const handle = e.target.closest('.handle');
  const itemD = sh && sh.contains(e.target) ? e.target.closest('.item') : null;
  if (swapFrom) { e.preventDefault(); if (itemD && itemD.classList.contains('photo')) doSwap(itemD.dataset.id); else endSwap(); return; }
  let it = handle ? findItem(sel) : itemD ? findItem(itemD.dataset.id) : null;
  if (!it) { if (sel || cropMode) { sel = null; cropMode = false; drawSelection(); renderInspector(); } return; }
  if (it.id !== sel) { sel = it.id; cropMode = false; const sd = sideOf(sheet(), it); if (layoutParts(sheet()).includes(sd)) layPart = sd; drawSelection(); renderInspector(); renderLayouts(); }
  e.preventDefault();
  const [mx, my] = mmFromEvent(e); const start = { x: it.x, y: it.y, w: it.w, h: it.h, crop: it.photo && it.photo.crop ? { ...it.photo.crop } : null };
  let moved = false; const s = sheet(); const lines = snapLines(s, it.id); const th = 6 / zoom * 2;
  const mv = ev => {
    const [x, y] = mmFromEvent(ev); let dx = x - mx, dy = y - my;
    if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
    if (!moved) { snapshot(); moved = true; dragging = true; }
    const useSnap = snapOn && !ev.altKey; const gx = [], gy = [];
    if (cropMode && it.type === 'photo' && start.crop && !it.photo.fit) {
      const c = it.photo.crop; c.x = clamp(start.crop.x - dx / it.w * start.crop.w, 0, 1 - c.w); c.y = clamp(start.crop.y - dy / it.h * start.crop.h, 0, 1 - c.h);
    } else if (cropMode) { return;
    } else if (handle) {
      const h = handle.dataset.h; let { x: X, y: Y, w: W, h: H } = start;
      let L = X, T = Y, R = X + W, B = Y + H;
      if (h.includes('w')) L = X + dx; if (h.includes('e')) R = X + W + dx; if (h.includes('n')) T = Y + dy; if (h.includes('s')) B = Y + H + dy;
      if (useSnap) { for (const k of ['L', 'R']) { if ((k === 'L' && h.includes('w')) || (k === 'R' && h.includes('e'))) { const v = k === 'L' ? L : R; const sn = snapVal(v, lines.xs, th); if (sn) { if (k === 'L') L = sn.l; else R = sn.l; gx.push(sn.l); } } }
        for (const k of ['T', 'B']) { if ((k === 'T' && h.includes('n')) || (k === 'B' && h.includes('s'))) { const v = k === 'T' ? T : B; const sn = snapVal(v, lines.ys, th); if (sn) { if (k === 'T') T = sn.l; else B = sn.l; gy.push(sn.l); } } } }
      if (ev.shiftKey && h.length === 2 && start.w && start.h) { const ar = start.w / start.h; const nw = R - L; const nh = nw / ar; if (h.includes('n')) T = B - nh; else B = T + nh; }
      if (R - L < 5) { if (h.includes('w')) L = R - 5; else R = L + 5; } if (B - T < 5) { if (h.includes('n')) T = B - 5; else B = T + 5; }
      Object.assign(it, { x: L, y: T, w: R - L, h: B - T }); if (it.type === 'photo' && it.photo) { it.photo.crop = start.crop ? { ...start.crop } : it.photo.crop; refit(it, start.w, start.h); }
    } else {
      let nx = start.x + dx, ny = start.y + dy;
      if (useSnap) { let best = null; for (const off of [0, it.w / 2, it.w]) { const sn = snapVal(nx + off, lines.xs, th); if (sn && (!best || sn.d < best.d)) best = { d: sn.d, v: sn.l - off, l: sn.l }; } if (best) { nx = best.v; gx.push(best.l); }
        best = null; for (const off of [0, it.h / 2, it.h]) { const sn = snapVal(ny + off, lines.ys, th); if (sn && (!best || sn.d < best.d)) best = { d: sn.d, v: sn.l - off, l: sn.l }; } if (best) { ny = best.v; gy.push(best.l); } }
      it.x = nx; it.y = ny;
    }
    const d = $(`#sheet .item[data-id="${it.id}"]`); if (d) { const n = itemEl(it, s, zoom, false); n.style.zIndex = d.style.zIndex; d.replaceWith(n); }
    drawSelection(); showGuides(gx, gy);
  };
  const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); $$('.guide').forEach(g => g.remove()); dragging = false; if (moved) { renderSheet(); renderStrip(); renderInspector(); renderLayouts(); autosave(); } else drawTool(); };
  window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
}
function onDbl(e) {
  const d = e.target.closest('#sheet .item.photo'); if (!d) return; sel = d.dataset.id; const it = findItem(sel);
  if (it.photo && libLookup(it.photo.file)) { if (it.photo.fit) { snapshot(); it.photo.fit = false; cropFor(it, [0.5, 0.5]); renderSheet(); } cropMode = true; drawSelection(); renderInspector(); }
}
function onWheel(e) {
  const it = sel && findItem(sel);
  if (cropMode && it && it.type === 'photo' && it.photo.crop) {
    e.preventDefault(); const c = it.photo.crop; const d = photoWH(it.photo); if (!d) return; it.photo.fit = false;
    const z = clamp(zoomOf(it) * (e.deltaY < 0 ? 1.06 : 1 / 1.06), 1, 8);
    it.photo.crop = fillCrop(d[0], d[1], it.w, it.h, c.x + c.w / 2, c.y + c.h / 2, z); renderSheet(); return;
  }
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08)); }
}
function setZoom(z) { zoom = clamp(z, 0.6, 8); $('#zoomLbl').textContent = Math.round(zoom / 2.4 * 100) + '%'; renderSheet(); }
function fitZoom() { const st = $('#stage'); const s = sheet(); setZoom(Math.min((st.clientWidth - 90) / s.w, (st.clientHeight - 120) / s.h)); }

/* drag & drop from the library */
function onDragOver(e) { if (![...e.dataTransfer.types].includes('text/pbs-photo')) return; e.preventDefault(); $$('.item.dragover').forEach(d => d.classList.remove('dragover')); const d = e.target.closest('#sheet .item.photo'); if (d) d.classList.add('dragover'); }
function onDrop(e) {
  const rel = e.dataTransfer.getData('text/pbs-photo'); if (!rel) return; e.preventDefault();
  $$('.item.dragover').forEach(d => d.classList.remove('dragover'));
  const L = lib.get(rel); if (!L || !$('#sheet')) return;
  const d = e.target.closest('#sheet .item.photo');
  act(() => {
    let it;
    if (d) it = findItem(d.dataset.id);
    else { const [x, y] = mmFromEvent(e); const w = 100, h = w * L.h / L.w; it = { id: uid(), type: 'photo', x: x - w / 2, y: y - h / 2, w, h, rot: 0, photo: {} }; sheet().items.push(it); }
    it.photo = { file: L.rel }; cropFor(it); sel = it.id; cropMode = false;
  });
}

/* ---------- keyboard ---------- */
function onKey(e) {
  if ($('#xModal').classList.contains('open')) { if (e.key === 'Escape' && !$('#xBar')) xclose(); return; }
  if (e.key === 'Escape' && spOpen) { spOpen = null; renderSheet(); return; }
  if (e.key === 'Escape') { if ($('#newModal').classList.contains('open')) { closeModal(); return; } if (swapFrom) { endSwap(); return; } }
  if (/input|textarea|select/i.test(document.activeElement.tagName)) return;
  const meta = e.metaKey || e.ctrlKey;
  if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (meta && e.key.toLowerCase() === 's') { e.preventDefault(); saveBook(); return; }
  if (meta && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSel(); return; }
  if (e.key === 'Escape') { if (cropMode) { cropMode = false; drawSelection(); renderInspector(); } else if (sel) { sel = null; drawSelection(); renderInspector(); } return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); deleteSel(); return; }
  if (e.key === 'ArrowLeft' && !sel) { goSheet(cur - 1); return; }
  if (e.key === 'ArrowRight' && !sel) { goSheet(cur + 1); return; }
  const it = sel && findItem(sel);
  if (it && e.key.startsWith('Arrow')) { e.preventDefault(); snapshot(); const st = e.shiftKey ? 5 : 0.5; if (e.key === 'ArrowLeft') it.x -= st; if (e.key === 'ArrowRight') it.x += st; if (e.key === 'ArrowUp') it.y -= st; if (e.key === 'ArrowDown') it.y += st; renderSheet(); }
}
function goSheet(i) { if (i < 0 || i >= book.sheets.length) return; cur = i; spOpen = null; sel = null; cropMode = false; renderSheet(); renderStrip(); renderInspector(); renderLayouts(); }

/* ---------- sheets ---------- */
function addSheet() { snapshot(); const s = makeSheet('spread', '', 2 * (book.pageW || 210), book.pageH); book.sheets.splice(cur + 1, 0, s); cur++; sel = null; renderAll(); toast('Spread added'); }
function dupSheet() { snapshot(); const c = JSON.parse(JSON.stringify(sheet())); c.id = uid(); c.items.forEach(i => i.id = uid()); if (c.kind === 'cover') { c.kind = 'spread'; c.w -= c.spine; c.spine = 0; } delete c.firstSingle; delete c.lastSingle; book.sheets.splice(cur + 1, 0, c); cur++; renderAll(); toast('Spread duplicated'); }
function delSheet() { if (sheet().kind === 'cover') { toast('The cover cannot be deleted.'); return; } const lab = sheet().label; snapshot(); book.sheets.splice(cur, 1); cur = Math.min(cur, book.sheets.length - 1); sel = null; renderAll(); toast(`Deleted ${lab}`); }
function moveSheet(d) { const j = cur + d; if (j < 1 || j >= book.sheets.length || sheet().kind === 'cover') return; snapshot(); const a = book.sheets; [a[cur], a[j]] = [a[j], a[cur]]; cur = j; renderAll(); }

/* ---------- save / open ---------- */
const safeName = () => (book.title || 'photobook').replace(/[^\w\- ]+/g, '').trim() || 'photobook';
async function saveBook(as) {
  book.title = $('#bookTitle').value || book.title; const json = JSON.stringify(book, null, 1);
  if (typeof PBS !== 'undefined' && PBS.live) {
    try {
      let path = !as && PBS.path;
      if (!path) { path = await choosePath('save', { name: safeName() + '.book.json' }); if (!path) return; }
      await saveToPath(path); toast('Saved'); return;
    } catch (e) { setStatus('Save through the bridge failed: ' + e.message); }
  }
  try {
    if (window.showSaveFilePicker) {
      if (!fileHandle || as) fileHandle = await showSaveFilePicker({ suggestedName: safeName() + '.book.json', types: [{ description: 'Photo book', accept: { 'application/json': ['.json'] } }] });
      const w = await fileHandle.createWritable(); await w.write(json); await w.close(); setStatus('Saved ' + fileHandle.name); toast('Saved'); return;
    }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' })); a.download = safeName() + '.book.json'; a.click(); setStatus('Downloaded the book file');
}
function loadBookObj(o) { book = o; book.defaults = book.defaults || { margin: 10, gap: 4 }; cur = 0; sel = null; swapFrom = null; undoStack = []; redoStack = []; renderAll(); fitZoom(); autosave(); }
/* native dialog from the bridge; when the computer has none, ask for a typed path */
async function choosePath(kind, extra) {
  const r = await pbsFetch('/api/choose', { kind, ...(extra || {}) }); if (!r.nodialog) return r.path;
  const ask = { folder: 'Type the full path of the photo folder:', save: 'Type the full path to save the book (.book.json):', open: 'Type the full path of the photo book (.book.json):' }[kind];
  return (prompt(ask, extra && extra.name || '') || '').trim() || null;
}
const MOD = /Mac|iP/.test(navigator.platform) ? 'Cmd' : 'Ctrl';
const FILE_MANAGER = /Win/.test(navigator.platform) ? 'Explorer' : /Mac/.test(navigator.platform) ? 'Finder' : 'folder';
const baseName = p => String(p).split(/[\\/]/).pop();
async function openBookLive() {
  try {
    const path = await choosePath('open'); if (!path) return;
    const b = await pbsFetch('/api/read', { path }); loadBookObj(JSON.parse(b.json)); setPath(b.path); setStatus('Opened ' + baseName(b.path)); await loadBookFolders();
  } catch (e) { alert('Could not open that book: ' + e.message); }
}
async function openFolderLive() {
  try { const path = await choosePath('folder'); if (path) await loadServerFolder(path); }
  catch (e) { $('#folderInput').click(); }
}
async function openBookFile(f) { try { loadBookObj(JSON.parse(await f.text())); fileHandle = null; if (typeof setPath === 'function') setPath(null); setStatus('Opened ' + f.name); } catch (e) { alert('That file is not a photo book: ' + e.message); } }

/* ---------- export (print to PDF) ---------- */
/* ---------- Export PDF: our own window, with a check first and a progress bar ---------- */
function printCheck() {
  const c = { preview: 0, empty: 0, missing: 0, low: 0 };
  for (const sh of book.sheets) for (const it of sh.items) {
    if (it.type !== 'photo') continue; const p = it.photo || {}; const L = libLookup(p.file);
    if (L) { const d = dpiOf(it); if (d && d < 150) c.low++; }
    else if (p.placeholder) c.preview++; else if (p.file) c.missing++; else c.empty++;
  }
  return c;
}
function xbox(html) { const m = $('#xModal'); $('#xBox').innerHTML = html; m.classList.add('open'); return $('#xBox'); }
function xclose() { $('#xModal').classList.remove('open'); }
function exportPDF() {
  const live = typeof PBS !== 'undefined' && PBS.live; const split = $('#splitPages').checked;
  const c = printCheck(); const n = book.sheets.reduce((k, sh) => k + (split && sh.kind !== 'cover' ? 2 : 1), 0);
  const warn = [c.preview && `${c.preview} frame${c.preview > 1 ? 's' : ''} show an old low-resolution preview`, c.empty && `${c.empty} empty frame${c.empty > 1 ? 's' : ''} (they print empty)`,
    c.missing && `${c.missing} photo${c.missing > 1 ? 's are' : ' is'} not loaded (open its folder)`, c.low && `${c.low} photo${c.low > 1 ? 's are' : ' is'} under 150 dpi (may look soft)`].filter(Boolean);
  const box = xbox(`<h2>Export PDF</h2>
    <div><div class="xrow"><span class="muted">Pages</span><b id="xPages">${n}</b></div>
    <div class="xrow"><span class="muted">Page size</span><b>${book.pageW} × ${book.pageH} mm${split ? '' : ' (spreads ' + 2 * book.pageW + ' × ' + book.pageH + ')'}</b></div>
    <div class="xrow"><span class="muted">Photo quality</span><b>300 dpi, full colour</b></div>
    <div class="xrow"><span class="muted">Saved to</span><b>${live ? 'Photo Book Studio › Exports' : 'You choose (print window)'}</b></div></div>
    <label class="chk"><input type="checkbox" id="xSplit" ${split ? 'checked' : ''}> Single pages (each spread as 2 pages)</label>
    ${warn.length ? `<div class="xwarn"><b>Check before you print:</b><ul>${warn.map(w => `<li>${w}</li>`).join('')}</ul></div>` : '<div class="xok">All photos are sharp enough to print.</div>'}
    <div class="btnrow" style="justify-content:flex-end;margin-top:6px"><button class="btn" id="xCancel">Cancel</button><button class="btn primary" id="xGo">${icon('export')}${warn.length ? 'Export anyway' : 'Export PDF'}</button></div>`);
  box.querySelector('#xCancel').onclick = xclose;
  box.querySelector('#xSplit').onchange = e => { $('#splitPages').checked = e.target.checked; exportPDF(); };
  box.querySelector('#xGo').onclick = () => live ? exportLive($('#splitPages').checked) : exportPrint($('#splitPages').checked);
}
function xprogress(title) {
  const box = xbox(`<h2>${title}</h2><div class="xbar wait" id="xBar"><i></i></div><div class="xstep" id="xStep">Starting…</div>`);
  return (pct, text) => { const bar = box.querySelector('#xBar'); if (!bar) return; bar.classList.toggle('wait', pct == null); if (pct != null) bar.firstElementChild.style.width = pct + '%'; box.querySelector('#xStep').textContent = text; };
}
async function exportLive(split) {
  const step = xprogress('Making your PDF'); setStatus('Exporting PDF…');
  try {
    const j = await PBSExport.start(split, j => {
      if (j.state === 'starting' || !j.total) step(null, 'Opening the pages…');
      else if (j.state === 'rendering' && j.done < j.total) step(Math.round(4 + j.done / j.total * 76), `Preparing photos at print quality: ${j.done} of ${j.total}`);
      else if (j.state === 'rendering') step(82, 'Drawing the pages…');
      else step(94, `Writing ${j.pages || ''} pages into the PDF…`);
    });
    if (j.state === 'error') throw new Error(j.error);
    step(100, 'Done'); setStatus('PDF saved: ' + baseName(j.path));
    const box = xbox(`<div class="xdone">${icon('done')}<h2 style="margin-top:6px">Your PDF is ready</h2><div class="muted">${j.pages} pages · ${j.mb} MB</div><div class="path">${esc(j.path)}</div></div>
      <div class="btnrow" style="justify-content:center"><button class="btn" id="xFinder">${icon('folder')}Show in ${FILE_MANAGER}</button><button class="btn primary" id="xOpen">Open PDF</button><button class="btn" id="xClose">Close</button></div>`);
    box.querySelector('#xFinder').onclick = () => { PBSExport.reveal(j.path, false); xclose(); };
    box.querySelector('#xOpen').onclick = () => { PBSExport.reveal(j.path, true); xclose(); };
    box.querySelector('#xClose').onclick = xclose;
  } catch (e) {
    setStatus('Export failed');
    const box = xbox(`<h2>The PDF could not be made</h2><div class="xwarn">${esc(e.message || e)}</div>
      <div class="btnrow" style="justify-content:flex-end"><button class="btn" id="xClose">Close</button><button class="btn primary" id="xPrint">Use the print window</button></div>`);
    box.querySelector('#xClose').onclick = xclose; box.querySelector('#xPrint').onclick = () => exportPrint(split);
  }
}
function exportPrint(split) {   // no bridge: Chrome's own print window, after every photo has loaded
  const step = xprogress('Preparing the pages'); buildPrint(split);
  const imgs = $$('#print img'); const total = imgs.length; let left = total;
  const go = () => { step(100, 'Choose "Save as PDF" in the print window.'); setTimeout(() => { xclose(); window.print(); }, 500); };
  const one = () => { left--; step(Math.round((total - left) / total * 100), `Loading photos: ${total - left} of ${total}`); if (left === 0) go(); };
  if (!total) go(); else imgs.forEach(im => { if (im.complete) one(); else im.onload = im.onerror = one; });
}
function buildPrint(split) {
  const pr = $('#print'); pr.innerHTML = ''; const css = []; const mmPx = 96 / 25.4;
  book.sheets.forEach((s, i) => {
    const parts = split && s.kind !== 'cover' ? [[0, s.w / 2], [s.w / 2, s.w]] : [[0, s.w]];
    parts.forEach(([a, b], j) => {
      const name = `p${i}_${j}`; css.push(`@page ${name} { size: ${b - a}mm ${s.h}mm; margin: 0 }`, `.psheet.${name} { page: ${name}; width: ${b - a}mm; height: ${s.h}mm }`);
      const ps = document.createElement('div'); ps.className = 'psheet ' + name;
      const inner = document.createElement('div'); Object.assign(inner.style, { position: 'absolute', left: -a + 'mm', top: 0, width: s.w + 'mm', height: s.h + 'mm' });
      const holder = document.createElement('div'); holder.style.position = 'relative'; holder.style.width = s.w * mmPx + 'px'; holder.style.height = s.h * mmPx + 'px';
      sheetBg(holder, s); s.items.forEach((it, k) => { const d = itemEl(it, s, mmPx, true); d.style.zIndex = k + 1; holder.appendChild(d); });
      inner.appendChild(holder); ps.appendChild(inner); pr.appendChild(ps);
    });
  });
  let st = $('#printcss'); if (!st) { st = document.createElement('style'); st.id = 'printcss'; document.head.appendChild(st); } st.textContent = css.join('\n');
}

/* ---------- new book ---------- */
function newBookDialog() { $('#newModal').classList.add('open'); setTimeout(() => $('#nbTitle').select(), 50); }
function closeModal() { $('#newModal').classList.remove('open'); }
function makeNewBook() {
  let [W, H] = $('#nbSize').value === 'custom' ? [+$('#nbW').value, +$('#nbH').value] : $('#nbSize').value.split('x').map(Number);
  W = W || 210; H = H || 297; let n = Math.max(2, parseInt($('#nbPages').value, 10) || 40); if (n % 2) n++;
  const b = newBook($('#nbTitle').value || 'My photobook', W, H, n, Math.max(0, parseFloat($('#nbSpine').value) || 0));
  closeModal(); loadBookObj(b); if (typeof setPath === 'function') setPath(null); toast('New book made. Open a photo folder to start.');
}

/* ---------- toast + tooltips ---------- */
let toastTimer = null;
function toast(msg, undoable = true) {
  const t = $('#toast'); if (!t || (typeof PBS !== 'undefined' && PBS.locked)) return;
  t.querySelector('.msg').textContent = msg ? msg[0].toUpperCase() + msg.slice(1) : ''; $('#toastUndo').style.display = undoable && undoStack.length ? '' : 'none';
  t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3200);
}
function tips() {
  const tip = $('#tip'); let cur = null;
  document.addEventListener('mouseover', e => {
    const el = e.target.closest('[data-tip]'); if (el === cur) return; cur = el;
    if (!el) { tip.classList.remove('on'); return; }
    tip.textContent = el.dataset.tip; const r = el.getBoundingClientRect(); const below = r.top < 120 && !el.closest('#strip');
    tip.style.left = '0px'; tip.style.top = '0px'; tip.classList.add('on');
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = clamp(r.left + r.width / 2 - w / 2, 6, innerWidth - w - 6) + 'px';
    tip.style.top = (below ? r.bottom + 8 : r.top - h - 8) + 'px';
  });
  document.addEventListener('mousedown', () => { tip.classList.remove('on'); cur = null; });
}

/* ---------- boot ---------- */
function bridgeUp() { // file:// page: is the live editor (bridge) running?
  return new Promise(r => { const im = new Image(); const t = setTimeout(() => r(false), 900); im.onload = () => { clearTimeout(t); r(true); }; im.onerror = () => { clearTimeout(t); r(false); }; im.src = BRIDGE_URL + '/ping.gif?' + Date.now(); });
}
async function boot() {
  if (MOD !== 'Cmd') document.querySelectorAll('[data-tip*="Cmd"]').forEach(b => { b.dataset.tip = b.dataset.tip.replace(/Cmd/g, 'Ctrl'); });
  if (location.protocol === 'file:' && await bridgeUp()) { // move to the live editor, take the autosave with it once
    const a = localStorage.getItem('pbs-autosave'); let h = '';
    if (a && !localStorage.getItem('pbs-migrated')) { h = '#migrate=' + encodeURIComponent(a); localStorage.setItem('pbs-migrated', '1'); }
    location.replace(BRIDGE_URL + '/editor/index.html' + h); return;
  }
  if (PBS.render) { loadBookObj(newBook()); if (typeof runJob === 'function') runJob(); return; }
  if (location.hash.startsWith('#migrate=')) {
    const m = decodeURIComponent(location.hash.slice(9)); history.replaceState(null, '', location.pathname);
    if (!localStorage.getItem('pbs-autosave')) try { JSON.parse(m); localStorage.setItem('pbs-autosave', m); } catch (e) {}
  }
  const saved = localStorage.getItem('pbs-autosave');
  let start = null; try { start = saved && JSON.parse(saved); } catch (e) {}
  loadBookObj(start || newBook('My photobook'));

  $('#folderInput').addEventListener('change', e => addFiles(e.target.files));
  $('#filesInput').addEventListener('change', e => addFiles(e.target.files));
  $('#bookInput').addEventListener('change', e => e.target.files[0] && openBookFile(e.target.files[0]));
  $('#bFolder').onclick = () => PBS.live ? openFolderLive() : $('#folderInput').click();
  $('#bFiles').onclick = () => $('#filesInput').click();
  $('#bOpen').onclick = () => PBS.live ? openBookLive() : $('#bookInput').click();
  $('#bSave').onclick = () => saveBook(false);
  $('#bNew').onclick = newBookDialog;
  $('#nbCancel').onclick = closeModal; $('#nbMake').onclick = makeNewBook;
  $('#nbSize').onchange = e => { $('#nbCustom').hidden = e.target.value !== 'custom'; };
  $('#newModal').addEventListener('mousedown', e => { if (e.target.id === 'newModal') closeModal(); });
  $('#bExport').onclick = exportPDF;
  $('#bUndo').onclick = undo; $('#bRedo').onclick = redo; $('#toastUndo').onclick = () => { undo(); $('#toast').classList.remove('on'); };
  $('#bSnap').onclick = e => { snapOn = !snapOn; e.currentTarget.classList.toggle('on', snapOn); };
  $('#bTags').onclick = e => { $('#stage').classList.toggle('showtags'); e.currentTarget.classList.toggle('on'); };
  $('#bZin').onclick = () => setZoom(zoom * 1.15); $('#bZout').onclick = () => setZoom(zoom / 1.15); $('#bFit2').onclick = fitZoom;
  $('#bPrev').onclick = () => goSheet(cur - 1); $('#bNext').onclick = () => goSheet(cur + 1);
  $('#sAdd').onclick = addSheet; $('#sDup').onclick = dupSheet; $('#sDel').onclick = delSheet;
  $('#sLeft').onclick = () => moveSheet(-1); $('#sRight').onclick = () => moveSheet(1);
  $('#swapCancel').onclick = endSwap;
  $('#libSearch').oninput = e => { libView.q = e.target.value; renderLibrary(); };
  $$('#libFilter button').forEach(b => b.onclick = () => { libView.f = b.dataset.f; $$('#libFilter button').forEach(x => x.classList.toggle('on', x === b)); renderLibrary(); });
  const size = () => $('#libgrid').style.setProperty('--cols', 6 - $('#libSize').value); $('#libSize').oninput = size; size();
  $$('.tabs button').forEach(b => b.onclick = () => { $$('.tabs button').forEach(x => x.classList.toggle('on', x === b)); $$('.tab').forEach(t => t.classList.toggle('on', t.id === 'tab' + b.dataset.tab[0].toUpperCase() + b.dataset.tab.slice(1))); renderLayouts(); });
  $('#layPart').onclick = e => { const b = e.target.closest('[data-p]'); if (b) { layPart = b.dataset.p; renderLayouts(); } };
  $('#layShuffle').onclick = () => layPart && act(() => layoutShuffle(sheet(), layPart));
  $('#layMore').onclick = () => layPart && act(() => layoutMore(sheet(), layPart));
  $('#layLess').onclick = () => layPart && act(() => layoutLess(sheet(), layPart));
  $('#laygrid').onclick = e => { const d = e.target.closest('.design'); if (d && layPart) act(() => layoutApply(sheet(), layPart, d.dataset.k)); };
  $('#bookTitle').onchange = e => { book.title = e.target.value; autosave(); };
  const st = $('#stage');
  st.addEventListener('mousedown', onDown); st.addEventListener('dblclick', onDbl); st.addEventListener('wheel', onWheel, { passive: false });
  st.addEventListener('click', onLayoutBar);
  st.addEventListener('dragover', onDragOver); st.addEventListener('drop', onDrop); st.addEventListener('dragleave', e => { if (!e.relatedTarget || !st.contains(e.relatedTarget)) $$('.item.dragover').forEach(d => d.classList.remove('dragover')); });
  window.addEventListener('keydown', onKey);
  window.addEventListener('resize', () => renderSheet());
  tips();
  setStatus(PBS.live ? '' : 'Tip: open a photo folder to start.');
  if (PBS.live) { liveStart(); loadBookFolders(); }
}
window.addEventListener('DOMContentLoaded', boot);
