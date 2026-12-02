const results = $('catalog-results');
const catalogStatus = $('catalog-status');
const categoryNames = { movie: 'Movies', tv: 'TV Shows', anime: 'Anime' };
const queries = { movie: '', tv: '', anime: '' };
let sequence = 0;
let searching = false;
let listing = [];
let browsing = true;

function option(value, text) {
  const node = element('option', '', text);
  node.value = value;
  return node;
}

function image(url, lazy) {
  const img = element('img');
  img.alt = '';
  img.referrerPolicy = 'no-referrer';
  img.decoding = 'async';
  if (lazy) img.loading = 'lazy';
  img.addEventListener('error', () => { img.hidden = true; }, { once: true });
  img.src = url;
  return img;
}

function poster(item, lazy = true) {
  const art = element('span', 'poster', item.category === 'movie' ? '▣' : '▤');
  art.setAttribute('aria-hidden', 'true');
  if (item.poster) art.append(image(item.poster, lazy));
  return art;
}

function showResults(preservePosition = false) {
  const focused = preservePosition ? document.activeElement?.dataset.resultId : undefined;
  const scroll = preservePosition ? workspace.scrollTop : 0;
  const featured = browsing && listing.find((item) => item.backdrop);
  const content = [];
  if (featured) {
    const hero = element('section', 'hero');
    const copy = element('div');
    copy.append(element('h2', 'hero-title', featured.title));
    if (featured.year) copy.append(element('p', 'hero-meta', featured.year));
    copy.append(button('View title →', 'primary', () => showTitle(featured)));
    hero.append(image(featured.backdrop, false), copy);
    content.push(hero, element('h2', 'grid-heading', 'Browse ' + categoryNames[activeCategory].toLowerCase()));
  }
  const grid = element('div', 'poster-grid');
  const existing = new Map([...results.querySelectorAll('.poster-grid .result')].map((row) => [row.dataset.resultId, row]));
  for (const item of listing) {
    if (item === featured) continue;
    const key = JSON.stringify([item.title, item.year, item.poster, item.rating, item.description]);
    const old = existing.get(item.id);
    if (old?.dataset.contentKey === key) {
      grid.append(old);
      continue;
    }
    const row = element('button', 'result');
    row.type = 'button';
    row.title = item.title;
    row.dataset.resultId = item.id;
    row.dataset.contentKey = key;
    const info = element('span', 'poster-info');
    info.append(element('strong', '', item.title));
    if (item.year) info.append(element('small', '', item.year));
    row.append(poster(item, grid.childElementCount >= 12), info);
    row.addEventListener('click', () => showTitle(item));
    grid.append(row);
  }
  results.replaceChildren(...content, grid);
  if (focused) grid.querySelector(`[data-result-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  workspace.scrollTop = scroll;
}

async function showTitle(item) {
  notice.hidden = true;
  const card = element('article', 'selection');
  const detail = element('div');
  const back = button('← Results', 'quiet', () => showResults());
  detail.append(back, element('h2', '', item.title));
  const metadata = element('div', 'title-metadata');
  if (item.year) metadata.append(element('span', 'title-year', item.year));
  const rating = element('span', 'title-rating');
  const description = element('p', 'title-description');
  const episodePreview = element('p', 'episode-preview');
  episodePreview.hidden = true;
  const showDetails = (info, loaded = false) => {
    const hasRating = Number.isFinite(info.rating);
    rating.hidden = !hasRating && !loaded;
    rating.textContent = hasRating ? '★ ' + info.rating.toFixed(1) + ' / 10' : 'Rating unavailable';
    description.hidden = !info.description;
    description.textContent = info.description || '';
  };
  metadata.append(rating);
  detail.append(metadata, description, episodePreview);
  showDetails(item);
  window.reaperFlix.titleDetails(item.id).then(({ value }) => {
    if (card.isConnected && value) showDetails(value, true);
  }).catch(() => {});

  const fields = element('div', 'episode-fields');
  const status = element('p');
  status.setAttribute('role', 'status');
  const isSeries = ['tv', 'anime'].includes(item.category);
  const selected = new Map();
  let submitting = false;
  let refreshChoices = () => {};
  const save = button(isSeries ? 'Queue episodes' : 'Download film ↓', 'primary', async () => {
    submitting = true;
    save.disabled = true;
    try {
      const count = await run(() => isSeries
        ? window.reaperFlix.saveEpisodes(item.id, Array.from(selected.values()))
        : window.reaperFlix.saveTitle(item.id));
      if (count) {
        selected.clear();
        navigate('transfers');
      }
    } finally {
      submitting = false;
      refreshChoices();
      save.disabled = isSeries && !selected.size;
    }
  });
  detail.append(fields, status, save);
  card.append(poster(item, false), detail);
  results.replaceChildren(card);
  workspace.scrollTop = 0;
  back.focus();
  if (!isSeries) return;

  save.disabled = true;
  status.textContent = 'Loading seasons…';
  const seasons = await run(() => window.reaperFlix.seasons(item.id));
  if (!card.isConnected) return;
  if (!seasons?.length) {
    status.textContent = seasons ? 'No seasons found.' : 'Seasons are unavailable.';
    return;
  }

  const seasonList = element('select');
  seasonList.id = 'selected-season';
  seasonList.append(...seasons.map(({ number, label }) => option(number, label)));
  const seasonLabel = element('label', '', 'Season');
  seasonLabel.htmlFor = seasonList.id;
  const all = element('input');
  all.type = 'checkbox';
  const allLabel = element('label', 'episode-choice episode-all');
  allLabel.append(all, element('span', '', 'Select all in this season'));
  const choices = element('div', 'episode-choices');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', 'Episodes');
  fields.append(seasonLabel, seasonList, allLabel, choices);

  let loadVersion = 0;
  let previewVersion = 0;
  let current = [];
  refreshChoices = () => {
    for (const { toggle, key } of current) toggle.checked = selected.has(key);
    const checked = current.filter(({ key }) => selected.has(key)).length;
    all.disabled = !current.length;
    all.checked = current.length > 0 && checked === current.length;
    all.indeterminate = checked > 0 && checked < current.length;
    save.disabled = submitting || !selected.size;
    save.textContent = selected.size ? 'Queue ' + selected.size + (selected.size === 1 ? ' episode' : ' episodes') : 'Queue episodes';
  };
  const select = (entry, value) => {
    if (value) selected.set(entry.key, { season: entry.season, episode: entry.number });
    else selected.delete(entry.key);
  };
  all.addEventListener('change', () => {
    for (const entry of current) select(entry, all.checked);
    refreshChoices();
  });
  const loadEpisodes = async () => {
    const version = ++loadVersion;
    const season = Number(seasonList.value);
    previewVersion++;
    episodePreview.hidden = true;
    current = [];
    choices.replaceChildren();
    refreshChoices();
    status.textContent = 'Loading episodes…';
    const entries = await run(() => window.reaperFlix.episodes(item.id, season));
    if (!card.isConnected || version !== loadVersion) return;
    status.textContent = entries?.length ? '' : 'No episodes available.';
    current = (entries || []).map(({ number, title }) => {
      const toggle = element('input');
      toggle.type = 'checkbox';
      const row = element('label', 'episode-choice');
      row.append(toggle, element('span', '', title));
      const entry = { row, toggle, key: season + ':' + number, season, number };
      toggle.addEventListener('change', () => {
        select(entry, toggle.checked);
        refreshChoices();
        const preview = ++previewVersion;
        episodePreview.hidden = true;
        if (!toggle.checked) return;
        window.reaperFlix.titleDetails(item.id, season, number).then(({ value }) => {
          if (!card.isConnected || preview !== previewVersion) return;
          const heading = value?.episodeTitle || title;
          if (!value?.episodeDescription && heading === title) return;
          episodePreview.textContent = [heading, value?.episodeDescription].filter(Boolean).join(' · ');
          episodePreview.hidden = false;
        }).catch(() => {});
      });
      return entry;
    });
    choices.replaceChildren(...current.map(({ row }) => row));
    refreshChoices();
  };
  seasonList.addEventListener('change', loadEpisodes);
  await loadEpisodes();
}

async function loadTitles(query) {
  browsing = !query;
  queries[activeCategory] = query;
  const id = ++sequence;
  searching = true;
  listing = [];
  workspace.scrollTop = 0;
  catalogStatus.textContent = query ? 'Searching the database…' : 'Loading titles…';
  results.replaceChildren();
  const data = await run(() => window.reaperFlix.search(query, activeCategory, id));
  if (sequence !== id) return;
  searching = false;
  listing = data?.items || [];
  if (!data?.available) {
    catalogStatus.textContent = 'The database is unavailable.';
    return;
  }
  const count = listing.length ? listing.length + (listing.length === 1 ? ' result' : ' results') : 'No titles found';
  const summary = query || !listing.length ? count : '';
  catalogStatus.textContent = [summary, data.partial ? 'Some results may be unavailable.' : ''].filter(Boolean).join(' · ');
  if (!results.querySelector('.selection')) showResults(true);
}

window.reaperFlix.searchUpdates((request, items) => {
  if (!searching || request !== sequence) return;
  listing = items;
  catalogStatus.textContent = `Showing ${items.length} · Searching for more…`;
  if (!results.querySelector('.selection')) showResults(true);
});

$('catalog-form').addEventListener('submit', (event) => {
  event.preventDefault();
  loadTitles($('query').value.trim());
});
document.addEventListener('catalog-category', ({ detail: category }) => {
  $('catalog-heading').textContent = categoryNames[category];
  $('query').value = queries[category];
  loadTitles(queries[category]);
});
loadTitles('');
