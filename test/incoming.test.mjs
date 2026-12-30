import test from 'node:test';
import assert from 'node:assert/strict';
import { incomingHandler } from '../src/core/incoming.js';
import { autoDestination, accessFor, missingPresets, CLASSIC_TAGS } from '../src/core/automation.js';
import { tagsFromAnalysis } from '../src/core/processor.js';
import { PROVIDER_ENGINES } from '../src/providers/index.js';
import { armAbort, triggerAbort, postJson } from '../src/providers/utils.js';

const settings = () => ({ provider: 'custom', customModel: 'demo', customBaseUrl: 'https://example.invalid/v1',
  customTags: [{ name: 'Work', key: 'work' }], tagKeys: { work: 'work_ai' } });
function fixture(t) {
  const state = settings();
  state.autoTag = { ...autoDestination(state), accounts: ['a'] };
  const writes = [], folder = { accountId: 'a' };
  const message = { folder, tags: ['manual'] };
  const api = globalThis.messenger = {
    permissions: { contains: async () => true },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }) } },
    messages: {
      get: async () => message, getFull: async () => ({ headers: {}, parts: [] }),
      tags: { list: async () => [{ key: 'work_ai', tag: 'Work' }] },
      continueList: async () => ({ messages: [{ id: 1 }, { id: 2 }] }),
      update: async (id, changes) => writes.push([id, changes])
    }
  };
  t.after(() => { delete globalThis.messenger; });
  const analyze = t.mock.method(PROVIDER_ENGINES.custom, 'analyze', async () => ({ work: true }));
  const handler = incomingHandler(Promise.resolve(), id => id === 3);
  const run = id => handler(folder, { id, messages: [{ id: 1 }, { id: 3 }] });
  return { run, handler, folder, api, state, message, analyze, writes };
}

test('classic rules are additive and only original prompts imply linked labels', () => {
  assert.equal(missingPresets(CLASSIC_TAGS).length, 0);
  assert.equal(missingPresets([{ key: 'other', name: ' bill ' }]).length, CLASSIC_TAGS.length - 1);
  assert.deepEqual(tagsFromAnalysis({ spf_fail: true }, CLASSIC_TAGS), new Set(['spf_fail', 'tagged', 'is_scam']));
  assert.equal(tagsFromAnalysis({ spf_fail: 'true' }, CLASSIC_TAGS).size, 0);
  assert.deepEqual(tagsFromAnalysis({ spf_fail: true }, [{ key: 'spf_fail' }, { key: 'is_scam' }]), new Set(['spf_fail']));
});
test('limit host grants and automatic destinations', () => {
  assert.deepEqual(accessFor('http://localhost:8080/v1'), { origins: ['http://localhost/*'] });
  for (const url of ['file:///tmp', 'https://*.example.com', 'http://example.com', 'https://me@example.com', 'https://example.com/?key=123']) {
    assert.equal(autoDestination({ ...settings(), customBaseUrl: url }), null);
  }
});
test('only authorized incoming mail is read and tagged once, preserving manual tags', async t => {
  const { run, writes, analyze } = fixture(t);
  await run('next');
  assert.equal(analyze.mock.callCount(), 2);
  assert.deepEqual(writes, [1, 2].map(id => [id, { tags: ['manual', 'work_ai'] }]));
});
test('no model requests when consent, host, account, message or destination fails validation', async t => {
  const { run, api, state, message, analyze } = fixture(t);
  const initial = structuredClone(state);
  for (const override of [{ autoTag: null }, { customModel: 'other' }, { customBaseUrl: 'https://other.invalid' }, { noTagAccounts: ['a'] }]) {
    Object.assign(state, initial, override); await run();
  }
  Object.assign(state, initial); message.junk = true; await run();
  message.junk = false; message.folder = { accountId: 'b' }; await run();
  message.folder = { accountId: 'a' }; api.permissions.contains = async () => false; await run();
  assert.equal(analyze.mock.callCount(), 0);
});
test('do not tag after permission changes, manual renames or deactivation', async t => {
  const { run, state, analyze, writes, api } = fixture(t);
  const list = api.messages.tags.list;
  api.messages.tags.list = async () => [{ key: 'work_ai', tag: 'Renamed' }]; await run();
  api.messages.tags.list = list;
  analyze.mock.mockImplementation(async () => { state.autoTag = null; return { work: true }; });
  await run(); assert.deepEqual(writes, []); assert.equal(analyze.mock.callCount(), 2);
});
test('incoming calls are isolated from batch cancellation and reject redirects and cookies', async t => {
  const { api } = fixture(t);
  armAbort(); triggerAbort();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, opts) => ({ ok: true, json: async () => opts }));
  const request = () => postJson('test', settings().customBaseUrl, {}, {}, 1000, true);
  const opts = await request();
  assert.equal(opts.signal.aborted, false); assert.equal(opts.redirect, 'error'); assert.equal(opts.credentials, 'omit');
  api.permissions.contains = async () => false;
  await assert.rejects(request, /Host access/); assert.equal(fetch.mock.callCount(), 1);
});

test('rotating credentials and re-enabling the same destination invalidates old work', async t => {
  const { run, state, writes, analyze } = fixture(t);
  state.customApiKey = 'fixture-a';
  analyze.mock.mockImplementation(async () => {
    state.customApiKey = 'fixture-b';
    return { work: true };
  });
  await run('next');
  assert.equal(analyze.mock.callCount(), 1);
  assert.deepEqual(writes, []);
  await run();
  assert.deepEqual(writes.map(([id]) => id), [1]);
});

test('incoming events tolerate a duplicate page but stop a stalled cursor', async t => {
  const { run, api, writes } = fixture(t);
  let pages = 0;
  api.messages.continueList = async () => {
    if (++pages > 5) throw new Error('too many pages');
    return { id: 'same', messages: [{ id: pages === 1 ? 1 : 2 }] };
  };
  await run('same');
  assert.deepEqual(writes.map(([id]) => id), [1, 2]);
  assert.equal(pages, 4);
});

test('a page entirely in flight elsewhere does not hide new mail on later pages', async t => {
  const { handler, folder, api, writes, analyze } = fixture(t);
  const pages = [
    { id: 'cursor', messages: [] },
    { messages: [{ id: 1 }, { id: 2 }] }
  ];
  api.messages.continueList = async () => pages.shift();
  analyze.mock.mockImplementationOnce(async () => {
    await handler(folder, { id: 'cursor', messages: [{ id: 1 }] });
    return { work: true };
  });
  await handler(folder, { messages: [{ id: 1 }] });
  assert.deepEqual(writes.map(([id]) => id), [2, 1]);
  assert.equal(analyze.mock.callCount(), 2);
});
