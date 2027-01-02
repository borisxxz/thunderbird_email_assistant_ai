// Match explicit labels only. A city, language or date alone does not imply
// a time zone. Keep ambiguous abbreviations such as CST exactly as written.
const namedZones = [
  ['Beijing time', '北京时间'],
  ['China Standard Time', '中国标准时间'],
  ['Hong Kong time', '香港时间'],
  ['Taipei time', '台北时间'],
  ['Tokyo time', '东京时间'],
  ['Singapore time', '新加坡时间'],
  ['London time', '伦敦时间'],
  ['Paris time', '巴黎时间'],
  ['New York time', '纽约时间'],
  ['Pacific Time', '太平洋时间'],
  ['Eastern Time', '东部时间'],
  ['Central Time', '中部时间'],
  ['Mountain Time', '山地时间']
].map(([en, zh]) => ({ en, zh, pattern: new RegExp('\\b' + en + '\\b', 'i') }));

// Times can run directly into the code (14:30UTC). Keep abbreviations
// case-sensitive so ordinary words such as the French "est" do not match.
const offsets = /(?<![a-z_])(?:UTC|GMT)(?: *([+-]) *(\d{1,2})(?::?(\d{2}))?)?\b/gi;
const abbreviations = /(?<![a-zA-Z_])(?:[PECM][SD]T|CET|CEST|EET|EEST|BST|JST|KST|HKT|SGT|IST|AEST|AEDT|NZST|NZDT)\b/g;

function zonesIn(text) {
  const labels = new Map();
  const normalized = text.normalize('NFKC').replaceAll('−', '-').replace(/\s+/g, ' ');
  for (const { en, zh, pattern } of namedZones) {
    const match = normalized.match(pattern);
    if (match || normalized.includes(zh)) {
      labels.set(en, { source: match?.[0] ?? zh, en, zh });
    }
  }
  for (const [source, sign, hour, minutes] of normalized.matchAll(offsets)) {
    // Treat UTC+8, UTC+0800 and UTC+08:00 as the same offset, but never
    // compute an offset for a named zone or infer daylight saving time.
    const key = sign ? sign + hour.padStart(2, '0') + ':' + (minutes || '00') : source.toUpperCase();
    labels.set(key, { source, en: source, zh: source });
  }
  for (const [code] of normalized.matchAll(abbreviations)) {
    labels.set(code, { source: code, en: code, zh: code });
  }
  return labels;
}

export function prepareTranslation(body, language) {
  const chinese = language === 'zh-CN';
  const zones = zonesIn(body);
  const names = [...zones.values()].slice(0, 8).map(zone => chinese ? zone.zh : zone.en);
  const prompt = [
    'Translate the following email into ' + (chinese ? 'Simplified Chinese (简体中文)' : 'English') + '.',
    'Output ONLY the translation itself — no summary, no commentary, no quotes.',
    'Preserve paragraph breaks, dates, times, amounts, conditions and negations.',
    'Keep each stated time zone next to its time. Do not convert times or infer missing time zones.',
    ...(names.length ? ['Use these exact time zone labels in the translation: ' + JSON.stringify(names)] : []),
    '',
    '--- EMAIL START ---',
    body,
    '--- EMAIL END ---'
  ].join('\n');

  return {
    prompt,
    missingZones(translation) {
      if (!zones.size) return [];
      const translated = zonesIn(translation);
      return [...zones].filter(([key]) => !translated.has(key)).map(([, zone]) => zone.source);
    }
  };
}
