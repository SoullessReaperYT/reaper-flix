const { DomUtils } = require('htmlparser2');

const origin = 'https://aniwaves.tv';
const artOrigin = 'https://static.aniwaves.tv';
const all = (doc, match) => DomUtils.findAll((node) => node.attribs && match(node), doc.children);
const find = (doc, match) => all(doc, match)[0];
const hasClass = (node, name) => node.attribs?.class?.split(/\s+/).includes(name);
const text = (node) => node ? DomUtils.textContent(node).replace(/\s+/g, ' ').trim() : '';
const short = (value) => value?.length > 400 ? value.slice(0, 397).replace(/\s+\S*$/, '') + '…' : value;

function watchPage(value, base = origin) {
  const url = value && URL.parse(value, base);
  if (url?.origin === origin && !url.username && !url.password &&
      /^\/watch\/[a-z\d-]+-\d+(?:\/(?:ep|dub-ep)-\d+(?:\.\d+)?)?\/?$/i.test(url.pathname)) {
    return origin + url.pathname.replace(/\/$/, '');
  }
}

function artwork(value) {
  const url = value && URL.parse(value, origin);
  if (url?.origin === artOrigin && !url.username && !url.password && /\.(?:jpe?g|webp|png)$/i.test(url.pathname)) return url.href;
}

function animeInfo(doc, url) {
  const root = find(doc, (node) => node.attribs.id === 'watch-main');
  const expected = watchPage(url)?.split('/').slice(0, 5).join('/');
  const info = root && find(root, (node) => node.attribs.id === 'w-info');
  const title = info && text(find(info, (node) => node.name === 'h1'));
  if (!title || watchPage(root.attribs['data-url']) !== expected) return;
  const synopsis = find(info, (node) => hasClass(node, 'content') && hasClass(node, 'text'));
  const poster = artwork(find(info, (node) => node.name === 'img' && node.attribs.itemprop === 'image')?.attribs.src);
  const aired = text(find(info, (node) => node.attribs.itemprop === 'dateCreated'));
  const score = Number(/^Scores:\s*(\d+(?:\.\d+)?)/.exec(text(find(info, (node) => node.name === 'div' &&
    /^Scores:/.test(text(node)))))?.[1]);
  const duration = /^(?:Duration:)\s*(?:(\d+)\s*hr\s*)?(?:(\d+)\s*min)?/i.exec(text(find(info,
    (node) => node.name === 'div' && /^Duration:/.test(text(node)))));
  return { title, poster, year: aired.match(/\b\d{4}\b/)?.[0], description: short(text(synopsis)),
    rating: score > 0 && score <= 10 ? score : undefined,
    runtime: duration ? ((Number(duration[1]) || 0) * 60 + (Number(duration[2]) || 0)) * 60 : 0 };
}

async function details(readHtml, network, item, episode, signal = AbortSignal.timeout(8500)) {
  const doc = await readHtml(network, episode?.url || item.url, signal);
  const info = animeInfo(doc, item.url);
  if (!info) throw new Error('The database did not return anime details.');
  if (episode) {
    const episodeTitle = /\bEpisode\s+\d+(?:\.\d+)?\s*:\s*(.+)/i.exec(text(find(doc, (node) => node.name === 'title')))?.[1];
    const description = find(doc, (node) => node.name === 'meta' && node.attribs.name === 'description')?.attribs.content;
    return { ...info, episodeTitle, episodeDescription: short(description) };
  }
  return info;
}

async function search(readHtml, network, query, { signal, onUpdate }, order) {
  const deadline = AbortSignal.any([AbortSignal.timeout(query ? 18000 : 9000), ...(signal ? [signal] : [])]);
  const first = new URL(query ? '/filter' : '/home', origin);
  if (query) first.searchParams.set('keyword', query);
  const seenPages = new Set([1]);
  const pending = [first.href];
  const results = new Map();
  const seenTitles = new Set();
  let available = 0;
  let partial = false;
  const sorted = () => order([...results.values()], query, 'anime');
  while (pending.length && !deadline.aborted) {
    const pages = await Promise.allSettled(pending.splice(0, 4).map((url) => readHtml(network, url, deadline)));
    const missing = [];
    for (const page of pages) {
      if (page.status === 'rejected') { partial = true; continue; }
      const doc = page.value;
      const list = query ? find(doc, (node) => node.attribs.id === 'list-items') : doc;
      if (!list) { partial = true; continue; }
      available = 1;
      for (const card of all(list, (node) => hasClass(node, 'item'))) {
        const anchor = find(card, (node) => node.name === 'a' && hasClass(node, 'd-title'));
        const url = watchPage(anchor?.attribs.href);
        const title = text(anchor);
        if (!url || !title || seenTitles.has(url)) continue;
        seenTitles.add(url);
        const img = find(card, (node) => node.name === 'img');
        const poster = artwork(img?.attribs['data-src'] || img?.attribs.src);
        const item = { title, url, poster, category: 'anime', provider: 'anime' };
        if (poster) results.set(url, item);
        else missing.push(item);
      }
      if (query) for (const link of all(list, (node) => node.name === 'a' && hasClass(node, 'page-link'))) {
        const next = link.attribs.href && URL.parse(link.attribs.href, origin);
        const number = Number(next?.searchParams.get('page'));
        if (next?.origin !== origin || next.pathname !== '/filter' || next.searchParams.get('keyword') !== query ||
            !Number.isSafeInteger(number) || number < 2 || seenPages.has(number)) continue;
        seenPages.add(number);
        pending.push(next.href);
      }
    }
    if (results.size) onUpdate?.(sorted());
    for (let index = 0; index < missing.length && !deadline.aborted; index += 6) {
      await Promise.allSettled(missing.slice(index, index + 6).map(async (item) => {
        const info = await details(readHtml, network, item, undefined, deadline);
        results.set(item.url, { ...item, ...info });
      }));
    }
  }
  signal?.throwIfAborted();
  return { items: sorted(), available, partial: partial || pending.length > 0 };
}

function episodes(item, links) {
  const items = new Map();
  for (const link of links) {
    const url = watchPage(link?.href);
    if (!url?.startsWith(item.url + '/')) continue;
    const number = Number(/\/(?:ep|dub-ep)-(\d+(?:\.\d+)?)$/.exec(url)?.[1]);
    if (!(number > 0) || items.has(number)) continue;
    items.set(number, { title: link.title && !/^\d+(?:\.\d+)?$/.test(link.title) ? link.title : 'Episode ' + number, url, number });
  }
  return [...items.values()].sort((a, b) => a.number - b.number);
}

module.exports = { details, search, episodes, animeInfo, watchPage };
