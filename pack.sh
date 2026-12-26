set -eu
cd "$(dirname "${BASH_SOURCE[0]}")"
target=x86_64-pc-windows-gnu
bin="$CARGO_TARGET_DIR/$target/release"
cargo build --locked --release --target "$target" --bin library
r=$T/runtime/resources
mkdir -p "$r"/{intro,ffmpeg,app}
cp app/*.js app/{index.html,style.css,package.json,intro-mark.png} "$bin/library.exe" "$r/app/"
cp app/intro.mp4 "$r/intro/"
cp "$T/ffmpeg.exe" "$r/ffmpeg/"
if test -f "$r/default_app.asar"; then mv "$r/default_app.asar" "$T/"; fi
if test -f "$T/runtime/electron.exe"; then mv "$T/runtime/electron.exe" "$T/runtime/ReaperFlix.exe"; fi
(cd "$T/runtime"; zip -q -r -4 "$T/bundle.zip" .)
export BUNDLE_HASH=$(sha256sum "$T/bundle.zip" | cut -d' ' -f1)
export BUNDLE_LEN=$(stat -c%s "$T/bundle.zip")
x86_64-w64-mingw32-windres app.rc -o "$T/icon.o"
cargo rustc --locked --release --target "$target" --bin reaper -- -C link-arg="$T/icon.o"
cat "$bin/reaper.exe" "$T/bundle.zip" > "$T/Reaper Flix.exe"
