/* Photo Book Studio — live link to Claude (photobook MCP).
   - Live mode (page served by the bridge, http://127.0.0.1:8799): polls the bridge for Claude's commands, runs them
     with the editor's own code, and locks the window (watch only) while Claude works.
   - Render mode (?render=1, hidden Chrome of the MCP): draws one sheet / all sheets / the print pages for previews + PDF.
   Loaded after app.js: it shares its globals (book, cur, sel, lib, renderAll, itemEl ...). */
'use strict';

const PBS = {
  live: !!window.PBS_LIVE && location.protocol.startsWith('http'),
  render: new URLSearchParams(location.search).has('render'),
  token: window.PBS_TOKEN || '',
  cid: Math.random().toString(36).slice(2, 10),
  boot: Date.now(),
  path: localStorage.getItem('pbs-path') || null,   // the .book.json file this book is saved to
  locked: false, lockUntil: 0, log: [], escs: [],
};
const LOCK_MS = 180000;    // the lock ends by itself 3 minutes after Claude's last command
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r3 = v => Math.round(v * 1000) / 1000;

async function pbsFetch(url, body) {
  const o = { headers: { 'X-PBS-Token': PBS.token } };
  if (body !== undefined) { o.method = 'POST'; o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
  const r = await fetch(url, o); let j = {};
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(j.error || 'bridge error ' + r.status);
  return j;
}

/* ---------------- photos from the bridge (absolute folders) ---------------- */
function libFromServer(p) {
  const e = encodeURIComponent(p.path);
  return { url: `/photo?p=${e}&v=${p.v}`, thumb: `/photo?p=${e}&v=${p.v}&max=360`, w: p.w, h: p.h, name: p.name, rel: p.rel, path: p.path };
}
async function loadServerFolder(path) {
  setStatus('Loading photos…');
  const r = await pbsFetch('/api/folder', { path });
  for (const p of r.photos) lib.set(p.rel, libFromServer(p));
  book.photoFolders = [...new Set([...(book.photoFolders || []), r.folder])];
  setStatus(`${lib.size} photos loaded`);
  renderLibrary(); renderSheet(); renderStrip(); renderInspector();
  return { folder: r.folder, photos: r.photos.length, total: lib.size };
}
async function loadBookFolders() {
  for (const f of book.assetFolders || []) { try { await pbsFetch('/api/allow', { path: f }); } catch (e) {} }   // art + backgrounds used by the book
  for (const f of book.photoFolders || []) { try { await loadServerFolder(f); } catch (e) { setStatus('Photo folder not found: ' + f); } }
  if ((book.assetFolders || []).length) renderAll();
}

/* ---------------- lock overlay ---------------- */
function lockEl() {
  let el = $('#pbsLock'); if (el) return el;
  el = document.createElement('div'); el.id = 'pbsLock';
  el.innerHTML = `<div class="pill"><span class="dot"></span><b>Claude is editing</b><span class="note"></span></div>
    <div class="log"></div><div class="hint">Watch only. Press Esc 3 times to take control back.</div>`;
  document.body.appendChild(el); return el;
}
function showLock(note) {
  const el = lockEl(); el.classList.add('on');
  if (note) el.querySelector('.note').textContent = note;
  el.querySelector('.log').innerHTML = PBS.log.slice(-4).map(l => `<div>${esc(l)}</div>`).join('');
}
function lock(note) {
  PBS.lockUntil = Date.now() + LOCK_MS;
  if (!PBS.locked) {
    PBS.locked = true;
    window.dispatchEvent(new MouseEvent('mouseup'));                   // end a drag he was doing
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    cropMode = false;
  }
  showLock(note);
}
function unlock(msg) {
  PBS.locked = false; PBS.log = [];
  const el = $('#pbsLock'); if (el) { el.classList.remove('on'); el.querySelector('.note').textContent = ''; }
  if (msg) setStatus(msg);
}
setInterval(() => { if (PBS.locked && Date.now() > PBS.lockUntil) unlock('Claude stopped. You have control again.'); }, 1000);
for (const ev of ['keydown', 'keyup', 'keypress']) window.addEventListener(ev, e => {
  if (!PBS.locked) return;
  if (ev === 'keydown' && e.key === 'Escape') {
    const t = Date.now(); PBS.escs = PBS.escs.filter(x => t - x < 2000); PBS.escs.push(t);
    if (PBS.escs.length >= 3) { PBS.escs = []; unlock('You took control back. Claude will lock the window again when it sends a change.'); }
  }
  e.preventDefault(); e.stopImmediatePropagation();
}, true);
for (const ev of ['mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'contextmenu', 'dragstart', 'dragover', 'drop', 'input', 'change'])
  window.addEventListener(ev, e => { if (PBS.locked && e.isTrusted && !(e.target.closest && e.target.closest('#pbsLock'))) { e.preventDefault(); e.stopImmediatePropagation(); } }, { capture: true, passive: false });

function standby(on) {
  let b = $('#pbsStandby');
  if (!b) { b = document.createElement('div'); b.id = 'pbsStandby'; b.textContent = 'Another Photo Book Studio window is the live one. Claude edits that window, not this one.'; document.body.appendChild(b); }
  b.classList.toggle('on', on);
}
function flash(ids) {
  requestAnimationFrame(() => { for (const id of ids || []) { const d = $(`#sheet .item[data-id="${id}"]`); if (d) { d.classList.remove('pbs-flash'); void d.offsetWidth; d.classList.add('pbs-flash'); } } });
}

/* ---------------- helpers for the API ---------------- */
function sheetIndex(ref) {
  const n = book.sheets.length;
  if (ref === undefined || ref === null || ref === '' || ref === 'current') return cur;
  if (typeof ref === 'number') { if (ref < 0 || ref >= n || ref % 1) throw new Error(`No sheet ${ref}. Sheets go from 0 (cover) to ${n - 1}.`); return ref; }
  const s = String(ref).trim().toLowerCase();
  if (/^\d+$/.test(s)) return sheetIndex(parseInt(s, 10));
  let i = book.sheets.findIndex(x => x.id === ref || x.label.toLowerCase() === s || x.label.toLowerCase() === 'page ' + s);
  if (i >= 0) return i;
  const m = s.match(/^p(?:age)?\s*(\d+)$/);
  if (m) {
    const p = +m[1];
    i = book.sheets.findIndex(x => { const r = x.label.match(/page (\d+)(?:-(\d+))?/); return r && p >= +r[1] && p <= +(r[2] || r[1]); });
    if (i >= 0) return i;
  }
  throw new Error(`No sheet "${ref}". Use the index from book_info (0 = cover), a label like "page 4-5", or "page 5".`);
}
function getItem(s, id) {
  const it = s.items.find(i => i.id === id) || (typeof id === 'number' ? s.items[id] : null);
  if (!it) throw new Error(`No item "${id}" on ${s.label}. Item ids: ${s.items.map(i => i.id).join(', ')}`);
  return it;
}
function findPhoto(name) {
  const L = libLookup(name);
  if (L) return L;
  const low = String(name).toLowerCase();
  const near = [...lib.values()].filter(v => v.name.toLowerCase().includes(low.replace(/\.[^.]+$/, ''))).slice(0, 8).map(v => v.rel);
  throw new Error(`Photo "${name}" is not in the loaded library (${lib.size} photos).` + (near.length ? ' Close names: ' + near.join(', ') : ' Load its folder with load_photo_folder.'));
}
function setPhoto(it, L, focus, zoom, flip) {
  const old = it.photo || {};
  const c = old.crop;
  const cx = focus ? focus[0] : 0.5, cy = focus ? focus[1] : 0.5;
  it.photo = { file: L.rel, crop: fillCrop(L.w, L.h, it.w, it.h, cx, cy, Math.max(1, zoom || 1)) };
  if (flip) it.photo.flip = true;
  return c;
}
function usedMap() {
  const m = new Map();
  book.sheets.forEach(s => s.items.forEach(it => { if (it.type === 'photo' && it.photo && it.photo.file) { const L = libLookup(it.photo.file); const k = L ? L.rel : it.photo.file; if (!m.has(k)) m.set(k, []); m.get(k).push(s.label); } }));
  return m;
}
function itemInfo(it, s) {
  const o = { id: it.id, type: it.type, x: r1(it.x), y: r1(it.y), w: r1(it.w), h: r1(it.h), side: sideOf(s, it) };
  if (it.rot) o.rot = r1(it.rot);
  if (it.opacity != null && it.opacity !== 1) o.opacity = it.opacity;
  if (it.type === 'photo') {
    const p = it.photo || {}; const L = libLookup(p.file);
    o.file = p.file || null;
    if (!p.file && p.missing) o.missing_original = p.missing;
    o.loaded = !!L;
    if (L) { o.photo_px = [L.w, L.h]; o.dpi = dpiOf(it); }
    if (p.crop) { o.crop = { x: r3(p.crop.x), y: r3(p.crop.y), w: r3(p.crop.w), h: r3(p.crop.h) }; const d = photoDims(p); if (d) { const b = fillCrop(d[0], d[1], it.w, it.h); o.zoom = r1(b.w / p.crop.w); o.focus = [r3(p.crop.x + p.crop.w / 2), r3(p.crop.y + p.crop.h / 2)]; } }
    if (p.flip) o.flip = true;
    if (p.rot) o.photo_rotation = p.rot;
    if (p.fit) o.fit = 'whole photo visible (no crop)';
    if (!L && p.placeholder) o.shows = 'old Pixory preview (low-res)';
    if (!p.file && !p.placeholder) o.shows = 'empty frame';
  } else if (it.type === 'text') o.text = it.text;
  else if (it.type === 'art') o.art = it.art && it.art.src;
  return o;
}
function sheetSummary(s, i) {
  const ph = s.items.filter(x => x.type === 'photo');
  const o = { index: i, label: s.label, kind: s.kind, w: s.w, h: s.h, photos: ph.length, filled: ph.filter(x => libLookup(x.photo && x.photo.file)).length, empty: ph.filter(x => !(x.photo && x.photo.file)).length, texts: s.items.filter(x => x.type === 'text').length };
  const low = ph.filter(x => { const d = dpiOf(x); return d && d < 150; }).length; if (low) o.low_dpi = low;
  if (s.items.some(x => x.type === 'art')) o.art = s.items.filter(x => x.type === 'art').length;
  if (s.kind === 'cover') o.spine = s.spine;
  if (s.firstSingle) o.single_page = 'right half only (page 1)';
  if (s.lastSingle) o.single_page = 'left half only (last page)';
  return o;
}
/* ---------------- the API (one entry per MCP command) ---------------- */
const OPS = {
  ping: () => ({ ok: true, title: book.title }),
  lock: a => { lock(a.note || ''); return { locked: true }; },
  unlock: a => { unlock(a.message || 'Claude is done. You have control again.'); return { locked: false }; },

  book_info: () => ({
    title: book.title, page_mm: [book.pageW, book.pageH], defaults: book.defaults, file: PBS.path, photo_folders: book.photoFolders || [],
    photos_loaded: lib.size, current_sheet: cur, sheets: book.sheets.map(sheetSummary),
  }),
  sheet: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const sd = sides(s);
    if (a.show !== false) view(i);
    return { ...sheetSummary(s, i), halves_mm: { L: sd.L.map(r1), R: sd.R.map(r1) }, background: s.background, spacing_mm: Object.fromEntries(layoutParts(s).map(k => [k, spacingOf(s, k)])),
      note: 'x/y/w/h in mm from the top-left of the whole spread. side L = left page, R = right page. Items are listed back to front.',
      items: s.items.map(it => itemInfo(it, s)) };
  },
  library: a => {
    const used = usedMap(); const q = (a.query || '').toLowerCase();
    let arr = [...lib.values()].sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
    if (q) arr = arr.filter(L => L.rel.toLowerCase().includes(q));
    if (a.unused) arr = arr.filter(L => !used.has(L.rel));
    if (a.orientation) arr = arr.filter(L => (L.w > L.h * 1.05 ? 'landscape' : L.h > L.w * 1.05 ? 'portrait' : 'square') === a.orientation);
    const total = arr.length; const off = a.offset || 0; arr = arr.slice(off, off + (a.limit || 300));
    return { total, used_photos: used.size, loaded: lib.size, folders: book.photoFolders || [],
      photos: arr.map(L => ({ file: L.rel, px: [L.w, L.h], orientation: L.w > L.h * 1.05 ? 'landscape' : L.h > L.w * 1.05 ? 'portrait' : 'square', mp: r1(L.w * L.h / 1e6), used_on: used.get(L.rel) || [], path: L.path || null })) };
  },
  load_folder: async a => loadServerFolder(a.path),
  goto: a => { const i = sheetIndex(a.sheet); view(i); fitZoom(); return { current: i, label: book.sheets[i].label }; },
  select: a => { const i = sheetIndex(a.sheet); view(i); const it = getItem(book.sheets[i], a.id); sel = it.id; renderSheet(); renderInspector(); flash([it.id]); return { selected: it.id }; },

  sheet_add: a => {
    const at = a.after == null ? cur : sheetIndex(a.after); const n = Math.max(1, a.count || 1); const made = [];
    for (let k = 0; k < n; k++) { const s = makeSheet('spread', '', a.w || 420, a.h || book.pageH); book.sheets.splice(at + 1 + k, 0, s); made.push(s); }
    relabel(); view(at + 1); return { added: made.map(s => ({ index: book.sheets.indexOf(s), label: s.label, id: s.id })) };
  },
  sheet_duplicate: a => { const i = sheetIndex(a.sheet); const c = JSON.parse(JSON.stringify(book.sheets[i])); c.id = uid(); c.items.forEach(x => x.id = uid()); delete c.firstSingle; delete c.lastSingle; if (c.kind === 'cover') c.kind = 'spread'; book.sheets.splice(i + 1, 0, c); relabel(); view(i + 1); return { index: i + 1, label: c.label }; },
  sheet_delete: a => { const i = sheetIndex(a.sheet); if (book.sheets[i].kind === 'cover') throw new Error('The cover cannot be deleted.'); const [s] = book.sheets.splice(i, 1); relabel(); view(Math.min(i, book.sheets.length - 1)); return { deleted: s.label + ' (old label)', sheets: book.sheets.length }; },
  sheet_move: a => { const i = sheetIndex(a.sheet); let j = a.to; if (book.sheets[i].kind === 'cover' || j < 1 || j >= book.sheets.length) throw new Error('Cannot move there (the cover stays first).'); const [s] = book.sheets.splice(i, 1); book.sheets.splice(j, 0, s); relabel(); view(j); return { index: j, label: s.label }; },
  background: async a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; s.background = s.background || { color: '#ffffff', image: null };
    if (a.color) s.background.color = a.color;
    if (a.image !== undefined) {
      if (!a.image) { s.background.image = null; delete s.background.side; }
      else if (a.image.startsWith('/') && !a.image.startsWith('/photo')) { await pbsFetch('/api/allow', { path: a.image }); s.background.image = '/photo?p=' + encodeURIComponent(a.image); }
      else s.background.image = a.image;
      if (a.side) s.background.side = a.side; else if (a.image) delete s.background.side;
    }
    view(i); return { background: s.background };
  },

  items_add: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const ids = [];
    for (const d of a.items || []) {
      const type = d.type || 'photo';
      const it = { id: uid(), type, x: d.x ?? 20, y: d.y ?? 20, w: d.w ?? 100, h: d.h ?? 70, rot: d.rot || 0 };
      if (d.opacity != null) it.opacity = d.opacity;
      if (type === 'photo') { it.photo = { file: null }; if (d.file) setPhoto(it, findPhoto(d.file), d.focus, d.zoom, d.flip); }
      else if (type === 'text') it.text = Object.assign({ content: 'Text', font: 'Londrina Solid Black', sizePt: 28, color: '#000000', align: 'center', valign: 'top', bold: false, italic: false }, d.text || {});
      else if (type === 'art') it.art = { src: d.src || d.art, flip: !!d.flip };
      else throw new Error('type must be photo, text or art');
      if (d.z === 'back') s.items.unshift(it); else s.items.push(it);
      ids.push(it.id);
    }
    view(i); return { added: ids, items: ids.map(id => itemInfo(s.items.find(x => x.id === id), s)), _flash: ids };
  },
  items_update: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const ids = [];
    for (const d of a.items || []) {
      const it = getItem(s, d.id); const ow = it.w, oh = it.h;
      for (const k of ['x', 'y', 'w', 'h', 'rot', 'opacity']) if (d[k] != null) it[k] = d[k];
      if (it.type === 'photo' && (it.w !== ow || it.h !== oh)) refit(it, ow, oh);
      if (d.text && it.type === 'text') Object.assign(it.text, d.text);
      if (d.z != null) { const arr = s.items; arr.splice(arr.indexOf(it), 1); if (d.z === 'front') arr.push(it); else if (d.z === 'back') arr.unshift(it); else arr.splice(Math.max(0, Math.min(arr.length, d.z)), 0, it); }
      ids.push(it.id);
    }
    view(i); return { updated: ids.map(id => itemInfo(getItem(s, id), s)), _flash: ids };
  },
  items_delete: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const ids = a.ids || []; ids.forEach(id => getItem(s, id)); s.items = s.items.filter(x => !ids.includes(x.id)); if (ids.includes(sel)) sel = null; view(i); return { deleted: ids, left: s.items.length }; },

  photo_set: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const it = getItem(s, a.id);
    if (it.type !== 'photo') throw new Error(it.id + ' is not a photo frame');
    const before = it.photo && it.photo.file;
    setPhoto(it, findPhoto(a.file), a.focus, a.zoom, a.flip);
    view(i); return { item: itemInfo(it, s), replaced: before || null, _flash: [it.id] };
  },
  photo_crop: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const it = getItem(s, a.id); const p = it.photo || {};
    if (!photoDims(p)) throw new Error('This frame has no loaded photo to crop.');
    if (a.rotate != null) { p.rot = ((Math.round(a.rotate / 90) * 90) % 360 + 360) % 360; p.crop = null; }
    const d = photoDims(p); const base = fillCrop(d[0], d[1], it.w, it.h);
    const c = p.crop && p.crop.w <= 1 && p.crop.h <= 1 ? p.crop : base;
    const z = a.reset ? 1 : (a.zoom ?? base.w / c.w); const f = a.reset ? [0.5, 0.5] : (a.focus || [c.x + c.w / 2, c.y + c.h / 2]);
    if (a.fit != null) p.fit = !!a.fit; else if (a.zoom != null || a.focus || a.reset) p.fit = false;
    p.crop = p.fit ? fitCrop(d[0], d[1], it.w, it.h) : fillCrop(d[0], d[1], it.w, it.h, f[0], f[1], Math.max(1, Math.min(8, z)));
    if (a.flip != null) p.flip = !!a.flip;
    view(i); return { item: itemInfo(it, s), _flash: [it.id] };
  },
  photo_clear: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const it = getItem(s, a.id); it.photo = { file: null }; view(i); return { item: itemInfo(it, s), _flash: [it.id] }; },
  photos_swap: a => {
    const ia = sheetIndex(a.a.sheet), ib = sheetIndex(a.b.sheet); const sa = book.sheets[ia], sb = book.sheets[ib];
    const A = getItem(sa, a.a.id), B = getItem(sb, a.b.id);
    const pa = A.photo, pb = B.photo; A.photo = pb; B.photo = pa;
    for (const it of [A, B]) { const d = photoDims(it.photo); const c = it.photo && it.photo.crop; if (d && c) it.photo.crop = fillCrop(d[0], d[1], it.w, it.h, c.x + c.w / 2, c.y + c.h / 2); }
    view(ib); return { a: itemInfo(A, sa), b: itemInfo(B, sb), _flash: [A.id, B.id] };
  },

  layout: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i];
    const sideList = a.side === 'both' ? ['L', 'R'] : [a.side || 'R'];
    const sp0 = spacingOf(s, sideList[0]); const m = a.margin ?? sp0.margin, g = a.gap ?? sp0.gap;
    const all = [];
    let given = a.photos ? a.photos.slice() : null;
    if (given && !given.length) throw new Error('photos is empty. Leave it out to re-arrange the photos already there.');
    sideList.forEach((side, si) => {
      const inSide = it => it.type === 'photo' && (side === 'spread' ? true : sideOf(s, it) === side);
      const old = s.items.filter(inSide).sort((p, q) => (Math.abs(p.y - q.y) > 5 ? p.y - q.y : p.x - q.x));
      let srcs;   // what goes into the new frames, in order
      if (given) {
        const take = sideList.length === 2 ? (si === 0 ? given.splice(0, Math.ceil(given.length / 2)) : given) : given;
        srcs = take.map(ref => { const o = s.items.find(x => x.id === ref); if (o) return { photo: JSON.parse(JSON.stringify(o.photo || { file: null })) }; if (ref === null || ref === '' || ref === 'empty') return { photo: { file: null } }; const L = findPhoto(ref); return { L }; });
      } else srcs = old.map(o => ({ photo: JSON.parse(JSON.stringify(o.photo || { file: null })), item: o }));
      if (a.count && srcs.length < a.count) while (srcs.length < a.count) srcs.push({ photo: { file: null } });
      if (!srcs.length) return;
      const ars = srcs.map(x => { const d = x.L ? [x.L.w, x.L.h] : photoDims(x.photo); return d ? d[0] / d[1] : 1.5; });
      const box = a.box ? { x: a.box[0], y: a.box[1], w: a.box[2], h: a.box[3] } : contentBox(s, side, m);
      const style = a.frames ? 'custom' : (a.style || 'auto');
      let fr;
      if (style === 'custom') { if (a.frames.length !== srcs.length) throw new Error(`frames has ${a.frames.length} entries but there are ${srcs.length} photos.`); fr = customFrames(a.frames, box, g); }
      else if (style === 'grid') fr = gridFrames(srcs.length, box, g, ars, a.columns);
      else if (style === 'hero') fr = heroFrames(ars, box, g, !!a.no_crop);
      else if (style === 'full') fr = srcs.length === 1 ? [{ ...box }] : justify(ars, box, g, !!a.no_crop);
      else fr = justify(ars, box, g, !!a.no_crop);
      s.items = s.items.filter(x => !old.includes(x));
      fr.forEach((f, k) => {
        const src = srcs[k];
        const it = { id: src.item ? src.item.id : uid(), type: 'photo', x: f.x, y: f.y, w: f.w, h: f.h, rot: 0, photo: { file: null } };
        if (src.L) setPhoto(it, src.L);
        else if (src.photo && src.photo.file) { it.photo = src.photo; if (libLookup(src.photo.file)) cropFor(it); }
        else if (src.photo) it.photo = src.photo;
        s.items.push(it); all.push(it);
      });
    });
    view(i);
    return { sheet: s.label, frames: all.map(it => itemInfo(it, s)), _flash: all.map(x => x.id) };
  },
  layout_more: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const part = partArg(s, a.side); view(i); const r = layoutMore(s, part, a.file ? findPhoto(a.file).rel : null); return { sheet: s.label, result: r.msg, new_frame: r.id, frames: partPhotos(s, part).map(it => itemInfo(it, s)), _flash: [r.id] }; },
  layout_less: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const part = partArg(s, a.side); view(i); const r = layoutLess(s, part, a.id); return { sheet: s.label, result: r, frames: partPhotos(s, part).map(it => itemInfo(it, s)) }; },
  layout_shuffle: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const part = partArg(s, a.side); view(i); const r = layoutShuffle(s, part); return { sheet: s.label, result: r, frames: partPhotos(s, part).map(it => itemInfo(it, s)) }; },
  layout_designs: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const part = partArg(s, a.side); const items = partPhotos(s, part); const box = partBox(s, part); const now = sigOf(items, box);
    return { sheet: s.label, side: part, photos: items.length, designs: designList(arsOf(items), box, book.defaults.gap).map(d => ({ key: d.key, name: d.name, current: sigOf(d.frames, box) === now, frames_mm: d.frames.map(f => [r1(f.x), r1(f.y), r1(f.w), r1(f.h)]) })) }; },
  layout_design: a => { const i = sheetIndex(a.sheet); const s = book.sheets[i]; const part = partArg(s, a.side); view(i); const r = layoutApply(s, part, a.key); return { sheet: s.label, result: r, frames: partPhotos(s, part).map(it => itemInfo(it, s)) }; },
  tidy: a => {
    const i = sheetIndex(a.sheet); const s = book.sheets[i]; const res = {};
    const parts = a.side === 'both' || !a.side ? layoutParts(s) : [partArg(s, a.side)];
    for (const k of parts) {
      const sp = spacingOf(s, k); const m = a.margin ?? sp.margin, g = a.gap ?? sp.gap;
      res[k] = (a.mode || 'mg') === 'mg' || k === 'spread' ? respace(s, k, m, g) : autoLayout(s, k, a.mode, m, g);
      res[k] = { result: res[k], ...spacingOf(s, k) };
    }
    view(i); return { result: res, _flash: s.items.map(x => x.id) };
  },

  resolution: a => {
    const min = a.min_dpi || 150; const out = []; let checked = 0, notLoaded = 0, empty = 0; const missing = [];
    book.sheets.forEach((s, i) => { if (a.sheet != null && i !== sheetIndex(a.sheet)) return; s.items.forEach(it => {
      if (it.type !== 'photo') return; const p = it.photo || {};
      if (!p.file && p.placeholder) { missing.push({ sheet: i, label: s.label, id: it.id, original: p.missing || p.pixoryName || null }); return; }
      if (!p.file) { empty++; return; } if (!libLookup(p.file)) { notLoaded++; return; }
      checked++; const d = dpiOf(it); if (d < min) out.push({ sheet: i, label: s.label, id: it.id, file: p.file, dpi: d, frame_mm: [r1(it.w), r1(it.h)], photo_px: [libLookup(p.file).w, libLookup(p.file).h], max_size_mm_at_min_dpi: [r1(libLookup(p.file).w * p.crop.w / min * 25.4), r1(libLookup(p.file).h * p.crop.h / min * 25.4)] });
    }); });
    return { min_dpi: min, checked, too_low: out.length, empty_frames: empty, photos_not_loaded: notLoaded, original_missing: missing.length,
      note: missing.length ? 'original_missing = frames that still show the low-res Pixory preview because the original photo was not found. Put a photo in them (set_photo).' : undefined,
      low: out.sort((x, y) => x.dpi - y.dpi), missing_originals: a.list_missing ? missing : undefined };
  },

  title: a => { book.title = a.title; $('#bookTitle').value = a.title; return { title: book.title }; },
  defaults: a => { if (a.margin != null) book.defaults.margin = a.margin; if (a.gap != null) book.defaults.gap = a.gap; renderInspector(); return { defaults: book.defaults }; },
  undo: a => { for (let k = 0; k < (a.steps || 1); k++) undo(); return { ok: true, undo_left: undoStack.length }; },
  redo: a => { for (let k = 0; k < (a.steps || 1); k++) redo(); return { ok: true }; },
  save: async a => { const path = a.path || PBS.path; if (!path) throw new Error('This book has no file yet. Give a path ending in .book.json.'); return await saveToPath(path); },
  open: async a => { const r = await pbsFetch('/api/read', { path: a.path }); loadBookObj(JSON.parse(r.json)); setPath(r.path); await loadBookFolders(); return { opened: r.path, title: book.title, sheets: book.sheets.length, photos_loaded: lib.size }; },
  new_book: async a => {
    const n = a.pages || 40, spine = a.spine || 10, W = (a.page_w || 210), H = (a.page_h || 297);
    const b = newBook(a.title || 'My photobook'); b.pageW = W; b.pageH = H;
    b.sheets = [makeSheet('cover', 'cover', 2 * W + spine, H, spine)];
    const p1 = makeSheet('spread', 'page 1', 2 * W, H); p1.firstSingle = true; b.sheets.push(p1);
    for (let p = 2; p < n; p += 2) b.sheets.push(makeSheet('spread', '', 2 * W, H));
    const last = makeSheet('spread', '', 2 * W, H); last.lastSingle = true; b.sheets.push(last);
    if (a.photo_folder) b.photoFolders = [];
    loadBookObj(b); setPath(a.path || null);
    if (a.photo_folder) await loadServerFolder(a.photo_folder);
    if (a.path) await saveToPath(a.path);
    return { title: b.title, sheets: b.sheets.length, labels: b.sheets.map(s => s.label), file: PBS.path };
  },
  state: () => ({ book, lib: [...lib.values()].map(L => ({ url: L.url, thumb: L.thumb || L.url, w: L.w, h: L.h, name: L.name, rel: L.rel, path: L.path || null })).filter(L => !L.url.startsWith('blob:')), blob_photos: [...lib.values()].filter(L => L.url.startsWith('blob:')).length }),
};
function partArg(s, side) {
  const parts = layoutParts(s); const p = side === 'both' ? 'spread' : side || (parts.includes('R') ? 'R' : parts[0]);
  if (!parts.includes(p)) throw new Error(`side "${side}" is not a layout part of ${s.label}. Parts: ${parts.join(', ')} (spread = a photo crosses the middle).`);
  return p;
}
const READ_ONLY = new Set(['layout_designs', 'ping', 'book_info', 'sheet', 'library', 'resolution', 'state', 'lock', 'unlock', 'goto', 'select', 'load_folder']);
const NOTES = { layout_more: 'One photo frame more', layout_less: 'One photo frame less', layout_shuffle: 'Shuffling the layout', layout_design: 'Changing the layout', layout_designs: 'Looking at layouts', layout: 'Arranging photos', photo_set: 'Replacing a photo', photo_crop: 'Cropping a photo', items_add: 'Adding items', items_update: 'Moving / changing items', items_delete: 'Deleting items', photos_swap: 'Swapping photos', tidy: 'Evening margins and gaps', background: 'Changing the background', sheet_add: 'Adding pages', sheet_delete: 'Deleting a page', sheet_move: 'Moving a page', sheet_duplicate: 'Duplicating a page', open: 'Opening a book', save: 'Saving', new_book: 'Making a new book', undo: 'Undo', redo: 'Redo', load_folder: 'Loading photos',
  book_info: 'Reading the book', sheet: 'Looking at a page', library: 'Looking at the photos', state: 'Making a preview', resolution: 'Checking print quality', goto: 'Going to a page', select: 'Pointing at an item' };

function setPath(p) { PBS.path = p || null; try { p ? localStorage.setItem('pbs-path', p) : localStorage.removeItem('pbs-path'); } catch (e) {} }
function view(i) { if (cur !== i) { cur = i; sel = null; cropMode = false; } }

async function runCmd(c) {
  const f = OPS[c.op]; let res;
  const a = c.args || {};
  if (c.op !== 'unlock') lock(a.note || NOTES[c.op] || '');
  try {
    if (!f) throw new Error('Unknown command ' + c.op);
    const mutating = !READ_ONLY.has(c.op) && !['open', 'new_book', 'undo', 'redo', 'save'].includes(c.op);
    if (mutating) snapshot();
    const sid = book.sheets[cur] && book.sheets[cur].id; const before = mutating ? itemsSnapshot(book.sheets[cur]) : null;
    const out = await f(a);
    if (!READ_ONLY.has(c.op) || c.op === 'goto' || c.op === 'load_folder' || (c.op === 'sheet' && a.show !== false)) { relabel(); renderAll(); if (c.op === 'goto') fitZoom(); if (before && sheet().id === sid) animateFrom(before); }
    if (mutating) autosave();
    const fl = out && out._flash; if (out) delete out._flash; flash(fl);
    if (mutating || a.note) { PBS.log.push(a.note || NOTES[c.op] + (out && out.sheet ? ' · ' + out.sheet : '')); if (PBS.locked) showLock(); }
    res = { ok: true, result: out };
  } catch (e) { res = { ok: false, error: e.message || String(e) }; }
  try { await pbsFetch('/api/result', { id: c.id, res }); } catch (e) {}
}

async function pollLoop() {
  let fails = 0;
  for (;;) {
    try {
      const r = await pbsFetch(`/api/poll?cid=${PBS.cid}&boot=${PBS.boot}&title=${encodeURIComponent(book.title || '')}`);
      fails = 0; standby(!r.active);
      for (const c of r.cmds) await runCmd(c);
    } catch (e) { fails++; await sleep(Math.min(5000, 500 * fails)); }
  }
}

/* ---------------- saving through the bridge ---------------- */
async function saveToPath(path) {
  book.title = $('#bookTitle').value || book.title;
  const r = await pbsFetch('/api/save', { path, json: JSON.stringify(book, null, 1) });
  setPath(r.path); setStatus('Saved ' + baseName(r.path)); return { saved: r.path };
}
let diskTimer = null;
function autosaveDisk() { if (!PBS.live || PBS.render) return; clearTimeout(diskTimer); diskTimer = setTimeout(() => pbsFetch('/api/autosave', { json: JSON.stringify(book) }).catch(() => {}), 2000); }

/* ---------------- render mode (hidden Chrome: previews + PDF) ---------------- */
async function waitImages(root) {
  await Promise.all([...root.querySelectorAll('img')].map(im => im.complete ? 0 : new Promise(r => { im.onload = im.onerror = r; })));
  const bgs = [...root.querySelectorAll('.bgimg')].map(b => (b.style.backgroundImage.match(/url\("?(.*?)"?\)/) || [])[1]).filter(Boolean);
  await Promise.all(bgs.map(u => new Promise(r => { const im = new Image(); im.onload = im.onerror = r; im.src = u; })));
  await document.fonts.ready;
}
function markItems(holder, s) {
  s.items.forEach(it => {
    if (it.type !== 'photo') return; const d = holder.querySelector(`.item[data-id="${it.id}"]`); if (!d) return;
    const p = it.photo || {}; const dpi = dpiOf(it);
    if (!p.file && !p.placeholder) d.style.outline = '2px dashed #e08a00';
    else if (!libLookup(p.file)) d.style.outline = '2px dashed #999';
    else if (dpi && dpi < 150) d.style.outline = '3px solid #e02020';
  });
}
window.PBSRender = {
  setup(state) { book = state.book; lib.clear(); for (const L of state.lib) lib.set(L.rel, L); relabel(); $('#app').style.display = 'none'; return { sheets: book.sheets.length, photos: lib.size }; },
  async sheet(i, pxmm, marks) {
    const s = book.sheets[i]; let wrap = $('#render'); if (wrap) wrap.remove();
    wrap = document.createElement('div'); wrap.id = 'render'; Object.assign(wrap.style, { position: 'absolute', left: 0, top: 0, width: s.w * pxmm + 'px', height: s.h * pxmm + 'px', overflow: 'hidden', background: '#fff' });
    sheetBg(wrap, s); s.items.forEach((it, k) => { const d = itemEl(it, s, pxmm, true); d.style.zIndex = k + 1; wrap.appendChild(d); });
    if (marks) { markItems(wrap, s); if (s.kind !== 'cover') { const g = document.createElement('div'); Object.assign(g.style, { position: 'absolute', top: 0, bottom: 0, left: s.w / 2 * pxmm + 'px', borderLeft: '1px dashed rgba(0,0,0,.25)', zIndex: 9000 }); wrap.appendChild(g); } }
    document.body.appendChild(wrap); await waitImages(wrap);
    return { w: Math.round(s.w * pxmm), h: Math.round(s.h * pxmm), label: s.label };
  },
  async overview(cols, hpx, marks) {
    let wrap = $('#render'); if (wrap) wrap.remove();
    wrap = document.createElement('div'); wrap.id = 'render';
    Object.assign(wrap.style, { position: 'absolute', left: 0, top: 0, display: 'grid', gridTemplateColumns: `repeat(${cols}, auto)`, gap: '18px 14px', padding: '16px', background: '#e9e7e3', font: '12px -apple-system, Helvetica, sans-serif', color: '#333', width: 'max-content' });
    book.sheets.forEach((s, i) => {
      const k = hpx / s.h; const cell = document.createElement('div');
      const holder = document.createElement('div'); Object.assign(holder.style, { position: 'relative', width: s.w * k + 'px', height: hpx + 'px', overflow: 'hidden', background: '#fff', boxShadow: '0 1px 4px rgba(0,0,0,.2)' });
      sheetBg(holder, s); s.items.forEach((it, j) => { const d = itemEl(it, s, k, true, true); d.style.zIndex = j + 1; holder.appendChild(d); });
      if (marks) markItems(holder, s);
      const lab = document.createElement('div'); lab.textContent = `${i} · ${s.label}`; lab.style.marginTop = '4px';
      cell.appendChild(holder); cell.appendChild(lab); wrap.appendChild(cell);
    });
    document.body.appendChild(wrap); await waitImages(wrap);
    const r = wrap.getBoundingClientRect(); return { w: Math.ceil(r.width), h: Math.ceil(r.height) };
  },
  async print(split, dpi, only) {
    const old = $('#render'); if (old) old.remove();   // a preview / overview drawn earlier in this page must not end up on the PDF pages
    const all = book.sheets; if (only && only.length) book.sheets = only.map(i => all[i]);
    try { buildPrint(split); } finally { book.sheets = all; } const byId = new Map(); book.sheets.forEach(s => s.items.forEach(it => byId.set(it.id, it)));
    let resized = 0; const srcs = new Set();
    for (const d of $$('#print .item.photo')) {   // each photo at the size the print needs (dpi), not the full camera file
      const it = byId.get(d.dataset.id); const im = d.querySelector('img'); const p = it && it.photo; const L = p && libLookup(p.file);
      if (!im || !L || !L.path || !p.crop) continue;
      const pd = photoWH(p); const sc = Math.max(it.w / 25.4 * dpi / p.crop.w / pd[0], it.h / 25.4 * dpi / p.crop.h / pd[1]);
      const long = Math.max(L.w, L.h); if (sc < 0.9) resized++;
      const turn = ((p.rot || 0) % 360 + 360) % 360;
      im.src = `/photo?p=${encodeURIComponent(L.path)}&max=${sc < 0.9 ? Math.ceil(long * sc) : long}&q=92&up=1` + (turn ? '&turn=' + turn : '') + (p.flip ? '&flip=1' : '') + (PBS.job ? '&job=' + PBS.job : ''); srcs.add(im.src);   // the same photo twice = one download
      if (turn || p.flip) {   // the copy is already turned / mirrored: draw it straight
        const mmPx = 96 / 25.4; const W = it.w * mmPx / p.crop.w, H = it.h * mmPx / p.crop.h;
        Object.assign(im.style, { width: W + 'px', height: H + 'px', left: -p.crop.x * W + 'px', top: -p.crop.y * H + 'px', transform: '' });
      }
    }
    if (PBS.job) pbsFetch('/api/jobinfo', { id: PBS.job, total: srcs.size, pages: $$('#print .psheet').length }).catch(() => {});
    await waitImages($('#print')); return { pages: $$('#print .psheet').length, resized };
  },
};

/* export job: the bridge opened this page in a hidden Chrome that saves it as PDF when it is drawn */
async function runJob() {
  const id = new URLSearchParams(location.search).get('job'); if (!id) return; PBS.job = id;
  try { const d = await pbsFetch('/api/job?id=' + encodeURIComponent(id)); PBSRender.setup(d.state); await PBSRender.print(d.split, d.dpi, null); await pbsFetch('/api/jobinfo', { id, ready: true }); }
  catch (e) { pbsFetch('/api/jobinfo', { id, error: String(e.message || e) }).catch(() => {}); }
}
/* the editor asks the bridge to export, then shows progress */
const PBSExport = {
  async start(split, onStep) {
    const st = OPS.state(); if (st.blob_photos) throw new Error(st.blob_photos + ' photos were added with "Add photos" and are not in a folder. Use "Open folder" for them.');
    const { id } = await pbsFetch('/api/export', { state: st, split, dpi: 300 });
    for (;;) {
      await sleep(400); const j = await pbsFetch('/api/export?id=' + id); onStep(j);
      if (j.state === 'done' || j.state === 'error') return j;
    }
  },
  reveal(path, open) { return pbsFetch('/api/reveal', { path, open: !!open }); },
};

/* ---------------- start ---------------- */
function liveStart() {
  if (PBS.render || !PBS.live) return;
  lockEl(); pollLoop();
  window.addEventListener('pagehide', () => navigator.sendBeacon('/api/bye', new Blob([JSON.stringify({ cid: PBS.cid, token: PBS.token })], { type: 'application/json' })));
}
