"""Things the bridge, the launcher and the MCP share: folders per OS, finding Chrome, starting the bridge,
opening the editor window, showing a file in the file manager. Standard library only. macOS, Windows, Linux."""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

MAC = sys.platform == "darwin"
WIN = os.name == "nt"
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)                      # the repository
PORT = int(os.environ.get("PBS_PORT", "8799"))
URL = "http://127.0.0.1:%d" % PORT
NO_WINDOW = 0x08000000 if WIN else 0              # CREATE_NO_WINDOW: no console window flashes on Windows


def _home(*p):
    return os.path.join(os.path.expanduser("~"), *p)


def documents_dir():
    if WIN:
        try:
            import ctypes
            buf = ctypes.create_unicode_buffer(260)
            if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0 and buf.value:   # CSIDL_PERSONAL
                return buf.value
        except Exception:
            pass
    elif not MAC and shutil.which("xdg-user-dir"):
        try:
            d = subprocess.run(["xdg-user-dir", "DOCUMENTS"], capture_output=True, text=True, timeout=5).stdout.strip()
            if d and os.path.isdir(d) and os.path.realpath(d) != os.path.realpath(_home()):
                return d
        except Exception:
            pass
    return _home("Documents")


def data_dir():
    """Books, exports and previews: files the user keeps. PBS_DATA changes it."""
    return os.path.expanduser(os.environ.get("PBS_DATA") or os.path.join(documents_dir(), "Photo Book Studio"))


def config_dir():
    """Internal files (access token, allowed folders, autosave). PBS_CONFIG changes it."""
    if os.environ.get("PBS_CONFIG"):
        return os.path.expanduser(os.environ["PBS_CONFIG"])
    if MAC:
        return _home("Library", "Application Support", "PhotoBookStudio")
    if WIN:
        return os.path.join(os.environ.get("APPDATA") or _home("AppData", "Roaming"), "PhotoBookStudio")
    return os.path.join(os.environ.get("XDG_CONFIG_HOME") or _home(".config"), "photobookstudio")


def cache_dir():
    """Thumbnails and the export browser profile. PBS_CACHE changes it."""
    if os.environ.get("PBS_CACHE"):
        return os.path.expanduser(os.environ["PBS_CACHE"])
    if MAC:
        return _home("Library", "Caches", "PhotoBookStudio")
    if WIN:
        return os.path.join(os.environ.get("LOCALAPPDATA") or _home("AppData", "Local"), "PhotoBookStudio", "Cache")
    return os.path.join(os.environ.get("XDG_CACHE_HOME") or _home(".cache"), "photobookstudio")


def log_dir():
    if MAC:
        return _home("Library", "Logs", "PhotoBookStudio")
    return cache_dir()


TOKEN_FILE = os.path.join(config_dir(), "token")


def read_token():
    try:
        return open(TOKEN_FILE).read().strip()
    except OSError:
        return ""

# ------------------------------------------------------------------ Chrome (or Edge, Chromium, Brave)


def chrome_paths():
    if os.environ.get("PBS_CHROME"):
        return [os.environ["PBS_CHROME"]]
    if MAC:
        apps = ["Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium",
                "Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Brave Browser.app/Contents/MacOS/Brave Browser"]
        return [os.path.join(base, a) for a in apps for base in ("/Applications", _home("Applications"))]
    if WIN:
        bases = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        rel = [r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe",
               r"BraveSoftware\Brave-Browser\Application\brave.exe", r"Chromium\Application\chrome.exe"]
        return [os.path.join(b, r) for r in rel for b in bases if b]
    names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge",
             "microsoft-edge-stable", "brave-browser"]
    return [p for p in (shutil.which(n) for n in names) if p] + ["/snap/bin/chromium"]


def find_chrome():
    return next((c for c in chrome_paths() if c and os.path.isfile(c)), None)


def chrome_flags():
    """Extra flags from PBS_CHROME_FLAGS, e.g. --no-sandbox when it runs as root in a container."""
    return [f for f in os.environ.get("PBS_CHROME_FLAGS", "").split() if f]


def popen_detached(cmd, **kw):
    """Start a program that keeps running on its own (no console window, not killed with us)."""
    kw.setdefault("stdin", subprocess.DEVNULL)
    kw.setdefault("stdout", subprocess.DEVNULL)
    kw.setdefault("stderr", subprocess.DEVNULL)
    if WIN:
        kw["creationflags"] = kw.get("creationflags", 0) | NO_WINDOW | 0x00000200   # + CREATE_NEW_PROCESS_GROUP
    else:
        kw["start_new_session"] = True
    return subprocess.Popen(cmd, **kw)

# ------------------------------------------------------------------ bridge


def bridge_up(timeout=1.5):
    try:
        urllib.request.urlopen(URL + "/ping.gif", timeout=timeout).read()
        return True
    except Exception:
        return False


def _python_for_bridge():
    exe = sys.executable
    if WIN:   # pythonw.exe = no console window
        w = os.path.join(os.path.dirname(exe), "pythonw.exe")
        if os.path.isfile(w):
            return w
    return exe


def start_bridge(wait=15):
    """Start the bridge if it is not running. True when it answers."""
    if bridge_up():
        return True
    if MAC:   # installed as a LaunchAgent: ask launchd, so it keeps the bridge alive
        agent = os.environ.get("PBS_AGENT", "com.photobookstudio.bridge")
        if os.path.exists(_home("Library", "LaunchAgents", agent + ".plist")):
            subprocess.run(["launchctl", "kickstart", "-k", "gui/%d/%s" % (os.getuid(), agent)], capture_output=True)
    for _ in range(6):
        time.sleep(0.25)
        if bridge_up():
            return True
    os.makedirs(log_dir(), exist_ok=True)
    logf = open(os.path.join(log_dir(), "bridge.log"), "ab")
    popen_detached([_python_for_bridge(), os.path.join(HERE, "bridge.py")], stdout=logf, stderr=logf, cwd=ROOT)
    for _ in range(int(wait / 0.25)):
        time.sleep(0.25)
        if bridge_up():
            return True
    return False


def window_connected():
    try:
        req = urllib.request.Request(URL + "/api/status", headers={"X-PBS-Token": read_token()})
        return bool(json.loads(urllib.request.urlopen(req, timeout=5).read())["window"].get("connected"))
    except Exception:
        return False


def open_window():
    """Open the editor in its own browser window (an app window: no tabs, no address bar)."""
    url = URL + "/editor/index.html"
    if MAC and os.path.isdir(os.environ.get("PBS_APP", "/Applications/Photo Book Studio.app")):
        subprocess.run(["open", os.environ.get("PBS_APP", "/Applications/Photo Book Studio.app")], capture_output=True)
        return
    c = find_chrome()
    if c:
        popen_detached([c, "--app=" + url, "--new-window"])
        return
    import webbrowser
    webbrowser.open(url)

# ------------------------------------------------------------------ file manager


def reveal(path, open_it=False):
    """Open a file, or show it selected in Finder / Explorer / the Linux file manager."""
    if MAC:
        subprocess.Popen(["open", path] if open_it else ["open", "-R", path])
    elif WIN:
        if open_it:
            os.startfile(path)   # noqa (Windows only)
        else:
            subprocess.Popen('explorer /select,"%s"' % path)
    else:
        if not open_it and shutil.which("dbus-send"):
            from urllib.parse import quote
            r = subprocess.run(["dbus-send", "--session", "--dest=org.freedesktop.FileManager1", "--type=method_call",
                                "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems",
                                "array:string:file://" + quote(path), "string:"], capture_output=True)
            if r.returncode == 0:
                return
        popen_detached(["xdg-open", path if open_it else os.path.dirname(path)])
