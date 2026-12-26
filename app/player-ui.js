const video = $('player-video');
const playerSurface = $('player-surface');
const seek = $('player-seek');
const playerStatus = $('player-status');
const libraryItems = $('library-items');
let libraryEntries = [];
let playing;
let lastSaved = 0;
let watchVersion = 0;
let controlsTimer;
let scrubbing = false;
let lastPlayerActivity = 0;
const controlsIdleMs = 2500;
let livePreview;
let playOnLoad = true;
const introTitle = $('preview-intro-title');
const previewIntroLength = reaperIntro.duration;

function showPlayerControls() {
  lastPlayerActivity = performance.now();
  playerSurface.classList.remove('controls-idle');
  if (activePage !== 'player' || video.paused || video.ended) {
    clearTimeout(controlsTimer);
    controlsTimer = undefined;
  } else if (controlsTimer === undefined) {
    controlsTimer = setTimeout(checkPlayerIdle, controlsIdleMs);
  }
}

function checkPlayerIdle() {
  controlsTimer = undefined;
  if (activePage !== 'player' || video.paused || video.ended) return;
  if (scrubbing) return;
  const remaining = controlsIdleMs - (performance.now() - lastPlayerActivity);
  if (remaining > 0) controlsTimer = setTimeout(checkPlayerIdle, remaining);
  else playerSurface.classList.add('controls-idle');
}

function playbackClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const remainder = String(total % 60).padStart(2, '0');
  return hours ? hours + ':' + String(minutes).padStart(2, '0') + ':' + remainder : minutes + ':' + remainder;
}

function isSeries(entry) {
  return entry.category === 'tv' || entry.category === 'anime';
}

function episodeCode(entry) {
  if (!isSeries(entry)) return '';
  return 'S' + String(entry.season).padStart(2, '0') + 'E' + String(entry.episode).padStart(2, '0');
}

function playAction(entry) {
  if (entry.watched) return 'Watch again';
  return entry.position > 1 ? 'Resume' : 'Watch';
}

function watchState(entry) {
  if (entry.watched) return 'Watched';
  return entry.position > 1 ? 'Resume at ' + playbackClock(entry.position) : 'Ready to watch';
}

function libraryGroups() {
  const yearsByTitle = new Map();
  for (const entry of libraryEntries) {
    if (!isSeries(entry) || !entry.year) continue;
    const title = entry.category + ':' + entry.title.toLowerCase();
    if (!yearsByTitle.has(title)) yearsByTitle.set(title, new Set());
    yearsByTitle.get(title).add(entry.year);
  }
  const groups = new Map();
  for (const entry of libraryEntries) {
    const title = entry.category + ':' + entry.title.toLowerCase();
    const years = yearsByTitle.get(title);
    const year = entry.year || (years?.size === 1 ? years.values().next().value : '');
    const key = isSeries(entry) ? title + ':' + year : entry.id;
    if (!groups.has(key)) groups.set(key, { ...entry, episodes: [] });
    groups.get(key).episodes.push(entry);
  }
  for (const group of groups.values()) {
    group.episodes.sort((a, b) => a.season - b.season || a.episode - b.episode || b.added - a.added);
    group.recent = group.episodes.slice().sort((a, b) => (b.playedAt || 0) - (a.playedAt || 0))[0];
    group.art = group.episodes.find((item) => item.poster)?.poster;
  }
  return [...groups.values()].sort((a, b) =>
    (b.recent.playedAt || 0) - (a.recent.playedAt || 0) || b.added - a.added);
}

function afterEpisode(entry, group) {
  return group?.episodes.find((item) =>
    item.season > entry.season || (item.season === entry.season && item.episode > entry.episode));
}

function renderLibrary() {
  const query = $('library-search').value.trim().toLowerCase();
  const category = $('library-category').value;
  const groups = libraryGroups().filter((group) => {
    if (category === 'continue' && !group.episodes.some((entry) => entry.position > 1 && !entry.watched)) return false;
    if (category !== 'all' && category !== 'continue' && group.category !== category) return false;
    return group.title.toLowerCase().includes(query);
  });
  const cards = groups.map((group) => {
    const series = isSeries(group);
    const card = element('article', 'library-card');
    const art = element('div', 'library-art', series ? '▤' : '▣');
    art.setAttribute('aria-hidden', 'true');
    if (group.art) art.append(image(group.art, true));
    const content = element('div', 'library-card-content');
    content.append(element('h2', '', group.title));
    const recent = group.recent;
    if (series) {
      const watched = group.episodes.filter((entry) => entry.watched).length;
      content.append(element('p', 'library-state', watched + ' of ' + group.episodes.length + ' downloaded episodes watched'));
      if (recent.playedAt) content.append(element('p', 'library-state', 'Last played · ' + episodeCode(recent) +
        (recent.watched ? ' · Watched' : ' · ' + playbackClock(recent.position))));
    } else {
      const status = element('p', 'library-state', watchState(recent));
      if (recent.watched) status.classList.add('is-watched');
      content.append(status);
    }
    const target = series && recent.watched ? afterEpisode(recent, group) || recent : recent;
    content.append(button(target !== recent ? 'Watch ' + episodeCode(target) : playAction(target), 'primary', () => watchMedia(target.id)));
    if (series) {
      const list = element('details', 'library-episodes');
      list.append(element('summary', '', 'Episodes'));
      for (const episode of group.episodes) {
        const row = element('div', 'library-episode-row');
        const label = (episodeCode(episode) + (episode.episodeTitle ? ' · ' + episode.episodeTitle : ''));
        const text = element('div');
        text.append(element('strong', '', label), element('div', 'library-state' + (episode.watched ? ' is-watched' : ''), watchState(episode)));
        row.append(text, button(playAction(episode), 'quiet', () => watchMedia(episode.id)));
        list.append(row);
      }
      content.append(list);
    }
    card.append(art, content);
    return card;
  });
  if (!cards.length) cards.push(element('p', 'status', libraryEntries.length ? 'No matching videos.' : 'Downloaded films and episodes appear here.'));
  libraryItems.replaceChildren(...cards);
}

async function refreshLibrary() {
  const data = await run(window.reaperFlix.library);
  if (data) libraryEntries = data;
  renderLibrary();
}

function savePlayback(force = false, sync = false) {
  if (!playing || livePreview || !Number.isFinite(video.duration) || video.duration <= 0 || video.readyState < 1) return;
  const position = video.currentTime;
  const intro = Math.min(video.duration, Math.max(0, playing.introSeconds || 0));
  const atThreshold = position >= intro + (video.duration - intro) * 0.9;
  if (!force && (!atThreshold || playing.watched) && performance.now() - lastSaved < 3500) return;
  if (!position && !playing.position) return;
  lastSaved = performance.now();
  const entry = playing;
  const duration = video.duration;
  Object.assign(entry, { position, duration, watched: Boolean(entry.watched || atThreshold), playedAt: Date.now() });
  if (playing.watched) playerStatus.textContent = 'Watched';
  if (sync) window.reaperFlix.flushPlayback(entry.id, position, duration);
  else window.reaperFlix.remember(entry.id, position, duration).catch(() => {});
}

function closePlayer(leaveFullscreen = true) {
  savePlayback(true);
  scrubbing = false;
  if (livePreview) {
    livePreview.controller.abort();
    if (livePreview.objectUrl) URL.revokeObjectURL(livePreview.objectUrl);
    livePreview = undefined;
  }
  introTitle.hidden = true;
  playing = null;
  video.pause();
  showPlayerControls();
  video.removeAttribute('src');
  video.load();
  if (leaveFullscreen && document.fullscreenElement === playerSurface) document.exitFullscreen().catch(() => {});
}

function requestPlay() {
  video.play().catch((error) => {
    if (error.name !== 'AbortError' && playing) playerStatus.textContent = 'Press Play to start.';
  });
}

async function watchMedia(id, resumeAt, autoplay = true) {
  const request = ++watchVersion;
  await refreshLibrary();
  if (request !== watchVersion) return;
  const entry = libraryEntries.find((item) => item.id === id);
  if (!entry) {
    notice.textContent = 'This video is no longer available in the Library.';
    notice.hidden = false;
    return;
  }
  if (playing) closePlayer(false);
  playing = resumeAt === undefined ? entry : { ...entry, position: resumeAt, watched: false };
  playOnLoad = autoplay;
  lastSaved = performance.now();
  $('player-title').textContent = entry.title;
  const episode = $('player-episode');
  episode.hidden = !isSeries(entry);
  episode.textContent = [episodeCode(entry), entry.episodeTitle].filter(Boolean).join(' · ');
  playerStatus.textContent = entry.watched ? 'Watched' : '';
  $('player-time').textContent = '0:00 / 0:00';
  $('player-skip-intro').hidden = true;
  seek.value = 0;
  seek.disabled = true;
  const group = libraryGroups().find((entryGroup) => entryGroup.episodes.includes(entry));
  const next = afterEpisode(entry, group);
  $('player-next').hidden = !next;
  $('player-next').onclick = next ? () => watchMedia(next.id) : null;
  navigate('player');
  video.src = 'reaper-media://library/' + entry.id;
}

function watchDownload(item) {
  watchVersion++;
  if (playing) closePlayer(false);
  const title = item.name.replace(/\.mp4$/i, '');
  livePreview = { id: item.id, ...item.preview, phase: 'intro', controller: new AbortController() };
  playing = { title, introSeconds: previewIntroLength };
  $('player-title').textContent = title;
  $('player-episode').hidden = true;
  $('player-next').hidden = true;
  $('player-skip-intro').hidden = false;
  playerStatus.textContent = 'Downloading…';
  playOnLoad = true;
  navigate('player');
  video.src = 'reaper-media://intro/clip';
  animatePreviewTitle(livePreview, item.openingTitle || title);
}

function animatePreviewTitle(current, title) {
  const layout = reaperIntro.layout(title);
  introTitle.textContent = layout.lines.join('\n');
  introTitle.style.fontFamily = layout.cjk ? '"Yu Gothic", "Segoe UI", sans-serif' : 'Georgia, serif';
  function draw() {
    if (livePreview !== current || current.phase !== 'intro' || current.controller.signal.aborted) {
      if (livePreview === current) introTitle.hidden = true;
      return;
    }
    const opacity = reaperIntro.alpha(video.currentTime);
    introTitle.hidden = opacity <= 0 || !layout.lines.length;
    if (!introTitle.hidden) {
      const videoBox = video.getBoundingClientRect();
      const surface = playerSurface.getBoundingClientRect();
      const width = Math.min(videoBox.width, videoBox.height * 16 / 9);
      const height = width * 9 / 16;
      const scale = height / 720;
      introTitle.style.left = (videoBox.left - surface.left + (videoBox.width - width) / 2) + 'px';
      introTitle.style.width = width + 'px';
      introTitle.style.top = (videoBox.top - surface.top + (videoBox.height - height) / 2 +
        height * reaperIntro.centerY + 12 * scale * (1 - opacity)) + 'px';
      introTitle.style.opacity = opacity;
      introTitle.style.fontSize = layout.size * scale + 'px';
      introTitle.style.lineHeight = layout.lineHeight * scale + 'px';
      introTitle.style.transform = 'translateY(-50%)';
    }
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
}

function finishDownloadPreview(current) {
  if (!current.watchId || current.switching) return;
  current.switching = true;
  const position = previewIntroLength + (current.phase === 'media' ? video.currentTime : 0);
  watchMedia(current.watchId, position, !video.paused || video.ended || current.phase === 'intro');
}

function updateDownloadPreview(transfers) {
  const current = livePreview;
  if (!current || current.switching) return;
  const transfer = transfers.find((item) => item.id === current.id);
  if (transfer?.status === 'complete' && transfer.watchId) {
    current.watchId = transfer.watchId;
    if (current.phase !== 'intro') finishDownloadPreview(current);
  } else if (!transfer || transfer.status === 'failed' || transfer.status === 'cancelled') {
    current.controller.abort();
    video.pause();
    playerStatus.textContent = transfer?.status === 'failed' ? 'The download failed.' : 'The download stopped.';
  } else if (transfer.preview && transfer.preview.key !== current.key && !current.controller.signal.aborted) {
    current.controller.abort();
    video.pause();
    playerStatus.textContent = 'The download changed source. Open Watch while downloading again to continue.';
  }
}

function sourceBufferOperation(buffer, operation, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const listeners = new AbortController();
    const finish = (callback, result) => { listeners.abort(); callback(result); };
    buffer.addEventListener('updateend', () => finish(resolve), { once: true, signal: listeners.signal });
    buffer.addEventListener('error', () => finish(reject, new Error('Could not read the preview video.')), {
      once: true, signal: listeners.signal,
    });
    signal.addEventListener('abort', () => finish(reject, signal.reason), { once: true, signal: listeners.signal });
    try { operation(); } catch (error) { finish(reject, error); }
  });
}

async function feedPreview(current, source) {
  const signal = current.controller.signal;
  const buffer = source.addSourceBuffer(current.mime);
  let offset = 0;
  while (!signal.aborted) {
    const ranges = buffer.buffered;
    const head = ranges.length ? ranges.start(0) : 0;
    const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
    if (!scrubbing && !video.seeking && video.currentTime - head > 28) {
      await sourceBufferOperation(buffer, () => buffer.remove(head, video.currentTime - 14), signal);
    }
    if (end - video.currentTime > 45) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      continue;
    }
    const { value } = await window.reaperFlix.previewFragment(current.id, current.key, offset);
    signal.throwIfAborted();
    if (value?.unsupported) throw new Error('This stream cannot play until the download is ready.');
    if (value?.done) {
      if (source.readyState === 'open') source.endOfStream();
      return;
    }
    if (!value?.bytes) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      continue;
    }
    await sourceBufferOperation(buffer, () => buffer.appendBuffer(value.bytes), signal);
    offset = value.offset;
  }
}

function startPreviewVideo() {
  const current = livePreview;
  if (!current || current.controller.signal.aborted || current.phase !== 'intro') return;
  introTitle.hidden = true;
  if (current.watchId) { finishDownloadPreview(current); return; }
  current.phase = 'media';
  $('player-skip-intro').hidden = true;
  playerStatus.textContent = 'Buffering… Download continues.';
  if (current.mode === 'file') {
    video.src = 'reaper-media://preview/' + current.id + '/' + current.key;
    return;
  }
  const source = new MediaSource();
  current.objectUrl = URL.createObjectURL(source);
  source.addEventListener('sourceopen', () => feedPreview(current, source).catch(() => {
    if (livePreview === current && !current.controller.signal.aborted) {
      playerStatus.textContent = 'Preview is unavailable. The download is still running.';
    }
  }), { once: true, signal: current.controller.signal });
  video.src = current.objectUrl;
}

function togglePlayback() {
  if (!playing) return;
  if (video.paused) requestPlay();
  else video.pause();
}

function seekPlayer(position) {
  if (!playing || !Number.isFinite(position)) return;
  let target = position;
  if (livePreview?.phase === 'media' && livePreview.mode === 'fragment') {
    const ranges = video.buffered;
    if (!ranges.length) return;
    let distance = Infinity;
    for (let index = 0; index < ranges.length; index++) {
      const start = ranges.start(index);
      const end = Math.max(start, ranges.end(index) - 0.12);
      const candidate = Math.max(start, Math.min(end, position));
      const gap = Math.abs(candidate - position);
      if (gap < distance) {
        target = candidate;
        distance = gap;
      }
    }
  } else {
    if (!Number.isFinite(video.duration)) return;
    target = Math.max(0, Math.min(video.duration, position));
  }
  showPlayerControls();
  video.currentTime = target;
}

function skip(seconds) {
  seekPlayer(video.currentTime + seconds);
}

function toggleFullscreen() {
  const surface = $('player-surface');
  const operation = document.fullscreenElement ? document.exitFullscreen() : surface.requestFullscreen();
  operation.catch(() => {});
}

video.addEventListener('loadedmetadata', () => {
  if (livePreview) {
    if (!livePreview.controller.signal.aborted) requestPlay();
    return;
  }
  if (!playing || !Number.isFinite(video.duration)) return;
  seek.max = video.duration;
  seek.disabled = false;
  if (!playing.watched && playing.position > 0) video.currentTime = Math.min(playing.position, video.duration);
  if (playOnLoad) requestPlay();
});
video.addEventListener('timeupdate', () => {
  if (!playing) return;
  if (livePreview) {
    if (livePreview.controller.signal.aborted) return;
    const ranges = video.buffered;
    const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
    seek.min = ranges.length ? ranges.start(0) : 0;
    seek.max = end;
    if (!scrubbing) seek.value = video.currentTime;
    seek.disabled = !end;
    $('player-time').textContent = playbackClock(video.currentTime + (livePreview.phase === 'media' ? previewIntroLength : 0));
    return;
  }
  seek.min = 0;
  if (!scrubbing) seek.value = video.currentTime;
  $('player-time').textContent = playbackClock(video.currentTime) + ' / ' + playbackClock(video.duration);
  $('player-skip-intro').hidden = !playing.introSeconds || video.currentTime >= playing.introSeconds;
  savePlayback();
});
function playerPointerActivity() {
  if (activePage === 'player') showPlayerControls();
}
for (const event of ['pointermove', 'mousemove', 'pointerdown']) {
  window.addEventListener(event, playerPointerActivity, { capture: true, passive: true });
}
document.addEventListener('fullscreenchange', showPlayerControls);
window.addEventListener('resize', playerPointerActivity, { passive: true });
video.addEventListener('play', () => {
  $('player-toggle').textContent = 'Pause';
  showPlayerControls();
});
video.addEventListener('pause', () => {
  $('player-toggle').textContent = 'Play';
  showPlayerControls();
  savePlayback(true);
});
video.addEventListener('seeked', () => savePlayback(true));
video.addEventListener('ended', () => {
  if (livePreview?.phase === 'intro') { startPreviewVideo(); return; }
  showPlayerControls();
  savePlayback(true);
});
video.addEventListener('canplay', () => {
  if (livePreview?.phase === 'media' && !livePreview.controller.signal.aborted) playerStatus.textContent = 'Downloading…';
});
video.addEventListener('waiting', () => {
  if (livePreview?.phase === 'media' && !livePreview.controller.signal.aborted) playerStatus.textContent = 'Buffering… Download continues.';
});
video.addEventListener('error', () => {
  if (playing) playerStatus.textContent = 'The player could not read this video or codec.';
});
seek.addEventListener('pointerdown', () => { scrubbing = true; showPlayerControls(); });
function stopScrubbing() {
  if (!scrubbing) return;
  scrubbing = false;
  showPlayerControls();
}
window.addEventListener('pointerup', stopScrubbing);
window.addEventListener('pointercancel', stopScrubbing);
seek.addEventListener('change', () => {
  stopScrubbing();
  if (!seek.disabled) seekPlayer(Number(seek.value));
});
$('player-toggle').addEventListener('click', togglePlayback);
video.addEventListener('click', togglePlayback);
$('player-rewind').addEventListener('click', () => skip(-10));
$('player-forward').addEventListener('click', () => skip(10));
$('player-skip-intro').addEventListener('click', () => {
  if (livePreview?.phase === 'intro') { startPreviewVideo(); return; }
  if (playing?.introSeconds && Number.isFinite(video.duration)) video.currentTime = Math.min(playing.introSeconds, video.duration);
});
$('player-volume').addEventListener('input', (event) => {
  video.volume = Number(event.target.value);
  video.muted = false;
});
$('player-fullscreen').addEventListener('click', toggleFullscreen);
$('player-back').addEventListener('click', () => navigate('library'));
$('player-restart').addEventListener('click', () => {
  if (!playing || video.readyState < 1) return;
  seekPlayer(0);
  requestPlay();
});
$('library-search').addEventListener('input', renderLibrary);
$('library-category').addEventListener('change', renderLibrary);
document.addEventListener('reaper-page', ({ detail }) => {
  if (detail.previous === 'player' && detail.page !== 'player') {
    watchVersion++;
    closePlayer();
  }
  if (detail.page === 'library') refreshLibrary();
});
document.addEventListener('keydown', (event) => {
  if (activePage !== 'player' || event.ctrlKey || event.altKey || event.metaKey || event.target.matches?.('input, button, select')) return;
  const action = { ' ': togglePlayback, ArrowLeft: () => skip(-10), ArrowRight: () => skip(10), f: toggleFullscreen };
  if (action[event.key]) {
    event.preventDefault();
    action[event.key]();
  }
});
window.addEventListener('beforeunload', () => { try { savePlayback(true, true); } catch {} });
