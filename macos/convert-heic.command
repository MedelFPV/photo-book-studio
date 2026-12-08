#!/bin/zsh
# Double-click this file. Pick a folder of photos.
# It makes full-quality JPG copies of every HEIC photo in a "jpg" subfolder,
# so the photobook editor can use them in Chrome. The originals are not changed.
DIR=$(osascript -e 'POSIX path of (choose folder with prompt "Pick the folder with your HEIC photos")') || exit 0
OUT="$DIR/jpg"; mkdir -p "$OUT"
n=0
for f in "$DIR"/*.(heic|HEIC|heif|HEIF)(N); do
  b=$(basename "$f"); b="${b%.*}"
  [[ -f "$OUT/$b.jpg" ]] && continue
  sips -s format jpeg -s formatOptions 95 "$f" --out "$OUT/$b.jpg" >/dev/null && n=$((n+1))
done
for f in "$DIR"/*.(jpg|JPG|jpeg|JPEG|png|PNG)(N); do cp -n "$f" "$OUT/" 2>/dev/null; done
osascript -e "display dialog \"Done: $n photos converted.\nOpen this folder in the editor:\n$OUT\" buttons {\"OK\"}"
open "$OUT"
