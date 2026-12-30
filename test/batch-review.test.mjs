import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ENGINES } from '../src/providers/index.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const listener = { addListener() {} };
let serial = 0;

// A synthetic account, an unrelated window and the real background listener.
// No mail, model or storage calls leave this fixture.
async function setup(t, batchAction = 'tag') {
  let dispatch;
  const tag = { key: 'classified', name: 'Classified', folder: 'archive' };
  const settings = {
    customTags: [tag], tagKeys: {}, language: 'en', lastSeenVersion: '1.0.0',
    batchAction, maxAttempts: 1, provider: 'custom'
  };
  const writes = [], moves = [], reads = [], queries = [];
  const before = globalThis.messenger;
  t.after(() => { if (before) globalThis.messenger = before; else delete globalThis.messenger; });
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network access'));
  t.mock.method(PROVIDER_ENGINES.custom, 'analyze', async () => ({ classified: true }));
  const delay = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => delay(fn, ms === 100 ? 1 : ms));
  const messages = {
    tags: { list: async () => [
      { key: tag.key, tag: tag.name }, { key: 'processing_failed', tag: 'Processing Failed' }
    ] },
    async getFull(id) { reads.push(id); return { parts: [], headers: {} }; },
    async get(id) {
      return { id, accountId: 'account', headerMessageId: 'sample@example.invalid',
        tags: writes.find(w => w.id === id)?.tags || [] };
    },
    async update(id, { tags }) { writes.push({ id, tags }); },
    async move(ids, folder) { moves.push({ ids, folder }); },
    async query() { return { messages: [] }; }
  };
  globalThis.messenger = {
    browserAction: { onClicked: listener }, tabs: { onRemoved: listener },
    mailTabs: {
      async query(filter) { queries.push(filter); return filter.windowId === 1 ? [] : [{ id: 20 }]; },
      async getSelectedMessages() { return { messages: [{ id: 999 }] }; }
    },
    messageDisplayAction: { onClicked: listener },
    runtime: {
      onMessage: { addListener(fn) { dispatch = fn; } },
      getManifest: () => ({ version: '1.0.0' }), getURL: path => path
    },
    notifications: { create() {} },
    storage: { local: { get: async defaults => ({ ...defaults, ...settings }), set: async () => {} } },
    accounts: { list: async () => [] },
    folders: { get: async () => ({ accountId: 'account', path: '/Classified' }) },
    messages
  };
  await import('../src/background.js?review=' + (++serial));
  const start = async () => {
    await dispatch({ type: 'ea.batch.startWith', batchAction, messages: [{ id: 9 }] });
    await tick();
    const review = await dispatch({ type: 'ea.batch.status' });
    assert.equal(review.phase, 'reviewing');
    return { type: 'ea.batch.apply', batchId: review.batchId, items: structuredClone(review.reviewItems) };
  };
  return { dispatch, start, settings, messages, writes, moves, reads, queries };
}

test('no mail tab in the source window never reads another window’s selection', async t => {
  const { dispatch, queries, reads } = await setup(t);
  const response = await dispatch({ type: 'ea.batch.start', windowId: 1 });
  await tick();
  assert.deepEqual(reads, []);
  assert.deepEqual(queries, [{ windowId: 1 }]);
  assert.equal(response.selectionEmpty, true);
});

test('a paginated selection with overlapping IDs is analyzed once per message', async t => {
  const { dispatch, queries, reads, messages } = await setup(t);
  messenger.mailTabs.getSelectedMessages = async id => {
    assert.equal(id, 20);
    return { id: 'page2', messages: [{ id: 9 }] };
  };
  messages.continueList = async id => {
    assert.equal(id, 'page2');
    return { messages: [{ id: 9 }, { id: 10 }] };
  };
  await dispatch({ type: 'ea.batch.start', windowId: 2 });
  await tick();
  assert.deepEqual(queries, [{ windowId: 2 }]);
  assert.deepEqual(reads, [9, 10]);
});

test('a stalled selection fails before analyzing any partial batch', async t => {
  const { dispatch, messages, reads } = await setup(t);
  messenger.mailTabs.getSelectedMessages = async () => ({ id: 'cursor', messages: [{ id: 9 }] });
  let pages = 0;
  messages.continueList = async () => ({ id: ++pages < 4 ? 'cursor' : null, messages: [] });
  await assert.rejects(dispatch({ type: 'ea.batch.start', windowId: 2 }), /pagination stalled/);
  assert.equal(pages, 2);
  assert.deepEqual(reads, []);
});

test('another panel changing the saved action cannot turn a tag-only batch into a move', async t => {
  const { dispatch, start, settings, writes, moves } = await setup(t);
  const apply = await start();
  settings.batchAction = 'move';
  const status = await dispatch(apply);
  assert.equal(status.ok, 1);
  assert.deepEqual(moves, []);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
});

test('an apply is single-flight, including its asynchronous preflight and after completion', async t => {
  const { dispatch, start, moves } = await setup(t, 'move');
  const apply = await start();
  await Promise.all([dispatch(structuredClone(apply)), dispatch(structuredClone(apply))]);
  await dispatch(apply);
  assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
});

test('stale, duplicate and foreign rows cannot write, including a new review of the same ID', async t => {
  const { dispatch, start, writes, moves } = await setup(t, 'move');
  const first = await start();
  await dispatch({ type: 'ea.batch.reset', batchId: first.batchId });
  const next = await start();
  await dispatch(first);
  await dispatch({ ...next, items: [...next.items, ...next.items] });
  await dispatch({ ...next, items: [{ ...next.items[0], id: 17 }] });
  assert.deepEqual(moves, []);
  assert.deepEqual(writes, []);
  assert.equal((await dispatch(next)).moved, 1);
});

test('a cancel from a stale panel cannot interrupt a newer apply', async t => {
  const { dispatch, start } = await setup(t, 'move');
  const first = await start();
  await dispatch({ type: 'ea.batch.reset', batchId: first.batchId });
  const next = await start();
  const applying = dispatch(next);
  await dispatch({ type: 'ea.batch.cancel', batchId: first.batchId });
  const result = await applying;
  assert.deepEqual([result.phase, result.moved], ['done', 1]);
});

test('an older copy in the destination never receives the new tags while a MOVE settles', async t => {
  const { dispatch, start, messages, writes } = await setup(t, 'tag_move');
  messages.query = async () => ({ messages: [{ id: 42 }] });
  const result = await dispatch(await start());
  assert.equal(result.moved, 1);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
});

test('a pre-existing destination copy is insufficient to confirm a timeout', async t => {
  const { dispatch, start, messages, writes } = await setup(t, 'tag_move');
  const get = messages.get;
  messages.query = async () => ({ messages: [{ id: 42 }] });
  messages.move = async () => {
    messages.get = async id => { if (id === 9) throw new Error('Message not found'); return get(id); };
    throw new DOMException('IMAP timeout', 'TimeoutError');
  };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
});

test('cancellation while listing an automatic destination cannot create a folder', async t => {
  const { dispatch, start, settings, moves } = await setup(t, 'move');
  settings.customTags[0].folder = 'auto';
  let creates = 0;
  messenger.accounts.get = async () => ({ rootFolder: { id: 'root' } });
  const apply = await start();
  messenger.folders.getSubFolders = async () => {
    await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    return [];
  };
  messenger.folders.create = async () => { creates++; return { id: 'created' }; };
  const result = await dispatch(apply);
  assert.equal(result.phase, 'cancelled');
  assert.equal(creates, 0);
  assert.deepEqual(moves, []);
});

test('cancellation during the failure-tag read prevents a subsequent tag write', async t => {
  const { dispatch, start, settings, messages, writes } = await setup(t, 'move');
  settings.customTags[0].folder = 'none';
  const apply = await start();
  messages.get = async () => {
    await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    return { id: 9, tags: ['manual'] };
  };
  const result = await dispatch(apply);
  assert.equal(result.phase, 'cancelled');
  assert.deepEqual(writes, []);
});

test('a manual tag added during the IMAP delay survives the tag write', async t => {
  const { dispatch, start, messages, writes } = await setup(t);
  const apply = await start();
  let tags = [];
  const delay = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms === 100) tags = ['manual'];
    return delay(fn, ms);
  });
  messages.get = async () => ({ id: 9, accountId: 'account', tags: writes[0]?.tags || tags });
  await dispatch(apply);
  assert.deepEqual(writes, [{ id: 9, tags: ['manual', 'classified'] }]);
});

for (const mode of ['tag', 'tag_move']) {
  test(`${mode}: unsupported tagging without a move target is a failure, with no tag writes`, async t => {
    const { dispatch, start, settings, moves, writes } = await setup(t, mode);
    settings.maxAttempts = 2;
    settings.customTags[0].folder = 'none';
    messenger.accounts.list = async () => [{ id: 'account', identities: [{ email: 'fixture@qq.com' }] }];
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
    assert.match(result.failDetails[0].reason, /QQ/);
    assert.doesNotMatch(result.failDetails[0].reason, /archiving/);
    if (mode === 'tag_move') assert.match(result.failDetails[0].reason, /no target folder/i);
    assert.deepEqual(moves, []);
    assert.deepEqual(writes, []);
  });
}

test('learned tag skip with the last reviewed tag removed cannot report success', async t => {
  const { dispatch, start, settings, moves, writes } = await setup(t, 'tag_move');
  settings.noTagAccounts = ['account'];
  const apply = await start();
  apply.items[0].tags = [];
  const result = await dispatch(apply);
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.match(result.failDetails[0].reason, /no target folder/i);
  assert.deepEqual(moves, []);
  assert.deepEqual(writes, []);
});

test('a tag-only target in combined mode succeeds when the tag persists', async t => {
  const { dispatch, start, settings, moves, writes } = await setup(t, 'tag_move');
  settings.customTags[0].folder = 'none';
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 0]);
  assert.deepEqual(moves, []);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
});

test('a retried fallback move reports one skip and one successful move', async t => {
  const { dispatch, start, settings, messages, moves, writes } = await setup(t, 'tag_move');
  settings.noTagAccounts = ['account'];
  settings.maxAttempts = 2;
  const move = messages.move;
  let attempts = 0;
  messages.move = async (...args) => {
    if (++attempts === 1) throw new Error('temporarily busy');
    return move(...args);
  };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 1]);
  assert.equal(result.skippedNotes.length, 1);
  assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
  assert.deepEqual(writes, []);
});

for (const mode of ['tag', 'tag_move', 'move']) {
  test(`${mode}: removing every suggestion leaves existing manual tags untouched`, async t => {
    const { dispatch, start, settings, messages, moves, writes } = await setup(t, mode);
    settings.maxAttempts = 3;
    const apply = await start();
    apply.items[0].tags = [];
    const reads = [];
    messages.get = async id => { reads.push(id); return { id, accountId: 'account', tags: ['manual'] }; };
    const result = await dispatch(apply);
    assert.deepEqual([result.phase, result.total, result.ok, result.fail, result.moved], ['done', 1, 0, 1, 0]);
    assert.match(result.failDetails[0].reason, /no tags/i);
    assert.deepEqual(writes, []);
    assert.deepEqual(moves, []);
    assert.deepEqual(reads, []);
  });
}

test('an empty row stays in the totals without interfering with another reviewed message', async t => {
  const { dispatch, writes, moves } = await setup(t, 'tag_move');
  await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }, { id: 10 }] });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  const items = structuredClone(review.reviewItems);
  items[0].tags = [];
  const result = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items });
  assert.deepEqual([result.total, result.current, result.ok, result.fail, result.moved], [2, 2, 1, 1, 1]);
  assert.deepEqual(result.failDetails.map(detail => detail.n), [1]);
  assert.deepEqual(writes, [{ id: 10, tags: ['classified'] }]);
  assert.deepEqual(moves, [{ ids: [10], folder: 'archive' }]);
});
