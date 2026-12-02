(function (root) {
  const design = { duration: 8, enter: 3.58, enterLength: 0.56, exit: 7.44, exitLength: 0.53, centerY: 0.527 };
  const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const weight = (text) => Array.from(text).reduce((total, letter) =>
    total + (eastAsian.test(letter) ? 1.05 : /[ilI1.,:!' ]/.test(letter) ? 0.37 :
      /[MW@&%]/.test(letter) ? 0.98 : /[A-Z]/.test(letter) ? 0.77 : 0.63), 0);

  function layout(value) {
    const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return { lines: [], size: 64, lineHeight: 72, cjk: false };
    const lines = [];
    const words = text.split(' ');
    const total = weight(text);
    const count = Math.min(3, Math.max(1, Math.ceil(total / 26)));
    const target = total / count + 3;
    let line = '';
    for (const word of words) {
      const joined = line ? line + ' ' + word : word;
      if (line && weight(joined) > target && lines.length < count - 1) {
        lines.push(line);
        line = word;
      } else {
        line = joined;
      }
    }
    if (line) lines.push(line);
    const largest = Math.max(...lines.map(weight));
    const size = Math.max(9, Math.floor(Math.min([64, 53, 37][lines.length - 1], 1000 / largest)));
    return { lines, size, lineHeight: Math.round(size * 1.16), cjk: eastAsian.test(text) };
  }

  const alpha = (time) => Math.min(1, Math.max(0, (time - design.enter) / design.enterLength)) *
    Math.min(1, Math.max(0, (design.exit + design.exitLength - time) / design.exitLength));
  const api = { ...design, layout, alpha };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.reaperIntro = api;
})(globalThis);
