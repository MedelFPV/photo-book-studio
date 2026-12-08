# Photo Book Studio

A photobook editor that runs on your Mac, in Chrome. Design the pages, then export one print-ready PDF.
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

- macOS 12 or newer
- Google Chrome
- Python 3 (comes with the Xcode Command Line Tools: `xcode-select --install`)
- For the Claude Code MCP server (optional): [Claude Code](https://claude.com/claude-code) and [uv](https://docs.astral.sh/uv/)

## Install

```bash
git clone https://github.com/MedelFPV/photo-book-studio.git
cd photo-book-studio
./install.sh
```

The installer:

1. Starts the **bridge** at login: a small local server on `http://127.0.0.1:8799` (this Mac only).
   It reads your photos, makes fast previews, saves books and exports the PDF.
2. Builds **Photo Book Studio.app** in `/Applications`. It opens the editor in its own Chrome window.
3. Adds the **photobook** MCP server to Claude Code (only if `claude` and `uv` are installed; skip with `--no-claude`).

Moved the folder? Run `./install.sh` again. Remove everything with `./uninstall.sh` (your books are kept).

### Try it without installing

Open `editor/index.html` in Chrome. Use **Add photos** to load pictures.
Without the bridge, photos are kept in the browser and the PDF uses the browser's print dialog.

## Use

1. Open **Photo Book Studio** (Applications or Spotlight).
2. **New** → pick a size and a page count.
3. **Photos** tab → **Open folder** → drag photos onto the pages.
4. Use the bar above each page (**Less**, **More**, **Shuffle**) and the **Layouts** tab to try designs.
5. Click a photo for its toolbar. Double-click a photo to move it inside its frame. Scroll to zoom.
6. **Save** (you pick where; it is one `.book.json` file), then **Export PDF**.

Shortcuts: `Cmd+Z` / `Cmd+Shift+Z` undo / redo · `Cmd+D` duplicate · `Delete` delete · arrows move the selected item (with nothing selected: previous / next page) · `Esc` cancel.

## Claude Code (MCP)

After `./install.sh`, start a new Claude Code session and ask, for example:

> Open my book "Summer 2025", make page 4-5 a collage of 6 photos and check the print quality.

The server drives the real editor window. While Claude works, the window is locked and shows what it is doing.
Tools (39): `status`, `book_info`, `show_sheet`, `library`, `load_photo_folder`, `go_to`, `select_item`,
`layout`, `set_photo`, `crop_photo`, `shuffle_layout`, `layout_more`, `layout_less`, `layout_designs`, `apply_design`,
`clear_photo`, `swap_photos`, `add_items`, `update_items`, `delete_items`, `even_spacing`, `set_background`,
`add_pages`, `duplicate_page`, `delete_page`, `move_page`, `check_resolution`, `set_title`, `set_defaults`,
`undo`, `redo`, `save_book`, `open_book`, `new_book`, `list_books`, `preview`, `overview`, `export_pdf`, `finish`.

Manual setup (if you skipped it):

```bash
claude mcp add -s user photobook -- uv run -q --no-project --with playwright python /path/to/photo-book-studio/mcp/photobook_mcp.py
```

`preview` and `export_pdf` use Playwright with your installed Chrome.

## Settings (environment variables)

| Variable | Default | Used by |
|---|---|---|
| `PBS_PORT` | `8799` | bridge, MCP |
| `PBS_DATA` | `~/Documents/Photo Book Studio` | bridge, MCP — books, autosave, exports |
| `PBS_CACHE` | `~/Library/Caches/PhotoBookStudio` | bridge — preview images |
| `PBS_APP` | `/Applications/Photo Book Studio.app` | MCP, build-app.sh |
| `PBS_AGENT` | `com.photobookstudio.bridge` | MCP — LaunchAgent label |
| `PBS_BOOK_DIRS` | — | MCP — extra folders to look for books (`:` separated) |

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
- Every API call needs a random token stored in `~/Documents/Photo Book Studio/.token`.
- The bridge only reads folders you opened in the editor.
- HEIC photos: run `macos/convert-heic.command` in a folder to make JPEG copies.

## Licence

MIT — see [LICENSE](LICENSE). The included fonts use the SIL Open Font License (`editor/fonts/OFL.txt`).
