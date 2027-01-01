import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ENGINES } from '../src/providers/index.js';

function element() {
  return {
    style: {}, dataset: {}, children: [], attrs: {}, events: {},
    classList: { add() {}, remove() {} },
    addEventListener(key, fn) { this.events[key] = fn; },
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return this.attrs[key]; },
    removeAttribute(key) { delete this.attrs[key]; },
    appendChild(node) { this.children.push(node); }
  };
}

async function fixture(t, { body = 'message', summary = 'summary', initial, onSummary, onAnalyze, onRead } = {}) {
  const nodes = {};
  const get = key => nodes[key] ??= element();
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
    permissions: { onRemoved: watch('removed') },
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
  const summarize = t.mock.method(PROVIDER_ENGINES.custom, 'summarize', async (settings, prompt) => {
    prompts.push(prompt);
    if (onSummary) return onSummary({ state, settings, watches, step: prompts.length });
    return prompts.length === 1 ? summary : 'translated';
  });
  const analyze = t.mock.method(PROVIDER_ENGINES.custom, 'analyze', async () =>
    onAnalyze ? onAnalyze({ state, watches }) : { work: true, bill: true });
  for (const [key, value] of Object.entries({ document, messenger, location: { search: '?id=42' } })) {
    const old = globalThis[key];
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
    globalThis[key] = value;
  }
  await import(`../src/summary/summary.js?case=${encodeURIComponent(t.name)}`);
  await document.events.DOMContentLoaded();
  await new Promise(resolve => setImmediate(resolve));
  return { get, state, prompts, reads, watches, analyze, summarize, writes, messenger, chip: get('sum-chips').children[0] };
}

test('summary displays plain text and bounds the summary, suggestions and translation inputs', async t => {
  const { get, prompts, analyze } = await fixture(t, { body: 'x'.repeat(32000) + 'omit-this', summary: 'A\nB\n\n<script>unsafe</script>' });
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(get('sum-body').attrs['aria-busy'], 'false');
  assert.deepEqual(get('sum-text').children.map(n => n.textContent), ['A\nB', '<script>unsafe</script>']);
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated');
  assert.equal(prompts.length, 2);
  for (const text of [...prompts, analyze.mock.calls[0].arguments[1].body]) {
    assert.ok(text.includes('x'.repeat(24000) + '\n…[truncated]'));
    assert.ok(!text.includes('omit-this'));
  }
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

test('summary avoids a dead translate control when the source body is empty', async t => {
  const { get } = await fixture(t, { body: '' });
  assert.equal(get('sum-translate-block').hidden, true);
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
