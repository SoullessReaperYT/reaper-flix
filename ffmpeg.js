const { app } = require('electron');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { copyFile, mkdtemp, rename, rm, stat, writeFile } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { httpUrl, writeDownload } = require('./download-files');
const { format } = require('./inspect');
const { RateLimitError, RetryableTransferError } = require('./transfer-network');
const introDesign = require('./intro-title');
const { downloadHls } = require('./hls-download');
const { createFfmpegSetup } = require('./ffmpeg-setup');

let setup;

function initializeFfmpeg(fetch, notify) {
  const bundled = app.isPackaged
    ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe')
    : require('ffmpeg-static');
  setup = createFfmpegSetup({ bundled, directory: path.join(app.getPath('userData'), 'tools'), fetch, notify });
  return setup;
}

function ffmpegPath() {
  return setup.path();
}

function durationFromLog(output) {
  const stamp = /^\s+Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?),/m.exec(output);
  return stamp ? Number(stamp[1]) * 3600 + Number(stamp[2]) * 60 + Number(stamp[3]) : 0;
}

function networkInput(item, timeout) {
  const input = ['-rw_timeout', String(timeout), '-protocol_whitelist', 'http,https,tcp,tls'];
  if (item.referrer) input.push('-referer', httpUrl(item.referrer));
  if (item.userAgent) input.push('-user_agent', item.userAgent);
  if (item.ext === 'm3u8') input.push('-f', 'hls');
  if (item.ext === 'mpd') input.push('-f', 'dash');
  return [...input, '-i', httpUrl(item.url)];
}

function rateLimitFromLog(output) {
  if (/\b(?:HTTP (?:error\s+)?|Server returned\s+)429\b/i.test(output)) return new RateLimitError();
}

function readMedia(input, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let launchError;
    let rateLimit;
    let tail = '';
    let duration = 0;
    let hasVideo = false;
    let hasAudio = false;
    let width = 0;
    let height = 0;
    let ratio = 0;
    let rotation = 0;
    const child = spawn(ffmpegPath(), ['-nostdin', '-hide_banner', '-loglevel', 'info', ...input], {
      windowsHide: true, signal, stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const output = tail + chunk;
      if (!rateLimit && (rateLimit = rateLimitFromLog(output))) child.kill();
      duration ||= durationFromLog(output);
      const video = /^\s+Stream #\d+:\d+[^\n]*?: Video:([^\r\n]*)/m.exec(output);
      if (video) {
        hasVideo = true;
        const size = /,\s*(\d+)x(\d+)(?=[\s,]|$)/.exec(video[1]);
        if (size) { width ||= Number(size[1]); height ||= Number(size[2]); }
        const aspect = /\bDAR (\d+):(\d+)/.exec(video[1]);
        if (aspect) ratio ||= Number(aspect[1]) / Number(aspect[2]);
      }
      const angle = /rotation of (-?\d+(?:\.\d+)?) degrees/.exec(output);
      if (angle) rotation = Number(angle[1]);
      hasAudio ||= /^\s+Stream #\d+:\d+[^\n]*?: Audio:/m.test(output);
      tail = output.slice(-2048);
    });
    child.once('error', (error) => { launchError = error; });
    child.once('close', () => {
      if (signal.aborted) reject(signal.reason);
      else if (launchError) reject(launchError);
      else if (rateLimit) reject(rateLimit);
      else resolve({ duration: hasVideo ? duration : 0, width, height, ratio, rotation, hasAudio });
    });
  });
}

async function probeDuration(item, signal) {
  return (await readMedia(networkInput(item, 7000000), signal)).duration;
}

function progressSample(fields) {
  const integer = (name) => {
    const value = fields[name];
    return /^\d+$/.test(value || '') && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  };
  const speed = /^(\d+(?:\.\d+)?(?:e[+-]?\d+)?)x$/i.exec(fields.speed || '');
  const rate = speed ? Number(speed[1]) : NaN;
  return {
    frames: integer('frame'),
    bytes: integer('total_size'),
    positionUs: integer('out_time_us'),
    speed: Number.isFinite(rate) ? rate : null,
    ended: fields.progress === 'end',
  };
}

function run(args, signal, report, downloading = false, onInput, cwd) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let launchError;
    let rateLimit;
    let interrupted = false;
    let stderr = '';
    let stdout = '';
    let duration = 0;
    let fields = Object.create(null);
    const child = spawn(ffmpegPath(), args, { windowsHide: true, signal, cwd, stdio: [onInput ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (onInput) {
      child.stdin.on('error', () => {});
      onInput(child.stdin);
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (stdout + chunk).split('\n');
      stdout = lines.pop();
      for (const line of lines) {
        const pair = /^(\w+)=(.*)$/.exec(line.trimEnd());
        if (!pair) continue;
        const [, key, value] = pair;
        fields[key] = value.trim();
        if (key !== 'progress') continue;
        const sample = progressSample(fields);
        const fraction = duration > 0 && sample.positionUs !== null
          ? Math.min(sample.positionUs / 1000000 / duration, 0.99)
          : null;
        report(fraction, sample);
        fields = Object.create(null);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const output = stderr + chunk;
      if (!rateLimit && (rateLimit = rateLimitFromLog(output))) child.kill();
      interrupted ||= downloading && /\b(?:HTTP (?:error\s+)?|Server returned\s+)(?:404|408|410|5[0234]\d)\b|Connection (?:reset|refused|timed out)|(?:read|operation) timed out|Invalid data found when processing input|Failed to open segment/i.test(output);
      duration ||= durationFromLog(output);
      stderr = output.slice(-4096);
    });
    child.on('error', (error) => { launchError = error; });
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (launchError) reject(new Error('FFmpeg could not start.'));
      else if (rateLimit) reject(rateLimit);
      else if (code === 0) resolve();
      else if (/\b(401|403)\b/.test(stderr)) reject(new Error('The media server refused the download.'));
      else if (interrupted) reject(new RetryableTransferError('The media server interrupted the download.'));
      else reject(new Error('FFmpeg could not save this stream.'));
    });
  });
}

const introSeconds = introDesign.duration;
function introPath() {
  return path.join(app.isPackaged ? path.join(process.resourcesPath, 'intro') : __dirname, 'intro.mp4');
}
const cpuEncoder = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];
const gpuEncoder = ['-c:v', 'h264_nvenc', '-preset', 'p2', '-tune', 'hq', '-rc', 'vbr', '-cq', '25', '-b:v', '0'];
let canTryGpu = process.platform === 'win32';

async function saveDirectMp4(network, item, destination, signal, report) {
  const response = await network.fetch(item.url, {
    signal, credentials: 'omit',
    ...(item.referrer && { referrer: httpUrl(item.referrer), referrerPolicy: 'unsafe-url' }),
    ...(item.userAgent && { headers: { 'User-Agent': item.userAgent } }),
  });
  if (response.status !== 200 || !response.body ||
      format(response.url || item.url, response.headers.get('content-type') || '') !== 'mp4') {
    await response.body?.cancel();
    return false;
  }
  const size = response.headers.get('content-encoding') ? 0 : Number(response.headers.get('content-length'));
  let bytes = 0;
  await writeDownload(destination, signal, async (file) => {
    for await (const chunk of response.body) {
      await file.writeFile(chunk);
      bytes += chunk.length;
      report(size > 0 ? Math.min(bytes / size, 0.99) : null, { bytes });
    }
    if (!bytes || (size > 0 && bytes !== size)) throw new RetryableTransferError('The server returned an incomplete file.');
  });
  return true;
}

async function titleFilters(scratch, title) {
  const { lines, size, lineHeight, cjk } = introDesign.layout(title);
  if (!lines.length) return '';
  const fonts = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
  const font = cjk && existsSync(path.join(fonts, 'YuGothM.ttc')) ? 'YuGothM.ttc' : 'georgia.ttf';
  await copyFile(path.join(fonts, font), path.join(scratch, 'title-font.ttf'));
  await Promise.all(lines.map((line, index) => writeFile(path.join(scratch, 'title-' + index + '.txt'), line, 'utf8')));
  const { enter, enterLength, exit, exitLength, centerY } = introDesign;
  const alpha = 'clip((t-' + enter + ')/' + enterLength + ',0,1)*clip((' + (exit + exitLength) + '-t)/' + exitLength + ',0,1)';
  return lines.map((_, index) => {
    const y = (index - (lines.length - 1) / 2) * lineHeight;
    return ",drawtext=fontfile=title-font.ttf:textfile=title-" + index + ".txt:expansion=none:fontsize=" + size +
      ":fontcolor=0xf5e9df:shadowcolor=black@0.75:shadowx=1:shadowy=3:x=(w-text_w)/2:y='h*" + centerY +
      "+(" + y + ")-text_h/2+12*(1-(" + alpha + "))':alpha='" + alpha + "'";
  }).join('');
}

function introFilters(info, titles) {
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  let height = even(info.height);
  let width = even(info.ratio > 0 ? info.height * info.ratio : info.width);
  if (Math.abs(info.rotation % 180) > 45 && Math.abs(info.rotation % 180) < 135) [width, height] = [height, width];
  const fit = 'scale=' + width + ':' + height +
    ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' + width + ':' + height +
    ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,setpts=PTS-STARTPTS';
  const intro = '[1:v]trim=end=' + introSeconds + titles + ',' + fit + '[intro]';
  const film = '[0:v:0]' + fit + '[film]';
  const stereo = 'aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS';
  const sting = '[1:a]atrim=end=' + introSeconds + ',' + stereo;
  const audio = info.hasAudio
    ? sting + '[sting];[0:a:0]' + stereo + '[original];[sting][original]concat=n=2:v=0:a=1[a]'
    : sting + '[a]';
  return [intro, film, '[intro][film]concat=n=2:v=1:a=0[v]', audio].join(';');
}

async function exportVideo(item, destination, signal, report, onIntro, finishLocally = (finish) => finish(),
  network, concurrency, { fast = false, onDirect, onPreview, title } = {}) {
  signal.throwIfAborted();
  const input = networkInput(item, 20000000);
  const scratch = await mkdtemp(path.join(path.dirname(destination), '.reaper-flix-'));
  const alternateContainer = onIntro && !item.duration && !['mp4', 'm4v', 'm3u8', 'mpd'].includes(item.ext);
  const temporary = path.join(scratch, alternateContainer ? 'download.mkv' : 'download.mp4');
  const transferProgress = (fraction, sample) => report(onIntro && fraction !== null ? fraction * 0.72 : fraction, sample);
  const fragment = Boolean(onPreview && !alternateContainer);
  const remux = (source, progress, downloading, onInput) => run([
    '-nostdin', '-hide_banner', '-loglevel', 'info', '-nostats', '-stats_period', '0.25', '-progress', 'pipe:1',
    ...source, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
    ...(fragment ? ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-b:a', '192k'] : []),
    ...(fragment ? ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '2000000'] :
      onIntro ? [] : ['-movflags', '+faststart']), temporary,
  ], signal, (fraction, sample) => {
    if (fragment && sample.positionUs > 0) onPreview(temporary, 'fragment');
    progress(fraction, sample);
  }, downloading, onInput);
  const minimum = item.duration ? Math.max(item.minimumDuration || 0, item.duration * 0.97) - 1 : 0;
  try {
    let info;
    let liveFragment = false;
    if (fast && network && item.ext === 'mp4') {
      try {
        onDirect?.(true);
        if (await saveDirectMp4(network, item, temporary, signal, transferProgress)) {
          const local = await readMedia(['-i', temporary], signal);
          if (local.duration > 0 && local.duration >= minimum && local.width && local.height) info = local;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RateLimitError) throw error;
      }
      if (!info) {
        await rm(temporary, { force: true });
        onDirect?.(false);
      }
    }
    if (network && item.ext === 'm3u8') {
      const segments = path.join(scratch, 'segments');
      let pipe;
      let pipeResult;
      const sink = fragment ? (kind) => {
        pipeResult = remux(['-f', kind, '-i', 'pipe:0'], () => {}, false, (input) => { pipe = input; })
          .then(() => true, () => false);
        return {
          writeFile: (bytes) => new Promise((resolve, reject) => pipe.write(bytes,
            (error) => error ? reject(error) : resolve())),
          close: () => { pipe.end(); },
        };
      } : segments;
      let downloaded;
      try {
        downloaded = await downloadHls(network, item, sink, signal, transferProgress, concurrency);
      } finally {
        if (pipeResult) liveFragment = await pipeResult;
      }
      if (downloaded) {
        try {
          if (!fragment) await remux(['-f', downloaded.format, '-i', segments], () => {}, false);
          if (!fragment || liveFragment) {
            const local = await readMedia(['-i', temporary], signal);
            const requiredDuration = Math.max(minimum, downloaded.duration * 0.97 - 1);
            if (local.duration >= requiredDuration && local.width && local.height) info = local;
          }
        } catch {
          signal.throwIfAborted();
        }
      }
      if (!info) {
        onPreview?.(null);
        await rm(temporary, { force: true });
      }
      await rm(segments, { force: true });
    }
    if (!info) {
      await remux(input, transferProgress, true);
      liveFragment = fragment;
    }
    signal.throwIfAborted();
    if (!(await stat(temporary)).size) throw new RetryableTransferError('FFmpeg returned an empty file.');
    if (item.duration || onIntro) info ||= await readMedia(['-i', temporary], signal);
    if (item.duration && info.duration < minimum) {
      throw new RetryableTransferError('The stream ended early. No partial file was saved.');
    }
    if (onIntro) {
      if (!info.width || !info.height || !info.duration) throw new Error('The video could not be prepared for the Reaper Flix intro.');
      if (!liveFragment) onPreview?.(temporary, 'file');
      return await finishLocally(async () => {
        const ready = path.join(scratch, 'with-intro.mp4');
        const filters = introFilters(info, await titleFilters(scratch, title));
        const render = async (gpu) => {
          onIntro(gpu);
          await run([
            '-nostdin', '-hide_banner', '-loglevel', 'info', '-nostats', '-stats_period', '0.25', '-progress', 'pipe:1',
            '-i', temporary, '-i', introPath(),
            '-filter_complex', filters, '-map', '[v]', '-map', '[a]',
            ...(gpu ? gpuEncoder : cpuEncoder), '-bf', '0',
            '-c:a', 'aac', '-b:a', '160k', '-fps_mode', 'vfr', ready,
          ], signal, (fraction, sample) => report(fraction === null ? null : 0.72 + fraction * 0.28, sample),
          false, undefined, scratch);
          const final = await readMedia(['-i', ready], signal);
          if (final.duration < info.duration + introSeconds - 0.25 || final.width < 1 || !final.hasAudio) {
            throw new Error('The intro export ended early.');
          }
        };
        if (fast && canTryGpu) {
          try {
            await render(true);
          } catch {
            signal.throwIfAborted();
            canTryGpu = false;
            await rm(ready, { force: true });
            await render(false);
          }
        } else {
          await render(false);
        }
        signal.throwIfAborted();
        await rename(ready, destination);
      });
    }
    signal.throwIfAborted();
    await rename(temporary, destination);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { initializeFfmpeg, exportVideo, probeDuration, introSeconds, introPath };
