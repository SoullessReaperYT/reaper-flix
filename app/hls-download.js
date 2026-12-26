const { open } = require('node:fs/promises');
const { httpUrl } = require('./download-files');
const { rateLimitResponse, RateLimitError, RetryableTransferError } = require('./transfer-network');

const simpleTags = /^(?:#EXTM3U|#EXT-X-(?:VERSION:\d+|TARGETDURATION:\d+|MEDIA-SEQUENCE:\d+|PLAYLIST-TYPE:VOD|INDEPENDENT-SEGMENTS|ENDLIST))$/;
const segmentLimit = 32 * 1024 * 1024;
const interruptedStatuses = new Set([404, 408, 410, 500, 502, 503, 504]);

function mediaUrl(value, base) {
  try { return httpUrl(value, base); } catch {}
}

function firstMuxedVariant(text, base) {
  const lines = text.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U' || lines.some((line) => /^#EXT-X-(?:SESSION-KEY|DEFINE):/.test(line))) return;
  const index = lines.findIndex((line) => line.startsWith('#EXT-X-STREAM-INF:'));
  if (index < 0 || !lines[index + 1] || lines[index + 1].startsWith('#')) return;
  const attributes = lines[index].slice('#EXT-X-STREAM-INF:'.length).match(/(?:[^",]|"[^"]*")+/g) || [];
  if (attributes.some((attribute) => /^(?:AUDIO|VIDEO)\s*=/.test(attribute.trim()))) return;
  return mediaUrl(lines[index + 1], base);
}

function segmentsFromPlaylist(text, base) {
  const lines = text.trim().split(/\r?\n/).map((line) => line.trim());
  if (lines[0] !== '#EXTM3U' || lines.at(-1) !== '#EXT-X-ENDLIST') return;
  const segments = [];
  let duration = 0;
  let init;
  for (const line of lines.slice(1, -1)) {
    if (!line || /^#(?!EXT)/.test(line) || simpleTags.test(line)) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      if (init || segments.length || duration) return;
      const uri = /^#EXT-X-MAP:URI="([^"]+)"$/.exec(line)?.[1];
      if (!uri || !(init = mediaUrl(uri, base))) return;
      continue;
    }
    if (line.startsWith('#EXTINF:') && !duration) {
      duration = Number(/^#EXTINF:(\d+(?:\.\d+)?),/.exec(line)?.[1]);
      if (!(duration > 0 && duration <= 600)) return;
      continue;
    }
    if (line.startsWith('#') || !duration) return;
    const url = mediaUrl(line, base);
    if (!url) return;
    segments.push({ url, duration });
    duration = 0;
  }
  if (!duration && segments.length >= 2) return { segments, init };
}

async function readResponse(response, limit) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    return;
  }
  const parts = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) return;
    parts.push(chunk);
  }
  return Buffer.concat(parts, length);
}

async function downloadHls(network, item, output, signal, report, concurrency = 2) {
  const parallel = concurrency === 6 ? 6 : 2;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  async function fetch(url) {
    const response = await network.fetch(url, {
      signal: AbortSignal.any([active, AbortSignal.timeout(20000)]),
      credentials: 'omit',
      ...(item.referrer && { referrer: httpUrl(item.referrer), referrerPolicy: 'unsafe-url' }),
      ...(item.userAgent && { headers: { 'User-Agent': item.userAgent } }),
    });
    const error = rateLimitResponse(response.status, response.headers.get('retry-after')) ||
      (interruptedStatuses.has(response.status) && new RetryableTransferError('The media server interrupted the download.'));
    if (!error) return response;
    stop.abort(error);
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const requests = new Map();
  let file;
  try {
    async function readAsset(url, limit) {
      const response = await fetch(url);
      if (response.ok && response.status !== 206) {
        const bytes = await readResponse(response, limit);
        if (bytes) return { bytes, url: response.url || url };
      } else {
        await response.body?.cancel();
      }
    }
    const manifest = await readAsset(item.url, 1024 * 1024);
    if (!manifest) return false;
    const text = manifest.bytes.toString('utf8');
    let plan = segmentsFromPlaylist(text, manifest.url);
    if (!plan) {
      const variant = firstMuxedVariant(text, manifest.url);
      if (!variant) return false;
      const media = await readAsset(variant, 1024 * 1024);
      if (!media) return false;
      plan = segmentsFromPlaylist(media.bytes.toString('utf8'), media.url);
    }
    if (!plan) return false;
    const { segments, init } = plan;

    async function readSegment({ url }) {
      const bytes = (await readAsset(url, segmentLimit))?.bytes;
      if (!bytes) return;
      if (init) {
        return /^(?:styp|moof|sidx|emsg)$/.test(bytes.toString('ascii', 4, 8)) ? bytes : undefined;
      }
      if (bytes.length >= 376 && bytes.length % 188 === 0 && bytes[0] === 0x47 && bytes[188] === 0x47) return bytes;
    }

    // Limit the number of buffered segments and append them in playlist order.
    const start = (index) => {
      if (index >= segments.length || active.aborted) return;
      requests.set(index, readSegment(segments[index]).then((bytes) => ({ bytes }), (error) => ({ error })));
    };
    const format = init ? 'mov' : 'mpegts';
    file = typeof output === 'function' ? output(format) : await open(output, 'wx');
    if (init) {
      const first = (await readAsset(init, segmentLimit))?.bytes;
      if (!first || first.toString('ascii', 4, 8) !== 'ftyp') return false;
      await file.writeFile(first);
    }
    for (let index = 0; index < Math.min(parallel, segments.length); index++) start(index);
    const duration = segments.reduce((sum, segment) => sum + segment.duration, 0);
    const started = performance.now();
    let position = 0;
    let size = 0;
    for (const [index, segment] of segments.entries()) {
      const { bytes, error } = await requests.get(index);
      requests.delete(index);
      active.throwIfAborted();
      if (error) throw error;
      if (!bytes) return false;
      await file.writeFile(bytes);
      position += segment.duration;
      size += bytes.length;
      report(Math.min(position / duration, 0.99), {
        frames: null, bytes: size, positionUs: Math.round(position * 1e6),
        speed: position * 1000 / Math.max(1, performance.now() - started), ended: false,
      });
      start(index + parallel);
    }
    return { format, duration };
  } catch (error) {
    signal.throwIfAborted();
    const failure = stop.signal.reason || error;
    if (failure instanceof RateLimitError || failure instanceof RetryableTransferError) throw failure;
    return false;
  } finally {
    stop.abort();
    await Promise.all(requests.values());
    await file?.close();
  }
}

module.exports = { downloadHls };
