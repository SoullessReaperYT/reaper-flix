const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { mkdir, mkdtemp, rename, rm, stat } = require('node:fs/promises');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const exec = promisify(execFile);
const asset = {
  url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-win32-x64',
  bytes: 82797568,
  sha256: '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
};

async function isCompatible(filename) {
  try {
    if (!(await stat(filename)).isFile()) return false;
    const fonts = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
    // Exercise the same encoder and text filter used to add the branded intro.
    await exec(filename, [
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=s=32x32',
      '-vf', 'drawtext=fontfile=georgia.ttf:text=Reaper',
      '-frames:v', '1', '-c:v', 'libx264', '-f', 'null', '-',
    ], { timeout: 5000, windowsHide: true, cwd: fonts });
    return true;
  } catch {
    return false;
  }
}

function createFfmpegSetup({ bundled, directory, fetch, notify }) {
  const executable = 'ffmpeg.exe';
  const managed = path.join(directory, executable);
  let filename;
  let status = { phase: 'checking' };
  let installation;
  const shutdown = new AbortController();
  const update = (phase, fields) => {
    status = { phase, ...fields };
    notify();
  };
  const check = (async () => {
    const system = (process.env.PATH || '').split(path.delimiter)
      .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
      .filter((entry) => path.isAbsolute(entry) && !entry.startsWith('\\\\'))
      .map((entry) => path.join(entry, executable));
    const candidates = [process.env.REAPER_FLIX_FFMPEG, bundled, managed, ...system];
    for (const candidate of new Set(candidates.filter((entry) => entry && path.isAbsolute(entry)))) {
      if (await isCompatible(candidate)) {
        filename = candidate;
        break;
      }
    }
    update(filename ? 'ready' : 'missing');
  })();

  async function install() {
    let temporary;
    try {
      update('installing', { percent: 0 });
      await mkdir(directory, { recursive: true });
      temporary = await mkdtemp(path.join(directory, 'setup-'));
      const download = path.join(temporary, executable);
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10 * 60 * 1000)]);
      const response = await fetch(asset.url, { credentials: 'omit', signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error('The FFmpeg download server returned HTTP ' + response.status + '.');
      }
      const hash = createHash('sha256');
      let bytes = 0;
      let percent = 0;
      const verify = new Transform({
        transform(chunk, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > asset.bytes) return callback(new Error('FFmpeg failed the download integrity check.'));
          hash.update(chunk);
          const next = Math.floor(bytes / asset.bytes * 100);
          if (next !== percent) {
            percent = next;
            update('installing', { percent });
          }
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(download, { flags: 'wx' }), { signal });
      if (bytes !== asset.bytes || hash.digest('hex') !== asset.sha256) {
        throw new Error('FFmpeg failed the download integrity check.');
      }
      if (!(await isCompatible(download))) throw new Error('The downloaded FFmpeg could not run on this PC.');
      signal.throwIfAborted();
      await rename(download, managed);
      filename = managed;
      update('ready');
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.warn('FFmpeg setup failed:', error.message);
      update('missing', { error: error.code
        ? 'Check your connection and available disk space, then retry.'
        : error.message + ' Please retry.' });
    } finally {
      if (temporary) await rm(temporary, { recursive: true, force: true }).catch(console.warn);
    }
  }

  return {
    status: () => status,
    path: () => {
      if (!filename) throw new Error('Install FFmpeg using Download setup.');
      return filename;
    },
    async requireReady() {
      await check;
      if (!filename) throw new Error('Install FFmpeg using Download setup before starting a transfer.');
    },
    async install() {
      await check;
      if (filename || shutdown.signal.aborted) return;
      installation ||= install().finally(() => { installation = undefined; });
      await installation;
    },
    stop() {
      shutdown.abort();
      return installation;
    },
  };
}

module.exports = { createFfmpegSetup };
