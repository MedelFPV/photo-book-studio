#!/usr/bin/env python3
"""Photo Book Studio bridge (macOS, Windows, Linux).

- Serves the editor on http://127.0.0.1:8799/ (web root = this repository).
- Serves photos from folders the user opened (/photo?p=<absolute path>[&max=360]). HEIC becomes JPEG, thumbnails
  are cached. Image work: macOS `sips`, else Pillow (pip install pillow pillow-heif), else the original files.
  Open / Save dialogs: macOS osascript; Linux zenity / kdialog; else tkinter; else the editor asks for a typed path.
- Passes commands from Claude (the photobook MCP, mcp/photobook_mcp.py) to the open editor window and waits for the
  answer. The window polls /api/poll; while Claude works the window is locked (watch only).
- Saves / reads .book.json files. Exports and previews go to PBS_DATA (default <Documents>/Photo Book Studio/).

Only listens on 127.0.0.1. Every /api/ call needs a random token (file "token" in the settings folder, see
pbs_common.config_dir; the editor page gets it injected when the bridge serves it), so other web pages cannot read
your photos. Environment: PBS_PORT (8799), PBS_DATA, PBS_CONFIG, PBS_CACHE, PBS_CHROME, PBS_CHROME_FLAGS.
"""
import hashlib
import http.server
import json
import os
import secrets
import socketserver
import shutil
import urllib.request
import socket
import base64
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pbs_common as C  # noqa: E402

if "--log" in sys.argv[1:-1] or sys.stderr is None:   # --log FILE, or pythonw.exe (Windows, no console): log to a file
    _lf = sys.argv[sys.argv.index("--log") + 1] if "--log" in sys.argv[1:-1] else os.path.join(C.log_dir(), "bridge.log")
    os.makedirs(os.path.dirname(_lf), exist_ok=True)
    sys.stderr = sys.stdout = open(_lf, "a", buffering=1, encoding="utf-8")

ROOT = C.ROOT   # the repository (editor/ lives here)
PORT = C.PORT
DATA = C.data_dir()        # books, exports, previews (the user's files)
CONFIG = C.config_dir()    # token, allowed folders, autosave (internal)
CACHE = C.cache_dir()      # thumbnails
STATE = os.path.join(CONFIG, "state.json")
TOKEN_FILE = C.TOKEN_FILE
AUTOSAVE = os.path.join(CONFIG, "autosave.book.json")
IMG_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".heic", ".heif", ".avif", ".tif", ".tiff"}
WEB_OK = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"}
GIF1 = bytes.fromhex("47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b")

for _d in (DATA, CONFIG, CACHE):
    os.makedirs(_d, exist_ok=True)
for _old, _new in ((".token", TOKEN_FILE), (".bridge-state.json", STATE), ("autosave.book.json", AUTOSAVE)):
    _old = os.path.join(DATA, _old)   # version 2.0 kept these in the data folder: move them to the settings folder
    if os.path.exists(_old) and not os.path.exists(_new):
        shutil.move(_old, _new)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def _token():
    try:
        t = open(TOKEN_FILE).read().strip()
        if len(t) >= 20:
            return t
    except OSError:
        pass
    t = secrets.token_urlsafe(24)
    with open(TOKEN_FILE, "w") as f:
        f.write(t)
    os.chmod(TOKEN_FILE, 0o600)
    return t


TOKEN = _token()

# ------------------------------------------------------------------ persistent state (allowed photo folders)

_state_lock = threading.Lock()


def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {"folders": []}


def save_state(st):
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f, indent=1)
    os.replace(tmp, STATE)


def allow_folder(path):
    path = os.path.realpath(path)
    with _state_lock:
        st = load_state()
        if path not in st["folders"]:
            st["folders"].append(path)
            save_state(st)


def allowed(path):
    rp = os.path.normcase(os.path.realpath(path))
    for f in load_state()["folders"] + [ROOT]:
        f = os.path.normcase(os.path.realpath(f))
        if rp == f or rp.startswith(f + os.sep):
            return True
    return False

# ------------------------------------------------------------------ image helpers
SIPS = "/usr/bin/sips" if C.MAC and os.path.exists("/usr/bin/sips") else None
try:
    from PIL import Image, ImageOps
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except Exception:
        pass
except Exception:
    Image = None
PIL = Image is not None and (not SIPS or os.environ.get("PBS_IMAGES") == "pillow")
NEED_PIL = "Install Pillow to show this photo: python -m pip install pillow pillow-heif"


def _exif_orientation(t):
    try:
        e = "<" if t[:2] == b"II" else ">"
        off = struct.unpack(e + "I", t[4:8])[0]
        n = struct.unpack(e + "H", t[off:off + 2])[0]
        for i in range(n):
            p = off + 2 + i * 12
            if struct.unpack(e + "H", t[p:p + 2])[0] == 0x0112:
                return struct.unpack(e + "H", t[p + 8:p + 10])[0]
    except Exception:
        pass
    return 1


def jpeg_size(path):
    m = jpeg_meta(path)
    if not m:
        return None
    w, h, o = m
    return (h, w) if o in (5, 6, 7, 8) else (w, h)


def jpeg_meta(path):
    """(raw width, raw height, EXIF orientation) of a JPEG, or None."""
    with open(path, "rb") as f:
        if f.read(2) != b"\xff\xd8":
            return None
        orient, w, h = 1, None, None
        while True:
            b = f.read(1)
            while b and b != b"\xff":
                b = f.read(1)
            while b == b"\xff":
                b = f.read(1)
            if not b:
                break
            m = b[0]
            if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7:
                continue
            lb = f.read(2)
            if len(lb) < 2:
                break
            n = struct.unpack(">H", lb)[0]
            if m == 0xE1:
                seg = f.read(n - 2)
                if seg[:6] == b"Exif\x00\x00":
                    orient = _exif_orientation(seg[6:])
                continue
            if m in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                seg = f.read(n - 2)
                h, w = struct.unpack(">HH", seg[1:5])
                break
            if m == 0xDA:
                break
            f.seek(n - 2, 1)
    if not w:
        return None
    return w, h, orient


def orientation(path):
    if path.lower().endswith((".jpg", ".jpeg")):
        m = jpeg_meta(path)
        return m[2] if m else 1
    try:
        if Image is not None:
            with Image.open(path) as im:
                return int(im.getexif().get(0x0112, 1))
        if SIPS:
            r = subprocess.run([SIPS, "-g", "orientation", path], capture_output=True, text=True)
            return int(r.stdout.strip().split()[-1])
    except Exception:
        pass
    return 1


_ROT = {2: ["-f", "horizontal"], 3: ["-r", "180"], 4: ["-f", "vertical"], 5: ["-r", "90", "-f", "horizontal"],
        6: ["-r", "90"], 7: ["-r", "270", "-f", "horizontal"], 8: ["-r", "270"]}


def _upright(src, out):
    """sips drops the EXIF orientation when it resizes or converts: turn the pixels instead."""
    o = orientation(src)
    if o in _ROT and orientation(out) == 1:
        subprocess.run([SIPS] + _ROT[o] + [out], capture_output=True)


def _pil_open(path):
    """Pillow image with the pixels turned upright (EXIF orientation applied), RGB or grey."""
    im = Image.open(path)
    im.seek(0)
    icc = im.info.get("icc_profile") if im.mode in ("RGB", "L") else None
    im = ImageOps.exif_transpose(im)
    if im.mode in ("RGBA", "LA", "P", "PA"):
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, "white")
        bg.paste(im, mask=im.getchannel("A"))
        im = bg
    elif im.mode not in ("RGB", "L"):
        im = im.convert("RGB")
    return im, icc


def _pil_save(im, out, quality, icc):
    kw = {"quality": int(quality)}
    if icc:
        kw["icc_profile"] = icc
    im.save(out + ".tmp", "JPEG", **kw)   # no EXIF: the pixels are already upright
    os.replace(out + ".tmp", out)


def png_size(path):
    with open(path, "rb") as f:
        d = f.read(24)
    if d[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", d[16:24])


def _cache_name(path, tag):
    st = os.stat(path)
    key = "%s|%s|%s|%s" % (path, st.st_mtime_ns, st.st_size, tag)
    return os.path.join(CACHE, hashlib.sha1(key.encode()).hexdigest()[:20] + ".jpg")


def web_copy(path):
    """Path of a file Chrome can show (HEIC / TIFF -> cached JPEG)."""
    ext = os.path.splitext(path)[1].lower()
    if ext in WEB_OK:
        return path
    out = _cache_name(path, "full")
    if not os.path.exists(out):
        if PIL:
            im, icc = _pil_open(path)
            _pil_save(im, out, 92, icc)
        elif SIPS:
            r = subprocess.run([SIPS, "-s", "format", "jpeg", "-s", "formatOptions", "92", path, "--out", out],
                               capture_output=True)
            if r.returncode or not os.path.exists(out):
                raise OSError("sips could not convert " + path)
            _upright(path, out)
        else:
            raise OSError(NEED_PIL)
    return out


def strip_exif(path):
    """Remove the EXIF block (and so the orientation tag) from a JPEG; ICC and pixels stay."""
    d = open(path, "rb").read()
    if d[:2] != b"\xff\xd8":
        return
    out, i = bytearray(b"\xff\xd8"), 2
    while i + 4 <= len(d) and d[i] == 0xFF:
        m = d[i + 1]
        if m == 0xDA:
            break
        if m == 0x01 or 0xD0 <= m <= 0xD7:
            out += d[i:i + 2]
            i += 2
            continue
        n = struct.unpack(">H", d[i + 2:i + 4])[0]
        if not (m == 0xE1 and d[i + 4:i + 10] == b"Exif\x00\x00"):
            out += d[i:i + 2 + n]
        i += 2 + n
    out += d[i:]
    with open(path, "wb") as f:
        f.write(out)


def thumb(path, size, quality=78, upright=False, turn=0, flip=False):
    size = max(64, min(12000, int(size)))
    quality = max(40, min(100, int(quality)))
    turn = int(turn) % 360 if str(turn).lstrip("-").isdigit() else 0
    if turn not in (0, 90, 180, 270):
        turn = 0
    out = _cache_name(path, "u%d" % size + ("q%d" % quality if quality != 78 else "") + ("r" if upright else "")
                      + ("t%d" % turn if turn else "") + ("f" if flip else ""))
    if not os.path.exists(out) and PIL:
        im, icc = _pil_open(path)
        im.thumbnail((size, size), Image.LANCZOS)
        if upright and turn:   # print copy, photo turned in the editor: turn the pixels (clockwise)
            im = im.rotate(-turn, expand=True)
        if upright and flip:
            im = ImageOps.mirror(im)
        _pil_save(im, out, quality, icc)
    elif not os.path.exists(out) and not SIPS:   # no image tool: send the original, the browser scales it
        if os.path.splitext(path)[1].lower() in WEB_OK:
            return path
        raise OSError(NEED_PIL)
    if not os.path.exists(out):
        src = web_copy(path)
        r = subprocess.run([SIPS, "-Z", str(size), "-s", "format", "jpeg", "-s", "formatOptions", str(quality),
                            src, "--out", out], capture_output=True)
        if r.returncode or not os.path.exists(out):
            raise OSError("sips could not make a thumbnail of " + path)
        _upright(src, out)
        if upright:   # print copy: pixels turned, no orientation tag (Chrome then keeps the JPEG as it is in the PDF)
            o = orientation(out)
            if o in _ROT:
                subprocess.run([SIPS] + _ROT[o] + [out], capture_output=True)
            if turn:      # the photo turned in the editor: turn the pixels too (a CSS turn makes Chrome store it raw)
                subprocess.run([SIPS, "--rotate", str(turn), out], capture_output=True)
            if flip:
                subprocess.run([SIPS, "--flip", "horizontal", out], capture_output=True)
            strip_exif(out)
    return out


_dims = {}
_dims_file = os.path.join(CACHE, "dims.json")
try:
    _dims = json.load(open(_dims_file))
except Exception:
    _dims = {}
_dims_lock = threading.Lock()


def image_size(path):
    st = os.stat(path)
    key = "%s|%s" % (path, st.st_mtime_ns)
    if key in _dims:
        return _dims[key]
    ext = os.path.splitext(path)[1].lower()
    wh = None
    try:
        if ext in (".jpg", ".jpeg"):
            wh = jpeg_size(path)
        elif ext == ".png":
            wh = png_size(path)
        if not wh and Image is not None:
            with Image.open(path) as im:
                w, h = im.size
                wh = (h, w) if int(im.getexif().get(0x0112, 1)) in (5, 6, 7, 8) else (w, h)
        if not wh and SIPS:
            src = web_copy(path)
            wh = jpeg_size(src) if src.lower().endswith((".jpg", ".jpeg")) else None
        if not wh and SIPS:
            r = subprocess.run([SIPS, "-g", "pixelWidth", "-g", "pixelHeight", path], capture_output=True, text=True)
            v = dict(l.strip().split(": ") for l in r.stdout.splitlines()[1:] if ": " in l)
            wh = (int(v["pixelWidth"]), int(v["pixelHeight"]))
    except Exception as e:
        log("size failed", path, e)
        return None
    with _dims_lock:
        _dims[key] = list(wh)
    return list(wh)


def _save_dims():
    with _dims_lock:
        tmp = _dims_file + ".tmp"
        json.dump(_dims, open(tmp, "w"))
        os.replace(tmp, _dims_file)


def list_folder(folder):
    folder = os.path.realpath(os.path.expanduser(folder))
    if not os.path.isdir(folder):
        raise ValueError("Folder not found: " + folder)
    allow_folder(folder)
    out = []
    for dp, dns, fns in os.walk(folder):
        dns[:] = sorted(d for d in dns if not d.startswith("."))
        for fn in sorted(fns):
            if fn.startswith(".") or os.path.splitext(fn)[1].lower() not in IMG_EXT:
                continue
            full = os.path.join(dp, fn)
            wh = image_size(full)
            if not wh:
                continue
            st = os.stat(full)
            out.append({"rel": os.path.relpath(full, folder).replace(os.sep, "/"), "name": fn, "path": full, "w": wh[0], "h": wh[1],
                        "v": int(st.st_mtime), "bytes": st.st_size})
    _save_dims()
    return {"folder": folder, "photos": out}

# ------------------------------------------------------------------ live window hub


class Hub:
    def __init__(self):
        self.cv = threading.Condition()
        self.clients = {}     # cid -> {seen, boot, queue, title}
        self.active = None
        self.results = {}

    def _fresh(self, c):
        # a live window always has a poll waiting, or is running a command, or polled a moment ago
        return not c.get("gone") and (c.get("waiting") or c.get("busy") or time.time() - c["seen"] < 8)

    def poll(self, cid, boot, title):
        with self.cv:
            c = self.clients.setdefault(cid, {"seen": 0, "boot": boot, "queue": [], "title": title})
            c["seen"], c["title"] = time.time(), title
            a = self.clients.get(self.active)
            if a is None or not self._fresh(a) or boot > a["boot"]:
                if self.active != cid:
                    log("live window:", cid, title)
                self.active = cid
            end = time.time() + 20
            c["waiting"] = True
            try:
                while not c["queue"] and time.time() < end and self.active == cid and not c.get("gone"):
                    self.cv.wait(timeout=end - time.time())
                    c["seen"] = time.time()
            finally:
                c["waiting"] = False
            cmds, c["queue"] = c["queue"], []
            if cmds:
                c["busy"] = len(cmds)
                self.cv.notify_all()
            for k in [k for k, v in self.clients.items() if time.time() - v["seen"] > 120]:
                del self.clients[k]
            return {"cmds": cmds, "active": self.active == cid}

    def window(self):
        with self.cv:
            a = self.clients.get(self.active)
            if a and self._fresh(a):
                return {"connected": True, "title": a["title"], "id": self.active}
            return {"connected": False}

    def command(self, op, args, timeout=90):
        with self.cv:
            a = self.clients.get(self.active)
            if not a or not self._fresh(a):
                return {"ok": False, "error": "no-window"}
            cid = uuid.uuid4().hex[:12]
            cmd = {"id": cid, "op": op, "args": args or {}}
            a["queue"].append(cmd)
            self.cv.notify_all()
            pick = time.time() + 6        # a window that does not take the command in 6 s is closed
            while cmd in a["queue"] and time.time() < pick:
                self.cv.wait(timeout=pick - time.time())
            if cmd in a["queue"]:
                a["queue"].remove(cmd)
                a["gone"] = True
                return {"ok": False, "error": "no-window"}
            end = time.time() + timeout
            while cid not in self.results and time.time() < end:
                self.cv.wait(timeout=end - time.time())
            if cid not in self.results:
                return {"ok": False, "error": "The editor window did not answer in %d s (is a dialog open in it?)" % timeout}
            return self.results.pop(cid)

    def result(self, cid, res):
        with self.cv:
            self.results[cid] = res
            for c in self.clients.values():
                if c.get("busy"):
                    c["busy"] -= 1
                    c["seen"] = time.time()
            self.cv.notify_all()

    def bye(self, cid):
        with self.cv:
            if cid in self.clients:
                self.clients[cid]["gone"] = True
                log("window closed:", cid)
            self.cv.notify_all()


HUB = Hub()

# ------------------------------------------------------------------ Open / Save dialogs


class NoDialog(Exception):
    pass


def osa(script):
    r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True)
    if r.returncode:
        return None   # cancelled
    return r.stdout.strip() or None


def _q(s):
    return '"' + str(s).replace("\\", "\\\\").replace('"', '\\"') + '"'


_TK = r"""
import sys, tkinter as tk
from tkinter import filedialog
kind, title, name, folder, out = sys.argv[1:6]
r = tk.Tk(); r.withdraw(); r.attributes("-topmost", True); r.update()
o = {"title": title, "parent": r}
if folder: o["initialdir"] = folder
books = [("Photo book", "*.book.json"), ("All files", "*.*")]
if kind == "folder": p = filedialog.askdirectory(mustexist=True, **o)
elif kind == "save": p = filedialog.asksaveasfilename(initialfile=name, defaultextension=".json", filetypes=books, **o)
else: p = filedialog.askopenfilename(filetypes=books, **o)
open(out, "w", encoding="utf-8").write(p or "")
"""


def choose(kind, prompt="", name="", folder=""):
    """Native dialog. Returns a path, None when the user cancels, raises NoDialog when no dialog can be shown."""
    kind = kind if kind in ("folder", "save") else "open"
    name = name or "photobook.book.json"
    folder = folder if folder and os.path.isdir(folder) else ""
    title = prompt or {"folder": "Choose the photo folder", "save": "Save the photo book as",
                       "open": "Open a photo book (.book.json)"}[kind]
    if C.MAC:
        loc = ' default location (POSIX file %s)' % _q(folder) if folder else ""
        if kind == "folder":
            s = 'POSIX path of (choose folder with prompt %s%s)' % (_q(title), loc)
        elif kind == "save":
            s = 'POSIX path of (choose file name with prompt %s default name %s%s)' % (_q(title), _q(name), loc)
        else:
            s = 'POSIX path of (choose file with prompt %s%s)' % (_q(title), loc)
        return osa('tell application "System Events"\nactivate\nset p to %s\nend tell\nreturn p' % s)
    start = folder or DATA
    if not C.WIN and shutil.which("zenity"):
        cmd = ["zenity", "--file-selection", "--title=" + title]
        if kind == "folder":
            cmd += ["--directory", "--filename=" + start.rstrip("/") + "/"]
        elif kind == "save":
            cmd += ["--save", "--confirm-overwrite", "--filename=" + os.path.join(start, name)]
        else:
            cmd += ["--filename=" + start.rstrip("/") + "/", "--file-filter=Photo book | *.book.json *.json",
                    "--file-filter=All files | *"]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode in (0, 1):   # 1 = cancelled
            return r.stdout.strip() or None
    if not C.WIN and shutil.which("kdialog"):
        cmd = {"folder": ["kdialog", "--title", title, "--getexistingdirectory", start],
               "save": ["kdialog", "--title", title, "--getsavefilename", os.path.join(start, name), "*.book.json"],
               "open": ["kdialog", "--title", title, "--getopenfilename", start, "*.book.json *.json"]}[kind]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode in (0, 1):
            return r.stdout.strip() or None
    out = os.path.join(CACHE, "dialog-%s.txt" % uuid.uuid4().hex[:8])   # tkinter, in its own process
    try:
        r = subprocess.run([sys.executable, "-c", _TK, kind, title, name, start, out], capture_output=True,
                           creationflags=C.NO_WINDOW)
        if r.returncode == 0 and os.path.exists(out):
            return open(out, encoding="utf-8").read().strip() or None
        raise NoDialog((r.stderr or b"").decode(errors="replace")[-300:] or "no dialog")
    finally:
        try:
            os.remove(out)
        except OSError:
            pass


# ------------------------------------------------------------------ PDF export (hidden Chrome, no print dialog)
JOBS = {}


def _chrome():
    return C.find_chrome()


def _safe_name(t):
    return "".join(c for c in (t or "photobook") if c.isalnum() or c in " -_.,()&'").strip() or "photobook"


def _free(path):
    base, ext = os.path.splitext(path)
    n = 2
    while os.path.exists(path):
        path = "%s %d%s" % (base, n, ext)
        n += 1
    return path


class CDP:
    """A very small Chrome DevTools Protocol client (one page, text frames), standard library only."""

    def __init__(self, ws_url):
        u = urllib.parse.urlsplit(ws_url)
        self.sock = socket.create_connection((u.hostname, u.port), timeout=120)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (u.path, u.hostname, u.port, key)).encode())
        head = b""
        while b"\r\n\r\n" not in head:
            c = self.sock.recv(1)
            if not c:
                raise OSError("DevTools closed the connection")
            head += c
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise OSError("DevTools refused the connection")
        self.n = 0

    def _recv_exact(self, n):
        buf = b""
        while len(buf) < n:
            c = self.sock.recv(min(1 << 20, n - len(buf)))
            if not c:
                raise OSError("DevTools closed the connection")
            buf += c
        return buf

    def _frame(self):
        b1, b2 = self._recv_exact(2)
        n = b2 & 0x7F
        if n == 126:
            n = struct.unpack(">H", self._recv_exact(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", self._recv_exact(8))[0]
        if b2 & 0x80:
            mask = self._recv_exact(4)
            data = bytearray(self._recv_exact(n))
            for i in range(n):
                data[i] ^= mask[i % 4]
            data = bytes(data)
        else:
            data = self._recv_exact(n)
        return b1 & 0x80, b1 & 0x0F, data

    def _message(self):
        parts = []
        while True:
            fin, op, data = self._frame()
            if op == 8:
                raise OSError("DevTools closed the connection")
            if op in (0, 1, 2):
                parts.append(data)
                if fin:
                    return b"".join(parts)

    def send(self, method, params=None):
        self.n += 1
        raw = json.dumps({"id": self.n, "method": method, "params": params or {}}).encode()
        head = bytearray([0x81])
        if len(raw) < 126:
            head.append(0x80 | len(raw))
        elif len(raw) < 65536:
            head.append(0x80 | 126)
            head += struct.pack(">H", len(raw))
        else:
            head.append(0x80 | 127)
            head += struct.pack(">Q", len(raw))
        mask = os.urandom(4)
        self.sock.sendall(bytes(head) + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(raw)))
        while True:
            m = json.loads(self._message())
            if m.get("id") == self.n:
                if "error" in m:
                    raise OSError("%s: %s" % (method, m["error"].get("message")))
                return m.get("result", {})

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def start_export(state, split, dpi):
    chrome = _chrome()
    if not chrome:
        raise OSError("Google Chrome (or Edge / Chromium) was not found. Install it, or set PBS_CHROME to its path.")
    jid = uuid.uuid4().hex[:12]
    title = (state.get("book") or {}).get("title")
    out = _free(os.path.join(DATA, "Exports", _safe_name(title) + (" single pages" if split else "") + ".pdf"))
    JOBS[jid] = {"id": jid, "state": "starting", "done": 0, "total": 0, "pages": 0, "path": out, "error": None,
                 "ready": False, "data": {"state": state, "split": bool(split), "dpi": int(dpi or 300)}, "t": time.time()}

    def run():
        j = JOBS[jid]
        prof = os.path.join(CACHE, "export-chrome")
        tmp = os.path.join(CACHE, "export-%s.pdf" % jid)
        portfile = os.path.join(prof, "DevToolsActivePort")
        try:
            os.remove(portfile)
        except OSError:
            pass
        proc = subprocess.Popen([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
                                 "--no-default-browser-check", "--window-size=1600,1000", "--remote-debugging-port=0", "--user-data-dir=" + prof,
                                 *C.chrome_flags(), "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                **({"creationflags": C.NO_WINDOW} if C.WIN else {"start_new_session": True}))
        cdp = None
        try:
            for _ in range(150):
                if os.path.exists(portfile) and open(portfile).read().strip():
                    break
                time.sleep(0.1)
            port = int(open(portfile).read().split()[0])
            pages = json.loads(urllib.request.urlopen("http://127.0.0.1:%d/json/list" % port, timeout=10).read())
            page = next(t for t in pages if t.get("type") == "page")
            cdp = CDP(page["webSocketDebuggerUrl"])
            j["state"] = "rendering"
            cdp.send("Page.navigate", {"url": "http://127.0.0.1:%d/editor/index.html?render=1&job=%s" % (PORT, jid)})
            t0 = time.time()
            while not j.get("ready") and not j.get("error"):
                if time.time() - t0 > 1800:
                    raise OSError("The pages took more than 30 minutes to draw")
                time.sleep(0.25)
            if j.get("error"):
                raise OSError(j["error"])
            j["state"] = "writing"
            r = cdp.send("Page.printToPDF", {"printBackground": True, "preferCSSPageSize": True, "transferMode": "ReturnAsStream"})
            with open(tmp, "wb") as f:
                while True:
                    c = cdp.send("IO.read", {"handle": r["stream"], "size": 8 * 1024 * 1024})
                    d = c.get("data", "")
                    f.write(base64.b64decode(d) if c.get("base64Encoded") else d.encode("latin-1"))
                    if c.get("eof"):
                        break
            cdp.send("IO.close", {"handle": r["stream"]})
            os.makedirs(os.path.dirname(j["path"]), exist_ok=True)
            shutil.move(tmp, j["path"])
            j.update(state="done", mb=round(os.path.getsize(j["path"]) / 1e6, 1))
            log("export", j["path"], j["mb"], "MB")
        except Exception as e:
            j.update(state="error", error=str(e))
            log("export error", repr(e))
        finally:
            if cdp:
                try:
                    cdp.send("Browser.close")
                except Exception:
                    pass
                cdp.close()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
            j.pop("data", None)
            try:
                os.remove(tmp)
            except OSError:
                pass
    threading.Thread(target=run, daemon=True).start()
    return jid


def job_public(j):
    return {k: v for k, v in j.items() if k != "data"}


# ------------------------------------------------------------------ HTTP


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *a):
        pass

    # -- helpers
    def _send(self, code, body, ctype="application/json", extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path, ctype=None, cache="no-store"):
        try:
            data = open(path, "rb").read()
        except OSError:
            return self._send(404, {"error": "not found"})
        ext = os.path.splitext(path)[1].lower()
        ctype = ctype or {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                          ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png",
                          ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
                          ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
                          ".avif": "image/avif"}.get(ext, "application/octet-stream")
        self._send(200, data, ctype, {"Cache-Control": cache})

    def _authed(self):
        return secrets.compare_digest(self.headers.get("X-PBS-Token", ""), TOKEN)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        return json.loads(raw or b"{}")

    # -- GET
    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        p = urllib.parse.unquote(u.path)
        if p in ("/", "/index.html"):
            return self._send(302, b"", extra={"Location": "/editor/index.html"})
        if p == "/ping.gif":
            return self._send(200, GIF1, "image/gif", {"Cache-Control": "no-store"})
        if p == "/photo":
            return self._photo(q)
        if p.startswith("/api/"):
            if not self._authed():
                return self._send(403, {"error": "bad token"})
            if p == "/api/poll":
                return self._send(200, HUB.poll(q.get("cid", "?"), float(q.get("boot", 0)), q.get("title", "")))
            if p == "/api/export":
                j = JOBS.get(q.get("id", ""))
                return self._send(200, job_public(j)) if j else self._send(404, {"error": "no such export"})
            if p == "/api/job":
                j = JOBS.get(q.get("id", ""))
                return self._send(200, j["data"]) if j and j.get("data") else self._send(404, {"error": "no such job"})
            if p == "/api/status":
                return self._send(200, {"ok": True, "window": HUB.window(), "root": ROOT, "data": DATA, "settings": CONFIG,
                                        "platform": sys.platform, "images": "pillow" if PIL else "sips" if SIPS else "none",
                                        "chrome": C.find_chrome(),
                                        "folders": load_state()["folders"]})
            return self._send(404, {"error": "unknown"})
        # static files of the editor
        full = os.path.realpath(os.path.join(ROOT, p.lstrip("/")))
        if not (full == ROOT or full.startswith(ROOT + os.sep)) or not os.path.isfile(full):
            return self._send(404, {"error": "not found"})
        if full == os.path.join(ROOT, "editor", "index.html"):
            html = open(full, encoding="utf-8").read()
            inj = '<script>window.PBS_LIVE=true;window.PBS_TOKEN=%s;</script>\n' % json.dumps(TOKEN)
            html = html.replace("<script", inj + "<script", 1)
            return self._send(200, html, "text/html; charset=utf-8", {"Cache-Control": "no-store"})
        ext = os.path.splitext(full)[1].lower()
        cache = "no-store" if ext in (".html", ".js", ".css") else "max-age=600"
        return self._file(full, cache=cache)

    def _photo(self, q):
        j = JOBS.get(q.get("job", ""))
        if j:
            j["done"] += 1
        path = q.get("p", "")
        if not path or os.path.splitext(path)[1].lower() not in IMG_EXT or not allowed(path) or not os.path.isfile(path):
            return self._send(404, {"error": "photo not found or folder not allowed"})
        try:
            out = (thumb(path, q["max"], q.get("q", 78), q.get("up") == "1", q.get("turn", 0), q.get("flip") == "1")
                   if q.get("max") else web_copy(path))
        except OSError as e:
            return self._send(500, {"error": str(e)})
        return self._file(out, cache="max-age=86400")

    # -- POST
    def do_POST(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/api/bye":   # sendBeacon from a closing window (cannot send headers: token in the body)
            try:
                b = self._body()
                if secrets.compare_digest(str(b.get("token", "")), TOKEN):
                    HUB.bye(b.get("cid"))
            except Exception:
                pass
            return self._send(200, {"ok": True})
        if not p.startswith("/api/") or not self._authed():
            return self._send(403, {"error": "bad token"})
        try:
            b = self._body()
        except Exception:
            return self._send(400, {"error": "bad json"})
        try:
            if p == "/api/export":
                return self._send(200, {"id": start_export(b["state"], b.get("split"), b.get("dpi", 300))})
            if p == "/api/jobinfo":
                j = JOBS.get(b.get("id", ""))
                if j:
                    j.update({k: b[k] for k in ("total", "pages", "error", "ready") if k in b})
                return self._send(200, {"ok": True})
            if p == "/api/reveal":
                path = os.path.realpath(b.get("path", ""))
                exports = os.path.normcase(os.path.realpath(os.path.join(DATA, "Exports"))) + os.sep
                if not os.path.normcase(path).startswith(exports) or not os.path.exists(path):
                    return self._send(403, {"error": "only files in the Exports folder"})
                C.reveal(path, bool(b.get("open")))
                return self._send(200, {"ok": True})
            if p == "/api/result":
                HUB.result(b.get("id"), b.get("res") or {"ok": False, "error": "empty"})
                return self._send(200, {"ok": True})
            if p == "/api/cmd":
                return self._send(200, HUB.command(b.get("op"), b.get("args"), float(b.get("timeout") or 90)))
            if p == "/api/folder":
                return self._send(200, list_folder(b["path"]))
            if p == "/api/allow":
                allow_folder(b["path"] if os.path.isdir(b["path"]) else os.path.dirname(b["path"]))
                return self._send(200, {"ok": True})
            if p == "/api/autosave":
                tmp = AUTOSAVE + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(b["json"])
                os.replace(tmp, AUTOSAVE)
                return self._send(200, {"ok": True})
            if p == "/api/save":
                path = os.path.abspath(os.path.expanduser(b["path"]))
                if not path.endswith(".json"):
                    path += ".book.json"
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = path + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(b["json"])
                os.replace(tmp, path)
                return self._send(200, {"ok": True, "path": path})
            if p == "/api/read":
                path = os.path.abspath(os.path.expanduser(b["path"]))
                if not path.endswith(".json") or not os.path.isfile(path):
                    return self._send(404, {"error": "No .json file at " + path})
                return self._send(200, {"ok": True, "path": path, "json": open(path, encoding="utf-8").read()})
            if p == "/api/choose":
                try:
                    return self._send(200, {"path": choose(b.get("kind", "folder"), b.get("prompt", ""),
                                                           b.get("name", ""), b.get("folder", ""))})
                except NoDialog as e:
                    log("no dialog", e)
                    return self._send(200, {"path": None, "nodialog": True})
        except Exception as e:
            log("error", p, repr(e))
            return self._send(500, {"error": str(e)})
        return self._send(404, {"error": "unknown"})


def main():
    srv = Server(("127.0.0.1", PORT), H)
    log("Photo Book Studio bridge on http://127.0.0.1:%d  (root %s)" % (PORT, ROOT))
    srv.serve_forever()


if __name__ == "__main__":
    main()
