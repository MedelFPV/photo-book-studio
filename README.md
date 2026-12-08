# Photo Book Studio

A photobook editor that runs on your computer (macOS, Windows, Linux), in Chrome or Edge. Design the pages, then export one print-ready PDF.
Everything stays on your computer: no account, no upload, no cloud.

It also has an MCP server, so [Claude Code](https://claude.com/claude-code) can lay out your book with you.
You see every change live in the window, with animations, and each change is one undo step.

## Features

- **Spreads and cover** — sizes in mm, any page size (A4, square, A5, custom), a cover with a spine.
- **Layout bar on every page** — like the big online photobook shops:
  - **Less / More** — remove or add a photo frame; the page re-lays itself.
  - **Shuffle** — a new collage for the same photos (rows, columns, grid, big photo + small ones, halves…).
    Frames glide to their new places.
  - **Layouts tab** — every design that fits the photos of the page, with a small preview. Click one to apply it.
  - **Margins and gaps** — the bar's spacing button (and the right panel) shows each page's real margin and gap.
    Change them and the page follows at once. Shuffle, More, Less and Layouts keep them.
- **Photo toolbar** (click a photo): remove the photo from the frame, swap with another photo (also on other pages),
  zoom in / out, fit the whole photo in the frame, move the photo inside the frame, rotate left / right, mirror, delete.
- **Text and art toolbar**: align text left / centre / right, rotate 90° left / right, centre on the page, duplicate,
  front / back, delete.
- **Photo library** — open a folder, search, filter used / not used, drag photos onto frames, double-click to place.
- **Print quality check** — every photo shows its real DPI; under 150 dpi is marked red.
- **Text and art** — fonts (included, open licence), colour, align, opacity, layer order.
- **Undo / redo** for everything, autosave, snap guides, keyboard shortcuts.
- **Export PDF** — a check first (empty frames, low-resolution photos), then a progress bar. The PDF is made in a
  hidden Chrome at 300 dpi, with the exact page sizes, and saved in `~/Documents/Photo Book Studio/Exports/`.
  No print dialog. (Without the bridge, the editor uses Chrome's print window instead.)

## Requirements

Works on **macOS**, **Windows** and **Linux**.

| | macOS | Windows | Linux |
|---|---|---|---|
| Browser | Google Chrome (or Edge, Brave, Chromium) | Chrome or Edge | Chrome, Chromium, Edge or Brave |
| Python 3 | `xcode-select --install` | [python.org](https://www.python.org/downloads/) (tick *Add python.exe to PATH*) | already there on most systems |
| Pillow (thumbnails, HEIC) | not needed (uses macOS `sips`) | the installer adds it | the installer adds it (or `sudo apt install python3-pil`) |
| File dialogs | built in | built in | `zenity` or `kdialog` (most desktops have one) |

Optional, for Claude: [Claude Code](https://claude.com/claude-code) and [uv](https://docs.astral.sh/uv/).

## Install

Download the code: `git clone https://github.com/MedelFPV/photo-book-studio.git`, or on GitHub click
**Code → Download ZIP** and unzip it. Put the folder where it can stay (the app runs from it).

**macOS and Linux** — in a terminal, in that folder:

```bash
./install.sh
```

**Windows** — double-click **`install.cmd`** in that folder. No administrator rights needed.

The installer:

1. Starts the **bridge** when you log in: a small local server on `http://127.0.0.1:8799` (this computer only).
   It reads your photos, makes fast previews, saves books and exports the PDF.
   (macOS: a LaunchAgent. Windows: a shortcut in the Startup folder. Linux: a desktop autostart entry.)
2. Adds the app: **Photo Book Studio** in Applications (macOS), in the Start menu and on the desktop (Windows),
   in the app menu (Linux). It opens the editor in its own browser window.
3. Adds the **photobook** MCP server to Claude Code, if `claude` and `uv` are installed (skip with `--no-claude`,
   or `-NoClaude` on Windows). See [Claude Code (MCP)](#claude-code-mcp).

Moved the folder? Run the installer again. Remove everything with `./uninstall.sh` or **`uninstall.cmd`**
(your books and PDFs are kept).

### Try it without installing

Open `editor/index.html` in Chrome. Use **Add photos** to load pictures.
Without the bridge, photos are kept in the browser and the PDF uses the browser's print dialog.

## Use

1. Open **Photo Book Studio** (macOS: Applications or Spotlight · Windows: Start menu · Linux: app menu).
2. **New** → pick a size and a page count.
3. **Photos** tab → **Open folder** → drag photos onto the pages.
4. Use the bar above each page (**Less**, **More**, **Shuffle**) and the **Layouts** tab to try designs.
5. Click a photo for its toolbar. Double-click a photo to move it inside its frame. Scroll to zoom.
6. **Save** (you pick where; it is one `.book.json` file), then **Export PDF**.

Shortcuts (`Ctrl` on Windows and Linux): `Cmd+Z` / `Cmd+Shift+Z` undo / redo · `Cmd+D` duplicate · `Delete` delete · arrows move the selected item (with nothing selected: previous / next page) · `Esc` cancel.

## Claude Code (MCP)

With the MCP server, Claude can edit your book live: you watch every change in the editor window.

**Setup.** The installer does it for you when [Claude Code](https://claude.com/claude-code) and
[uv](https://docs.astral.sh/uv/) are installed. Install them first, then run the installer (again).
To do it by hand, run this once in a terminal (put in your own path to the folder):

```bash
# macOS / Linux
claude mcp add -s user photobook -- uv run -q --no-project --with playwright --with pillow --with pillow-heif python "/path/to/photo-book-studio/mcp/photobook_mcp.py"
```

```powershell
# Windows
claude mcp add -s user photobook -- uv run -q --no-project --with playwright --with pillow --with pillow-heif python "C:\path\to\photo-book-studio\mcp\photobook_mcp.py"
```

Then start a **new** Claude Code session and check it with `claude mcp list` (it shows `photobook: ✓ Connected`).
For Claude Desktop, add the same command to its MCP settings file (`claude_desktop_config.json`):
`"photobook": {"command": "uv", "args": ["run", "-q", "--no-project", "--with", "playwright", "--with", "pillow", "--with", "pillow-heif", "python", "/path/to/photo-book-studio/mcp/photobook_mcp.py"]}`.

**Use.** Ask, for example:

> Open my book "Summer 2025", make page 4-5 a collage of 6 photos and check the print quality.

The server drives the real editor window. It starts the bridge and opens the window if they are not running.
While Claude works, the window is locked and shows what it is doing (press `Esc` 3 times to take it back).
`preview` and `export_pdf` use your installed Chrome or Edge (else run `uvx playwright install chromium` once).

Tools (39): `status`, `book_info`, `show_sheet`, `library`, `load_photo_folder`, `go_to`, `select_item`,
`layout`, `set_photo`, `crop_photo`, `shuffle_layout`, `layout_more`, `layout_less`, `layout_designs`, `apply_design`,
`clear_photo`, `swap_photos`, `add_items`, `update_items`, `delete_items`, `even_spacing`, `set_background`,
`add_pages`, `duplicate_page`, `delete_page`, `move_page`, `check_resolution`, `set_title`, `set_defaults`,
`undo`, `redo`, `save_book`, `open_book`, `new_book`, `list_books`, `preview`, `overview`, `export_pdf`, `finish`.

## Where your files go

| What | macOS | Windows | Linux |
|---|---|---|---|
| Books you save | where you choose | where you choose | where you choose |
| PDFs and previews | `~/Documents/Photo Book Studio/` | `Documents\Photo Book Studio\` | `~/Documents/Photo Book Studio/` |
| Settings, last autosave | `~/Library/Application Support/PhotoBookStudio/` | `%APPDATA%\PhotoBookStudio\` | `~/.config/photobookstudio/` |
| Preview images (cache) | `~/Library/Caches/PhotoBookStudio/` | `%LOCALAPPDATA%\PhotoBookStudio\Cache\` | `~/.cache/photobookstudio/` |

Your photos are never copied or changed: a book only stores their paths.

## Settings (environment variables)

| Variable | Default | Used by |
|---|---|---|
| `PBS_PORT` | `8799` | bridge, MCP |
| `PBS_DATA` | `<Documents>/Photo Book Studio` | bridge, MCP — exports, previews |
| `PBS_CONFIG` | see the table above | bridge, MCP — token, allowed folders, autosave |
| `PBS_CACHE` | see the table above | bridge — preview images |
| `PBS_CHROME` | found by itself | bridge, MCP — path of Chrome / Edge / Chromium |
| `PBS_CHROME_FLAGS` | — | extra browser flags, e.g. `--no-sandbox` in a container |
| `PBS_APP` | `/Applications/Photo Book Studio.app` | macOS only — MCP, build-app.sh |
| `PBS_BOOK_DIRS` | — | MCP — extra folders to look for books (`:` separated; `;` on Windows) |

## Book file

A book is one JSON file (`.book.json`). Sizes are in mm. Photos are referenced by path, never copied.

```json
{
  "title": "Summer 2025", "pageW": 210, "pageH": 297,
  "photoFolders": ["/Users/you/Pictures/Summer 2025"],
  "assetFolders": ["/Users/you/Pictures/Summer 2025/art"],
  "sheets": [{ "items": [{ "type": "photo", "x": 10, "y": 10, "w": 190, "h": 120,
                           "photo": { "file": "IMG_0001.jpg", "crop": {"x":0,"y":0.1,"w":1,"h":0.8}, "rot": 0, "flip": false } }] }]
}
```

`photoFolders` are loaded when the book opens. `assetFolders` are extra folders the book may read art and backgrounds from.

## Privacy and security

- The bridge listens on `127.0.0.1` only. It is not reachable from other computers.
- Every API call needs a random token (file `token` in the settings folder). The editor gets it from the bridge.
  It stops other web pages in your browser from reading your photos through the bridge.
- The bridge only reads folders you opened in the editor.
- HEIC photos show directly (macOS `sips`, or Pillow + pillow-heif on Windows and Linux).

## Tests

`python tests/smoke.py` starts a bridge on port 8797 with empty temp folders, loads test photos, checks thumbnails and
exports a PDF. `python tests/mcp_tools.py` checks the MCP server. GitHub runs both on macOS, Windows and Linux
(`.github/workflows/smoke.yml`).

## Licence

MIT — see [LICENSE](LICENSE). The included fonts use the SIL Open Font License (`editor/fonts/OFL.txt`).
