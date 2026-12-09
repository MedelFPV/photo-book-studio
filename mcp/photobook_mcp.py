#!/usr/bin/env python3
"""Photo Book Studio MCP — Claude edits photobooks LIVE in the open Photo Book Studio window.

How it works
- The editor runs in a Chrome window, served by the bridge (server/bridge.py, http://127.0.0.1:8799, started by a
  LaunchAgent). The page polls the bridge for commands.
- This server sends commands through the bridge; the page runs them with its own code (editor/live.js), so the user
  sees every change at once. While Claude works the window is LOCKED (watch only); `finish` unlocks it (it also
  unlocks by itself 3 minutes after the last command, or when the user presses Esc 3 times).
- Previews / PDF: a hidden Chrome (Playwright: Chrome, else Edge, else Playwright's own Chromium) draws the same
  book with the same code.
- macOS, Windows, Linux. If the bridge is not running, this server starts it.
Run: uv run -q --no-project --with playwright --with pillow --with pillow-heif python mcp/photobook_mcp.py
Environment: PBS_PORT (8799), PBS_DATA (<Documents>/Photo Book Studio), PBS_CONFIG, PBS_APP (macOS app),
PBS_BOOK_DIRS (extra folders for list_books, separated by os.pathsep: ':' on macOS / Linux, ';' on Windows).
"""
import atexit
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mini_mcp import MCPServer, ToolError  # noqa: E402
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "server"))
import pbs_common as C  # noqa: E402

BRIDGE = "http://127.0.0.1:%s" % os.environ.get("PBS_PORT", "8799")
DATA = C.data_dir()
BOOK_DIRS = [d for d in os.environ.get("PBS_BOOK_DIRS", "").split(os.pathsep) if d]

app = MCPServer("photobook", version="2.0.0", instructions=(
    "Photo Book Studio = a photobook editor, driven LIVE in Marcos's open editor window (locked while you work). "
    "ALWAYS call `finish` when you are done or before you ask him anything. Ask first before deleting pages or "
    "replacing photos he placed."))

# ------------------------------------------------------------------ bridge


def _token():
    return C.read_token()


def _http(path, body=None, timeout=120):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BRIDGE + path, data=data, method="POST" if body is not None else "GET",
                                 headers={"X-PBS-Token": _token(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error")
        except Exception:
            msg = str(e)
        raise ToolError("Bridge: %s" % msg)


def _bridge_up():
    try:
        _http("/api/status", timeout=3)
        return True
    except Exception:
        return False


def _ensure_bridge():
    if _bridge_up():
        return
    if C.start_bridge() and _bridge_up():
        return
    raise ToolError("The Photo Book Studio bridge did not start. Log: %s. Start it by hand: python \"%s\""
                    % (os.path.join(C.log_dir(), "bridge.log"), os.path.join(C.ROOT, "server", "bridge.py")))


def _ensure_window():
    _ensure_bridge()
    if _http("/api/status")["window"].get("connected"):
        return False
    C.open_window()
    for _ in range(60):
        time.sleep(0.5)
        if _http("/api/status")["window"].get("connected"):
            return True
    raise ToolError("Opened Photo Book Studio, but its window did not connect in 30 s. Is a dialog open in the browser?")


def _cmd(op, args=None, timeout=120):
    _ensure_window()
    args = {k: v for k, v in (args or {}).items() if v is not None}
    r = _http("/api/cmd", {"op": op, "args": args, "timeout": timeout}, timeout=timeout + 10)
    if r.get("error") == "no-window":
        _ensure_window()
        r = _http("/api/cmd", {"op": op, "args": args, "timeout": timeout}, timeout=timeout + 10)
    if not r.get("ok"):
        raise ToolError(r.get("error") or "the editor refused the command")
    return r.get("result")

# ------------------------------------------------------------------ hidden Chrome for previews + PDF

_pw = {"pw": None, "browser": None, "page": None}


def _render_page():
    p = _pw["page"]
    if p is not None:
        try:
            p.evaluate("1")
            return p
        except Exception:
            _close()
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise ToolError("Playwright is missing. Run the server as: uv run --with playwright python photobook_mcp.py")
    pw = sync_playwright().start()
    browser, err = None, None
    for how in ({"channel": "chrome"}, {"channel": "msedge"}, {"executable_path": C.find_chrome()}, {}):
        if "executable_path" in how and not how["executable_path"]:
            continue
        try:
            browser = pw.chromium.launch(headless=True, args=C.chrome_flags(), **how)
            break
        except Exception as e:
            err = err or e
    if not browser:
        pw.stop()
        raise ToolError("Could not start a hidden Chrome. Install Google Chrome, or run: uvx playwright install chromium. (%s)" % err)
    page = browser.new_context(viewport={"width": 1600, "height": 1000}, device_scale_factor=1).new_page()
    page.set_default_timeout(10 * 60 * 1000)
    page.goto(BRIDGE + "/editor/index.html?render=1", wait_until="load")
    page.wait_for_function("() => window.PBSRender && typeof book !== 'undefined' && book", timeout=30000)
    _pw.update(pw=pw, browser=browser, page=page)
    return page


def _close():
    try:
        if _pw["browser"]:
            _pw["browser"].close()
    except Exception:
        pass
    try:
        if _pw["pw"]:
            _pw["pw"].stop()
    except Exception:
        pass
    _pw.update(pw=None, browser=None, page=None)


atexit.register(_close)


def _setup_render():
    st = _cmd("state")
    page = _render_page()
    page.evaluate("s => PBSRender.setup(s)", st)
    return page, st


def _pdf_stream(page, path):
    """Page.printToPDF as a stream: a whole photobook is bigger than one CDP message can hold."""
    cdp = page.context.new_cdp_session(page)
    try:
        r = cdp.send("Page.printToPDF", {"printBackground": True, "preferCSSPageSize": True, "transferMode": "ReturnAsStream"})
        h = r["stream"]
        with open(path, "wb") as f:
            while True:
                c = cdp.send("IO.read", {"handle": h, "size": 8 * 1024 * 1024})
                data = c.get("data", "")
                f.write(base64.b64decode(data) if c.get("base64Encoded") else data.encode("latin-1"))
                if c.get("eof"):
                    break
        cdp.send("IO.close", {"handle": h})
    finally:
        cdp.detach()


def _safe(s):
    return re.sub(r"[^\w\- ]+", "", s or "book").strip() or "book"


def _free(path):
    if not os.path.exists(path):
        return path
    stem, ext = os.path.splitext(path)
    n = 2
    while os.path.exists("%s_%d%s" % (stem, n, ext)):
        n += 1
    return "%s_%d%s" % (stem, n, ext)


def _sheet_list(sheets, info):
    n = len(info["sheets"])
    if sheets in (None, "", "current"):
        return [info["current_sheet"]]
    if sheets == "all":
        return list(range(n))
    if not isinstance(sheets, list):
        sheets = [sheets]
    out = []
    for s in sheets:
        if isinstance(s, int):
            out.append(s)
        else:
            out.append(_cmd("sheet", {"sheet": s, "show": False})["index"])
    return out

# ------------------------------------------------------------------ tools

NOTE = {"type": "string", "description": "Short text shown in the user's window while you work (e.g. 'Arranging the beach photos')."}
SHEET = {"type": ["integer", "string"], "description": "Sheet: index (0 = cover) or label like 'page 4-5' / 'page 5'. Default: the one on screen."}
SIDE = {"type": "string", "enum": ["L", "R", "both", "spread"], "description": "L = left page, R = right page, both = each page separately, spread = across both pages."}


@app.tool("status", "Is the bridge running, is the editor window open, and what book is in it. Does not open the window.")
def status():
    if not _bridge_up():
        return {"bridge": "down", "fix": "Any other tool starts it. By hand: python \"%s\"" % os.path.join(C.ROOT, "server", "bridge.py")}
    st = _http("/api/status")
    return {"bridge": "up", "url": BRIDGE + "/", "window": st["window"], "photo_folders_allowed": st["folders"], "data": st["data"]}


@app.tool("book_info", "Overview of the open book: title, file, photo folders, and every sheet (index, label, photo frames, "
          "filled / empty, low-dpi count). Opens the editor window if it is closed. START HERE. Photo Book Studio = a photobook "
          "editor (spreads of two pages, e.g. A4: 420x297 mm; a cover with a spine). This server edits the book LIVE in the "
          "user's open editor window: the user watches every change, and the window is locked (watch only) while you work. "
          "ALWAYS call `finish` when you are done or need the user's answer, so they get control back. Workflow: book_info → "
          "show_sheet → library → change things (layout, shuffle_layout / layout_more / layout_less / layout_designs + "
          "apply_design, set_photo, crop_photo, swap_photos, update_items, add_items, even_spacing, set_background, pages) → "
          "preview → fix → save_book → finish. Every change is ONE undo step (undo tool or Cmd+Z), and frames glide to their "
          "new places in the window.")
def book_info():
    return _cmd("book_info")


@app.tool("show_sheet", "Everything on one sheet (spread): every item with id, type, x/y/w/h in mm, side (L/R/both), rotation; "
          "photos with file, loaded, pixel size, dpi, crop, zoom, focus. Also shows that sheet in the user's window. Coordinates: "
          "mm from the top-left of the whole spread; a spread has a left page (side L) and a right page (side R); on the cover "
          "the halves are split by the spine (L = back, R = front). Sheets: index 0 = cover, or a label ('page 4-5', 'page 5').",
          {"sheet": SHEET, "show": {"type": "boolean", "description": "Switch the window to this sheet (default true)."}, "note": NOTE})
def show_sheet(sheet=None, show=True, note=None):
    return _cmd("sheet", {"sheet": sheet, "show": show, "note": note})


@app.tool("library", "Photos loaded in the editor: file (use it in set_photo / layout), pixel size, orientation, megapixels, "
          "the sheets it is used on.", {
              "query": {"type": "string", "description": "Part of the file name."},
              "unused": {"type": "boolean", "description": "Only photos not used anywhere in the book."},
              "orientation": {"type": "string", "enum": ["landscape", "portrait", "square"]},
              "limit": {"type": "integer"}, "offset": {"type": "integer"}, "note": NOTE})
def library(query=None, unused=None, orientation=None, limit=None, offset=None, note=None):
    return _cmd("library", {"query": query, "unused": unused, "orientation": orientation, "limit": limit, "offset": offset})


@app.tool("load_photo_folder", "Load every photo of a folder (and its subfolders) into the editor's library. HEIC works. "
          "The folder is remembered in the book.", {"path": {"type": "string"}, "note": NOTE}, ["path"])
def load_photo_folder(path, note=None):
    return _cmd("load_folder", {"path": os.path.abspath(os.path.expanduser(path)), "note": note}, timeout=600)


@app.tool("go_to", "Show a sheet in the user's window (fit to screen).", {"sheet": SHEET, "note": NOTE}, ["sheet"])
def go_to(sheet, note=None):
    return _cmd("goto", {"sheet": sheet, "note": note})


@app.tool("select_item", "Select (highlight) an item in the user's window, to point at it.", {"sheet": SHEET, "id": {"type": "string"}}, ["id"])
def select_item(id, sheet=None):
    return _cmd("select", {"sheet": sheet, "id": id})


@app.tool("layout", "Make a new photo layout on a page. Removes the photo frames on that side and builds new frames that fill "
          "the page inside the margins, then puts the photos in (cropped to fill, centred on the old focus). "
          "photos: file names from `library` and/or ids of frames already on the sheet (their photo + crop focus is kept), "
          "in order; 'empty' = an empty frame. Without photos it re-arranges the photos already on that side. "
          "style: auto = justified rows or columns that keep each photo's shape as much as possible (default); "
          "grid = equal cells; hero = first photo big (60 %), the rest around it; full = one photo fills the page. "
          "frames = your own design: [[x, y, w, h], ...] as fractions 0-1 of the area inside the margins (gaps are added "
          "between touching frames). no_crop = keep whole photos (leaves white space). margin 0 = full bleed.", {
              "sheet": SHEET, "side": SIDE,
              "photos": {"type": "array", "items": {"type": "string"}},
              "style": {"type": "string", "enum": ["auto", "grid", "hero", "full"]},
              "frames": {"type": "array", "items": {"type": "array", "items": {"type": "number"}}},
              "margin": {"type": "number", "description": "mm (default: book margin)"},
              "gap": {"type": "number", "description": "mm (default: book gap)"},
              "columns": {"type": "integer", "description": "grid only: force the number of columns"},
              "count": {"type": "integer", "description": "make at least this many frames (extra ones empty)"},
              "box": {"type": "array", "items": {"type": "number"}, "description": "[x, y, w, h] mm: lay out inside this box instead of the page"},
              "no_crop": {"type": "boolean"}, "note": NOTE}, ["side"])
def layout(side, sheet=None, photos=None, style=None, frames=None, margin=None, gap=None, columns=None, count=None, box=None,
           no_crop=None, note=None):
    return _cmd("layout", dict(sheet=sheet, side=side, photos=photos, style=style, frames=frames, margin=margin, gap=gap,
                               columns=columns, count=count, box=box, no_crop=no_crop, note=note))


@app.tool("set_photo", "Put a photo in a frame (replaces the one there). It is cropped to fill the frame; focus = [x, y] 0-1 "
          "point of the photo to keep in the centre (faces!), zoom >= 1. Ask the user before replacing a photo they placed "
          "themselves, unless they asked for it.", {
              "sheet": SHEET, "id": {"type": "string"}, "file": {"type": "string"},
              "focus": {"type": "array", "items": {"type": "number"}}, "zoom": {"type": "number"}, "flip": {"type": "boolean"}, "note": NOTE},
          ["id", "file"])
def set_photo(id, file, sheet=None, focus=None, zoom=None, flip=None, note=None):
    return _cmd("photo_set", dict(sheet=sheet, id=id, file=file, focus=focus, zoom=zoom, flip=flip, note=note))


@app.tool("crop_photo", "Move / zoom / turn the photo inside its frame (the toolbar buttons of the editor). focus = [x, y] 0-1 "
          "centre of the visible part; zoom 1 = just fills the frame, 2 = twice as close; reset = centre and zoom 1; "
          "rotate = 0/90/180/270 degrees clockwise (the photo turns, the frame stays); fit = true shows the WHOLE photo "
          "in the frame (bars at two sides, no crop), false = fill the frame again; flip = mirror.", {
              "sheet": SHEET, "id": {"type": "string"}, "focus": {"type": "array", "items": {"type": "number"}},
              "zoom": {"type": "number"}, "flip": {"type": "boolean"}, "reset": {"type": "boolean"},
              "rotate": {"type": "integer", "enum": [0, 90, 180, 270]}, "fit": {"type": "boolean"}, "note": NOTE}, ["id"])
def crop_photo(id, sheet=None, focus=None, zoom=None, flip=None, reset=None, rotate=None, fit=None, note=None):
    return _cmd("photo_crop", dict(sheet=sheet, id=id, focus=focus, zoom=zoom, flip=flip, reset=reset, rotate=rotate, fit=fit, note=note))


PART = {"type": "string", "enum": ["L", "R", "spread"],
        "description": "L = left page (back cover), R = right page (front cover), spread = the whole spread (only when a "
                       "photo crosses the middle). Default R."}


@app.tool("shuffle_layout", "The Shuffle button: a new collage for the photos of one page (other style, photos in a new "
          "order, little crop). Same photos; only the frames move. Call it again for another one.",
          {"sheet": SHEET, "side": PART, "note": NOTE})
def shuffle_layout(sheet=None, side=None, note=None):
    return _cmd("layout_shuffle", dict(sheet=sheet, side=side, note=note))


@app.tool("layout_more", "The + button: one more photo frame on a page; all frames of the page are arranged again. The new "
          "frame is empty, or holds `file` (a photo from library).", {"sheet": SHEET, "side": PART, "file": {"type": "string"}, "note": NOTE})
def layout_more(sheet=None, side=None, file=None, note=None):
    return _cmd("layout_more", dict(sheet=sheet, side=side, file=file, note=note))


@app.tool("layout_less", "The − button: one photo frame less on a page (an empty frame first, else the smallest photo, or "
          "the frame `id`); the other frames are arranged again. The photo stays in the library.",
          {"sheet": SHEET, "side": PART, "id": {"type": "string"}, "note": NOTE})
def layout_less(sheet=None, side=None, id=None, note=None):
    return _cmd("layout_less", dict(sheet=sheet, side=side, id=id, note=note))


@app.tool("layout_designs", "List the collage designs that fit the photos of one page (key, name, frames in mm, which one is "
          "used now). Use apply_design with a key.", {"sheet": SHEET, "side": PART})
def layout_designs(sheet=None, side=None):
    return _cmd("layout_designs", dict(sheet=sheet, side=side))


@app.tool("apply_design", "Use one design from layout_designs (key, e.g. 'rows0', 'grid', 'hero-left', 'split-v'). Same photos, "
          "same order; the frames glide to the new places.", {"sheet": SHEET, "side": PART, "key": {"type": "string"}, "note": NOTE}, ["key"])
def apply_design(key, sheet=None, side=None, note=None):
    return _cmd("layout_design", dict(sheet=sheet, side=side, key=key, note=note))


@app.tool("clear_photo", "Take the photo out of a frame (the frame stays, empty). Ask the user before removing a photo they placed themselves, unless they asked for it.", {"sheet": SHEET, "id": {"type": "string"}, "note": NOTE}, ["id"])
def clear_photo(id, sheet=None, note=None):
    return _cmd("photo_clear", dict(sheet=sheet, id=id, note=note))


@app.tool("swap_photos", "Swap the photos of two frames (same or different sheets). Each keeps its focus point.", {
    "a": {"type": "object", "description": "{sheet, id}"}, "b": {"type": "object", "description": "{sheet, id}"}, "note": NOTE}, ["a", "b"])
def swap_photos(a, b, note=None):
    return _cmd("photos_swap", dict(a=a, b=b, note=note))


@app.tool("add_items", "Add frames, texts or art to a sheet. items: [{type: photo|text|art, x, y, w, h (mm), rot, opacity, "
          "file (photo), focus, zoom, text: {content, font ('Londrina Solid Black' | 'Open Sans' | 'Georgia' | 'Helvetica Neue'), "
          "sizePt, color, align, valign, bold, italic}, src (art image), z: 'back'}].", {
              "sheet": SHEET, "items": {"type": "array", "items": {"type": "object"}}, "note": NOTE}, ["items"])
def add_items(items, sheet=None, note=None):
    return _cmd("items_add", dict(sheet=sheet, items=items, note=note))


@app.tool("update_items", "Move / resize / rotate items or change text. items: [{id, x, y, w, h, rot, opacity, text: {...}, "
          "z: 'front' | 'back' | index}]. A photo keeps its zoom and centre when its frame changes size.", {
              "sheet": SHEET, "items": {"type": "array", "items": {"type": "object"}}, "note": NOTE}, ["items"])
def update_items(items, sheet=None, note=None):
    return _cmd("items_update", dict(sheet=sheet, items=items, note=note))


@app.tool("delete_items", "Delete items (frames, texts, art) from a sheet. Ask the user first unless they asked for it.", {"sheet": SHEET, "ids": {"type": "array", "items": {"type": "string"}}, "note": NOTE}, ["ids"])
def delete_items(ids, sheet=None, note=None):
    return _cmd("items_delete", dict(sheet=sheet, ids=ids, note=note))


@app.tool("even_spacing", "Margins and gaps of a page (the editor's Margins & gaps panel): margin = space to the page edges, "
          "gap = space between photos, in mm. Keeps the collage (order and proportions). Without margin / gap it makes the "
          "page's current values even. Shuffle, More, Less and Layouts keep each page's values (show_sheet: spacing_mm). "
          "mode: mg = margins + gaps (default), g = gaps only, m = margins only.", {
              "sheet": SHEET, "side": SIDE, "mode": {"type": "string", "enum": ["mg", "g", "m"]},
              "margin": {"type": "number"}, "gap": {"type": "number"}, "note": NOTE})
def even_spacing(sheet=None, side=None, mode=None, margin=None, gap=None, note=None):
    return _cmd("tidy", dict(sheet=sheet, side=side, mode=mode, margin=margin, gap=gap, note=note))


@app.tool("set_background", "Sheet background: color '#rrggbb' and/or image (absolute path, or null to remove); side L/R puts "
          "the image on one page only.", {"sheet": SHEET, "color": {"type": "string"}, "image": {"type": ["string", "null"]},
                                           "side": {"type": "string", "enum": ["L", "R"]}, "note": NOTE})
def set_background(sheet=None, color=None, image="__keep__", side=None, note=None):
    args = dict(sheet=sheet, color=color, side=side, note=note)
    if image != "__keep__":
        args["image"] = image or ""
    return _cmd("background", args)


@app.tool("add_pages", "Add empty spreads after a sheet.", {"after": SHEET, "count": {"type": "integer"}, "note": NOTE})
def add_pages(after=None, count=1, note=None):
    return _cmd("sheet_add", dict(after=after, count=count, note=note))


@app.tool("duplicate_page", "Copy a spread (placed right after it).", {"sheet": SHEET, "note": NOTE})
def duplicate_page(sheet=None, note=None):
    return _cmd("sheet_duplicate", dict(sheet=sheet, note=note))


@app.tool("delete_page", "Delete a spread (not the cover). Ask the user first unless they asked for it.", {"sheet": SHEET, "note": NOTE}, ["sheet"])
def delete_page(sheet, note=None):
    return _cmd("sheet_delete", dict(sheet=sheet, note=note))


@app.tool("move_page", "Move a spread to another position (index, 1 = right after the cover).", {"sheet": SHEET, "to": {"type": "integer"}, "note": NOTE}, ["sheet", "to"])
def move_page(sheet, to, note=None):
    return _cmd("sheet_move", dict(sheet=sheet, to=to, note=note))


@app.tool("check_resolution", "Print-quality check of every placed photo: lists the ones under min_dpi (default 150) with the "
          "biggest frame size that would still be sharp, plus empty frames and photos not loaded. Print quality: 150 dpi minimum, "
          "200+ good, 300 perfect.",
          {"min_dpi": {"type": "integer"}, "sheet": SHEET, "list_missing": {"type": "boolean", "description": "Also list every frame whose original photo is missing (old Pixory preview)."}, "note": NOTE})
def check_resolution(min_dpi=None, sheet=None, list_missing=None, note=None):
    return _cmd("resolution", dict(min_dpi=min_dpi, sheet=sheet, list_missing=list_missing, note=note))


@app.tool("set_title", "Rename the book.", {"title": {"type": "string"}}, ["title"])
def set_title(title):
    return _cmd("title", {"title": title})


@app.tool("set_defaults", "Book default margin and gap (mm), used only for pages without photos yet (pages with photos keep their own).", {"margin": {"type": "number"}, "gap": {"type": "number"}})
def set_defaults(margin=None, gap=None):
    return _cmd("defaults", {"margin": margin, "gap": gap})


@app.tool("undo", "Undo the last change(s) (each tool call = one step; the user's own changes are steps too).", {"steps": {"type": "integer"}})
def undo(steps=1):
    return _cmd("undo", {"steps": steps})


@app.tool("redo", "Redo undone change(s).", {"steps": {"type": "integer"}})
def redo(steps=1):
    return _cmd("redo", {"steps": steps})


@app.tool("save_book", "Save the book as a .book.json file (default: the file it was opened from / last saved to). Never "
          "overwrites another existing file unless overwrite=true.", {"path": {"type": "string"}, "overwrite": {"type": "boolean"}})
def save_book(path=None, overwrite=False):
    if path:
        path = os.path.abspath(os.path.expanduser(path))
        if not path.endswith(".json"):
            path += ".book.json"
        cur = _cmd("book_info").get("file")
        if os.path.exists(path) and path != cur and not overwrite:
            raise ToolError("%s already exists. Pick another name or pass overwrite=true." % path)
    return _cmd("save", {"path": path, "note": "Saving"})


@app.tool("open_book", "Open a .book.json file in the user's window (the current book stays in the autosave and undo history).",
          {"path": {"type": "string"}}, ["path"])
def open_book(path):
    return _cmd("open", {"path": os.path.abspath(os.path.expanduser(path)), "note": "Opening a book"}, timeout=600)


@app.tool("new_book", "Start a new empty book: cover + page 1 (right) + spreads + last page (left). pages = inside pages (even). "
          "spine mm: ask the print shop. Saves it to path if given.", {
              "title": {"type": "string"}, "pages": {"type": "integer"}, "spine": {"type": "number"},
              "page_w": {"type": "number"}, "page_h": {"type": "number"}, "photo_folder": {"type": "string"},
              "path": {"type": "string"}}, ["title"])
def new_book(title, pages=40, spine=10, page_w=210, page_h=297, photo_folder=None, path=None):
    if path:
        path = os.path.abspath(os.path.expanduser(path))
        if os.path.exists(path):
            raise ToolError("%s already exists." % path)
    if photo_folder:
        photo_folder = os.path.abspath(os.path.expanduser(photo_folder))
    return _cmd("new_book", dict(title=title, pages=pages, spine=spine, page_w=page_w, page_h=page_h,
                                 photo_folder=photo_folder, path=path, note="Making a new book"), timeout=600)


@app.tool("list_books", "Find .book.json files (Photo Book Studio folder, Documents, Downloads, Desktop, PBS_BOOK_DIRS).")
def list_books():
    out = []
    seen = set()
    for root in [DATA] + BOOK_DIRS + [os.path.expanduser(x) for x in ("~/Documents", "~/Downloads", "~/Desktop")]:
        if not os.path.isdir(root):
            continue
        for dp, dns, fns in os.walk(root):
            dns[:] = [d for d in dns if not d.startswith(".") and d not in ("photos", "node_modules", "Previews", "Exports")]
            if dp.count(os.sep) - root.count(os.sep) > 2:
                dns[:] = []
            for f in fns:
                if f.endswith(".book.json"):
                    p = os.path.join(dp, f)
                    if p in seen:
                        continue
                    seen.add(p)
                    out.append({"path": p, "modified": time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(p)))})
    return sorted(out, key=lambda x: x["modified"], reverse=True)


@app.tool("preview", "Render sheets to PNG (same drawing code as the editor) and return the file paths: READ them to check "
          "your work (check crops, faces, gaps). Marks (default on): red outline = under 150 dpi, orange dashed = empty frame, grey dashed = photo not "
          "loaded (shows the old preview), dashed line = the fold.", {
              "sheets": {"description": "A sheet, a list of sheets, or 'all'. Default: the one on screen."},
              "scale": {"type": "number", "description": "pixels per mm (default 3.2 → 1344 px wide spread)"},
              "marks": {"type": "boolean"}})
def preview(sheets=None, scale=3.2, marks=True):
    info = _cmd("book_info")
    idx = _sheet_list(sheets, info)
    page, st = _setup_render()
    folder = os.path.join(DATA, "Previews", _safe(info["title"]))
    os.makedirs(folder, exist_ok=True)
    out = []
    for i in idx:
        r = page.evaluate("([i, k, m]) => PBSRender.sheet(i, k, m)", [i, scale, marks])
        path = os.path.join(folder, "%02d %s.png" % (i, _safe(r["label"])))
        page.locator("#render").screenshot(path=path)
        out.append({"sheet": i, "label": r["label"], "png": path, "px": [r["w"], r["h"]]})
    res = {"previews": out}
    if st.get("blob_photos"):
        res["warning"] = "%d photos were loaded with the browser picker and cannot be drawn here (they show as not loaded). Load their folder with load_photo_folder." % st["blob_photos"]
    return res


@app.tool("overview", "One PNG with every sheet of the book small, with index + label (a contact sheet). READ it.", {
    "columns": {"type": "integer", "description": "default 4"}, "height": {"type": "integer", "description": "px per sheet, default 150"},
    "marks": {"type": "boolean"}})
def overview(columns=4, height=150, marks=True):
    info = _cmd("book_info")
    page, st = _setup_render()
    page.evaluate("([c, h, m]) => PBSRender.overview(c, h, m)", [columns, height, marks])
    folder = os.path.join(DATA, "Previews", _safe(info["title"]))
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "overview.png")
    page.locator("#render").screenshot(path=path)
    return {"png": path, "sheets": len(info["sheets"])}


@app.tool("export_pdf", "Make the print PDF (exact page sizes) without the print dialog. Each photo is resized to `dpi` "
          "(default 300) for its frame, so the file stays small; photos below that keep their full resolution. "
          "single_pages = every spread as 2 pages. Default file: ~/Documents/Photo Book Studio/Exports/<title>.pdf "
          "(never overwrites). Takes 1-3 minutes for a big book.", {"path": {"type": "string"}, "single_pages": {"type": "boolean"},
                                                                   "dpi": {"type": "integer"},
                                                                   "sheets": {"description": "Only these sheets (list of indexes / labels). Default: the whole book."}})
def export_pdf(path=None, single_pages=False, dpi=300, sheets=None):
    info = _cmd("book_info")
    page, st = _setup_render()
    if not path:
        path = os.path.join(DATA, "Exports", _safe(info["title"]) + (" single pages" if single_pages else "") + ".pdf")
    path = _free(os.path.abspath(os.path.expanduser(path)))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    only = _sheet_list(sheets, info) if sheets is not None else None
    r = page.evaluate("([s, d, o]) => PBSRender.print(s, d, o)", [bool(single_pages), int(dpi), only])
    _pdf_stream(page, path)
    res = {"pdf": path, "pages": r["pages"], "photos_resized_to_dpi": r["resized"], "dpi": dpi, "mb": round(os.path.getsize(path) / 1e6, 1)}
    q = _cmd("resolution", {})
    if q["too_low"] or q["empty_frames"] or q["photos_not_loaded"] or q.get("original_missing"):
        res["check"] = {"under_150_dpi": q["too_low"], "empty_frames": q["empty_frames"], "photos_not_loaded": q["photos_not_loaded"],
                        "low_res_pixory_previews": q.get("original_missing", 0)}
    return res


@app.tool("finish", "Unlock the window: the user gets control back. ALWAYS call it when you are done, or before you ask the user something.",
          {"message": {"type": "string", "description": "Shown in the status bar."}})
def finish(message=None):
    if not _bridge_up() or not _http("/api/status")["window"].get("connected"):
        return {"locked": False, "note": "no window open"}
    return _cmd("unlock", {"message": message})


if __name__ == "__main__":
    app.run()
