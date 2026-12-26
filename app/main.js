const { app, BrowserWindow, session, dialog, ipcMain, shell, protocol, net } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { mkdir } = require('node:fs/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { httpUrl } = require('./download-files');
const { inspect } = require('./inspect');
const catalog = require('./catalog');
const anime = require('./anime-catalog');
const playback = require('./playback');
const { initializeFfmpeg, exportVideo, introSeconds, introPath } = require('./ffmpeg');
const { createLibrary, serveFile } = require('./library');
const { readFragment } = require('./preview-store');
const { createTransferScheduler, RetryableTransferError, StreamTransferError } = require('./transfer-network');
const { createSourceSpeeds } = require('./source-speed');

protocol.registerSchemesAsPrivileged([{ scheme: 'reaper-media', privileges: {
  standard: true, secure: true, stream: true, supportFetchAPI: true,
} }]);

let window;
let network;
let playerNetwork;
let animeNetwork;
let library;
let ffmpegSetup;
let pendingScan;
let publishTimer;
let closing = false;
const transfers = new Map();
const destinations = new Set();
const activeJobs = new Set();
const searchItems = new Map();
const activeSearches = new Map();
let pendingSearch;
let parallelSegments = 2;
let fastSaveEnabled = false;
const scheduleTransfer = createTransferScheduler();
const sourceSpeeds = createSourceSpeeds();
let source = { url: '', title: '', media: [], status: 'idle', detail: '' };

function snapshot() {
  const list = Array.from(transfers.values());
  const active = list.filter(({ status }) => status === 'active');
  const waiting = list.filter(({ status }) => status === 'queued');
  const finished = list.filter(({ status }) => status !== 'active' && status !== 'queued').reverse();
  return {
    source,
    setup: ffmpegSetup.status(),
    media: source.media,
    transfers: [...active, ...waiting, ...finished].map(({ id, name, openingTitle, status, progress, detail, engine, inputFormat, telemetry, watchId, retry, preview }) =>
      ({ id, name, openingTitle, status, progress, detail, engine, inputFormat, telemetry, watchId, canRetry: status === 'failed' && Boolean(retry),
        preview: preview && { key: preview.key, mode: preview.mode, mime: preview.mime } })),
  };
}

function publish() {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    if (window && !window.isDestroyed()) window.webContents.send('snapshot', snapshot());
  }, 65);
}

async function scan(value) {
  const url = httpUrl(value);
  pendingScan?.abort();
  const controller = new AbortController();
  pendingScan = controller;
  source = { url, title: '', media: [], status: 'loading', detail: '' };
  publish();
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    const results = await inspect(network, url, signal);
    if (pendingScan === controller) source = { ...results, status: 'ready', detail: '' };
  } catch (error) {
    if (pendingScan === controller) {
      source.status = 'failed';
      source.detail = error.name === 'TimeoutError' ? 'The source took too long to respond.' : error.message;
    }
  } finally {
    if (pendingScan === controller) {
      pendingScan = undefined;
      publish();
    }
  }
}

async function download(value) {
  await ffmpegSetup.requireReady();
  const url = httpUrl(value);
  const item = source.media.find((entry) => entry.url === url);
  if (!item) throw new Error('Find this media link before saving it.');
  const base = fileName(item.name.replace(/\.[a-z0-9]+$/i, ''));
  await mkdir(folder(), { recursive: true });
  const selected = await dialog.showSaveDialog(window, {
    title: 'Save video',
    defaultPath: path.join(folder(), base + '.mp4'),
    filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
  });
  if (selected.canceled || !selected.filePath || closing) return;
  const concurrency = parallelSegments;
  const fast = fastSaveEnabled;
  await queue(selected.filePath, async (signal, report, detail, downloadNetwork, _onLimit, finishLocally, offerPreview) => {
    await saveWithIntro(item, selected.filePath, signal, report, detail, finishLocally, downloadNetwork, concurrency, fast, offerPreview, base);
  }, () => ({ introSeconds }), undefined, base);
}

function saveWithIntro(stream, destination, signal, report, detail, finishLocally, network, concurrency, fast, onPreview, title) {
  const ffmpeg = () => detail('Saving with FFmpeg…', 'ffmpeg', stream.ext);
  ffmpeg();
  return exportVideo(stream, destination, signal, report,
    (gpu) => detail(gpu ? 'Adding Reaper Flix intro with GPU…' : 'Adding Reaper Flix intro…', 'ffmpeg', stream.ext),
    finishLocally, network, concurrency, {
      fast, onPreview, title,
      onDirect: (enabled) => enabled ? detail('Downloading MP4 directly…') : ffmpeg(),
    });
}

function fileName(value) {
  const name = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120).trim().replace(/\.+$/, '');
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name) ? name + '_' : name || 'video';
}

const storage = require('./storage');
function folder() {
  return storage.downloadFolder(app);
}

function preferenceFile(name) {
  return path.join(path.dirname(folder()), 'data', name);
}

function writePreference(name, value) {
  const destination = preferenceFile(name);
  const temporary = destination + '.tmp';
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(temporary, String(value), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, destination);
}

function segmentConcurrency(value) {
  if (value === undefined) return parallelSegments;
  if (value !== 2 && value !== 6) throw new Error('Choose 2 or 6 parallel segments.');
  writePreference('parallel-segments', value);
  parallelSegments = value;
  return value;
}

function fastSave(value) {
  if (value === undefined) return fastSaveEnabled;
  if (typeof value !== 'boolean') throw new Error('Choose whether to use Fast Save.');
  writePreference('fast-save', value);
  fastSaveEnabled = value;
  return value;
}

function queue(destination, produce, libraryMetadata, retry, openingTitle) {
  const key = destination.toLowerCase();
  if (destinations.has(key)) throw new Error('A download is already saving to this file.');
  destinations.add(key);
  let reserved = true;
  const release = () => {
    if (!reserved) return;
    destinations.delete(key);
    reserved = false;
  };
  const controller = new AbortController();
  const transfer = {
    id: randomUUID(), name: path.basename(destination), openingTitle, status: 'queued', progress: null, detail: '',
    retry,
    cancel: () => {
      controller.abort();
      if (transfer.status === 'queued') {
        transfer.status = 'cancelled';
        release();
        publish();
      }
    },
  };
  transfers.set(transfer.id, transfer);
  publish();
  const report = (fraction, telemetry) => {
    if (fraction !== null) transfer.progress = Math.min(0.99, Math.max(transfer.progress || 0, fraction));
    if (telemetry) transfer.telemetry = telemetry;
    publish();
  };
  const detail = (value, engine, inputFormat) => {
    if (transfer.detail !== value) transfer.telemetry = undefined;
    transfer.detail = value;
    transfer.engine = engine;
    transfer.inputFormat = inputFormat;
    publish();
  };
  let candidate;
  const clearPreview = () => {
    candidate = undefined;
    transfer.preview = undefined;
    publish();
  };
  const offerPreview = (filename, mode) => {
    if (!filename) return clearPreview();
    if (transfer.preview?.filename === filename) return;
    if (candidate?.filename !== filename) candidate = { filename, mode, key: randomUUID() };
    const current = candidate;
    if (current.inspecting || current.unsupported) return;
    current.inspecting = true;
    const inspect = async () => {
      if (mode === 'file') return { ready: true };
      const header = await readFragment(filename, 0);
      if (!header.bytes) return header;
      const fragment = await readFragment(filename, header.offset);
      return { ready: Boolean(fragment.bytes), mime: header.mime, unsupported: fragment.unsupported };
    };
    inspect().then(({ ready, mime, unsupported }) => {
      if (candidate !== current) return;
      current.inspecting = false;
      current.unsupported = unsupported;
      if (ready) {
        transfer.preview = { filename, mode, key: current.key, mime };
        publish();
      }
    }).catch(() => { current.inspecting = false; });
  };
  const perform = async () => {
    try {
      if (controller.signal.aborted) return;
      const waiting = (value) => {
        transfer.progress = null;
        detail(value);
      };
      await scheduleTransfer(network, controller.signal, waiting, (downloadNetwork, signal, onLimit, finishLocally) => {
        clearPreview();
        transfer.status = 'active';
        transfer.progress = null;
        publish();
        return produce(signal, report, detail, downloadNetwork, onLimit, finishLocally, offerPreview);
      });
      transfer.path = destination;
      try {
        transfer.watchId = library.register(destination, libraryMetadata?.());
      } catch {
        console.warn('Could not update the Reaper Flix library index.');
      }
      transfer.status = 'complete';
      transfer.progress = 1;
      transfer.detail = '';
    } catch (error) {
      transfer.status = controller.signal.aborted ? 'cancelled' : 'failed';
      transfer.detail = controller.signal.aborted ? '' : error.message;
    } finally {
      clearPreview();
      release();
      publish();
    }
  };
  const job = perform();
  activeJobs.add(job);
  job.then(() => activeJobs.delete(job));
  return job;
}

function lookup(id) {
  const item = searchItems.get(id);
  if (!item) throw new Error('Search for this title first.');
  return item;
}

async function searchCatalog(query, category, requestId) {
  if (!['movie', 'tv', 'anime'].includes(category) || typeof query !== 'string' || query.trim().length > 120) {
    throw new Error('Choose a category and use a shorter title.');
  }
  pendingSearch?.abort();
  const controller = new AbortController();
  pendingSearch = controller;
  for (const id of activeSearches.get(category)?.values() || []) searchItems.delete(id);
  const ids = new Map();
  activeSearches.set(category, ids);
  const serialize = (items) => items.map((item) => {
    let id = ids.get(item.url);
    if (!id) {
      id = randomUUID();
      ids.set(item.url, id);
    }
    const entry = searchItems.get(id);
    if (entry) Object.assign(entry, item);
    else searchItems.set(id, item);
    return { id, title: item.title, year: item.year, category: item.category, poster: item.poster, backdrop: item.backdrop,
      rating: item.rating, description: item.description };
  });
  const onUpdate = Number.isSafeInteger(requestId) && query.trim() ? (items) => {
    if (!controller.signal.aborted && window && !window.isDestroyed()) {
      window.webContents.send('search-results', requestId, serialize(items));
    }
  } : undefined;
  try {
    const { items, available, partial } = await catalog.search(network, query, category, { signal: controller.signal, onUpdate });
    if (!controller.signal.aborted) return { items: serialize(items), available, partial };
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    if (pendingSearch === controller) pendingSearch = undefined;
  }
}

async function getSeasons(id) {
  const item = lookup(id);
  if (!['tv', 'anime'].includes(item.category)) return [];
  item.seasons ||= await catalog.seasons(network, item);
  return item.seasons.map(({ number, label }) => ({ number, label }));
}

async function getEpisodes(id, number) {
  const item = lookup(id);
  const season = item.seasons?.find((entry) => entry.number === number);
  if (!season) throw new Error('Select a season first.');
  if (!season.episodes) {
    season.episodes = item.provider === 'anime'
      ? anime.episodes(item, await playback.readEpisodeLinks(animeNetwork, item.url, AbortSignal.timeout(18000)))
      : await catalog.episodes(network, item, season);
  }
  return season.episodes.map(({ number, title }) => ({ number, title }));
}

async function findStream(downloadNetwork, item, episode, signal, detail, onLimit, previousStream, excluded) {
  let primary = item.preferred || item;
  let spare = item.preferred ? item : item.alternate;
  if (spare) {
    const preferredSpeed = sourceSpeeds.score(primary.url);
    if (primary.url === previousStream?.catalogPage ||
        (preferredSpeed && sourceSpeeds.score(spare.url) > preferredSpeed * 1.25)) {
      [primary, spare] = [spare, primary];
    }
  }
  const competition = new AbortController();
  const deadline = AbortSignal.timeout(20000);
  const attempt = AbortSignal.any([signal, competition.signal, deadline]);
  let deeper = false;
  const lookDeeper = () => {
    if (deeper || attempt.aborted) return;
    deeper = true;
    detail('Looking for better service…');
  };
  const check = async (entry, selected = episode) => {
    attempt.throwIfAborted();
    const page = selected?.url || entry.url;
    const discovery = AbortSignal.any([attempt, AbortSignal.timeout(9000)]);
    const { urls, direct, runtime } = await catalog.players(downloadNetwork, entry, page, discovery);
    const minimumDuration = runtime ? runtime * 0.8 : entry.category === 'movie' ? 600 : 180;
    const speed = (url) => url === previousStream?.url || url === previousStream?.referrer ? -1 : sourceSpeeds.score(url);
    const stream = await playback.resolvePlayer(playerNetwork, urls, page, attempt, minimumDuration, direct,
      lookDeeper, onLimit, speed, entry.provider === 'anime', excluded);
    return { ...stream, catalogPage: page };
  };
  const selectedSource = () => check(primary);
  const alternateFilm = async () => {
    const entry = spare || (await catalog.downloadSources(downloadNetwork, item, attempt))
      .find((candidate) => candidate.url !== primary.url);
    if (!entry) throw new Error('The database has no matching film on an alternate source.');
    return check(entry);
  };
  const alternateEpisode = async () => {
    lookDeeper();
    const lookupSignal = AbortSignal.any([attempt, AbortSignal.timeout(16000)]);
    const alternate = await catalog.alternateEpisode(downloadNetwork, item, episode, lookupSignal);
    if (!alternate) throw new Error('The database has no matching episode on an alternate source.');
    return check(alternate.item, alternate.episode);
  };
  const television = item.category === 'tv' && episode;
  let first = selectedSource;
  let second = television ? alternateEpisode : item.category === 'movie' ? alternateFilm : undefined;
  if (television && previousStream?.catalogPage === episode.url) {
    first = alternateEpisode;
    second = selectedSource;
  }
  const preferred = first();
  const lookup = [preferred];
  if (second) {
    const headStart = delay(650, true, { signal: attempt });
    lookup.push(Promise.race([preferred.then(() => false, () => true), headStart]).then((proceed) => {
      if (!proceed) return preferred;
      lookDeeper();
      return second();
    }));
  }
  try {
    return await Promise.any(lookup);
  } catch (error) {
    signal.throwIfAborted();
    const failures = error.errors;
    const reason = failures.reduce((best, reason) =>
      (reason?.longestDuration || 0) > (best?.longestDuration || 0) ? reason : best, null);
    throw new RetryableTransferError(reason?.message || 'No full-length stream could be verified.');
  } finally {
    competition.abort();
  }
}

function queueCatalog(item, episode) {
  const concurrency = parallelSegments;
  const fast = fastSaveEnabled;
  let previousStream;
  const excluded = new Set();
  let retriedPrevious = false;
  const suffix = episode ? ' - S' + String(episode.season).padStart(2, '0') + 'E' + String(episode.number).padStart(2, '0') : '';
  const base = fileName(item.title + suffix);
  let destination = path.join(folder(), base + '.mp4');
  for (let n = 2; destinations.has(destination.toLowerCase()) || existsSync(destination); n++) {
    destination = path.join(folder(), base + ' (' + n + ').mp4');
  }
  queue(destination, async (signal, report, detail, downloadNetwork, onLimit, finishLocally, offerPreview) => {
    detail('Checking database sources…');
    let stream;
    try {
      stream = await findStream(downloadNetwork, item, episode, signal, detail, onLimit, previousStream, excluded);
    } catch (error) {
      if (!(error instanceof RetryableTransferError) || !previousStream || retriedPrevious) throw error;
      signal.throwIfAborted();
      retriedPrevious = true;
      stream = previousStream;
    }
    const started = performance.now();
    let bytes = 0;
    let receiving = true;
    const reportTransfer = (progress, sample) => {
      if (receiving && Number.isFinite(sample?.bytes)) bytes = Math.max(bytes, sample.bytes);
      report(progress, sample);
    };
    const finish = (encode) => {
      receiving = false;
      sourceSpeeds.observe([stream.url, stream.referrer, stream.catalogPage], bytes, performance.now() - started);
      return finishLocally(encode);
    };
    try {
      await saveWithIntro(stream, destination, signal, reportTransfer, detail, finish, downloadNetwork, concurrency, fast, offerPreview, item.title);
    } catch (error) {
      if (error instanceof RetryableTransferError) {
        previousStream = stream;
        excluded.add(stream.url);
        throw new StreamTransferError(error.message, { cause: error });
      }
      throw error;
    }
  }, () => ({
    title: item.title, year: item.year, category: item.category, poster: item.poster,
    introSeconds,
    rating: item.details?.rating ?? item.rating, description: item.details?.description ?? item.description,
    ...(episode && { season: episode.season, episode: episode.number,
      episodeTitle: episode.details?.episodeTitle || episode.title }),
  }), async () => {
    await mkdir(folder(), { recursive: true });
    if (closing) throw new Error('Reaper Flix is closing.');
    queueCatalog(item, episode);
  }, item.title);
}

async function saveTitle(id, seasonNumber, episodeNumber) {
  await ffmpegSetup.requireReady();
  const item = lookup(id);
  if (['tv', 'anime'].includes(item.category)) return saveEpisodes(id, [{ season: seasonNumber, episode: episodeNumber }]);
  await mkdir(folder(), { recursive: true });
  if (closing) throw new Error('Reaper Flix is closing.');
  queueCatalog(item);
  return 1;
}

async function saveEpisodes(id, selections) {
  await ffmpegSetup.requireReady();
  const item = lookup(id);
  if (!['tv', 'anime'].includes(item.category) || !Array.isArray(selections) || !selections.length) {
    throw new Error('Select at least one episode.');
  }
  const chosen = new Map();
  for (const selection of selections) {
    const season = item.seasons?.find((entry) => entry.number === selection?.season);
    const episode = season?.episodes?.find((entry) => entry.number === selection?.episode);
    if (!episode) throw new Error('One of the selected episodes is unavailable.');
    chosen.set(season.number + ':' + episode.number, { ...episode, season: season.number });
  }
  await mkdir(folder(), { recursive: true });
  if (closing) throw new Error('Reaper Flix is closing.');
  const episodes = Array.from(chosen.values()).sort((a, b) => a.season - b.season || a.number - b.number);
  for (const episode of episodes) queueCatalog(item, episode);
  return episodes.length;
}

function trusted(event) {
  return event.sender === window?.webContents && event.senderFrame === window.webContents.mainFrame;
}

function handle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trusted(event)) {
      return { error: 'This action is available in the app interface.' };
    }
    try { return { value: await handler(...args) }; } catch (error) { return { error: error.message }; }
  });
}

const primaryInstance = !app.isPackaged || app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
app.on('second-instance', () => {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

if (primaryInstance) app.whenReady().then(() => {
  app.setAppUserModelId('com.reaperflix.desktop');
  network = session.fromPartition('reaper-flix-downloads');
  playerNetwork = session.fromPartition('reaper-flix-muted');
  playback.configure(playerNetwork);
  animeNetwork = session.fromPartition('reaper-flix-anime-list');
  playback.configure(animeNetwork);
  library = createLibrary(folder());
  try {
    storage.restore(library, process.env.PORTABLE_EXECUTABLE_DIR, transfers);
  } catch (error) {
    dialog.showErrorBox('Reaper Flix', 'Could not load your saved videos. Check ' + folder() + '\n' + error.message);
  }
  ffmpegSetup = initializeFfmpeg((...args) => net.fetch(...args), publish);
  const readPreference = (name) => {
    try { return readFileSync(preferenceFile(name), 'utf8').trim(); }
    catch (error) { if (error.code !== 'ENOENT') console.warn('Could not load a Reaper Flix download setting.'); }
  };
  if (readPreference('parallel-segments') === '6') parallelSegments = 6;
  fastSaveEnabled = readPreference('fast-save') === 'true';
  protocol.handle('reaper-media', (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'intro' && url.pathname === '/clip') return serveFile(request, introPath());
    if (url.hostname === 'preview') {
      const [, id, key] = url.pathname.split('/');
      const preview = transfers.get(id)?.preview;
      return serveFile(request, preview && preview.key === key && preview.mode === 'file' ? preview.filename : undefined);
    }
    return library.serve(request);
  });
  window = new BrowserWindow({
    width: 1280, height: 820, minWidth: 720, minHeight: 520,
    title: 'Reaper Flix', backgroundColor: '#0b080a', autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#100b0e', symbolColor: '#ddd0d4', height: 36 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, devTools: !app.isPackaged },
  });
  window.on('close', event => {
    if (!closing && !storage.allowClose(transfers, dialog, window)) event.preventDefault();
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  handle('state', snapshot);
  handle('installFfmpeg', ffmpegSetup.install);
  handle('previewFragment', (id, key, offset) => {
    const preview = transfers.get(id)?.preview;
    if (!preview || preview.key !== key || preview.mode !== 'fragment') return {};
    return readFragment(preview.filename, offset);
  });
  handle('segmentConcurrency', segmentConcurrency);
  handle('fastSave', fastSave);
  handle('scan', scan);
  handle('download', download);
  handle('search', searchCatalog);
  handle('seasons', getSeasons);
  handle('episodes', getEpisodes);
  handle('saveTitle', saveTitle);
  handle('saveEpisodes', saveEpisodes);
  handle('library', () => library.list());
  handle('remember', (id, position, duration) => library.remember(id, position, duration));
  ipcMain.on('flush-playback', (event, id, position, duration) => {
    try { event.returnValue = trusted(event) && Boolean(library.remember(id, position, duration)); }
    catch { event.returnValue = false; }
  });
  handle('titleDetails', async (id, season, number) => {
    const item = lookup(id);
    const episode = item.seasons?.find((entry) => entry.number === season)?.episodes?.find((entry) => entry.number === number);
    if (episode) {
      episode.details ||= await catalog.details(network, item, episode).catch(() => ({}));
      return episode.details;
    }
    item.details ||= await catalog.details(network, item).catch(() => ({ rating: item.rating, description: item.description }));
    item.year ||= item.details.year;
    return item.details;
  });
  handle('folder', async () => {
    await mkdir(folder(), { recursive: true });
    const message = await shell.openPath(folder());
    if (message) throw new Error(message);
  });
  handle('transfer', async (id, action) => {
    const transfer = transfers.get(id);
    if (!transfer) return;
    if (action === 'retry' && transfer.status === 'failed' && transfer.retry) {
      const retry = transfer.retry;
      transfer.retry = undefined;
      publish();
      try {
        await retry();
        transfers.delete(id);
      } catch (error) {
        transfer.retry = retry;
        throw error;
      } finally {
        publish();
      }
      return;
    }
    if (action === 'cancel' && ['active', 'queued'].includes(transfer.status)) transfer.cancel();
    if (action === 'reveal' && transfer.status === 'complete') shell.showItemInFolder(transfer.path);
    if (action === 'remove' && !['active', 'queued'].includes(transfer.status)) {
      transfers.delete(id);
      publish();
    }
  });
  window.loadFile(path.join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (closing) return;
  if (window && !window.isDestroyed() && !storage.allowClose(transfers, dialog, window)) {
    event.preventDefault();
    return;
  }
  closing = true;
  pendingScan?.abort();
  const setupJob = ffmpegSetup?.stop();
  if (activeJobs.size === 0 && !setupJob) return;
  event.preventDefault();
  for (const transfer of transfers.values()) {
    if (['active', 'queued'].includes(transfer.status)) transfer.cancel();
  }
  Promise.allSettled([...activeJobs, setupJob]).then(() => app.quit());
});
