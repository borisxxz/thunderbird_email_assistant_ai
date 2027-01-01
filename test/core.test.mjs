import test from 'node:test';
import assert from 'node:assert/strict';

import { extractJson, genParams, isAbortError, parseJsonResponse, trimBaseUrl } from '../src/providers/utils.js';
import { findEmailParts, buildPrompt } from '../src/core/analysis.js';
import { tagsFromAnalysis } from '../src/core/processor.js';
import { isNewerVersion } from '../src/core/updates.js';
import { notesFor } from '../src/core/changelog.js';
import { LANGUAGES, MESSAGES } from '../src/core/i18n.js';
import { icons } from '../src/ui/icons.js';
import { DEFAULTS, SYSTEM_PROMPT_TRANSLATE, contextCharLimit } from '../src/core/config.js';
import { PROVIDER_ENGINES } from '../src/providers/index.js';

test('every selectable language defines the same messages and substitution fields', () => {
  const keys = Object.keys(MESSAGES.en).sort();
  const placeholders = text => (text.match(/\{\w+\}/g) || []).sort();
  for (const { code } of LANGUAGES) {
    const table = MESSAGES[code];
    assert.deepEqual(Object.keys(table).sort(), keys, code);
    for (const key of keys) {
      assert.ok(table[key].trim(), code + ' ' + key);
      assert.deepEqual(placeholders(table[key]), placeholders(MESSAGES.en[key]), code + ' ' + key);
    }
  }
});

test('extractJson handles commentary with trailing braces and escaped quotes', () => {
  const raw = 'Sure! {"ok": true, "note": "a \\"}\\" b"} trailing } text';
  assert.deepEqual(JSON.parse(extractJson(raw)), { ok: true, note: 'a "}" b' });
  assert.throws(() => extractJson('no json here'));
  assert.equal(parseJsonResponse('test', ''), null);
});

test('trimBaseUrl and genParams normalize inputs cleanly', () => {
  assert.equal(trimBaseUrl('  http://localhost:8080/v1///  '), 'http://localhost:8080/v1');
  assert.deepEqual(genParams({ temperature: null, maxTokens: null }), {});
  assert.deepEqual(genParams({ temperature: '', maxTokens: '' }), {});
  assert.deepEqual(genParams({ temperature: 0, maxTokens: 512 }), { temperature: 0, maxTokens: 512 });
  assert.deepEqual(genParams({ temperature: 'bad', maxTokens: -5 }), {});
});

test('isAbortError detects AbortError and abort messages', () => {
  const domAbort = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
  assert.equal(isAbortError(domAbort), true);
  assert.equal(isAbortError(new Error('HTTP 500')), false);
});

test('findEmailParts merges multiple inline parts, skips missing body, and collects attachments', () => {
  const { body, attachments } = findEmailParts([
    {
      parts: [
        { contentType: 'text/plain', body: 'First part' },
        { contentType: 'text/plain' },
        { contentType: 'text/plain', body: 'Second part' },
        { contentType: 'application/pdf', name: 'invoice.pdf', size: 1234, isAttachment: true },
      ],
    },
  ]);
  assert.equal(body, 'First part\nSecond part');
  assert.deepEqual(attachments, [{ name: 'invoice.pdf', mimeType: 'application/pdf', size: 1234 }]);

  const htmlRes = findEmailParts([
    { contentType: 'text/plain', body: 'fallback' },
    { contentType: 'text/html', body: '<p>Hello <b>world</b></p>' },
  ]);
  assert.match(htmlRes.body, /Hello world/i);
});

test('HTML mail keeps entity text, line breaks and link targets without attachment content', () => {
  const result = findEmailParts([{
    contentType: 'multipart/mixed',
    parts: [
      {
        contentType: 'multipart/alternative',
        parts: [
          { contentType: 'text/plain', body: 'plain fallback' },
          {
            contentType: 'text/html',
            body: '<html><head><title>hidden</title></head><body>' +
              '<p>收据&nbsp;A &amp; B &lt;7&gt; &#x1f4e7;</p>' +
              '<p>核对 <a href="https://example.invalid/pay?a=1&amp;b=2">订单</a><br>明天</p>' +
              '</body></html>',
          },
        ],
      },
      {
        contentType: 'text/html', name: '报告.html', size: 42,
        isAttachment: true, body: '<p>private attachment</p>',
      },
    ],
  }]);

  assert.equal(result.body, '收据\u00a0A & B <7> 📧\n\n核对 订单 [https://example.invalid/pay?a=1&b=2]\n明天');
  assert.deepEqual(result.attachments, [{ name: '报告.html', mimeType: 'text/html', size: 42 }]);
  const prompt = buildPrompt({ headers: {}, ...result }, [], 'openai');
  assert.ok(prompt.includes(result.body));
  assert.ok(prompt.includes('报告.html'));
  assert.doesNotMatch(prompt, /private attachment|plain fallback/);
});

test('HTML conversion preserves quoted lines and wraps long paragraphs at 130 columns', () => {
  const text = Array(29).fill('price').join(' ');
  const result = findEmailParts([
    { contentType: 'text/html', body: '<blockquote>From Zoë<br>第二行</blockquote>' },
    { contentType: 'text/html', body: '<p>' + text + '</p>' },
  ]);
  const first = Array(21).fill('price').join(' ');
  const second = Array(8).fill('price').join(' ');
  assert.equal(result.body, '> From Zoë\n> 第二行\n\n' + first + '\n' + second);
});

test('an HTML attachment cannot replace a plain message body', () => {
  const result = findEmailParts([
    { contentType: 'text/plain', body: 'plain & intact' },
    { contentType: 'text/html', body: '' },
    { contentType: 'text/html', isAttachment: true, name: 'note.html', size: 9, body: '<b>Hi</b>' },
  ]);
  assert.deepEqual(result, {
    body: 'plain & intact',
    attachments: [{ name: 'note.html', mimeType: 'text/html', size: 9 }],
  });
});

test('attachment subtrees, named text attachments and unnamed attachments stay out of the original body', () => {
  const { body, attachments } = findEmailParts([{
    contentType: 'multipart/mixed',
    parts: [
      { contentType: 'text/plain', body: 'main message' },
      { contentType: 'message/rfc822', name: 'forwarded.eml', parts: [
        { contentType: 'text/html', body: '<p>secondary message</p>' }
      ] },
      { contentType: 'text/plain', name: 'note.txt', body: 'private note' },
      { contentType: 'message/rfc822', name: '', parts: [
        { contentType: 'text/plain', body: 'unnamed attachment' }
      ] },
      { contentType: 'multipart/mixed', isAttachment: true, parts: [
        { contentType: 'text/plain', body: 'attached text' }
      ] }
    ]
  }]);
  assert.equal(body, 'main message');
  assert.deepEqual(attachments.map(a => a.name), ['forwarded.eml', 'note.txt', '', undefined]);
});

test('buildPrompt preserves $-patterns, avoids expanding tag placeholders, and trims for Ollama budget', () => {
  const tags = [{ key: 'is_bill', prompt: 'Inspect {body} for $& prices' }];
  const prompt = buildPrompt(
    { headers: { subject: ['Price $& test'] }, body: 'Total: $& and $\' and $$10', attachments: [] },
    tags,
    'openai'
  );
  assert.match(prompt, /Total: \$& and \$' and \$\$10/);
  assert.match(prompt, /Inspect \{body\} for \$& prices/);

  const hugeBody = 'x'.repeat(50000);
  const localPrompt = buildPrompt({ headers: { subject: ['Big'] }, body: hugeBody, attachments: [] }, tags, 'ollama');
  assert.ok(localPrompt.length <= contextCharLimit('ollama'));
  assert.match(localPrompt, /### INSTRUCTIONS/);
});

test('tagsFromAnalysis only selects strictly true boolean keys', () => {
  const tags = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  const picked = tagsFromAnalysis({ a: true, b: 'true', c: false, extra: true }, tags);
  assert.deepEqual([...picked], ['a']);
});

test('isNewerVersion compares semver tuples and notesFor resolves locale fallback', () => {
  assert.equal(isNewerVersion('0.0.28', '0.0.27'), true);
  assert.equal(isNewerVersion('0.0.27', '0.0.27'), false);
  assert.equal(isNewerVersion('0.0.9', '0.0.10'), false);
  assert.ok(Array.isArray(notesFor('0.0.28', 'zh-CN')));
  assert.ok(Array.isArray(notesFor('0.0.28', 'en')));
  for (const locale of ['en', 'zh-CN']) assert.ok(notesFor('0.0.29', locale)?.length);
  assert.equal(notesFor('9.9.9', 'en'), null);
});

test('icons helper emits rect, circle, and path SVG elements properly', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElementNS(_ns, tag) {
      return {
        tag,
        attrs: {},
        children: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(c) { this.children.push(c); },
      };
    },
  };
  try {
    assert.deepEqual(icons.lock().children.map(c => c.tag), ['rect', 'path']);
    assert.deepEqual(icons.error().children.map(c => c.tag), ['circle', 'path']);
    assert.deepEqual(icons.eye().children.map(c => c.tag), ['path', 'circle']);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('provider adapters honor custom systemPrompt on summarize and propagate analyze errors', async t => {
  const before = globalThis.messenger;
  t.after(() => { if (before) globalThis.messenger = before; else delete globalThis.messenger; });
  globalThis.messenger = { permissions: {
    getAll: async () => ({ origins: ['https://example.test/*', 'https://fail-test.local/*'] }),
    contains: async () => true
  } };
  const prevFetch = globalThis.fetch;
  const captured = [];

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    captured.push({ url, body });
    if (url.includes('fail-test')) {
      return { ok: false, status: 401, statusText: 'Unauthorized', text: async () => 'bad key' };
    }
    if (url.includes(':generateContent')) {
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }) };
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };

  try {
    const geminiSettings = { ...DEFAULTS, provider: 'gemini', geminiApiKey: 'k', geminiBaseUrl: 'https://example.test/v1beta', geminiModel: 'm' };
    const out = await PROVIDER_ENGINES.gemini.summarize(geminiSettings, 'hello', SYSTEM_PROMPT_TRANSLATE);
    assert.equal(out, 'ok');
    assert.equal(captured[0].body.systemInstruction.parts[0].text, SYSTEM_PROMPT_TRANSLATE);
    assert.equal(captured[0].body.generationConfig.systemInstruction, undefined);

    const customSettings = { ...DEFAULTS, provider: 'custom', customBaseUrl: 'https://fail-test.local/v1', customModel: 'm' };
    await assert.rejects(
      () => PROVIDER_ENGINES.custom.analyze(customSettings, { headers: {}, body: 'hi', attachments: [] }, DEFAULTS.customTags),
      /401 Unauthorized/
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});
