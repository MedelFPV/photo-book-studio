#!/usr/bin/env python3
"""Smoke test: starts a bridge with empty temp folders, loads test photos, makes thumbnails, exports a PDF.
Needs Pillow (pip install pillow pillow-heif) and Chrome / Edge / Chromium. Runs on macOS, Windows, Linux.
Usage: python tests/smoke.py          (uses port 8797, so it does not touch a running Photo Book Studio)"""
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

from PIL import Image, ImageOps

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = os.environ.get("PBS_TEST_PORT", "8797")
BASE = "http://127.0.0.1:" + PORT
T = tempfile.mkdtemp(prefix="pbs-smoke-")
DIRS = {k: os.path.join(T, k) for k in ("data", "config", "cache")}
PHOTOS = os.path.join(T, "Photos ü 1")   # a space and a non-ASCII letter on purpose
ok = True


def check(cond, what):
    global ok
    print(("  ok   " if cond else "  FAIL ") + what, flush=True)
    ok = ok and bool(cond)


def make_photos():
    os.makedirs(os.path.join(PHOTOS, "sub"), exist_ok=True)
    exif = Image.Exif()
    exif[0x0112] = 6   # camera held sideways: shown 800 x 1200
    Image.new("RGB", (1200, 800), (200, 60, 40)).save(os.path.join(PHOTOS, "turned.jpg"), exif=exif.tobytes())
    Image.new("RGBA", (600, 400), (40, 120, 200, 128)).save(os.path.join(PHOTOS, "alpha.png"))
    Image.new("RGB", (900, 600), (30, 160, 80)).save(os.path.join(PHOTOS, "sub", "plain.jpg"), quality=90)
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
        Image.new("RGB", (640, 480), (220, 200, 40)).save(os.path.join(PHOTOS, "phone.heic"))
        return 4
    except Exception as e:
        print("  (no HEIC test: %s)" % e)
        return 3


def get(path, token=None, raw=False):
    req = urllib.request.Request(BASE + path, headers={"X-PBS-Token": token} if token else {})
    d = urllib.request.urlopen(req, timeout=120).read()
    return d if raw else json.loads(d)


def post(path, body, token):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"X-PBS-Token": token, "Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=120).read())


def photo_url(p, extra=""):
    return "/photo?p=%s&v=%s%s" % (urllib.parse.quote(p["path"], safe=""), p["v"], extra)


def main():
    n = make_photos()
    env = dict(os.environ, PBS_PORT=PORT, PBS_DATA=DIRS["data"], PBS_CONFIG=DIRS["config"], PBS_CACHE=DIRS["cache"])
    logf = open(os.path.join(T, "bridge.log"), "wb")
    proc = subprocess.Popen([sys.executable, os.path.join(ROOT, "server", "bridge.py")], env=env, stdout=logf, stderr=logf)
    try:
        for _ in range(120):
            try:
                urllib.request.urlopen(BASE + "/ping.gif", timeout=1)
                break
            except Exception:
                time.sleep(0.25)
        token = open(os.path.join(DIRS["config"], "token")).read().strip()
        print("bridge up, temp folder", T)

        try:
            get("/api/status")
            check(False, "API refuses a call without the token")
        except urllib.error.HTTPError as e:
            check(e.code == 403, "API refuses a call without the token")
        st = get("/api/status", token)
        print("  platform %s, images %s, chrome %s" % (st.get("platform"), st.get("images"), st.get("chrome")))
        check(os.path.realpath(st["settings"]) == os.path.realpath(DIRS["config"]), "settings folder = PBS_CONFIG")
        check(not os.listdir(DIRS["data"]) or set(os.listdir(DIRS["data"])) <= {"Exports"}, "nothing internal in the data folder")

        r = post("/api/folder", {"path": PHOTOS}, token)
        by = {p["rel"]: p for p in r["photos"]}
        check(len(by) == n, "folder lists %d photos (%s)" % (n, ", ".join(sorted(by))))
        check("sub/plain.jpg" in by, "sub-folder names use '/'")
        t = by.get("turned.jpg")
        check(t and (t["w"], t["h"]) == (800, 1200), "turned photo size is 800 x 1200 (EXIF orientation)")

        for rel, p in sorted(by.items()):
            im = Image.open(io.BytesIO(get(photo_url(p, "&max=200"), raw=True)))
            fmt, im = im.format, ImageOps.exif_transpose(im) or im   # as a browser shows it
            check(max(im.size) <= 200 and fmt in ("JPEG", "PNG"), "thumbnail of %s: %s %s" % (rel, fmt, im.size))
            if rel == "turned.jpg":
                check(im.size[1] > im.size[0], "thumbnail of turned.jpg stands upright")
        if "phone.heic" in by:
            im = Image.open(io.BytesIO(get(photo_url(by["phone.heic"]), raw=True)))
            check(im.format == "JPEG" and im.size == (640, 480), "HEIC shows as JPEG")
        try:
            get("/photo?p=" + urllib.parse.quote(os.path.join(T, "bridge.log")), raw=True)
            check(False, "files outside the opened folders are refused")
        except urllib.error.HTTPError as e:
            check(e.code == 404, "files outside the opened folders are refused")

        W, H, SP = 210, 297, 10

        def sheet(kind, label, w, spine=0, items=()):
            return {"id": "s" + label.replace(" ", ""), "kind": kind, "label": label, "w": w, "h": H, "spine": spine,
                    "background": {"color": "#ffffff", "image": None}, "items": list(items)}

        def ph(i, rel, x, y, w, h):   # photo filling its frame (crop = the part of the photo shown, 0..1)
            fa, pa = w / h, by[rel]["w"] / by[rel]["h"]
            cw, ch = (fa / pa, 1) if pa > fa else (1, pa / fa)
            crop = {"x": (1 - cw) / 2, "y": (1 - ch) / 2, "w": cw, "h": ch}
            return {"id": "p%d" % i, "type": "photo", "x": x, "y": y, "w": w, "h": h, "rot": 0,
                    "photo": {"file": rel, "crop": crop}}
        rels = sorted(by)
        p1 = sheet("spread", "page 1", 2 * W, items=[ph(1, rels[0], W + 10, 10, W - 20, H - 20)])
        p1["firstSingle"] = True
        p2 = sheet("spread", "page 2", 2 * W, items=[ph(2, rels[1 % n], 10, 10, W - 20, H - 20),
                                                     ph(3, rels[2 % n], W + 10, 10, W - 20, (H - 30) / 2),
                                                     ph(4, rels[3 % n], W + 10, H / 2 + 5, W - 20, (H - 30) / 2)])
        p2["lastSingle"] = True
        book = {"app": "photo-book-studio", "version": 1, "title": "Smoke test ü", "pageW": W, "pageH": H,
                "defaults": {"margin": 10, "gap": 4},
                "sheets": [sheet("cover", "cover", 2 * W + SP, SP, [ph(0, rels[0], W + SP + 20, 20, W - 40, H - 40)]), p1, p2]}
        lib = [{"url": photo_url(p), "thumb": photo_url(p, "&max=360"), "w": p["w"], "h": p["h"], "name": p["name"],
                "rel": p["rel"], "path": p["path"]} for p in by.values()]
        jid = post("/api/export", {"state": {"book": book, "lib": lib, "blob_photos": 0}, "split": False, "dpi": 150}, token)["id"]
        t0, seen = time.time(), set()
        while True:
            j = get("/api/export?id=" + jid, token)
            seen.add(j["state"])
            if j["state"] in ("done", "error") or time.time() - t0 > 300:
                break
            time.sleep(0.5)
        check(j["state"] == "done", "PDF export finished (%s, %.0f s) %s" % (j["state"], time.time() - t0, j.get("error") or ""))
        if j["state"] == "done":
            pdf = open(j["path"], "rb").read()
            pages = len(re.findall(rb"/Type\s*/Page[^s]", pdf))
            check(pdf[:5] == b"%PDF-" and pages == 3, "PDF has 3 pages (%d), %.1f MB, in %s" % (pages, len(pdf) / 1e6, j["path"]))
            check(j["done"] >= j["total"] > 0, "progress counted %s of %s photos" % (j["done"], j["total"]))
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        logf.close()
        if not ok:
            print("---- bridge.log\n" + open(os.path.join(T, "bridge.log"), encoding="utf-8", errors="replace").read()[-3000:])
    print("ALL OK" if ok else "SOME CHECKS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
