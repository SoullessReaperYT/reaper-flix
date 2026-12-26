# Reaper Flix for Windows x64

Double-click Reaper Flix.exe from a writable folder. The first run verifies and extracts about 440 MB under %LOCALAPPDATA%\ReaperFlix\runtime. Films are saved in Videos\Reaper Flix\Downloads. The data folder beside Downloads holds playback history. Launch next to the previous Downloads and data folders once to index existing films in place. Keep those files where they are.

Rust handles startup, bundle verification and extraction, indexing, registration, metadata, watch history and resume positions. Electron 45.5.0 runs the supplied UI, catalog, media playback, network requests and transfer queue. FFmpeg is included. The original app README refers to the upstream version.

## Rebuild on Linux

Use Rust stable with x86_64-pc-windows-gnu installed, MinGW-w64 GCC and windres on PATH, Python 3, curl, tar, zip and unzip. From this directory run the following with Bash.

```bash
set -eu
export T=$(mktemp -d)
export CARGO_TARGET_DIR=$T/target
base=https://github.com/electron/electron/releases/download/v45.5.0
curl -fLs "$base/electron-v45.5.0-win32-x64.zip" -o "$T/electron.zip"
echo "20155c8b8aa5b1f575f3757bdf21490e0bac2f19a65a26ce9ba99bcf9f2c69bd  $T/electron.zip" | sha256sum -c -
unzip -q "$T/electron.zip" -d "$T/runtime"
base=https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1
curl -fLs "$base/ffmpeg-win32-x64" -o "$T/ffmpeg.exe"
echo "04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00  $T/ffmpeg.exe" | sha256sum -c -
mkdir -p "$T/runtime/resources/ffmpeg"
for ext in LICENSE README; do
 curl -fLs "$base/win32-x64.$ext" -o "$T/runtime/resources/ffmpeg/ffmpeg.exe.$ext"
done
python3 deps.py "$T/runtime/resources/app"
source ./pack.sh
echo "$T/Reaper Flix.exe"
cargo test --bin reaper
cargo build --bin library
node test.cjs "$T/target/debug/library"
```

For local tests use Node 22 or newer. pack.sh exports the bundle size and checksum needed by the launcher build and extraction test.
