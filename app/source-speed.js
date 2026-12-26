const expiryMs = 6 * 60 * 60 * 1000;

function createSourceSpeeds() {
  const measurements = new Map();

  function score(url) {
    const key = URL.parse(url)?.origin;
    const entry = key && measurements.get(key);
    if (entry && Date.now() - entry.measuredAt < expiryMs) return entry.rate;
    return 0;
  }

  function observe(urls, bytes, elapsed) {
    if (bytes < 512 * 1024 || elapsed < 500) return;
    const rate = bytes * 1000 / elapsed;
    if (!Number.isFinite(rate) || rate <= 0) return;
    const keys = new Set(urls.map((url) => URL.parse(url)?.origin).filter(Boolean));
    for (const key of keys) {
      const previous = score(key);
      measurements.delete(key);
      measurements.set(key, { rate: previous ? (previous + rate) / 2 : rate, measuredAt: Date.now() });
    }
    while (measurements.size > 128) measurements.delete(measurements.keys().next().value);
  }

  return { score, observe };
}

module.exports = { createSourceSpeeds };
