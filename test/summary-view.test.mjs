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

async function fixture(t, { body = 'message', summary = 'summary' } = {}) {
  const nodes = {};
  const get = key => nodes[key] ??= element();
  const document = Object.assign(element(), {
    documentElement: {}, createElement: element, createElementNS: element,
    createTextNode: text => ({ textContent: text }), getElementById: get
  });
  const state = {
    language: 'en', provider: 'custom', customModel: 'demo', customBaseUrl: 'https://example.invalid',
    tagKeys: { work: 'work_ai', bill: 'bill_ai' },
    customTags: [{ key: 'work', name: 'Work' }, { key: 'bill', name: 'Bill' }]
  };
  const writes = [];
  const messenger = {
    runtime: { sendMessage: async () => {} },
    storage: { local: { get: async defaults => ({ ...defaults, ...state }) } },
    messages: {
      getFull: async () => ({ headers: { subject: ['Fixture'] }, parts: [{ contentType: 'text/plain', body }] }),
      tags: { list: async () => [{ key: 'work_ai', tag: 'Work' }, { key: 'bill_ai', tag: 'Bill' }] },
      get: async () => ({ tags: writes.at(-1)?.tags || ['manual'] }),
      update: async (id, changes) => { writes.push({ id, ...changes }); }
    }
  };
  const prompts = [];
  t.mock.method(PROVIDER_ENGINES.custom, 'summarize', async (_, prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? summary : 'translated';
  });
  const analyze = t.mock.method(PROVIDER_ENGINES.custom, 'analyze', async () => ({ work: true, bill: true }));
  for (const [key, value] of Object.entries({ document, messenger, location: { search: '?id=42' } })) {
    const old = globalThis[key];
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
    globalThis[key] = value;
  }
  await import(`../src/summary/summary.js?case=${encodeURIComponent(t.name)}`);
  await document.events.DOMContentLoaded();
  await new Promise(resolve => setImmediate(resolve));
  return { get, state, prompts, analyze, writes, messenger, chip: get('sum-chips').children[0] };
}

test('summary displays plain text and bounds both summary and translation inputs', async t => {
  const { get, prompts } = await fixture(t, { body: 'x'.repeat(32000) + 'omit-this', summary: 'A\nB\n\n<script>unsafe</script>' });
  assert.equal(get('sum-body').dataset.phase, 'success');
  assert.equal(get('sum-body').attrs['aria-busy'], 'false');
  assert.deepEqual(get('sum-text').children.map(n => n.textContent), ['A\nB', '<script>unsafe</script>']);
  await get('sum-translate').events.click();
  assert.equal(get('sum-translation-text').textContent, 'translated');
  assert.equal(prompts.length, 2);
  for (const text of prompts) {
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
});

test('quick selections preserve earlier suggestions and manual labels', async t => {
  const { get, writes } = await fixture(t);
  await Promise.all(get('sum-chips').children.map(chip => chip.events.click()));
  assert.deepEqual(writes.at(-1), { id: 42, tags: ['manual', 'work_ai', 'bill_ai'] });
});
