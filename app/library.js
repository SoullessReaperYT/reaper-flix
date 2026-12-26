const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const contentTypes = new Map([
  ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'], ['.mkv', 'video/x-matroska'], ['.ogv', 'video/ogg'],
]);
function fileInfo(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size ? stat : null;
  } catch {
    return null;
  }
}

function createLibrary(folder) {
  const {execFileSync} = require('node:child_process');
  const files = new Map();
  const call = (op, args = {}) => JSON.parse(execFileSync(path.join(__dirname,'library.exe'), [], {
    input: JSON.stringify({folder,op,...args}), encoding:'utf8', windowsHide:true, maxBuffer:64*1024*1024
  }));
  function records(base = folder) {
    const rows = call('list', {folder:base});
    for (const row of rows) files.set(row.id,row.file);
    return rows;
  }
  function list() {
    const rows = records();
    files.clear();
    return rows.map(({file,...row}) => { files.set(row.id,file); return row; });
  }
  function register(file,metadata) {
    const id = call('register',{file,metadata});
    if (id) files.set(id,file);
    return id;
  }
  function remember(id,position,duration) {
    const file=files.get(id);
    if (!file || !Number.isFinite(position) || !Number.isFinite(duration)) return null;
    return call('remember',{file,position,duration});
  }
  function serve(request) {
    const url = new URL(request.url);
    const id = url.hostname === 'library' && /^\/[a-f0-9]{64}$/.test(url.pathname) ? url.pathname.slice(1) : '';
    return serveFile(request, files.get(id));
  }

  return { records, list, register, remember, serve };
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
