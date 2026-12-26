const $ = (id) => document.getElementById(id);
const notice = $('notice');
const transferList = $('transfers');
const mediaList = $('media');
const workspace = $('workspace');
const navButtons = Array.from(document.querySelectorAll('[data-page]'));
let activePage = 'movie';
let activeCategory = 'movie';
let lastTransfers = '';
let lastMedia = '';

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(text, className, action) {
  const node = element('button', 'button ' + className, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

async function run(operation) {
  notice.hidden = true;
  try {
    const result = await operation();
    if (result.error) throw new Error(result.error);
    return result.value;
  } catch (error) {
    notice.textContent = error.message;
    notice.hidden = false;
  }
}

function navigate(page) {
  const previous = activePage;
  if (activePage !== page) workspace.scrollTop = 0;
  activePage = page;
  const catalog = ['movie', 'tv', 'anime'].includes(page);
  $('catalog-pane').hidden = !catalog;
  $('direct-pane').hidden = page !== 'media';
  $('download-pane').hidden = page !== 'transfers';
  $('library-pane').hidden = page !== 'library';
  $('player-pane').hidden = page !== 'player';
  for (const node of navButtons) {
    if (node.dataset.page === page || (page === 'player' && node.dataset.page === 'library')) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }
  if (catalog && activeCategory !== page) {
    activeCategory = page;
    document.dispatchEvent(new CustomEvent('catalog-category', { detail: page }));
  }
  if (page !== previous) document.dispatchEvent(new CustomEvent('reaper-page', { detail: { page, previous } }));
}

function progressBar(item) {
  const progress = element('progress');
  progress.setAttribute('aria-label', 'Download progress for ' + item.name);
  if (item.progress !== null) progress.value = item.progress;
  return progress;
}

function detected(item) {
  const card = element('article', 'media-card');
  const type = item.ext === 'm3u8' ? 'HLS' : item.ext === 'mpd' ? 'DASH' : item.ext.toUpperCase();
  const size = item.size ? (item.size / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' MB' : '';
  const info = element('div');
  info.append(element('strong', 'file-name', item.name));
  if (size) info.append(element('div', 'transfer-meta', size));
  const save = button('Save', 'primary', () => {
    navigate('transfers');
    run(() => window.reaperFlix.download(item.url));
  });
  card.append(element('span', 'media-tag', type), info, save);
  return card;
}

function formatTraceTime(positionUs) {
  const seconds = Math.floor(positionUs / 1000000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0')).join(':');
}

function writeSize(bytes) {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + 'MiB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + 'KiB';
  return bytes + 'B';
}

function terminalTrace(item) {
  const done = item.status === 'complete';
  const intro = item.detail.startsWith('Adding Reaper Flix');
  const sample = item.telemetry;
  const code = done ? 'DONE' : intro ? 'INTRO' : sample?.ended ? 'VERIFY' : 'MUX';
  const trace = element('div', 'terminal-trace');
  const prompt = element('span', 'trace-prompt', '>_');
  prompt.setAttribute('aria-hidden', 'true');
  trace.append(prompt, element('span', 'trace-command', '[' + code + ']'));
  const fields = [];
  if (done) fields.push('exit=0', 'file committed');
  else {
    if (intro) fields.push('prefix=Reaper Flix');
    else if (sample?.ended) fields.push('finalizing output');
    if (sample?.positionUs != null) fields.push('time=' + formatTraceTime(sample.positionUs));
    if (sample?.bytes != null) fields.push('out=' + writeSize(sample.bytes));
    if (sample?.speed != null) fields.push('speed=' + sample.speed.toFixed(2) + 'x');
    if (!fields.length) fields.push('ffmpeg > awaiting first counters');
  }
  const line = element('span', 'trace-message', fields.join('   '));
  line.title = line.textContent;
  trace.append(line);
  const checkpoint = done ? 100 : Math.min(95, Math.floor(((item.progress ?? 0) * 100 + 1e-8) / 5) * 5);
  if (checkpoint) trace.append(element('span', 'trace-marker', String(checkpoint).padStart(2, '0') + '%'));
  return trace;
}

function transfer(item) {
  const labels = { active: 'ACTIVE', queued: 'QUEUED', complete: 'SAVED', cancelled: 'STOPPED', failed: 'FAILED' };
  const row = element('article', 'transfer-row');
  const tag = element('span', 'transfer-tag', '[' + labels[item.status] + ']');
  tag.dataset.status = item.status;
  const info = element('div');
  info.append(element('strong', 'file-name', item.name));
  if (item.progress !== null && ['active', 'complete'].includes(item.status)) {
    info.append(element('span', 'transfer-percent', Math.floor(item.progress * 100) + '%'));
  }
  const showTrace = item.engine === 'ffmpeg' && ['active', 'complete'].includes(item.status);
  if (item.detail) info.append(element('div', showTrace ? 'sr-only' : 'transfer-meta', item.detail));
  if (showTrace) info.append(terminalTrace(item));
  if (item.status === 'active') info.append(progressBar(item));

  const actions = element('div', 'transfer-actions');
  const add = (label, action) => {
    const control = button(label, 'quiet', () => run(() => window.reaperFlix.transfer(item.id, action)));
    control.dataset.key = item.id + ':' + action;
    actions.append(control);
  };
  if (item.status === 'active' || item.status === 'queued') {
    add('Cancel', 'cancel');
    if (item.status === 'active' && item.preview && (item.preview.mode === 'file' ||
        (globalThis.MediaSource && MediaSource.isTypeSupported(item.preview.mime)))) {
      const watch = button('Watch while downloading', 'primary', () => watchDownload(item));
      watch.dataset.key = item.id + ':preview';
      actions.append(watch);
    }
  } else {
    if (item.canRetry) add('Retry', 'retry');
    if (item.status === 'complete') {
      if (item.watchId) {
        const watch = button('Watch', 'primary', () => watchMedia(item.watchId));
        watch.dataset.key = item.id + ':watch';
        actions.append(watch);
      }
      add('Show file', 'reveal');
    }
    add(item.status === "complete" ? "Hide for now" : "Dismiss", 'remove');
  }
  row.append(tag, info, actions);
  return row;
}

function updateTransfers(transfers) {
  const signature = JSON.stringify(transfers);
  if (signature === lastTransfers) return;
  lastTransfers = signature;
  const focus = transferList.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const rows = transfers.length ? transfers.map(transfer) : [element('p', 'empty', 'No downloads yet.')];
  transferList.replaceChildren(...rows);
  if (focus) Array.from(transferList.querySelectorAll('button')).find((node) => node.dataset.key === focus)?.focus();
  const active = transfers.filter((item) => item.status === 'active' || item.status === 'queued');
  const count = $('transfer-count');
  count.textContent = active.length;
  count.hidden = !active.length;
  $('queue-count').textContent = active.length;
  $('queue-light').classList.toggle('active', active.length > 0);
  const summary = active.slice(0, 2).map((item) => {
    const row = element('div', 'queue-entry');
    const name = element('span', 'queue-file', item.name);
    name.title = item.name;
    row.append(name);
    if (item.status === 'active') row.append(progressBar(item));
    const phase = item.detail || (item.status === 'queued' ? 'Queued' : 'Preparing…');
    const status = item.progress === null ? phase : Math.floor(item.progress * 100) + '%';
    row.append(element('small', '', status));
    return row;
  });
  if (!active.length) summary.push(element('p', 'queue-empty', 'Idle'));
  if (active.length > 2) summary.push(element('p', 'queue-empty', '+' + (active.length - 2) + ' more'));
  $('queue-items').replaceChildren(...summary);
}

function updateSetup({ phase, percent, error }) {
  const panel = $('download-setup');
  const installing = phase === 'installing';
  panel.hidden = phase === 'ready' || phase === 'checking';
  const message = installing
    ? (percent === 100 ? 'Verifying FFmpeg…' : 'Downloading FFmpeg… ' + percent + '%')
    : (error || 'Install FFmpeg to save videos and add the Reaper Flix intro.');
  if ($('setup-status').textContent !== message) $('setup-status').textContent = message;
  const progress = $('setup-progress');
  progress.hidden = !installing;
  if (installing) progress.value = percent;
  const install = $('install-ffmpeg');
  install.disabled = installing;
  install.textContent = error ? 'Retry FFmpeg setup' : 'Install FFmpeg';
}

$('install-ffmpeg').addEventListener('click', () => run(window.reaperFlix.installFfmpeg));

function update(data) {
  updateSetup(data.setup);
  updateTransfers(data.transfers);
  if (typeof updateDownloadPreview === 'function') updateDownloadPreview(data.transfers);
  const signature = JSON.stringify(data.source);
  if (signature === lastMedia) return;
  lastMedia = signature;
  const { source, media } = data;
  const status = $('source-status');
  if (source.status === 'loading') status.textContent = 'Checking the link…';
  else if (source.status === 'failed') status.textContent = source.detail;
  else if (source.status === 'ready') status.textContent = media.length + (media.length === 1 ? ' video found' : ' videos found');
  else status.textContent = '';
  mediaList.replaceChildren(...media.map(detected));
}

for (const node of navButtons) node.addEventListener('click', () => navigate(node.dataset.page));
const segmentsSelect = $('parallel-segments');
let savedConcurrency = 2;
async function updateConcurrency(value) {
  segmentsSelect.disabled = true;
  const result = await run(() => window.reaperFlix.segmentConcurrency(value));
  if (result === 2 || result === 6) savedConcurrency = result;
  segmentsSelect.value = String(savedConcurrency);
  segmentsSelect.disabled = false;
}
segmentsSelect.addEventListener('change', () => updateConcurrency(Number(segmentsSelect.value)));
updateConcurrency();
const fastSaveToggle = $('fast-save');
let savedFastSave = false;
async function updateFastSave(value) {
  fastSaveToggle.disabled = true;
  const saved = await run(() => window.reaperFlix.fastSave(value));
  if (typeof saved === 'boolean') savedFastSave = saved;
  fastSaveToggle.checked = savedFastSave;
  fastSaveToggle.disabled = false;
}
fastSaveToggle.addEventListener('change', () => updateFastSave(fastSaveToggle.checked));
updateFastSave();
$('folder').addEventListener('click', () => run(window.reaperFlix.folder));
$('source-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(() => window.reaperFlix.scan($('address').value.trim()));
});
window.reaperFlix.subscribe(update);
run(window.reaperFlix.state).then((initial) => { if (initial) update(initial); });
