const { parseDocument, DomUtils } = require('htmlparser2');
const { httpUrl } = require('./download-files');

const types = new Map([
  ['video/mp4', 'mp4'], ['video/webm', 'webm'], ['video/quicktime', 'mov'],
  ['video/x-matroska', 'mkv'], ['video/x-msvideo', 'avi'], ['video/mpeg', 'mpeg'],
  ['video/ogg', 'ogv'], ['video/x-m4v', 'm4v'], ['video/mp2t', 'ts'],
  ['application/vnd.apple.mpegurl', 'm3u8'], ['application/x-mpegurl', 'm3u8'],
  ['application/mpegurl', 'm3u8'], ['audio/mpegurl', 'm3u8'], ['audio/x-mpegurl', 'm3u8'],
  ['application/dash+xml', 'mpd'],
]);
const extensions = new Set([...types.values(), 'mpg']);
const metadata = new Set(['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream']);

function format(url, contentType = '') {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  const suffix = new URL(url).pathname.split('.').pop().toLowerCase();
  const known = types.get(mime);
  if (known === 'mp4' && suffix === 'm4v') return 'm4v';
  if (known === 'mpeg' && suffix === 'mpg') return 'mpg';
  if (known) return known;
  if (suffix === 'mpd' && ['application/xml', 'text/xml'].includes(mime)) return 'mpd';
  return (!mime || ['application/octet-stream', 'binary/octet-stream', 'text/plain'].includes(mime))
    && extensions.has(suffix) ? suffix : '';
}

function mediaInfo(url, ext, title, size = 0) {
  const parsed = new URL(url);
  let name = parsed.pathname.split('/').filter(Boolean).at(-1) || title || 'Video';
  try { name = decodeURIComponent(name); } catch {}
  return { url, ext, name, host: parsed.hostname, size };
}

async function readText(response, limit) {
  const decoder = new TextDecoder();
  let count = 0;
  let text = '';
  for await (const chunk of response.body) {
    count += chunk.length;
    if (count > limit) throw new Error('The page is too large to inspect.');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

async function inspect(network, input, signal) {
  const response = await network.fetch(input, { signal, credentials: 'omit' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('The server returned HTTP ' + response.status + '.');
  }
  const url = httpUrl(response.url || input);
  const contentType = response.headers.get('content-type') || '';
  const ext = format(url, contentType);
  if (ext) {
    await response.body.cancel();
    return { url, title: new URL(url).hostname, media: [mediaInfo(url, ext, '', Number(response.headers.get('content-length')) || 0)] };
  }
  if (contentType && !/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) {
    await response.body.cancel();
    throw new Error('This URL did not return a supported video, HLS playlist, or HTML page.');
  }
  const document = parseDocument(await readText(response, 3 * 1024 * 1024));
  const titleNode = DomUtils.findOne((node) => node.name === 'title', document.children);
  const title = (titleNode && DomUtils.textContent(titleNode).trim().slice(0, 200)) || new URL(url).hostname;
  return { url, title, media: pageMedia(document, url, title) };
}

function pageMedia(document, url, title, playerOnly = false) {
  const baseNode = DomUtils.findOne((node) => node.name === 'base' && node.attribs.href, document.children);
  let base = url;
  try { if (baseNode) base = httpUrl(baseNode.attribs.href, url); } catch {}
  const items = new Map();
  const nodes = DomUtils.findAll((node) => ['video', 'source', 'a', 'meta'].includes(node.name), document.children);
  for (const node of nodes) {
    const attrs = node.attribs;
    let candidate;
    if (node.name === 'video' || (node.name === 'source' && node.parent?.name === 'video')) candidate = attrs.src;
    if (!playerOnly && node.name === 'a') candidate = attrs.href;
    if (!playerOnly && node.name === 'meta' && metadata.has(attrs.property || attrs.name)) candidate = attrs.content;
    if (!candidate) continue;
    let mediaUrl;
    try { mediaUrl = httpUrl(candidate, base); } catch { continue; }
    const mediaExt = format(mediaUrl, attrs.type) || format(mediaUrl);
    if (mediaExt && !items.has(mediaUrl)) items.set(mediaUrl, mediaInfo(mediaUrl, mediaExt, title));
    if (items.size >= 100) break;
  }
  return Array.from(items.values());
}

module.exports = { inspect, format, pageMedia };
