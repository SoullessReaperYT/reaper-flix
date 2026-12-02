# Reaper Flix

Reaper Flix is a portable Windows desktop app for browsing movies, TV shows, and anime, saving videos as MP4s, and watching them in a local library.

## Getting started

1. Put **Reaper Flix.exe** in a writable folder and open it.
2. If **Download setup** appears, choose **Install FFmpeg**. The app checks the bundled copy, its own installed copy, and compatible copies on your system PATH. If needed, setup fetches a pinned Windows x64 build, verifies its SHA-256 checksum, and saves it under the app’s user profile. Setup requires an internet connection and no administrator access.
3. Choose **Movies**, **TV Shows**, or **Anime** and search the database. Open a title to see its available details and download options. For series, select individual episodes or queue a whole season.
4. Track transfers in **Downloads**. Select **Watch** when a transfer offers playback, or open a saved title from **Library**.

The portable build includes Electron, a branded intro, and FFmpeg. FFmpeg is the only separately installable runtime tool. If setup fails, use **Retry FFmpeg setup**. You can still browse the database and play saved videos while FFmpeg is unavailable.

## Downloads and playback

| Feature | How it works |
| --- | --- |
| **Catalog downloads** | Queues titles and saves MP4s with an animated Reaper Flix intro. |
| **Direct link** | Accepts compatible video URLs, HLS or DASH playlists, and pages with exposed video links. Lets you choose where to save the file. |
| **Fast Save** | Uses direct MP4 transfer and supported hardware encoding when available. |
| **Parallel segments** | Defaults to two requests at a time on supported streams. Six can trigger server rate limits. |
| **Library** | Remembers playback position and marks each film or episode watched after 90% of the video beyond the intro. |
| **Player** | Space toggles playback, Left and Right seek ten seconds, and F toggles fullscreen. For series, **Next Episode** opens the next available saved episode. |

By default, videos are saved to `Downloads\` next to the launcher. Playback progress is stored in `data\library.json` beside it. The database and its media servers determine title availability and transfer speed. Use downloads for media you have permission to save.

## Run from source

On Windows x64, install Node.js 22 or newer with npm, then run these commands in the repository directory.

```powershell
npm ci
npm start
```

For source runs, the app uses the parent of the source directory for Downloads and playback data. Set `REAPER_FLIX_HOME` to point it to a different folder. You can also set `REAPER_FLIX_FFMPEG` to the full path of a Windows FFmpeg binary with the `drawtext` filter and `libx264` encoder.

## Build the portable executable

```powershell
npm ci
npx --yes --package electron-builder@26.18.0 electron-builder --config portable-build.json --win portable --x64 --publish never
```

Open `portable-output/Reaper Flix.exe` after the build. The installer configuration is in `portable-build.json`. Electron and FFmpeg notices are included with the packaged runtime. The FFmpeg recovery binary comes from the [ffmpeg-static 6.1.1 release](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1).

## Project layout

| Area | Files |
| --- | --- |
| Desktop shell and IPC | `main.js`, `preload.js` |
| Search and catalog | `catalog.js`, `anime-catalog.js`, `catalog-ui.js` |
| Transfer and setup | `ffmpeg.js`, `ffmpeg-setup.js`, `hls-download.js`, `transfer-network.js` |
| Library and playback | `library.js`, `player-ui.js`, `preview-store.js` |
| Reaper Flix intro | `intro.mp4`, `intro-title.js`, `render-intro.py` |
