import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ENGINES } from '../src/providers/index.js';
import { REPLY_SYSTEM } from '../src/core/reply.js';

function element() {
  return {
    style: {}, dataset: {}, children: [], attrs: {}, events: {},
    classList: { add() {}, remove() {}, toggle() {} },
    value: '', disabled: false, hidden: false, focus() {}, scrollIntoView() {},
    addEventListener(key, fn) { this.events[key] = fn; },
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return this.attrs[key]; },
    removeAttribute(key) { delete this.attrs[key]; },
    appendChild(node) { this.children.push(node); }
  };
}

async function fixture(t, { body = 'message', summary = 'summary', initial, onSummary, onAnalyze, onRead, pending = false } = {}) {
  const nodes = {};
  const get = key => nodes[key] ??= element();
  get('reply-tone').value = 'concise';
  get('reply-language').value = 'original';
  get('reply-settings').open = true;
  get('reply-panel').hidden = true;
  const document = Object.assign(element(), {
    documentElement: {}, createElement: element, createElementNS: element,
    createTextNode: text => ({ textContent: text }), getElementById: get
  });
  const state = {
    language: 'en', provider: 'custom', customModel: 'demo', customBaseUrl: 'https://example.invalid',
    tagKeys: { work: 'work_ai', bill: 'bill_ai' },
    customTags: [{ key: 'work', name: 'Work' }, { key: 'bill', name: 'Bill' }], ...initial
  };
  const writes = [];
  const watches = {};
  const watch = key => ({ addListener(fn) { watches[key] = fn; } });
  const reads = [];
  const messenger = {
    runtime: { sendMessage: async () => {} },
    permissions: { onRemoved: watch('removed'), contains: async () => true },
    storage: {
      onChanged: watch('changed'),
      local: { get: async defaults => {
        reads.push(Object.keys(defaults));
        onRead?.(state, defaults);
        return Object.fromEntries(Object.entries(defaults).map(([key, value]) =>
          [key, structuredClone(state[key] ?? value)]));
      } }
    },
    messages: {
      getFull: async () => ({ headers: { subject: ['Fixture'] }, parts: [{ contentType: 'text/plain', body }] }),
      tags: { list: async () => [{ key: 'work_ai', tag: 'Work' }, { key: 'bill_ai', tag: 'Bill' }] },
      get: async () => ({ subject: 'Fixture', author: 'Sender <qa@example.invalid>', tags: writes.at(-1)?.tags || ['manual'] }),
      update: async (id, changes) => { writes.push({ id, ...changes }); }
    }
  };
  const prompts = [];
  const engine = PROVIDER_ENGINES[state.provider];
  const summarize = t.mock.method(engine, 'summarize', async (settings, prompt) => {
    prompts.push(prompt);
    if (onSummary) return onSummary({ state, settings, watches, step: prompts.length });
    return prompts.length === 1 ? summary : 'translated';
  });
  const analyze = t.mock.method(engine, 'analyze', async () =>
    onAnalyze ? onAnalyze({ state, watches }) : { work: true, bill: true });
  for (const [key, value] of Object.entries({ document, messenger, location: { search: '?id=42' } })) {
    const old = globalThis[key];
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
    globalThis[key] = value;
  }
  await import(`../src/summary/summary.js?case=${encodeURIComponent(t.name)}`);
  const complete = document.events.DOMContentLoaded();
  if (!pending) await complete;
  await new Promise(resolve => setImmediate(resolve));
  return { get, state, prompts, reads, watches, analyze, summarize, writes, messenger, chip: get('sum-chips').children[0], complete };
}

test('summary displays plain text and bounds the summary, suggestions and translation inputs', async t => {
  const { get, prompts, analyze } = await fixture(t, { body: 'x'.repeat(32000) + 'omit-this Beijing time', summary: 'A\nB\n\n<script>unsafe</script>' });
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(get('sum-body').attrs['aria-busy'], 'false');
  assert.match(get('sum-source-note').textContent, /24,000/);
  assert.equal(get('sum-translate').textContent, 'Translate excerpt');
  assert.deepEqual(get('sum-text').children.map(n => n.textContent), ['A\nB', '<script>unsafe</script>']);
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated');
  assert.equal(get('sum-translation-note').hidden, true);
  assert.doesNotMatch(prompts[1], /Beijing time|北京时间/);
  assert.equal(prompts.length, 2);
  for (const text of [...prompts, analyze.mock.calls[0].arguments[1].body]) {
    assert.ok(text.includes('x'.repeat(24000) + '\n…[truncated]'));
    assert.ok(!text.includes('omit-this'));
  }
});

for (const [provider, url, local] of [
  ['ollama', 'http://localhost:11434/api/generate', true],
  ['custom', 'http://127.0.0.1:8080/v1', true],
  ['custom', 'https://[::1]:8080/v1', true],
  ['ollama', 'https://localhost.example.invalid', false],
  ['custom', 'https://example.invalid/127.0.0.1', false]
]) {
  test(`summary uses the endpoint hostname for the cold start budget at ${url}`, async t => {
    const { get, summarize, analyze } = await fixture(t, {
      initial: { provider, [provider + 'BaseUrl']: url, [provider + 'Model']: 'fixture' }
    });
    assert.equal(summarize.mock.calls[0].arguments[0].requestGuard.timeoutMs, local ? 120000 : 60000);
    assert.equal(get('sum-loading-hint').textContent.includes('local model'), local);
    assert.equal(analyze.mock.calls[0].arguments[0].requestGuard.timeoutMs, 15000);
    await get('sum-translate').events.click();
    assert.equal(summarize.mock.calls[1].arguments[0].requestGuard.timeoutMs, 120000);
  });
}

test('local timeout explains loading and retry is manual, remote timeout keeps the connection hint', async t => {
  const { get, state, prompts, summarize } = await fixture(t, {
    initial: { customBaseUrl: 'http://localhost:8080' },
    onSummary({ step }) {
      if (step <= 2) throw new DOMException('The request timed out.', 'TimeoutError');
      return 'Recovered summary';
    }
  });
  assert.match(get('sum-error-hint').textContent, /two minutes.*local service/);
  assert.equal(get('sum-retry').disabled, false);
  assert.equal(get('sum-tools').hidden, false);
  assert.equal(prompts.length, 1);
  state.customBaseUrl = 'https://example.invalid';
  await get('sum-retry').events.click();
  assert.equal(summarize.mock.calls[1].arguments[0].requestGuard.timeoutMs, 60000);
  assert.equal(get('sum-error-hint').textContent, 'The request timed out.');
  assert.equal(prompts.length, 2);
  await get('sum-retry').events.click();
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(prompts.length, 3);
});

test('a missing zone prompts a local review without altering the translation or sending another request', async t => {
  const { get, prompts, watches } = await fixture(t, {
    body: 'May 8 at 14:30 Beijing time.',
    onSummary: ({ step }) => ['Summary', 'May 8, 14:30', '5 月 8 日北京时间 14:30'][step - 1]
  });
  const note = get('sum-translation-note');
  assert.equal(note.hidden, true);
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'May 8, 14:30');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /Beijing time/);
  await get('reply-tab').events.click();
  await get('sum-translate').events.click();
  assert.equal(note.hidden, false);
  watches.changed({ language: { newValue: 'zh-CN' } }, 'local');
  assert.equal(prompts.length, 2);
  await get('sum-translate-again').events.click();
  assert.match(prompts[2], /北京时间/);
  assert.equal(note.hidden, true);
  assert.equal(note.textContent, '');
  assert.equal(prompts.length, 3);
});

test('a failed retranslation and a new summary clear previous time zone warnings', async t => {
  const { get } = await fixture(t, {
    body: '14:30 UTC+08:00',
    onSummary({ step }) {
      if (step === 1 || step === 3) throw new Error('temporary failure');
      return '14:30';
    }
  });
  const note = get('sum-translation-note');
  await get('sum-translate').events.click();
  assert.equal(note.hidden, false);
  await get('sum-translate-again').events.click();
  assert.equal(note.hidden, true);
  await get('sum-translate').events.click();
  assert.equal(note.hidden, false);
  assert.equal(get('sum-retry').disabled, false);
  await get('sum-retry').events.click();
  assert.equal(note.hidden, true);
});

test('a local request cancelled by revoking host access takes priority over a late timeout', async t => {
  const { get, prompts } = await fixture(t, {
    initial: { customBaseUrl: 'http://127.0.0.1:8080/v1' },
    onSummary({ watches }) {
      watches.removed({ origins: ['http://127.0.0.1/*'] });
      throw new DOMException('Timed out.', 'TimeoutError');
    }
  });
  assert.match(get('sum-error-hint').textContent, /access changed/);
  await get('sum-translate').events.click();
  assert.equal(prompts.length, 1);
  assert.equal(get('sum-translation-note').hidden, true);
});

test('summary tag remapping never writes an unrelated tag and allows retry', async t => {
  const { get, state, chip, writes } = await fixture(t);
  state.tagKeys.work = 'manual';
  await chip.events.click();
  assert.deepEqual(writes, []);
  assert.equal(get('sum-tag-error').hidden, false);
  assert.equal(chip.attrs['aria-pressed'], 'false');
  state.tagKeys.work = 'work_ai';
  await Promise.all([chip.events.click(), chip.events.click()]);
  assert.deepEqual(writes, [{ id: 42, tags: ['manual', 'work_ai'] }]);
  assert.equal(chip.attrs['aria-pressed'], 'true');
  assert.equal(get('sum-tag-error').hidden, true);
});

test('summary explains why both tools are unavailable without a readable body', async t => {
  const { get, prompts } = await fixture(t, { body: '' });
  assert.equal(get('sum-translate-block').hidden, true);
  assert.equal(get('sum-tools').hidden, true);
  assert.match(get('sum-source-note').textContent, /No readable/);
  await get('reply-tab').events.click();
  await get('reply-generate').events.click();
  await get('sum-translate').events.click();
  assert.equal(get('reply-panel').hidden, true);
  assert.equal(prompts.length, 1);
});

test('blank summary responses skip the secondary model call', async t => {
  t.mock.method(console, 'error', () => {});
  const { get, analyze } = await fixture(t, { summary: '   ' });
  assert.equal(get('sum-body').dataset.phase, 'error');
  assert.equal(analyze.mock.callCount(), 0);
  assert.equal(get('sum-copy').disabled, true);
  assert.match(get('sum-error-hint').textContent, /empty summary/);
});

test('quick selections preserve earlier suggestions and manual labels', async t => {
  const { get, writes } = await fixture(t);
  await Promise.all(get('sum-chips').children.map(chip => chip.events.click()));
  assert.deepEqual(writes.at(-1), { id: 42, tags: ['manual', 'work_ai', 'bill_ai'] });
});

test('a changed port blocks the second call until the user retries with current settings', async t => {
  const replacement = 'https://example.invalid:8989';
  const { get, reads, analyze, summarize } = await fixture(t, {
    onSummary({ state, step }) {
      if (step === 1) state.customBaseUrl = replacement;
      return 'first';
    }
  });
  assert.equal(get('sum-body').dataset.phase, 'error');
  assert.match(get('sum-error-hint').textContent, /access changed/);
  assert.equal(analyze.mock.callCount(), 0);
  assert.equal(summarize.mock.calls[0].arguments[0].requestGuard.signal.aborted, true);
  await get('sum-retry').events.click();
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(summarize.mock.callCount(), 2);
  assert.equal(analyze.mock.callCount(), 1);
  assert.equal(analyze.mock.calls[0].arguments[0].customBaseUrl, replacement);
  assert.deepEqual([...new Set(reads.flat().filter(k => k.endsWith('ApiKey')))], ['customApiKey']);
});

test('temporary key rotation followed by restoration still prevents translation', async t => {
  const { watches, get, prompts } = await fixture(t, { initial: { customApiKey: 'a' } });
  watches.changed({ customApiKey: { oldValue: 'a', newValue: 'b' } }, 'local');
  watches.changed({ customApiKey: { oldValue: 'b', newValue: 'a' } }, 'local');
  await get('sum-translate').events.click();
  assert.match(get('sum-translation-text').textContent, /access changed/);
  assert.equal(get('sum-copy').disabled, false);
  assert.equal(prompts.length, 1);
});

test('revoking access while tags are pending discards the result even if the adapter recovers', async t => {
  const { get, chip } = await fixture(t, { onAnalyze({ watches }) {
    watches.removed({ origins: ['https://example.invalid/*'] });
    return { work: true };
  } });
  assert.equal(chip, undefined);
  assert.equal(get('sum-body').dataset.phase, 'error');
  assert.match(get('sum-error-hint').textContent, /access changed/);
});

test('unrelated settings and grants do not cancel a summary, a model change during translation does', async t => {
  const { get, prompts, watches } = await fixture(t, { onSummary({ state, step }) {
    if (step === 2) state.customModel = 'changed';
    return step === 1 ? 'summary' : 'do not display';
  } });
  watches.removed({ origins: ['https://unrelated.invalid/*'] });
  watches.changed({ customModel: { newValue: 'demo' }, openaiApiKey: { newValue: 'changed' } }, 'local');
  await get('sum-translate').events.click();
  assert.match(get('sum-translation-text').textContent, /access changed/);
  await get('sum-translate').events.click();
  assert.equal(prompts.length, 2);
  assert.equal(get('sum-copy').disabled, false);
});

test('a provider switch between settings reads blocks every outbound call', async t => {
  const { get, prompts, analyze } = await fixture(t, { onRead(state, defaults) {
    if ('customApiKey' in defaults) state.provider = 'openai';
  } });
  assert.match(get('sum-error-hint').textContent, /access changed/);
  assert.equal(prompts.length, 0);
  assert.equal(analyze.mock.callCount(), 0);
});

test('missing configuration reports the invalid field before any message request', async t => {
  const { state, get, prompts, messenger } = await fixture(t, { initial: { customModel: '' } });
  assert.match(get('sum-error-hint').textContent, /Model name/);
  assert.equal(get('sum-subject').textContent, 'Fixture');
  assert.equal(get('sum-from-addr').textContent, 'qa@example.invalid');
  const body = t.mock.method(messenger.messages, 'getFull');
  state.customBaseUrl = 'not an address';
  await get('sum-retry').events.click();
  assert.match(get('sum-error-hint').textContent, /valid URL/);
  state.provider = 'openai';
  await get('sum-retry').events.click();
  assert.match(get('sum-error-hint').textContent, /API key/);
  assert.equal(body.mock.callCount(), 0);
  assert.equal(prompts.length, 0);
});

test('no tag rules skip analysis and an empty translation can be retried', async t => {
  const { analyze, get } = await fixture(t, {
    initial: { customTags: [] },
    onSummary: ({ step }) => ['summary', '  \n', 'translated'][step - 1]
  });
  assert.equal(analyze.mock.callCount(), 0);
  await get('sum-translate').events.click();
  assert.match(get('sum-translation-text').textContent, /empty translation/);
  assert.equal(get('sum-translate').disabled, false);
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated');
});

test('clipboard errors are visible and the next successful write copies only the summary', async t => {
  const { get } = await fixture(t, { summary: 'A\n\nB' });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const writes = [];
  const navigator = { clipboard: { writeText: async value => {
    writes.push(value);
    if (writes.length === 1) throw new Error('no clipboard');
  } } };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  });
  const timers = t.mock.method(globalThis, 'setTimeout', () => {});
  await get('sum-copy').events.click();
  assert.match(get('sum-copy-label').textContent, /Copy failed/);
  await get('sum-translate').events.click();
  await get('sum-copy').events.click();
  assert.deepEqual(writes, ['A\n\nB', 'A\n\nB']);
  assert.match(get('sum-copy-label').textContent, /Copied/);
  timers.mock.calls.at(-1).arguments[0]();
  assert.equal(get('sum-copy-label').textContent, 'Copy summary');
});

test('an open summary changes the target of future translations without regenerating', async t => {
  const { get, watches, prompts, analyze } = await fixture(t);
  watches.changed({ language: { oldValue: 'en', newValue: 'zh-CN' } }, 'local');
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(prompts.length, 1);
  assert.equal(get('sum-text').children[0].textContent, 'summary');
  await get('sum-translate').events.click();
  assert.match(prompts[1], /Simplified Chinese/);
  assert.equal(analyze.mock.callCount(), 1);
});

test('reply and translation can use the original message while the summary is still pending', async t => {
  const wait = Promise.withResolvers();
  const { get, prompts, complete } = await fixture(t, {
    pending: true, body: 'First paragraph\n\nSecond paragraph',
    onSummary: ({ step }) => [wait.promise, 'translated body', 'reply body'][step - 1]
  });
  assert.equal(get('sum-body').dataset.phase, 'loading');
  assert.equal(get('sum-tools').hidden, false);
  assert.equal(get('sum-source-note').hidden, true);
  await get('sum-translate').events.click();
  assert.match(prompts[1], /First paragraph\n\nSecond paragraph/);
  assert.equal(get('sum-translation-text').textContent, 'translated body');
  assert.equal(get('sum-body').attrs['aria-busy'], 'false');
  await get('reply-tab').events.click();
  assert.equal(get('reply-tab').attrs['aria-pressed'], 'true');
  assert.equal(get('reply-actions').hidden, false);
  assert.equal(get('sum-copy').hidden, true);
  assert.equal(prompts.length, 2);
  await get('reply-generate').events.click();
  wait.resolve('summary');
  await complete;
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(get('reply-panel').hidden, false);
  assert.equal(get('reply-draft').value, 'reply body');
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated body');
  assert.equal(prompts.length, 3);
});

test('failed summaries do not block translation, revisiting a translation costs no extra request', async t => {
  const { get, prompts } = await fixture(t, { summary: '' });
  assert.equal(get('sum-body').dataset.phase, 'error');
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated');
  await get('sum-overview-btn').events.click();
  assert.equal(get('sum-translation').hidden, true);
  assert.equal(get('sum-retry').disabled, false);
  await get('sum-translate').events.click();
  assert.equal(prompts.length, 2);
  await get('sum-translate-again').events.click();
  assert.equal(prompts.length, 3);
});

test('draft language follows the current sender, unless the user chose a language', async t => {
  const body = '¿Podemos reunirnos el martes?\n\n> Previous message in English';
  const { get, messenger, prompts } = await fixture(t, { body });
  const identify = t.mock.fn(async () => ({ isReliable: true, languages: [{ language: 'es', percentage: 99 }] }));
  messenger.i18n = { detectLanguage: identify };
  await get('reply-tab').events.click();
  get('reply-instructions').value = '请询问具体时间。';
  assert.equal(identify.mock.callCount(), 0);
  await get('reply-generate').events.click();
  assert.deepEqual(identify.mock.calls[0].arguments, ['¿Podemos reunirnos el martes?']);
  assert.match(prompts[1], /Write in Spanish\.$/);
  get('reply-language').value = 'en';
  await get('reply-generate').events.click();
  assert.equal(identify.mock.callCount(), 1);
  assert.match(prompts[2], /Write in English\.$/);
});

test('changing the model during language detection stops the draft before the request', async t => {
  const wait = Promise.withResolvers();
  const { get, messenger, prompts, watches } = await fixture(t);
  messenger.i18n = { detectLanguage: () => wait.promise };
  await get('reply-tab').events.click();
  const pending = get('reply-generate').events.click();
  watches.changed({ customModel: { oldValue: 'demo', newValue: 'changed' } }, 'local');
  wait.resolve({ isReliable: true, languages: [{ language: 'en', percentage: 100 }] });
  await pending;
  assert.equal(prompts.length, 1);
  assert.equal(get('reply-draft').value, '');
  assert.match(get('reply-status').textContent, /access changed/);
});

test('generation is explicit, bounded, uses native text controls and sends no summary, tags or headers', async t => {
  const body = 'x'.repeat(24000) + 'excluded';
  const { get, prompts, summarize, messenger, writes } = await fixture(t, {
    body, summary: 'model summary',
    onSummary: ({ step }) => step === 1 ? 'model summary' : '  <b>literal</b>\nHello!  '
  });
  messenger.permissions.request = t.mock.fn();
  await get('reply-tab').events.click();
  assert.equal(get('reply-open').hidden, true);
  assert.equal(prompts.length, 1);
  get('reply-tone').value = 'friendly';
  get('reply-language').value = 'zh-CN';
  get('reply-instructions').value = 'Suggest a time';
  await Promise.all([get('reply-generate').events.click(), get('reply-generate').events.click()]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /friendly/);
  assert.match(prompts[1], /Simplified Chinese/);
  assert.match(prompts[1], /Suggest a time/);
  assert.ok(prompts[1].includes('x'.repeat(24000)));
  assert.doesNotMatch(prompts[1], /excluded|model summary|Fixture|Work|Bill/);
  assert.equal(summarize.mock.calls[1].arguments[2], REPLY_SYSTEM);
  assert.equal(summarize.mock.calls[1].arguments[0].requestGuard.timeoutMs, 120000);
  assert.equal(get('reply-draft').value, '<b>literal</b>\nHello!');
  assert.equal(get('reply-settings').open, false);
  assert.equal(get('reply-open').hidden, false);
  assert.equal(messenger.permissions.request.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('edited drafts survive view changes, cancellation, a failed replacement and empty output', async t => {
  const { get, prompts } = await fixture(t, { onSummary: ({ step }) => {
    if (step === 3) throw new Error('private detail');
    return ['summary', 'first draft', null, '  ', 'replacement'][step - 1];
  } });
  await get('reply-tab').events.click();
  const generate = get('reply-generate').events.click;
  await generate();
  const draft = get('reply-draft');
  draft.value = 'user edits';
  draft.events.input();
  await get('sum-overview-btn').events.click();
  assert.equal(get('reply-actions').hidden, true);
  await get('reply-tab').events.click();
  assert.equal(draft.value, 'user edits');
  await generate();
  assert.equal(get('reply-confirm').hidden, false);
  assert.equal(get('reply-actions').hidden, true);
  await generate();
  get('reply-keep').events.click();
  assert.equal(get('reply-confirm').hidden, true);
  assert.equal(prompts.length, 2);
  for (const problem of [/Could not generate/, /empty reply/]) {
    await generate();
    await get('reply-replace').events.click();
    assert.match(get('reply-status').textContent, problem);
    assert.doesNotMatch(get('reply-status').textContent, /private detail/);
    assert.equal(draft.value, 'user edits');
    assert.equal(draft.readOnly, false);
  }
  await generate();
  await get('reply-replace').events.click();
  assert.equal(draft.value, 'replacement');
  assert.equal(get('reply-status').hidden, true);
  assert.equal(prompts.length, 5);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /user edits|first draft/);
});

test('a failed retry with no usable configuration still lets the user recover an edited draft', async t => {
  const { get, state, prompts } = await fixture(t, { summary: '' });
  await get('reply-tab').events.click();
  await get('reply-generate').events.click();
  get('reply-draft').value = 'keep my edits';
  get('reply-draft').events.input();
  await get('sum-overview-btn').events.click();
  state.customModel = '';
  await get('sum-retry').events.click();
  assert.equal(get('sum-body').dataset.phase, 'error');
  assert.equal(get('sum-tools').hidden, false);
  assert.equal(get('sum-translate-block').hidden, true);
  await get('reply-tab').events.click();
  assert.equal(get('reply-panel').hidden, false);
  assert.equal(get('reply-draft').value, 'keep my edits');
  assert.equal(get('reply-copy').disabled, false);
  assert.equal(get('reply-generate').disabled, true);
  assert.equal(prompts.length, 2);
});

test('revoking host access aborts a pending draft and blocks later generation in the old window', async t => {
  const wait = Promise.withResolvers();
  const { get, prompts, watches, summarize } = await fixture(t, {
    onSummary: ({ step }) => step === 1 ? 'summary' : wait.promise
  });
  await get('reply-tab').events.click();
  const pending = get('reply-generate').events.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('reply-generate').disabled, true);
  const signal = summarize.mock.calls[1].arguments[0].requestGuard.signal;
  watches.removed({ permissions: ['compose'] });
  assert.equal(signal.aborted, false);
  watches.removed({ origins: ['https://example.invalid/*'] });
  assert.equal(signal.aborted, true);
  wait.resolve('stale reply');
  await pending;
  assert.equal(get('reply-result').hidden, true);
  assert.equal(get('reply-draft').value, '');
  assert.match(get('reply-status').textContent, /access changed/);
  await get('reply-generate').events.click();
  assert.equal(prompts.length, 2);
});

test('copy and compose use the edited text, and denial or a missing message preserves it', async t => {
  const { get, messenger, prompts } = await fixture(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const writeText = t.mock.fn(async () => {});
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete globalThis.navigator;
  });
  const request = messenger.permissions.request = t.mock.fn(async () => false);
  const beginReply = t.mock.fn(async () => {});
  messenger.compose = { beginReply };
  await get('reply-tab').events.click();
  await get('reply-generate').events.click();
  const draft = get('reply-draft');
  draft.value = '  ';
  draft.events.input();
  assert.equal(get('reply-open').disabled, true);
  assert.equal(get('reply-copy').disabled, true);
  draft.value = 'edited\ntext';
  draft.events.input();
  await get('reply-copy').events.click();
  assert.deepEqual(writeText.mock.calls[0].arguments, [draft.value]);
  assert.equal(request.mock.callCount(), 0);
  const open = get('reply-open').events.click;
  await open();
  assert.match(get('reply-status').textContent, /declined/);
  assert.equal(get('reply-copy').disabled, false);
  request.mock.mockImplementation(async () => true);
  messenger.messages.get = async () => { throw new Error('missing'); };
  await open();
  assert.match(get('reply-status').textContent, /Could not open/);
  assert.equal(beginReply.mock.callCount(), 0);
  messenger.messages.get = async () => ({ folder: { accountId: 'account' } });
  messenger.accounts = { get: async () => ({ identities: [{ id: 'identity' }] }) };
  await Promise.all([open(), open()]);
  assert.equal(beginReply.mock.callCount(), 1);
  assert.deepEqual(beginReply.mock.calls[0].arguments, [42, 'replyToSender', {
    identityId: 'identity', isPlainText: true, plainTextBody: 'edited\ntext'
  }]);
  assert.match(get('reply-status').textContent, /No message was sent/);
  assert.equal(draft.value, 'edited\ntext');
  assert.equal(prompts.length, 2);
});
