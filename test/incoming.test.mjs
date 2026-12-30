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
    permissions: { contains: async () => true, request: t.mock.fn() },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }) } },
    messages: {
      get: async () => message, getFull: async () => ({ headers: {}, parts: [] }),
      tags: { list: async () => [{ key: 'work_ai', tag: 'Work' }] },
      continueList: async () => ({ messages: [{ id: 1 }, { id: 2 }] }),
      update: async (id, changes) => writes.push([id, changes])
    }
  };
  t.after(() => {
    delete globalThis.messenger;
    assert.equal(api.permissions.request.mock.callCount(), 0, 'incoming mail must never prompt for access');
  });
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
test('missing opt-in or a denied host stops before reading messages or paging', async t => {
  const { run, state, api, analyze, writes } = fixture(t);
  const get = t.mock.method(api.messages, 'get');
  const full = t.mock.method(api.messages, 'getFull');
  const next = t.mock.method(api.messages, 'continueList');
  const contains = t.mock.method(api.permissions, 'contains', async () => false);
  const consent = state.autoTag;
  delete state.autoTag;
  await run('next');
  assert.equal(contains.mock.callCount(), 0);
  state.autoTag = consent;
  await run('next');
  assert.deepEqual(contains.mock.calls.map(call => call.arguments),
    [[{ origins: ['https://example.invalid/*'] }]]);
  for (const method of [get, full, next, analyze]) assert.equal(method.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});
test('incoming tags ignore manual move modes and tag destinations', async t => {
  const { run, state, api, writes } = fixture(t);
  api.messages.move = t.mock.fn();
  api.folders = { create: t.mock.fn() };
  for (const [mode, folder] of [['move', 'auto'], ['tag_move', 'archive']]) {
    state.batchAction = mode;
    state.customTags[0].folder = folder;
    await run();
  }
  assert.deepEqual(writes, Array.from({ length: 2 }, () => [1, { tags: ['manual', 'work_ai'] }]));
  assert.equal(api.messages.move.mock.callCount(), 0);
  assert.equal(api.folders.create.mock.callCount(), 0);
});
test('revoking the host during the first message lookup blocks the body read', async t => {
  const { run, api, message, analyze, writes } = fixture(t);
  const full = t.mock.method(api.messages, 'getFull');
  api.messages.get = async () => {
    api.permissions.contains = async () => false;
    return message;
  };
  await run();
  assert.equal(full.mock.callCount(), 0);
  assert.equal(analyze.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});
test('a cursor without messages cannot bypass host consent', async t => {
  const { handler, folder, api, analyze } = fixture(t);
  api.permissions.contains = async () => false;
  const next = t.mock.method(api.messages, 'continueList');
  await handler(folder, { id: 'next', messages: [] });
  assert.equal(next.mock.callCount(), 0);
  assert.equal(analyze.mock.callCount(), 0);
});
for (const [change, mutate] of [
  ['revoking host access', (_, api) => { api.permissions.contains = async () => false; }],
  ['disabling automation', state => { state.autoTag = null; }],
  ['switching accounts', state => { state.autoTag.accounts = ['b']; }],
  ['changing ports on the authorized host', state => {
    state.customBaseUrl = 'https://example.invalid:8443/v1';
    state.autoTag = { ...autoDestination(state), accounts: ['a'] };
  }],
  ['switching providers', state => {
    Object.assign(state, { provider: 'ollama', ollamaBaseUrl: state.customBaseUrl, ollamaModel: 'demo' });
    state.autoTag = { ...autoDestination(state), accounts: ['a'] };
  }]
]) {
  test(`${change} drops pending results and stops queued messages`, async t => {
    const { handler, folder, api, state, message, analyze, writes } = fixture(t);
    const full = t.mock.method(api.messages, 'getFull');
    const next = t.mock.method(api.messages, 'continueList');
    analyze.mock.mockImplementation(async () => {
      // Change consent while awaiting the last metadata read before the write.
      api.messages.get = async () => { mutate(state, api); return message; };
      return { work: true };
    });
    await handler(folder, { id: 'next', messages: [{ id: 1 }, { id: 2 }] });
    assert.equal(analyze.mock.callCount(), 1);
    assert.equal(full.mock.callCount(), 1);
    assert.equal(next.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });
}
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
