import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTranslation, preserveTranslationLayout, splitTranslation } from '../src/core/translation.js';
import { findEmailParts } from '../src/core/analysis.js';

function verifySplit(text) {
  const parts = splitTranslation(text);
  assert.equal(parts.map(p => p.before + p.text + p.after).join(''), text);
  assert.ok(parts.every(p => p.text === p.text.trim() && p.text.length > 0 && p.text.length <= 4000));
  assert.ok(parts.every(p => Buffer.byteLength(p.text, 'utf8') <= 4000));
  assert.ok(parts.every(p => p.text.isWellFormed()));
  return parts;
}

test('all characters survive segmentation including blank lines, indentation and extreme runs of whitespace', () => {
  assert.deepEqual(splitTranslation('  \r\n  '), []);
  for (const length of [1, 3999, 4000, 4001, 24000, 24001, 120001]) {
    const chunks = verifySplit('x'.repeat(length));
    assert.equal(chunks.length, Math.ceil(length / 4000));
  }
  const first = 'a'.repeat(2800) + '.';
  const next = '- row 1 | A\n- row 2 | ' + 'b'.repeat(1800);
  const text = ' \t' + first + '\r\n \r\n  ' + next + '\n'.repeat(32001) + '\tEnd of message  ';
  const parts = verifySplit(text);
  assert.deepEqual(parts.map(p => p.text), [first, next, 'End of message']);
  assert.equal(parts[0].after, '\r\n \r\n  ');
});

test('dense text gets shorter requests while each complete record fits in its own part', () => {
  assert.deepEqual(verifySplit('中'.repeat(2667)).map(p => p.text.length), [1333, 1333, 1]);
  const records = Array.from({ length: 21 }, (_, i) => '地点 ' + i + '\n' +
    Array.from({ length: 17 }, (_, j) => (j + 1) + '. ' + '交接安排'.repeat(16)).join('\n') +
    '\n\n项目 | 数量\n台灯 | 7');
  const source = records.join('\n\n');
  assert.ok(source.length > 24000);
  assert.deepEqual(verifySplit(source).map(p => p.text), records);
});

test('split at rows, complete sentences or words before breaking a long token', () => {
  const url = 'https://example.invalid/report?region=Cn&year=2027';
  for (const [head, gap, tail] of [
    ['a'.repeat(3200), '\n', 'Row | ' + 'b'.repeat(950)],
    ['a'.repeat(3000) + '.', ' ', 'The next sentence runs ' + 'b'.repeat(1050)],
    ['正'.repeat(1200) + '。', '', '中'.repeat(1200)],
    ['文'.repeat(1332), '', url],
    ['文'.repeat(1329), '', url],
    ['文'.repeat(1318), '', url + '，详情见说明'],
    ['a'.repeat(3980), ' ', url]
  ]) {
    assert.deepEqual(verifySplit(head + gap + tail).map(p => p.text), [head, tail]);
  }
  const head = 'a'.repeat(3999);
  for (const cluster of ['\u{20000}', 'e\u0301', '\u{1F469}\u200D\u{1F4BB}']) {
    assert.deepEqual(verifySplit(head + cluster + 'b').map(p => p.text), [head, cluster + 'b']);
  }
});

test('plain translation source preserves HTML structure without embedded resources or attached messages', () => {
  const parts = [
    { contentType: 'text/plain', body: 'duplicate alternative' },
    { contentType: 'text/html', body:
      '<p>Read <a href="https://example.invalid/x?a=1&amp;b=2">the report</a></p>' +
      '<ol><li>Item 1</li><li>Item 2</li></ol><img alt="Chart" src="data:image/png;base64,EXCLUDED">' +
      '<a href="data:application/pdf;base64,EXCLUDED">Attachment</a><a href="cid:EXCLUDED">Inline</a>' +
      '<table><tr> <th>Time</th> <th>Cost</th></tr><tr><td><p>9 AM</p></td><td><div>USD 20</div></td></tr></table>' },
    { contentType: 'message/rfc822', name: 'EXCLUDED', parts: [{ contentType: 'text/html', body: 'EXCLUDED' }] }
  ];
  const original = findEmailParts(parts);
  const { readTranslation, ...result } = findEmailParts(parts, { singleMessage: true });
  const translationBody = readTranslation();
  assert.match(translationBody, /Attachment.*Inline/);
  assert.deepEqual(result.attachments, original.attachments);
  for (const text of [result.body, translationBody]) {
    assert.match(text, /Chart/);
    assert.doesNotMatch(text, /duplicate|EXCLUDED|<table>|data:image/);
  }
  assert.match(translationBody, /Read the report \[https:\/\/example.invalid\/x\?a=1&b=2\]/);
  assert.match(translationBody, /1\. Item 1\n +2\. Item 2/);
  assert.match(translationBody, /Time \| Cost\n9 AM \| USD 20/);
  assert.match(prepareTranslation(translationBody, 'en').prompt, /table rows.*URLs/);
});

test('HTML extraction includes visible text beyond the converter default input limit', t => {
  t.mock.method(console, 'warn', () => {});
  const html = '<!--' + 'x'.repeat(1 << 24) + '--><p>Final meeting: 14:30 UTC</p>';
  const { readTranslation } = findEmailParts([{ contentType: 'text/html', body: html }], { singleMessage: true });
  assert.equal(readTranslation(), 'Final meeting: 14:30 UTC');
});

test('the final list marker needs a unique matching reference on that same line', () => {
  const source = '8. 检查库存\n9. 核对发货单\n10. 请在09:15至10:45期间保持北门畅通。';
  const output = '8. Check stock\n9. Check delivery\n1. Keep the north gate clear from 09:15 to 10:45.';
  assert.deepEqual(preserveTranslationLayout(source, output), {
    text: output.replace('1. Keep', '10. Keep'), review: false
  });
  assert.equal(preserveTranslationLayout('2. 准备\n3. 审核\n4. 2027-05-08 交付',
    '2. Prepare\n3. Review\n1. Deliver on 2027-05-08').text, '2. Prepare\n3. Review\n4. Deliver on 2027-05-08');
  for (const [body, result] of [
    [source, output.replace('09:15', '09:16')],
    [source, output.replace('10:45', '10:45 on day 3')],
    [source, output.replace('09:15', '\n09:15')],
    [source, output + '\n09:15–10:45'],
    [source + '\n09:15–10:45', output],
    [source, output.replace('1. Keep', '4. Keep')],
    ['8. A\n9. B\n10. Pay USD 5', '8. 甲\n9. 乙\n1. 付5美元'],
    ['8. A\n9. B\n10. Pay USD 5.00', '8. 甲\n9. 乙\n1. 付5.00美元'],
    ['1. A\n2. 10:00', '1. 甲\n1. 10:00']
  ]) {
    assert.deepEqual(preserveTranslationLayout(body, result), { text: result, review: true });
  }
});

test('one mistaken restart in an aligned list retains its original number without replacing content', () => {
  const source = '10. First\n11. Second\n12. Third';
  const result = '10. 首项，金额 72.50。\n\n1、第二项 1、2 月\n12. 末项';
  assert.deepEqual(preserveTranslationLayout(source, result), {
    text: '10. 首项，金额 72.50。\n\n11. 第二项 1、2 月\n12. 末项',
    review: false
  });
  const numbers = '12.50 USD\n1.25 EUR\n2027.01.02 14:30\n1．20';
  assert.deepEqual(preserveTranslationLayout(numbers, '1.27 EUR'), { text: '1.27 EUR', review: false });
});

test('ambiguous numbering, missing rows and altered links prompt review without inventing content', () => {
  const list = '1. A\n2. B\n3. C\n4. D';
  const table = 'Item | Units | Due\nPaper | 72 | Friday';
  const link = 'Read [https://example.invalid/notes?id=5]';
  for (const [source, result] of [
    [list, '1. A\n3. C\n4. D'],
    [list, '1. A\n3. C\n2. B\n4. D'],
    [list, '1. A\n99. B\n3. C\n4. D'],
    [list, '1. A\n2. B\n3. C\n1. D'],
    [table, '项目 | 数量 | 期限\n纸张 | 72'],
    [table, '项目 | 数量 | 期限'],
    [link, '阅读说明'],
    [link, '阅读 [https://example.invalid/notes?id=58]']
  ]) {
    assert.deepEqual(preserveTranslationLayout(source, result), { text: result, review: true });
  }
  const kept = '阅读 [https://example.invalid/notes?id=5]\n项目 | 数量 | 期限\n纸张 | 72 | 周五';
  assert.deepEqual(preserveTranslationLayout(link + '\n' + table, kept), { text: kept, review: false });
});

test('translation explicitly preserves a meeting time zone without changing the message', () => {
  const body = 'The review has moved to May 8 at 14:30 Beijing time.\n\nUSD 1,250 excludes shipping.';
  const { prompt, missingZones } = prepareTranslation(body, 'zh-CN');
  assert.ok(prompt.endsWith('--- EMAIL START ---\n' + body + '\n--- EMAIL END ---'));
  assert.match(prompt, /Simplified Chinese/);
  assert.match(prompt, /北京时间/);
  assert.deepEqual(missingZones('会议改在 5 月 8 日 14:30。'), ['Beijing time']);
  assert.deepEqual(missingZones('会议改在北京时间 5 月 8 日 14:30。'), []);
  assert.deepEqual(missingZones('会议改在 5 月 8 日 14:30 Beijing Time。'), []);
});

test('checks each distinct named zone and handles bilingual labels and nonbreaking spaces', () => {
  const { prompt, missingZones } = prepareTranslation('北京时间 20:30，东京时间 21:30。请按北京时间参会。', 'en');
  assert.match(prompt, /Beijing time/);
  assert.match(prompt, /Tokyo time/);
  assert.deepEqual(missingZones('20:30 Beijing\u00a0time, 21:30.'), ['东京时间']);
  assert.deepEqual(missingZones('20:30 Beijing Time, 21:30 Tokyo time.'), []);
});

test('keeps ambiguous zone codes and the sign and minutes of UTC offsets', () => {
  const { prompt, missingZones } = prepareTranslation('10:00 CST, 09:30 UTC+8, 06:00 GMT−03:30.', 'zh-CN');
  assert.doesNotMatch(prompt, /北京时间|Central Standard Time/);
  assert.deepEqual(missingZones('10:00 CST、09:30 UTC+08:00、06:00 GMT-0330。'), []);
  assert.deepEqual(missingZones('10:00 CST、09:30 GMT +0800、06:00 GMT-03。'), ['GMT-03:30']);
  assert.deepEqual(missingZones('10:00、09:30 UTC-08:00、06:00 GMT-03:30。').sort(), ['CST', 'UTC+8']);
});

test('checks offsets next to digits, with full-width punctuation and negative half hours', () => {
  const { missingZones } = prepareTranslation('14:30utc+0530 / 9:00PDT / 08:30 GMT-3:30', 'zh-CN');
  assert.deepEqual(missingZones('14:30 UTC＋05：30、9:00 PDT、08:30 GMT−0330'), []);
  assert.deepEqual(missingZones('14:30 UTC+5、9:00 PDT、08:30 GMT-03:30'), ['utc+0530']);
  assert.deepEqual(missingZones('14:30 UTC+05:30、9:00 PST、08:30 GMT-03:30'), ['PDT']);
});

test('does not infer a zone from a location, unrelated words or an unzoned clock time', () => {
  const { prompt, missingZones } = prepareTranslation('We meet in Beijing at 14:30. This is a TEST. Il est midi. myUTC.', 'zh-CN');
  assert.doesNotMatch(prompt, /北京时间|exact time zone labels/);
  assert.deepEqual(missingZones('下午见。'), []);
});
