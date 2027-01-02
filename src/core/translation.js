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

// Dense scripts can expand significantly in translation. A byte budget
// leaves more room for output than counting all characters equally. It
// bounds the input without assuming a particular model's tokenizer.
const PART_BYTES = 4000;

function splitPoint(body, start, end) {
  if (end >= body.length) return body.length;
  const window = body.slice(start, end);
  let paragraph = 0;
  for (const match of window.matchAll(/\n[^\S\n]*\n/g)) paragraph = match.index;
  if (paragraph) return start + paragraph;
  if (body[end] === '\n') return end;
  const line = window.lastIndexOf('\n');
  if (line > 0) return start + line;
  let sentence = 0;
  for (const match of window.matchAll(/[。！？]|[.!?](?=\s)/gu)) sentence = match.index + 1;
  if (sentence) return start + sentence;
  if (/\s/.test(body[end])) return end;
  const space = window.search(/\s\S*$/);
  if (space > 0) return start + space;

  // A bare URL can follow CJK text without a space. Include the scheme
  // in the lookahead in case the byte boundary falls inside it.
  for (const { index } of body.slice(start, end + 7).matchAll(/https?:\/\//gi)) {
    if (index > 0 && index < window.length && !/[\s<>"\]。，、）]/.test(window.slice(index))) {
      return start + index;
    }
  }

  // encodeInto already stops at a code point boundary. Keep graphemes
  // together too when a cluster fits and the client supports Segmenter.
  if (typeof Intl.Segmenter === 'function') {
    const graphemes = new Intl.Segmenter().segment(body.slice(start, end + 2));
    const index = graphemes.containing(window.length)?.index;
    if (index) return start + index;
  }
  return end;
}

export function splitTranslation(body) {
  const parts = [];
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(PART_BYTES);
  const nonSpace = /\S/g;
  let start = nonSpace.exec(body)?.index;
  while (start !== undefined) {
    // One extra code unit keeps a trailing surrogate pair intact.
    const { read } = encoder.encodeInto(body.slice(start, start + PART_BYTES + 1), buffer);
    const text = body.slice(start, splitPoint(body, start, start + read)).trimEnd();
    const end = start + text.length;
    nonSpace.lastIndex = end;
    const next = nonSpace.exec(body)?.index;
    // Preserve separators locally, including the indentation of the next
    // line. A model is not expected to retain edge whitespace.
    parts.push({
      text, before: parts.length ? '' : body.slice(0, start),
      after: body.slice(end, next ?? body.length)
    });
    start = next;
  }
  return parts;
}

// Only touch line-leading list markers. Never replace a number in the
// content, e.g. a price or a date. Some models restart a list in the
// middle of a paragraph even when they translate every item.
const listMarker = /^[ \t]*(\d{1,3})(?:[.)．][ \t]+|[、）][ \t]*)(?=\S)/gm;

// A list's last item has no following marker for comparison. Only use
// its position when both lines also carry the same numeric references
// and at least one (e.g. a time or date) is unique in both texts.
function matchingReferences(source, original, translated, received) {
  const numbers = (text, marker) => text.slice(marker.index + marker[0].length)
    .split(/\r?\n/, 1)[0].match(/\d+(?:[:./-]\d+)*/g) || [];
  const refs = numbers(source, original);
  const timeOrDate = /^(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4})$/;
  return refs.join(' ') === numbers(translated, received).join(' ') &&
    refs.some(ref => timeOrDate.test(ref) &&
      source.indexOf(ref) === source.lastIndexOf(ref) && translated.indexOf(ref) === translated.lastIndexOf(ref));
}

function alignNumbers(source, translated) {
  const original = [...source.matchAll(listMarker)];
  if (original.length < 2) return translated;
  const received = [...translated.matchAll(listMarker)];
  if (original.length !== received.length) return null;
  const different = original.filter((m, i) => m[1] !== received[i][1]);
  if (!different.length) return translated;
  // Only a single restart at 1 in an otherwise consecutive list is
  // recoverable. Leave unrelated changes and uncertain matches for review.
  const i = original.indexOf(different[0]);
  if (different.length !== 1 || original.length < 3 || i === 0 || received[i][1] !== '1' ||
      !original.every((m, n) => Number(m[1]) === Number(original[0][1]) + n)) return null;
  if (i === original.length - 1 && !matchingReferences(source, original[i], translated, received[i])) return null;
  const at = received[i].index;
  return translated.slice(0, at) + original[i][0] + translated.slice(at + received[i][0].length);
}

function columns(text) {
  return text.split(/\r?\n/).map(line => line.trim().replace(/^\||\|$/g, '').split('|').length)
    .filter(count => count > 1);
}

function linksIn(text) {
  const links = text.match(/https?:\/\/[^\s<>"\]。，、）]+/gi) || [];
  return links.map(link => link.replace(/[.,);:!?]+$/, ''));
}

export function preserveTranslationLayout(source, translated) {
  const text = alignNumbers(source, translated);
  const links = linksIn(source);
  const resultLinks = new Set(linksIn(translated));
  const rows = source.includes(' | ') ? columns(source) : [];
  // A missing row or link has no safe insertion point. Keep the model's
  // text and ask for review, without making a second paid request.
  const review = text === null ||
    links.some(link => !resultLinks.has(link)) ||
    (rows.length >= 2 && rows.join() !== columns(translated).join());
  return { text: text ?? translated, review };
}

export function prepareTranslation(body, language) {
  const chinese = language === 'zh-CN';
  const zones = zonesIn(body);
  const names = [...zones.values()].slice(0, 8).map(zone => chinese ? zone.zh : zone.en);
  const prompt = [
    'Translate the following email into ' + (chinese ? 'Simplified Chinese (简体中文)' : 'English') + '.',
    'Output ONLY the translation itself — no summary, no commentary, no quotes.',
    'Preserve paragraph breaks, dates, times, amounts, conditions and negations.',
    'Keep list markers, indentation, table rows and column separators. Copy URLs exactly. Use plain text.',
    ...(body.includes(' | ') ? ['Use the surrounding text and column headings to interpret ambiguous table entries. Do not add details.'] : []),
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
