#!/usr/bin/env python3
"""Open Photo Book Studio: start the bridge if it is not running, then open the editor in its own window.
The Windows and Linux shortcuts run this file. On macOS the app in /Applications does the same."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pbs_common as C  # noqa: E402

if __name__ == "__main__":
    if not C.start_bridge():
        msg = "Photo Book Studio could not start. Log: " + os.path.join(C.log_dir(), "bridge.log")
        print(msg, file=sys.stderr)
        if C.WIN:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, msg, "Photo Book Studio", 0x10)
        sys.exit(1)
    if not C.window_connected():
        C.open_window()
