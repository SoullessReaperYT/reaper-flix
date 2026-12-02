const { BrowserWindow } = require('electron');
const { setTimeout: delay } = require('node:timers/promises');
const { format } = require('./inspect');
const { httpUrl } = require('./download-files');
const { probeDuration } = require('./ffmpeg');
const { rateLimitResponse, RateLimitError } = require('./transfer-network');

const startPlayback = `(${() => {
  const video = document.querySelector('video');
  if (video) {
    video.muted = true;
    if (video.paused && !video.ended) video.play().catch(() => {});
  }
  const playerControls = '.jw-icon-display, .vjs-big-play-button, .plyr__control--overlaid, [data-plyr="play"], .shaka-play-button, #player .play';
  const button = (!video || (video.paused && !video.ended)) && Array.from(document.querySelectorAll('button, [role="button"], ' + playerControls))
    .find((item) => item.getClientRects().length && !item.disabled && !item.dataset.reaperFlixClicked &&
      (item.matches(playerControls) || /^(play|play now|play video|play movie)$/i.test((item.getAttribute('aria-label') || item.textContent).trim())));
  if (button) {
    button.dataset.reaperFlixClicked = 'true';
    button.click();
  }
  const links = Array.from(document.querySelectorAll('video[src], video source[src]')).slice(0, 8).map((item) =>
    ({ url: item.src, type: item.getAttribute('type') || '' }));
  return { links, playerPresent: Boolean(video || button) };
}})()`;

const nextAnimeServer = `(${() => {
  const current = document.querySelector('#w-servers li.active[data-sv-id]');
  const language = current?.closest('.type');
  if (!language) return;
  current.dataset.reaperFlixTried = 'true';
  const next = [...language.querySelectorAll('li[data-sv-id]')]
    .find((row) => row.getClientRects().length && !row.dataset.reaperFlixTried);
  if (next) {
    next.dataset.reaperFlixTried = 'true';
    next.click();
  }
}})()`;

function listenForMedia(network, read) {
  network.webRequest.onHeadersReceived({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
    done({});
    read(details);
  });
}

const mediaListeners = new Map();
const supported = new Set(['m3u8', 'mpd', 'mp4', 'webm', 'm4v']);
const mediaTypes = new Set(['xhr', 'media', 'other', 'mainFrame', 'subFrame']);

function configure(network) {
  network.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  network.setPermissionCheckHandler(() => false);
  network.on('will-download', (event) => event.preventDefault());
  listenForMedia(network, (details) => {
    const listener = mediaListeners.get(details.webContentsId);
    if (!listener) return;
    if (!mediaTypes.has(details.resourceType)) return;
    const headers = Object.entries(details.responseHeaders || {});
    const header = (name) => headers.find(([key]) => key.toLowerCase() === name)?.[1]?.[0];
    const type = header('content-type');
    const ext = format(details.url, type);
    if (details.resourceType === 'mainFrame' || details.resourceType === 'media' || supported.has(ext)) {
      const limited = rateLimitResponse(details.statusCode, header('retry-after'));
      if (limited) return listener.onLimit(limited);
    }
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    if (!supported.has(ext) || /\.(m4s|cmfv|cmfa)(?:[?#]|$)/i.test(details.url)) return;
    const referrer = /^https?:\/\//i.test(details.referrer) ? details.referrer : details.frame?.url;
    listener.report({ url: httpUrl(details.url), ext, referrer: /^https?:\/\//i.test(referrer) ? referrer : undefined });
  });
}

function hiddenPlayer(network, autoplayPolicy) {
  const player = new BrowserWindow({
    show: false, skipTaskbar: true, width: 1024, height: 640,
    webPreferences: {
      session: network, sandbox: true, contextIsolation: true, nodeIntegration: false,
      autoplayPolicy, backgroundThrottling: false,
    },
  });
  const contents = player.webContents;
  contents.setAudioMuted(true);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', (event, { url: target }) => {
    if (!/^(https?:|about:blank$)/i.test(target)) event.preventDefault();
  });
  return player;
}

async function readEpisodeLinks(network, url, signal) {
  signal.throwIfAborted();
  const player = hiddenPlayer(network, 'document-user-activation-required');
  const contents = player.webContents;
  const origin = new URL(url).origin;
  try {
    contents.loadURL(url).catch(() => {});
    while (true) {
      await delay(350, undefined, { signal });
      if (URL.parse(contents.getURL())?.origin !== origin) continue;
      const links = await contents.executeJavaScript(`[...document.querySelectorAll('#w-episodes a[href]')]
        .map(link => ({ href: link.href, title: link.title || link.textContent.trim() }))`).catch(() => []);
      if (links.some((link) => /\/(?:ep|dub-ep)-\d/.test(link.href))) return links;
    }
  } finally {
    player.destroy();
  }
}

async function resolveOne(network, url, referrer, signal, minimumDuration, onShort, onLimit, sourceSpeed, cycleServers, excluded) {
  signal.throwIfAborted();
  const player = hiddenPlayer(network, 'no-user-gesture-required');
  const contents = player.webContents;
  const playerId = contents.id;
  const userAgent = contents.getUserAgent();
  const probes = new AbortController();
  const probeSignal = AbortSignal.any([signal, probes.signal]);
  const seen = new Set();
  const pending = [];
  let active = 0;
  let best;
  let awaitingPlayer = false;
  let interval;
  let timer;
  let pickTimer;
  let serverTimer;
  let settle;
  const abort = () => settle(undefined);
  const next = () => {
    while (!probeSignal.aborted && active < 3 && pending.length) {
      const item = pending.shift();
      const attempt = AbortSignal.any([probeSignal, AbortSignal.timeout(8500)]);
      active++;
      probeDuration(item, attempt).then((duration) => {
        if (probeSignal.aborted || duration <= 0) return;
        if (duration < minimumDuration) {
          onShort(duration);
          return;
        }
        const similar = best && Math.abs(duration - best.duration) <= best.duration * 0.02;
        const faster = best && sourceSpeed(item.url) > sourceSpeed(best.url);
        const sameSpeed = best && sourceSpeed(item.url) === sourceSpeed(best.url);
        if (!best || (similar ? (faster || (sameSpeed && duration > best.duration)) : duration > best.duration)) {
          best = { ...item, duration, minimumDuration };
          if (active === 1 && !pending.length && (item.ext === 'm3u8' || item.ext === 'mpd')) settle(best);
          else pickTimer ||= setTimeout(() => settle(best), 450);
        }
      }).catch((error) => {
        if (!probeSignal.aborted && error instanceof RateLimitError) onLimit(error);
      }).finally(() => {
        active--;
        next();
      });
    }
  };
  try {
    const detected = await new Promise((resolve) => {
      settle = resolve;
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => resolve(best), 12000);
      const report = (media) => {
        if (seen.has(media.url) || excluded.has(media.url)) return;
        if (!seen.size) {
          clearTimeout(timer);
          timer = setTimeout(() => resolve(best), 38000);
        }
        if (seen.size >= 96) seen.delete(seen.values().next().value);
        seen.add(media.url);
        const item = { ...media, userAgent };
        if (media.ext === 'm3u8' || media.ext === 'mpd') pending.unshift(item);
        else if (pending.length < 12) pending.push(item);
        pending.sort((a, b) => sourceSpeed(b.url) - sourceSpeed(a.url));
        if (pending.length > 12) pending.pop();
        next();
      };
      mediaListeners.set(playerId, { report, onLimit });
      const scanFrame = async (frame) => {
        const pageUrl = frame.url;
        const playerState = await frame.executeJavaScript(startPlayback, true);
        if (probeSignal.aborted) return;
        if (playerState?.playerPresent && !awaitingPlayer && !seen.size) {
          awaitingPlayer = true;
          clearTimeout(timer);
          timer = setTimeout(() => resolve(best), 16000);
        }
        for (const link of playerState?.links || []) {
          if (!/^https?:\/\//i.test(link.url)) continue;
          const ext = format(link.url, link.type);
          if (supported.has(ext)) report({
            url: httpUrl(link.url), ext, referrer: /^https?:\/\//i.test(pageUrl) ? pageUrl : undefined,
          });
        }
      };
      const scanPlayers = () => {
        for (const frame of contents.mainFrame.framesInSubtree) {
          scanFrame(frame).catch(() => {});
        }
      };
      contents.once('dom-ready', scanPlayers);
      interval = setInterval(scanPlayers, 350);
      contents.loadURL(url, { httpReferrer: referrer }).catch((error) => {
        if (!seen.size && error.code !== 'ERR_ABORTED') resolve(undefined);
      });
      if (cycleServers) serverTimer = setInterval(() => {
        if (!best && !probeSignal.aborted) contents.executeJavaScript(nextAnimeServer).catch(() => {});
      }, 5000);
    });
    signal.throwIfAborted();
    return detected;
  } finally {
    signal.removeEventListener('abort', abort);
    probes.abort();
    clearTimeout(timer);
    clearTimeout(pickTimer);
    clearInterval(interval);
    clearInterval(serverTimer);
    mediaListeners.delete(playerId);
    player.destroy();
  }
}

async function resolvePlayer(network, urls, referrer, signal, minimumDuration, direct = [],
  onDeep = () => {}, onRateLimit = () => {}, sourceSpeed = () => 0, cycleServers = false, excluded = new Set()) {
  const competition = new AbortController();
  const attempt = AbortSignal.any([signal, competition.signal]);
  const onLimit = (error) => {
    onRateLimit(error);
    competition.abort(error);
  };
  let longestDuration = 0;
  const advertised = direct.filter((item) => supported.has(item.ext));
  const assets = new Map(advertised.map((item) => [item.url, item]));
  const options = [...new Set([...assets.keys(), ...urls])].filter((url) => !excluded.has(url))
    .sort((a, b) => sourceSpeed(b) - sourceSpeed(a));
  let nextIndex = 0;
  function onShort(duration) {
    if (duration <= 0) return;
    longestDuration = Math.max(longestDuration, duration);
    onDeep();
  }
  const verify = async (item) => {
    const probe = AbortSignal.any([attempt, AbortSignal.timeout(7500)]);
    const duration = await probeDuration({ ...item, userAgent: network.getUserAgent() }, probe);
    if (duration >= minimumDuration) return { ...item, userAgent: network.getUserAgent(), duration, minimumDuration };
    onShort(duration);
    throw new Error('The advertised asset did not meet the runtime check.');
  };
  const workers = Array.from({ length: Math.min(4, options.length) }, async (_, index) => {
    if (index) await delay(index * 250, undefined, { signal: attempt });
    while (nextIndex < options.length) {
      attempt.throwIfAborted();
      const position = nextIndex++;
      if (position >= 4) onDeep();
      const url = options[position];
      try {
        const item = assets.get(url);
        const ext = item?.ext || format(url);
        const result = supported.has(ext)
          ? await verify(item || { url, ext, referrer })
          : await resolveOne(network, url, referrer, attempt, minimumDuration, onShort, onLimit, sourceSpeed, cycleServers, excluded);
        if (result) return result;
      } catch (error) {
        if (!attempt.aborted && error instanceof RateLimitError) onLimit(error);
        attempt.throwIfAborted();
      }
    }
    throw new Error('This player had no verified full-length stream.');
  });
  try {
    return await Promise.any(workers);
  } catch {
    signal.throwIfAborted();
    if (attempt.reason instanceof RateLimitError) throw attempt.reason;
    let message = 'No full-length stream could be verified.';
    if (longestDuration > 0) {
      const minutes = Math.floor(longestDuration / 60);
      const seconds = Math.floor(longestDuration % 60);
      message += ' Longest verifiable stream: ' + (minutes ? minutes + 'm ' : '') + seconds + 's.';
    }
    throw Object.assign(new Error(message), { longestDuration });
  } finally {
    competition.abort();
  }
}

module.exports = { configure, resolvePlayer, readEpisodeLinks };
