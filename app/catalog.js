const { parseDocument, DomUtils } = require('htmlparser2');
const { httpUrl } = require('./download-files');
const { pageMedia } = require('./inspect');
const anime = require('./anime-catalog');

const primaryOrigin = 'https://www.movy.sx';
const secondaryOrigin = 'https://hdtoday.one';

async function html(network, url, signal, referer) {
  const options = { signal, credentials: 'omit' };
  if (referer) {
    options.referrer = referer;
    options.headers = { 'X-Requested-With': 'XMLHttpRequest' };
  }
  const response = await network.fetch(url, options);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Source returned HTTP ' + response.status + '.');
  }
  const decoder = new TextDecoder();
  let data = '';
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('The catalog response is too large.');
    data += decoder.decode(chunk, { stream: true });
  }
  return parseDocument(data + decoder.decode());
}

function matches(document, predicate) {
  return DomUtils.findAll((node) => node.attribs && predicate(node), document.children);
}

function nextData(document) {
  const data = matches(document, (node) => node.attribs.id === '__NEXT_DATA__')[0];
  if (!data) throw new Error('The database did not return title details.');
  return JSON.parse(DomUtils.textContent(data)).props.pageProps;
}

function normalize(value) {
  return String(value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function editionKey(item) {
  return item.year && item.title.normalize('NFKC').toLowerCase().trim() + '|' + item.year;
}

function hasClass(node, name) {
  return node.attribs?.class?.split(/\s+/).includes(name);
}

function artwork(value, size) {
  const filename = typeof value === 'string' && /(?:^|\/)([a-z0-9]+\.(?:jpe?g|png|webp))(?=\/|$|\?)/i.exec(value)?.[1];
  return filename && !/^(?:placeholder|default|noimage|noposter|loading)\./i.test(filename)
    ? 'https://image.tmdb.org/t/p/' + size + '/' + filename : undefined;
}

function primaryItem(row, category) {
  return {
    url: primaryOrigin + '/' + category + '/' + row.id, provider: 'primary', category, title: row.title || row.name,
    year: String(row.release_date || row.first_air_date || '').slice(0, 4),
    poster: artwork(row.poster_path || row.poster, 'w342'),
    backdrop: artwork(row.backdrop_path || row.image, 'w1280'),
    rating: score(row.vote_average ?? row.rating),
    description: synopsis(row.overview),
  };
}

function score(value) {
  const rating = Number(value);
  return rating > 0 && rating <= 10 ? rating : undefined;
}

function synopsis(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (text.length <= 400) return text;
  return text.slice(0, 397).replace(/\s+\S*$/, '') + '…';
}

async function details(network, item, episode) {
  if (item.provider === 'anime') return anime.details(html, network, item, episode);
  const doc = await html(network, episode?.url || item.url, AbortSignal.timeout(8500));
  if (item.provider === 'primary') {
    const { details: data } = nextData(doc);
    return {
      rating: score(data?.score) ?? item.rating,
      description: synopsis(data?.desc) || item.description,
      episodeTitle: episode ? data?.episodeInfo?.name : undefined,
      episodeDescription: episode ? synopsis(data?.episodeInfo?.overview || data?.episodeInfo?.description) : undefined,
    };
  }
  const stats = matches(doc, (node) => hasClass(node, 'dp-i-stats'))[0];
  const rating = stats && /IMDB\s*:\s*(\d+(?:\.\d+)?)/i.exec(DomUtils.textContent(stats));
  const description = matches(doc, (node) => hasClass(node, 'description'))[0];
  return {
    rating: score(rating?.[1]) ?? item.rating,
    description: synopsis(description && DomUtils.textContent(description)) || item.description,
  };
}

function secondaryPath(href, kind) {
  try {
    const url = new URL(httpUrl(href, secondaryOrigin));
    if (url.origin === secondaryOrigin && url.pathname.startsWith(kind === 'movie' ? '/movie/' : '/series/')) return url.href;
  } catch {}
  return '';
}

async function secondaryPages(network, query, category, signal, allPages, onPage = () => {}) {
  const route = category === 'movie' ? '/movies/' : '/tv-series/';
  const url = secondaryOrigin + (query ? '/search?' + new URLSearchParams({ keyword: query }) : route);
  const rows = new Map();
  const visited = new Set();
  let pending = [url];
  let partial = false;
  while (pending.length && !signal.aborted) {
    const batch = pending.splice(0, 4);
    for (const page of batch) visited.add(page);
    const pages = await Promise.allSettled(batch.map(async (page) => {
      const doc = await html(network, page, signal);
      const found = readSecondaryCards(doc, rows, category);
      onPage(found);
      return doc;
    }));
    if (visited.size === 1 && pages[0].status === 'rejected') throw pages[0].reason;
    for (const [index, result] of pages.entries()) {
      if (result.status === 'rejected') {
        partial = true;
        continue;
      }
      if (!allPages) continue;
      for (const nav of matches(result.value, (node) => hasClass(node, 'pagination'))) {
        for (const link of matches(nav, (node) => node.name === 'a' && node.attribs.href)) {
          const page = URL.parse(link.attribs.href, batch[index]);
          if (!page || page.origin !== secondaryOrigin || page.username || page.password || page.pathname !== '/search' ||
              page.searchParams.get('keyword') !== query) continue;
          page.hash = '';
          page.searchParams.sort();
          if (!visited.has(page.href) && !pending.includes(page.href)) pending.push(page.href);
        }
      }
    }
  }
  return { items: Array.from(rows.values()), partial: partial || pending.length > 0 };
}

function readSecondaryCards(doc, rows, category) {
  const found = [];
  for (const card of matches(doc, (node) => hasClass(node, 'flw-item'))) {
    const link = DomUtils.findOne((node) => node.name === 'a' && node.attribs.title && node.attribs.href, card.children);
    if (!link) continue;
    const href = secondaryPath(link.attribs.href, category);
    if (!href || rows.has(href)) continue;
    const yearNode = DomUtils.findOne((node) => hasClass(node, 'fdi-item') && /^\d{4}$/.test(DomUtils.textContent(node).trim()), card.children);
    const year = yearNode ? DomUtils.textContent(yearNode).trim() : undefined;
    const image = DomUtils.findOne((node) => node.name === 'img' && hasClass(node, 'film-poster-img'), card.children);
    const poster = artwork(image?.attribs['data-src'] || image?.attribs.src, 'w342');
    const title = link.attribs.title.trim();
    if (title) {
      const item = { url: href, provider: 'secondary', category, title, year, poster };
      rows.set(href, item);
      found.push(item);
    }
  }
  return found;
}

async function secondaryItems(network, query, category, signal) {
  return (await secondaryPages(network, query, category, signal, false)).items;
}

async function primarySearchPage(network, query, page, signal) {
  const params = new URLSearchParams({ query, language: 'en-US', page: String(page) });
  const response = await network.fetch('https://db.wecollege.net/3/search/multi?' + params, {
    signal, credentials: 'omit', referrer: primaryOrigin + '/',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('The database returned HTTP ' + response.status + '.');
  }
  const { results, total_pages: totalPages } = await response.json();
  if (!Array.isArray(results)) throw new Error('The database did not return search results.');
  return { results, totalPages: Number(totalPages) };
}

function primarySearchItems(rows, category) {
  return rows.filter((row) => row?.media_type === category && Number.isSafeInteger(row.id) && row.id > 0 &&
      typeof (row.title || row.name) === 'string' && (row.title || row.name).trim())
    .map((row) => primaryItem(row, category));
}

async function searchPrimary(network, query, category, signal) {
  const page = await primarySearchPage(network, query, 1, signal);
  return primarySearchItems(page.results, category);
}

async function primaryPages(network, query, category, signal, onPage) {
  const first = await primarySearchPage(network, query, 1, signal);
  onPage(primarySearchItems(first.results, category));
  const total = Number.isSafeInteger(first.totalPages) ? first.totalPages : 1;
  let partial = false;
  for (let page = 2; page <= total; page += 4) {
    if (signal.aborted) return { partial: true };
    const batch = Array.from({ length: Math.min(4, total - page + 1) }, (_, index) => page + index);
    const results = await Promise.allSettled(batch.map(async (number) => {
      const { results } = await primarySearchPage(network, query, number, signal);
      onPage(primarySearchItems(results, category));
    }));
    partial ||= results.some((result) => result.status === 'rejected');
  }
  return { partial };
}

async function browsePrimary(network, category, signal) {
  const doc = await html(network, primaryOrigin + '/browse/' + category, signal);
  const { initialGrid } = nextData(doc);
  if (!Array.isArray(initialGrid)) throw new Error('The database did not return titles.');
  return initialGrid.filter((row) => Number.isSafeInteger(row.id) && row.title)
    .map((row) => primaryItem(row, category));
}

async function confirmUnillustrated(network, item, signal) {
  const doc = await html(network, item.url, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  const title = normalize(item.title);
  if (item.provider === 'primary') {
    const { details } = nextData(doc);
    const id = new URL(item.url).pathname.split('/').at(-1);
    if (String(details?.tmdbId) !== id || details?.mediaType !== item.category ||
        ![details.title, details.titleEnglish, details.titleOriginal].some((name) => name && normalize(name) === title)) return false;
    item.year ||= String(details.year || '').slice(0, 4);
    item.poster = artwork(details.poster, 'w342');
    return true;
  }
  const content = matches(doc, (node) => hasClass(node, 'dp-i-content'))[0];
  if (!content) return false;
  const heading = matches(content, (node) => hasClass(node, 'heading-name'))[0];
  const link = heading && matches(heading, (node) => node.name === 'a' && node.attribs.href)[0];
  const path = secondaryPath(link?.attribs.href, item.category);
  if (!path || path.replace(/\/$/, '') !== item.url.replace(/\/$/, '') ||
      normalize(DomUtils.textContent(heading)) !== title) return false;
  item.year ||= secondaryYear(doc);
  const poster = matches(content, (node) => node.name === 'img' && hasClass(node, 'film-poster-img'))[0];
  item.poster = artwork(poster?.attribs['data-src'] || poster?.attribs.src, 'w342');
  return true;
}

function relevance(item, term, words) {
  const title = normalize(item.title);
  if (title === term) return 0;
  if (title.startsWith(term + ' ')) return 1;
  const padded = ' ' + title + ' ';
  if (padded.includes(' ' + term + ' ')) return 2;
  if (words.every((word) => padded.includes(' ' + word + ' '))) return 3;
  return title.includes(term) ? 4 : 5;
}

async function search(network, query, category, { signal: cancellation, onUpdate } = {}) {
  query = String(query).trim();
  if (query.length > 120 || !['movie', 'tv', 'anime'].includes(category)) throw new Error('Choose a category and use a shorter title.');
  if (category === 'anime') return anime.search(html, network, query, { signal: cancellation, onUpdate }, orderedTitles);
  const timed = (ms) => AbortSignal.any([AbortSignal.timeout(ms), ...(cancellation ? [cancellation] : [])]);
  const signal = timed(query ? 20000 : 9000);
  const verification = timed(query ? 24000 : 13000);
  const titles = { primary: [], secondary: [] };
  const seen = new Set();
  const unillustrated = [];
  const active = new Set();
  let next = 0;
  let partial = false;
  let updateTimer;
  let published = false;

  function snapshot() {
    const sources = query ? [titles.secondary, titles.primary] : [titles.primary, titles.secondary];
    return orderedTitles(sources.flat(), query, category);
  }

  function publish() {
    if (!onUpdate || cancellation?.aborted) return;
    if (!published) {
      published = true;
      onUpdate(snapshot());
    } else if (!updateTimer) {
      updateTimer = setTimeout(() => {
        updateTimer = undefined;
        if (!cancellation?.aborted) onUpdate(snapshot());
      }, 120);
    }
  }

  function startVerification() {
    while (active.size < 8 && next < unillustrated.length && !verification.aborted) {
      const item = unillustrated[next++];
      const job = confirmUnillustrated(network, item, verification).then((confirmed) => {
        if (!confirmed) return;
        titles[item.provider].push(item);
        publish();
      }, () => { partial = true; }).finally(() => {
        active.delete(job);
        startVerification();
      });
      active.add(job);
    }
  }

  function addPage(items) {
    if (cancellation?.aborted) return;
    let changed = false;
    for (const item of items) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      if (item.poster) {
        titles[item.provider].push(item);
        changed = true;
      } else {
        unillustrated.push(item);
      }
    }
    if (changed) publish();
    startVerification();
  }

  try {
    const secondary = secondaryPages(network, query, category, signal, Boolean(query), addPage);
    const primary = query ? primaryPages(network, query, category, signal, addPage) :
      browsePrimary(network, category, signal).then((items) => { addPage(items); return {}; });
    const results = await Promise.allSettled([primary, secondary]);
    while (active.size) await Promise.race(active);
    cancellation?.throwIfAborted();
    const available = results.filter((result) => result.status === 'fulfilled').length;
    partial ||= next < unillustrated.length || results.some((result) => result.status === 'rejected' || result.value.partial);
    return { items: snapshot(), available, partial };
  } finally {
    clearTimeout(updateTimer);
  }
}

function orderedTitles(items, query, category) {
  if (category === 'movie') {
    const editions = new Map();
    const unique = [];
    for (const item of items) {
      const key = editionKey(item);
      const match = key && editions.get(key);
      if (match && match.provider !== item.provider) {
        if (match.provider === 'secondary') match.alternate ||= item;
        else match.preferred ||= item;
        match.poster ||= item.poster;
        match.backdrop ||= item.backdrop;
        continue;
      }
      const copy = { ...item };
      if (key && !match) editions.set(key, copy);
      unique.push(copy);
    }
    items = unique;
  }
  if (query) {
    const term = normalize(query);
    const words = term.split(' ');
    const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true, ignorePunctuation: true });
    const ranks = new Map(items.map((item) => [item, term ? relevance(item, term, words) : 0]));
    items.sort((a, b) => ranks.get(a) - ranks.get(b) || collator.compare(a.title, b.title) ||
      (Number(b.year) || 0) - (Number(a.year) || 0));
  } else {
    items = items.slice(0, 26);
  }
  return items;
}

async function downloadSources(network, item, signal) {
  if (item.category !== 'movie') return [item];
  if (item.provider === 'secondary') return [item, item.alternate].filter(Boolean);
  if (item.preferred) return [item.preferred, item];
  const key = editionKey(item);
  if (item.provider !== 'primary' || !key) return [item];
  try {
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const entries = await secondaryItems(network, item.title, item.category, attempt);
    const preferred = entries.find((entry) => editionKey(entry) === key);
    if (preferred) return [preferred, item];
  } catch {
    signal.throwIfAborted();
  }
  return [item];
}

async function seasons(network, item, signal = AbortSignal.timeout(12000)) {
  if (item.provider === 'anime') {
    item.details ||= await anime.details(html, network, item, undefined, signal);
    item.year ||= item.details.year;
    return [{ number: 1, label: 'Season 1' }];
  }
  const doc = await html(network, item.url, signal);
  if (item.provider === 'primary') {
    return (nextData(doc).details?.seasons || []).filter((season) => season.episode_count > 0)
      .map((season) => ({ number: season.season_number, label: season.name, count: season.episode_count }));
  }
  return matches(doc, (node) => node.name === 'a' && node.attribs['data-ss'] && node.attribs['data-id'])
    .map((node) => ({
      number: Number(node.attribs['data-ss']), label: DomUtils.textContent(node).trim(),
      token: node.attribs['data-id'],
    }));
}

async function episodes(network, item, season, signal = AbortSignal.timeout(12000)) {
  if (item.provider === 'primary') {
    return Array.from({ length: season.count }, (_, index) => ({
      title: 'Episode ' + (index + 1), number: index + 1,
      url: item.url + '/' + season.number + '/' + (index + 1),
    }));
  }
  const endpoint = secondaryOrigin + '/ajax/ajax.php?episode=' + encodeURIComponent(season.token);
  const doc = await html(network, endpoint, signal, item.url);
  return matches(doc, (node) => node.name === 'a' && node.attribs.class?.split(/\s+/).includes('eps-item'))
    .flatMap((node) => {
      const url = secondaryPath(node.attribs.href, 'tv');
      const match = url && /\/(\d+)-(\d+)\/?$/.exec(new URL(url).pathname);
      if (!match || Number(match[1]) !== season.number || Number(match[2]) < 1) return [];
      const number = Number(match[2]);
      const title = episodeName(node.attribs.title || DomUtils.textContent(node), number);
      return [{ title: title || 'Episode ' + number, url, number }];
    });
}

function episodeName(title, number) {
  const value = (title || '').trim();
  const prefix = /^(?:episodes?|eps?\.?)[\s#]+(\d+)(?:\s*[:.\-–—]\s*|\s+|$)(.*)$/i.exec(value);
  if (prefix && Number(prefix[1]) === number) return prefix[2].trim();
  return value;
}

async function releaseYear(network, item, signal) {
  if (/^\d{4}$/.test(String(item.year))) return String(item.year);
  const doc = await html(network, item.url, signal);
  if (item.provider === 'primary') {
    const { details } = nextData(doc);
    return /^\d{4}/.exec(String(details?.year || details?.release_date || ''))?.[0];
  }
  return secondaryYear(doc);
}

function secondaryYear(doc) {
  const label = matches(doc, (node) => node.name === 'strong' &&
    /^(?:released|premiered|first aired)\s*:/i.test(DomUtils.textContent(node).trim()))[0];
  if (!label) return;
  return /\b((?:19|20)\d{2})\b/.exec(DomUtils.textContent(label.parent?.parent))?.[1];
}

async function alternateEpisode(network, item, episode, signal) {
  if (!episode || !['primary', 'secondary'].includes(item.provider)) return;
  const year = await releaseYear(network, item, signal);
  if (!year) return;
  const comparableTitle = (entry) => normalize(entry.title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, ''));
  const title = comparableTitle(item);
  let equivalent = item.alternateSeries;
  if (!equivalent) {
    const records = await (item.provider === 'primary' ? secondaryItems : searchPrimary)(network, item.title, 'tv', signal);
    const matchesTitle = records.filter((entry) => comparableTitle(entry) === title);
    const series = await Promise.allSettled(matchesTitle.map(async (entry) =>
      await releaseYear(network, entry, signal) === year ? { ...entry, year } : undefined));
    signal.throwIfAborted();
    const confirmed = series.flatMap((result) => result.status === 'fulfilled' && result.value ? [result.value] : []);
    if (confirmed.length !== 1) return;
    equivalent = confirmed[0];
    item.alternateSeries = equivalent;
  }
  equivalent.seasons ||= await seasons(network, equivalent, signal);
  const season = equivalent.seasons.find((entry) => entry.number === episode.season);
  if (!season) return;
  season.episodes ||= await episodes(network, equivalent, season, signal);
  const match = season.episodes.find((entry) => entry.number === episode.number);
  if (!match) return;
  const titles = [match.title, episode.details?.episodeTitle || episode.title].map((title) => normalize(episodeName(title, episode.number)));
  if (titles.every(Boolean) && titles[0] !== titles[1]) return;
  return { item: equivalent, episode: match };
}

async function players(network, item, url, signal) {
  const advertised = (doc) => pageMedia(doc, url, item.title, true)
    .map(({ url: asset, ext }) => ({ url: asset, ext, referrer: url }));
  const advertisedFrames = (doc) => matches(doc, (node) => node.name === 'iframe' &&
    (Object.hasOwn(node.attribs, 'allowfullscreen') || /player|stream/i.test(node.attribs.id || '')))
    .flatMap((node) => {
      const link = node.attribs.src || node.attribs['data-src'];
      if (!link) return [];
      try { return [httpUrl(link, url)]; }
      catch { return []; }
    });
  if (item.provider === 'anime') {
    const doc = await html(network, url, signal);
    const info = anime.animeInfo(doc, item.url);
    if (!info) throw new Error('The database did not return this episode.');
    return { urls: [...new Set([url, ...advertisedFrames(doc)])], direct: advertised(doc), runtime: info.runtime };
  }
  if (item.provider === 'primary') {
    let runtime = 0;
    let direct = [];
    let frames = [];
    try {
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(4500)]);
      const doc = await html(network, url, attempt);
      direct = advertised(doc);
      frames = advertisedFrames(doc);
      const details = nextData(doc).details;
      const minutes = item.category === 'movie' ? details?.duration : details?.episodeInfo?.runtime ?? details?.episodeInfo?.duration;
      if (Number.isFinite(minutes) && minutes > 0) runtime = minutes * 60;
    } catch {
      signal.throwIfAborted();
    }
    return { urls: [...new Set([url, ...frames])], direct, runtime };
  }
  const doc = await html(network, url, signal);
  const direct = advertised(doc);
  const frames = advertisedFrames(doc);
  const sources = (options = []) => ({ urls: [...new Set([...options, ...frames, url])], direct, runtime });
  const durationLabel = matches(doc, (node) => node.name === 'strong' && /^duration\s*:/i.test(DomUtils.textContent(node).trim()))[0];
  const minutes = durationLabel && /\b(\d+)\s*(?:minutes?|mins?)\b/i.exec(DomUtils.textContent(durationLabel.parent?.parent));
  const runtime = minutes ? Number(minutes[1]) * 60 : 0;
  const script = matches(doc, (node) => node.name === 'script')
    .map((node) => /\bconst\s+pl_url\s*=\s*['"]([^'"]+)['"]/.exec(DomUtils.textContent(node))?.[1]).find(Boolean);
  if (!script) return sources();
  const endpoint = new URL(httpUrl(script, secondaryOrigin));
  if (endpoint.origin !== secondaryOrigin || endpoint.pathname !== '/ajax/ajax.php') return sources();
  let options;
  try {
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    options = await html(network, endpoint.href, attempt, url);
  } catch {
    signal.throwIfAborted();
    return sources();
  }
  const links = new Set();
  for (const node of matches(options, (node) => node.attribs['data-id'] && hasClass(node, 'sv-item'))) {
    try { links.add(httpUrl(node.attribs['data-id'], url)); } catch {}
  }
  return sources(links);
}

module.exports = { search, seasons, episodes, players, downloadSources, alternateEpisode, details };
