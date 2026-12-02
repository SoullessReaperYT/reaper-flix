const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');

const contentTypes = new Map([
  ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'], ['.mkv', 'video/x-matroska'], ['.ogv', 'video/ogg'],
]);
const idFor = (file) => createHash('sha256').update(path.resolve(file).toLowerCase()).digest('hex');

function nameFrom(file) {
  const name = path.basename(file, path.extname(file));
  const episode = /^(.*?) - S(\d+)E(\d+)(?: \(\d+\))?$/i.exec(name);
  return episode ? {
    title: episode[1], category: 'tv', season: Number(episode[2]), episode: Number(episode[3]),
  } : { title: name, category: 'movie' };
}

function fileInfo(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size ? stat : null;
  } catch {
    return null;
  }
}

function createLibrary(folder) {
  const directory = path.join(path.dirname(folder), 'data');
  const index = path.join(directory, 'library.json');
  const records = new Map();
  const files = new Map();
  try {
    const saved = JSON.parse(fs.readFileSync(index, 'utf8'));
    for (const record of Array.isArray(saved.files) ? saved.files : []) {
      if (typeof record?.file === 'string' && path.isAbsolute(record.file)) records.set(idFor(record.file), record);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not load the Reaper Flix library index.');
  }

  function persist() {
    fs.mkdirSync(directory, { recursive: true });
    const temporary = index + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ files: [...records.values()] }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, index);
  }

  function list() {
    files.clear();
    try {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isFile() && contentTypes.has(path.extname(entry.name).toLowerCase())) {
          const file = path.join(folder, entry.name);
          files.set(idFor(file), file);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const [id, record] of records) files.set(id, record.file);
    return [...files].flatMap(([id, file]) => {
      const stat = fileInfo(file);
      if (!stat || !contentTypes.has(path.extname(file).toLowerCase())) return [];
      const { file: _file, ...metadata } = records.get(id) || {};
      return [{ id, added: stat.mtimeMs, ...nameFrom(file), ...metadata }];
    });
  }

  function register(file, metadata) {
    if (!contentTypes.has(path.extname(file).toLowerCase())) return null;
    const id = idFor(file);
    const prior = records.get(id) || {};
    records.set(id, { ...nameFrom(file), ...prior, ...metadata, file });
    files.set(id, file);
    persist();
    return id;
  }

  function remember(id, position, duration) {
    const file = files.get(id);
    if (!file || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position)) return null;
    const current = Math.max(0, Math.min(position, duration));
    const prior = records.get(id);
    const intro = Math.min(duration, Math.max(0, prior?.introSeconds || 0));
    const next = {
      ...nameFrom(file), ...prior, file, position: current, duration,
      watched: Boolean(prior?.watched || current >= intro + (duration - intro) * 0.9),
      playedAt: Date.now(),
    };
    records.set(id, next);
    persist();
    return { position: next.position, duration, watched: next.watched, playedAt: next.playedAt };
  }

  function serve(request) {
    const url = new URL(request.url);
    const id = url.hostname === 'library' && /^\/[a-f0-9]{64}$/.test(url.pathname) ? url.pathname.slice(1) : '';
    return serveFile(request, files.get(id));
  }

  return { list, register, remember, serve };
}

function serveFile(request, file) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
    const stat = file && fileInfo(file);
    if (!stat) return new Response(null, { status: 404 });
    const mime = contentTypes.get(path.extname(file).toLowerCase());
    if (!mime) return new Response(null, { status: 415 });

    const rawRange = request.headers.get('range');
    let start = 0;
    let end = stat.size - 1;
    const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Content-Type': mime, 'Cache-Control': 'no-store' });
    if (rawRange) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rawRange);
      if (match && (match[1] || match[2])) {
        if (!match[1]) start = Math.max(0, stat.size - Number(match[2]));
        else {
          start = Number(match[1]);
          if (match[2]) end = Math.min(end, Number(match[2]));
        }
      }
      if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end) {
        headers.set('Content-Range', 'bytes */' + stat.size);
        return new Response(null, { status: 416, headers });
      }
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + stat.size);
    }
    headers.set('Content-Length', String(end - start + 1));
    const body = request.method === 'HEAD' ? null : Readable.toWeb(fs.createReadStream(file, { start, end }));
    return new Response(body, { status: rawRange ? 206 : 200, headers });
}

module.exports = { createLibrary, serveFile };
