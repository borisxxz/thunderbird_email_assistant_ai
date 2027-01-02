import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTranslation } from '../src/core/translation.js';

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
