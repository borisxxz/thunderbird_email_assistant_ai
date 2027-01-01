import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ENGINES } from '../src/providers/index.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const listener = { addListener() {} };
let serial = 0;

// A synthetic account, an unrelated window and the real background listener.
// No mail, model or storage calls leave this fixture.
async function setup(t, batchAction = 'tag', permissions) {
  let dispatch, toolbar, removed;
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
    async getFull(id) { reads.push(id); return { parts: [], headers: { 'message-id': ['<sample@example.invalid>'] } }; },
    async getHeaders() { return { 'message-id': ['<sample@example.invalid>'] }; },
    async get(id) {
      return { id, accountId: 'account', folder: { id: 'inbox' }, headerMessageId: 'sample@example.invalid',
        tags: writes.find(w => w.id === id)?.tags || [] };
    },
    async update(id, { tags }) { writes.push({ id, tags }); },
    async move(ids, folder) { moves.push({ ids, folder }); },
    async query() { return { messages: [] }; }
  };
  globalThis.messenger = {
    permissions,
    browserAction: { onClicked: { addListener(fn) { toolbar = fn; } } },
    tabs: { onRemoved: { addListener(fn) { removed = fn; } } },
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
    accounts: { list: async () => [{ id: 'account', type: 'none' }] },
    folders: {
      get: async () => ({ accountId: 'account', path: '/Classified' }),
      getFolderCapabilities: async () => ({ canDeleteMessages: true })
    },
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
  return { dispatch, start, settings, messages, writes, moves, reads, queries, toolbar, removed };
}

test('startup retires inherited origins even without a version increase or opening settings', async t => {
  const origins = new Set(['https://*/*', 'http://localhost/*', 'http://*/*']);
  const permissions = {
    getAll: async () => ({ origins: [...origins] }),
    remove: async access => { for (const origin of access.origins) origins.delete(origin); },
    request: t.mock.fn()
  };
  const { reads, writes, moves } = await setup(t, 'tag', permissions);
  await tick();
  assert.deepEqual([...origins], ['http://localhost/*']);
  assert.equal(permissions.request.mock.callCount(), 0);
  assert.deepEqual([reads, writes, moves], [[], [], []]);
});

test('no mail tab in the source window never reads another window’s selection', async t => {
  const { dispatch, queries, reads } = await setup(t);
  const response = await dispatch({ type: 'ea.batch.start', windowId: 1 });
  await tick();
  assert.deepEqual(reads, []);
  assert.deepEqual(queries, [{ windowId: 1 }]);
  assert.equal(response.selectionEmpty, true);
});

test('toolbar panels are reused per window and rebound only by an explicit mail tab click', async t => {
  const { toolbar, removed } = await setup(t);
  const panels = [], updates = [];
  messenger.tabs.create = async data => {
    const tab = { id: panels.length + 30, ...data };
    panels.push(tab);
    return tab;
  };
  messenger.tabs.get = async id => panels.find(tab => tab.id === id);
  messenger.tabs.update = async (id, data) => { updates.push({ id, ...data }); };
  await toolbar({ id: 10, windowId: 1, type: 'mail' });
  await toolbar({ id: 20, windowId: 2, mailTab: true });
  await toolbar({ id: 10, windowId: 1, type: 'mail' });
  await toolbar({ id: 30, windowId: 1, type: 'content' });
  removed(10);
  await toolbar({ id: 11, windowId: 1, type: 'mail' });
  removed(31);
  await toolbar({ id: 20, windowId: 2, mailTab: true });
  assert.deepEqual(panels.map(p => p.url), [
    'popup.html?win=1&tab=10', 'popup.html?win=2&tab=20', 'popup.html?win=2&tab=20'
  ]);
  assert.deepEqual(updates, [
    { id: 30, active: true }, { id: 30, active: true },
    { id: 30, active: true, url: 'popup.html?win=1&tab=11' }
  ]);
});

test('Retry is bound to the failed batch, its mail tab and its original action', async t => {
  const { dispatch, reads, settings } = await setup(t);
  settings.concurrency = 1;
  for (let i = 0; i < 3; i++) {
    PROVIDER_ENGINES.custom.analyze.mock.mockImplementationOnce(async () => { throw new Error('fixture'); }, i);
  }
  const request = { type: 'ea.batch.startWith', windowId: 2, tabId: 20, batchAction: 'tag',
    messages: [9, 10, 11].map(id => ({ id })) };
  await dispatch(request);
  await tick();
  const failed = await dispatch({ type: 'ea.batch.status' });
  assert.equal(failed.phase, 'error');
  assert.deepEqual(failed.source, { windowId: 2, tabId: 20 });
  const retry = { ...request, batchAction: 'move', retryBatchId: failed.batchId };
  for (const change of [{ windowId: 1 }, { tabId: 21 }, { retryBatchId: 77 }]) {
    assert.equal((await dispatch({ ...retry, ...change })).phase, 'error');
  }
  assert.deepEqual(reads, [9, 10, 11]);
  await dispatch(retry);
  await tick();
  const next = await dispatch({ type: 'ea.batch.status' });
  assert.equal(next.phase, 'reviewing');
  assert.equal(next.batchAction, 'tag');
  await dispatch({ type: 'ea.batch.reset', batchId: next.batchId });
  assert.equal((await dispatch(retry)).phase, 'idle');
  assert.deepEqual(reads, [9, 10, 11, 9, 10, 11]);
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

test('a stale panel cannot overwrite, discard or apply edits to the same batch', async t => {
  const { dispatch, start, writes, moves } = await setup(t, 'tag_move');
  const original = await start();
  const edit = { ...original, type: 'ea.batch.review', items: [{ id: 9, tags: [] }] };
  const saved = await dispatch(edit);
  assert.deepEqual(saved.reviewItems[0].tags, []);

  for (const type of ['ea.batch.apply', 'ea.batch.review', 'ea.batch.reset', 'ea.batch.cancel']) {
    const result = await dispatch({ ...original, type });
    assert.equal(result.phase, 'reviewing', type);
    assert.equal(result.reviewConflict, true, type);
    assert.deepEqual(result.reviewItems[0].tags, []);
    assert.equal(result.reviewRevision, saved.reviewRevision);
  }
  assert.deepEqual([writes, moves], [[], []]);
  const done = await dispatch({ ...original, reviewRevision: saved.reviewRevision, items: saved.reviewItems });
  assert.deepEqual([done.phase, done.ok, done.fail, done.moved], ['done', 0, 1, 0]);
  assert.deepEqual([writes, moves], [[], []]);
});

test('a draft is validated as a whole and never admits foreign, repeated or reserved tags', async t => {
  const { dispatch, start, writes, moves } = await setup(t);
  const apply = await start();
  for (const items of [null, [], [{ id: 7, tags: [] }], [{ id: 9, tags: 'classified' }],
    [{ id: 9, tags: ['unknown'] }], [{ id: 9, tags: ['processing_failed'] }],
    [{ id: 9, tags: ['classified', 'classified'] }], [{ id: 9, tags: [] }, { id: 9, tags: [] }]]) {
    const draft = await dispatch({ ...apply, type: 'ea.batch.review', items });
    assert.equal(draft.reviewConflict, true);
    assert.deepEqual(draft.reviewItems[0].tags, ['classified']);
    assert.equal((await dispatch({ ...apply, items })).phase, 'reviewing');
  }
  assert.deepEqual([writes, moves], [[], []]);
});

test('review edits keep analysis failures and the original row numbers', async t => {
  const { dispatch, writes, moves } = await setup(t, 'tag_move');
  const notices = [];
  let savedResult;
  messenger.notifications.create = ({ message }) => notices.push(message);
  messenger.storage.local.set = async data => { if (data.lastBatch) savedResult = data.lastBatch; };
  PROVIDER_ENGINES.custom.analyze.mock.mockImplementationOnce(async () => { throw new Error('fixture'); });
  await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }, { id: 10 }] });
  await tick();
  const before = await dispatch({ type: 'ea.batch.status' });
  const edited = { batchId: before.batchId, reviewRevision: before.reviewRevision, items: [{ id: 10, tags: [] }] };
  const saved = await dispatch({ type: 'ea.batch.review', ...edited });
  assert.equal(saved.reviewRevision, 1);
  assert.equal(saved.reviewItems[0].failed, 'fixture');
  assert.deepEqual(saved.reviewItems[1].tags, []);
  const done = await dispatch({ type: 'ea.batch.apply', ...edited, reviewRevision: saved.reviewRevision });
  assert.deepEqual([done.ok, done.fail, done.analysisFailed, done.moved], [0, 2, 1, 0]);
  assert.deepEqual([done.current, done.total], [2, 2]);
  assert.deepEqual(done.failDetails.map(d => d.n), [1, 2]);
  assert.deepEqual([savedResult.ok, savedResult.fail, savedResult.total], [0, 2, 2]);
  assert.match(notices.at(-1), /0 processed, 0 moved, 2 failed/);
  const stale = await dispatch({ type: 'ea.batch.reset', ...edited, reviewRevision: 1 });
  assert.equal(stale.phase, 'done');
  assert.deepEqual([writes, moves], [[], []]);
});

test('cancelling during analysis counts the prior failure once and ignores the pending result', async t => {
  const { dispatch, reads, settings, writes, moves } = await setup(t);
  settings.concurrency = 1;
  const analyze = PROVIDER_ENGINES.custom.analyze.mock;
  analyze.mockImplementationOnce(async () => { throw new Error('first message'); }, 0);
  analyze.mockImplementationOnce(async () => {
    const { batchId } = await dispatch({ type: 'ea.batch.status' });
    await dispatch({ type: 'ea.batch.cancel', batchId });
    return { classified: true };
  }, 1);
  await dispatch({ type: 'ea.batch.startWith', messages: [9, 10, 11].map(id => ({ id })) });
  await tick();
  const status = await dispatch({ type: 'ea.batch.status' });
  assert.deepEqual([status.phase, status.current, status.ok, status.fail, status.analysisFailed],
    ['cancelled', 1, 0, 1, 1]);
  assert.deepEqual(status.failDetails.map(d => d.n), [1]);
  assert.deepEqual(reads, [9, 10]);
  assert.deepEqual([writes, moves], [[], []]);
});

test('cancelling after a tag write does not start a move, failure marker or next row', async t => {
  const { dispatch, messages, writes, moves } = await setup(t, 'tag_move');
  await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }, { id: 10 }] });
  await tick();
  const { batchId, reviewItems } = await dispatch({ type: 'ea.batch.status' });
  const update = messages.update;
  messages.update = async (id, change) => {
    await update(id, change);
    await dispatch({ type: 'ea.batch.cancel', batchId });
  };
  const result = await dispatch({ type: 'ea.batch.apply', batchId, items: reviewItems });
  assert.deepEqual([result.phase, result.total, result.ok, result.fail], ['cancelled', 2, 0, 2]);
  assert.deepEqual(result.failDetails.map(d => d.n), [1, 2]);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
  assert.deepEqual(moves, []);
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

test('a later move of a different row with the same Message-ID cannot confirm the first timeout', async t => {
  const { dispatch, settings, messages, moves, writes } = await setup(t, 'tag_move');
  settings.maxAttempts = 3;
  const get = messages.get;
  messages.get = async id => {
    if (moves.some(move => move.ids.includes(id))) throw new Error('Message not found');
    return get(id);
  };
  const move = messages.move;
  messages.move = async (ids, folder) => {
    await move(ids, folder);
    if (ids[0] === 9) throw new DOMException('IMAP timeout', 'TimeoutError');
  };
  const other = { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' } };
  messages.query = async () => ({ messages: moves.length < 2 ? [] : [other] });
  await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }, { id: 10 }] });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  const result = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items: review.reviewItems });
  assert.deepEqual(moves.map(move => move.ids), [[9], [10]]);
  assert.deepEqual([result.ok, result.fail, result.moved], [1, 1, 1]);
  assert.deepEqual(result.failDetails.map(detail => detail.n), [1]);
  assert.deepEqual(writes.map(write => write.id), [9, 10]);
});

test('an unconfirmed timeout does not mark a still-visible source while MOVE is in flight', async t => {
  const { dispatch, start, settings, messages, writes } = await setup(t, 'move');
  settings.maxAttempts = 3;
  const move = t.mock.method(messages, 'move', async () => {
    throw new DOMException('IMAP timeout', 'TimeoutError');
  });
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual(writes, []);
});

// A successful messages.update() can reflect local IMAP flags only. These
// cases deliberately keep the local API and the server outcome separate.
async function taggingFixture(t, mode = 'tag') {
  const ctx = await setup(t, mode);
  // Advance the polling delays without changing the IMAP timeout timers.
  const delay = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => ms === 100 ? setImmediate(fn) : delay(fn, ms));
  const { settings } = ctx;
  const saves = [], notices = [];
  messenger.accounts.list = async () => [{ id: 'account', type: 'imap' }, { id: 'other', type: 'imap' }];
  messenger.notifications.create = ({ message }) => notices.push(message);
  messenger.storage.local.get = async defaults => structuredClone({ ...defaults, ...settings });
  messenger.storage.local.set = async values => {
    saves.push(structuredClone(values));
    Object.assign(settings, structuredClone(values));
  };
  return { ...ctx, saves, notices };
}

for (const mode of ['tag', 'tag_move', 'move']) {
  test(`${mode}: distinguish local IMAP checks from server persistence in status and notifications`, async t => {
    const { dispatch, start, settings, messages, writes, moves, notices } = await taggingFixture(t, mode);
    messages.query = async () => ({ messages: moves.length ? [{
      id: 42, folder: { id: 'archive', accountId: 'account' }, headerMessageId: 'sample@example.invalid',
      tags: ['manual', 'classified']
    }] : [] });
    const original = messages.get;
    messages.get = async id => {
      const meta = await original(id);
      return { ...meta, accountId: undefined, folder: { id: 'inbox', accountId: 'account' },
        tags: writes[0]?.tags || ['manual'] };
    };
    const result = await dispatch(await start());
    const tags = mode === 'move' ? 0 : 1;
    assert.deepEqual([result.ok, result.fail, result.imapTagChecks], [1, 0, tags]);
    assert.equal(settings.lastBatch.imapTagChecks, tags);
    assert.equal(result.uncheckedDestinations, 0);
    assert.equal(/IMAP/.test(notices.at(-1)), !!tags);
    assert.deepEqual(writes, tags ? [{ id: 9, tags: ['manual', 'classified'] }] : []);
    assert.equal(settings.noTagFailures, undefined);
  });
}

for (const mode of ['move', 'tag_move']) {
  for (const result of ['accepted', 'rejected', 'timeout', 'cancelled']) {
    test(`cross-account IMAP ${mode} submits once and never infers source removal: ${result}`, async t => {
      const { dispatch, start, settings, messages, writes, moves, notices } = await taggingFixture(t, mode);
      settings.maxAttempts = 3;
      messenger.folders.get = async id => ({ id, accountId: 'other', path: '/Classified' });
      const request = await start();
      const oldGet = messages.get;
      messages.get = async id => {
        if (!moves.length) {
          const current = await oldGet(id);
          return { ...current, accountId: undefined, folder: { id: 'inbox', accountId: 'account' },
            tags: writes[0]?.tags || ['manual'] };
        }
        throw new Error('Message not found');
      };
      const headers = t.mock.method(messages, 'getHeaders');
      messages.query = async ({ folderId }) => ({ messages: moves.length && folderId === 'archive' ? [
        { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive', accountId: 'other' }, tags: ['manual'] }
      ] : [] });
      messages.move = async (ids, folder) => {
        moves.push({ ids, folder });
        if (result === 'rejected') throw new Error('private server text');
        if (result === 'timeout') throw new DOMException('synthetic', 'TimeoutError');
        if (result === 'cancelled') {
          await dispatch({ type: 'ea.batch.cancel', batchId: request.batchId });
          throw new DOMException('synthetic', 'AbortError');
        }
      };
      const state = await dispatch(request);
      assert.equal(state.phase, result === 'cancelled' ? 'cancelled' : 'done');
      assert.deepEqual([state.ok, state.fail, state.moved, state.unconfirmedMoves], [0, 1, 0, 1]);
      assert.equal(state.ok + state.fail, state.total);
      assert.deepEqual([state.imapTagChecks, state.uncheckedDestinations], [0, 0]);
      assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
      assert.deepEqual(writes, mode === 'move' ? [] : [{ id: 9, tags: ['manual', 'classified'] }]);
      assert.equal(headers.mock.callCount(), 0);
      assert.equal(settings.noTagFailures, undefined);
      assert.equal(settings.lastBatch.unconfirmedMoves, 1);
      assert.deepEqual(state.unconfirmedRows, [1]);
      assert.equal('unconfirmedRows' in settings.lastBatch, false);
      assert.equal(state.failDetails[0].n, 1);
      assert.match(state.failDetails[0].reason, result === 'accepted' ? /original/i : /copy/i);
      assert.doesNotMatch(state.failDetails[0].reason, /private|classified|@/);
      if (result === 'accepted') assert.match(state.failDetails[0].reason, /cross-account/);
      assert.match(notices.at(-1), /1 move.*review.*both folders.*number of copies/i);
      assert.doesNotMatch(notices.at(-1), /1 moved|1 failed|private|@|#1|\{rows\}/i);
    });
  }
}

test('a failed cross-account upload cannot be retried even if local queries show an empty destination', async t => {
  const { dispatch, start, settings, messages, writes } = await taggingFixture(t, 'move');
  settings.maxAttempts = 10;
  messenger.folders.get = async () => ({ accountId: 'other' });
  const send = t.mock.method(messages, 'move', async () => { throw new Error('synthetic rejected'); });
  const state = await dispatch(await start());
  assert.equal(send.mock.callCount(), 1);
  assert.deepEqual([state.ok, state.fail, state.unconfirmedMoves, state.moved], [0, 1, 1, 0]);
  assert.deepEqual(writes, []);
});

test('a cross-account move checks deletion rights before sending and distinguishes an unsent command', async t => {
  const { dispatch, start, messages, writes, moves } = await taggingFixture(t, 'move');
  messenger.folders.get = async () => ({ accountId: 'other' });
  messenger.folders.getFolderCapabilities = async () => ({ canDeleteMessages: false });
  const query = t.mock.method(messages, 'query');
  const state = await dispatch(await start());
  assert.deepEqual([state.fail, state.unconfirmedMoves, state.moved], [1, 0, 0]);
  assert.match(state.failDetails[0].reason, /does not allow deletion/);
  assert.deepEqual([writes, moves, query.mock.callCount()], [[], [], 0]);
});

for (const fault of ['lookup error', 'wrong folder', 'no account', 'conflicting source', 'cancel']) {
  test(`the folder account check prevents an unsafe submission after review: ${fault}`, async t => {
    const { dispatch, start, messages, settings, moves, writes } = await taggingFixture(t, 'move');
    settings.maxAttempts = 3;
    const request = await start();
    if (fault === 'conflicting source') {
      messages.get = async id => ({ id, accountId: 'account', folder: { id: 'inbox', accountId: 'other' } });
    }
    messenger.folders.get = async id => {
      if (fault === 'lookup error') throw new Error('server details');
      if (fault === 'cancel') await dispatch({ type: 'ea.batch.cancel', batchId: request.batchId });
      return { id: fault === 'wrong folder' ? 'stale' : id, accountId: fault === 'no account' ? '' : 'other' };
    };
    const status = await dispatch(request);
    assert.deepEqual([status.ok, status.fail, status.moved, status.unconfirmedMoves], [0, 1, 0, 0]);
    assert.equal(status.phase, fault === 'cancel' ? 'cancelled' : 'done');
    if (fault !== 'cancel') assert.match(status.failDetails[0].reason, /verify the folder accounts/i);
    assert.deepEqual([moves, writes], [[], []]);
  });
}

test('missing source metadata uses the actual folder and an unknown account type protects the original', async t => {
  const { dispatch, start, moves, writes, messages } = await taggingFixture(t, 'move');
  const request = await start();
  messenger.accounts.list = async () => { throw new Error('unavailable'); };
  messages.get = async id => ({ id, folder: { id: 'inbox' }, tags: [] });
  const lookups = [];
  messenger.folders.get = async id => {
    lookups.push(id);
    return { id, accountId: id === 'archive' ? 'other' : 'account' };
  };
  const state = await dispatch(request);
  assert.deepEqual(lookups, ['inbox', 'archive']);
  assert.deepEqual([state.unconfirmedMoves, state.moved, moves.length, writes.length], [1, 0, 1, 0]);
});

for (const [source, target, result, confirmed] of [
  ['none', 'imap', 'success', true],
  ['none', 'imap', 'lost reply', false],
  ['pop3', 'imap', 'success', true],
  ['pop3', 'imap', 'lost reply', false],
  ['imap', 'none', 'success', false],
  ['imap', 'pop3', 'success', false],
  ['pop3', 'none', 'success', true]
]) {
  test(`cross-account ${source} to ${target} with ${result} checks the source type and submits once`, async t => {
    const { dispatch, start, messages, settings, writes } = await taggingFixture(t, 'move');
    settings.maxAttempts = 3;
    messenger.accounts.list = async () => [{ id: 'account', type: source }, { id: 'other', type: target }];
    messenger.folders.get = async id => ({ id, accountId: 'other' });
    const move = t.mock.method(messages, 'move', async () => {
      if (result !== 'success') throw new Error('lost reply');
    });
    const state = await dispatch(await start());
    assert.equal(move.mock.callCount(), 1);
    assert.deepEqual([state.ok, state.moved, state.fail, state.unconfirmedMoves],
      confirmed ? [1, 1, 0, 0] : [0, 0, 1, 1]);
    assert.deepEqual(writes, []);
  });
}

test('cancelling a submitted transfer separates the pending row from untouched rows and prevents replay', async t => {
  const { dispatch, settings, messages, writes, notices } = await taggingFixture(t, 'move');
  settings.maxAttempts = 10;
  messenger.folders.get = async id => ({ id, accountId: 'other' });
  await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 21 }, { id: 22 }] });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  const request = { type: 'ea.batch.apply', batchId: review.batchId, items: review.reviewItems };
  const move = t.mock.method(messages, 'move', async () => {
    await dispatch({ type: 'ea.batch.cancel', batchId: review.batchId });
  });
  const state = await dispatch(request);
  assert.equal(state.phase, 'cancelled');
  assert.deepEqual([state.ok, state.fail, state.unconfirmedMoves, state.moved], [0, 2, 1, 0]);
  assert.deepEqual(state.unconfirmedRows, [1]);
  assert.deepEqual(state.failDetails.map(row => row.n), [1, 2]);
  assert.match(notices.at(-1), /Cancelled.*1 failed.*1 move.*review/);
  assert.equal((await dispatch(request)).reviewConflict, true);
  assert.deepEqual(move.mock.calls.map(c => c.arguments[0]), [[21]]);
  assert.deepEqual(writes, []);
});

test('mixed moves keep the review numbers past the failure detail limit, including rows retried before sending', async t => {
  const { dispatch, messages, settings, writes, moves, notices } = await taggingFixture(t, 'move');
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: 90 + i, subject: 'private' + i }));
  settings.maxAttempts = 3;
  await dispatch({ type: 'ea.batch.startWith', messages: rows });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  assert.equal(review.phase, 'reviewing');
  const items = review.reviewItems.map(({ id }, i) => ({ id, tags: i < 9 ? [] : ['classified'] }));
  let retry = true;
  messages.get = async id => {
    if (id === 99 && retry) {
      retry = false;
      throw new Error('transient read failure before any command');
    }
    return { id, folder: { id: 'inbox', accountId: id === 100 ? 'account' : 'other' }, tags: [] };
  };
  const state = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items });
  assert.deepEqual([state.total, state.ok, state.moved, state.fail, state.unconfirmedMoves], [12, 1, 1, 11, 2]);
  assert.deepEqual(moves.map(move => move.ids), [[100], [101], [99]]);
  assert.deepEqual(writes, []);
  assert.equal(state.failDetails.length, 8);
  assert.deepEqual(state.unconfirmedRows, [10, 12]);
  assert.deepEqual((await dispatch({ type: 'ea.batch.status' })).unconfirmedRows, [10, 12]);
  assert.match(notices.at(-1), /1 processed, 1 moved, 9 failed.*2 move.*review/);
  assert.doesNotMatch(notices.at(-1), /#10|private|@/);
});

test('a paused origin can still move once across accounts, without adding a label to either copy', async t => {
  const { dispatch, start, settings, moves, writes } = await taggingFixture(t, 'tag_move');
  settings.noTagAccounts = ['account'];
  messenger.folders.get = async id => ({ id, accountId: 'other' });
  const state = await dispatch(await start());
  assert.deepEqual([state.unconfirmedMoves, state.moved, state.imapTagChecks, state.skippedNotes.length], [1, 0, 0, 1]);
  assert.deepEqual([moves.length, writes], [1, []]);
  assert.equal(settings.noTagFailures, undefined);
});

for (const mode of ['move', 'tag_move']) {
  for (const outcome of ['lost reply', 'duplicate copies', 'cancelled']) {
    test(`same-account IMAP ${mode} needs review after ${outcome}, even with retries enabled`, async t => {
      const { dispatch, start, settings, messages, moves, writes, notices } = await taggingFixture(t, mode);
      settings.maxAttempts = 3;
      const apply = await start();
      const headers = t.mock.method(messages, 'getHeaders');
      const query = t.mock.method(messages, 'query', async ({ folderId }) => ({
        messages: moves.length && folderId === 'archive' && outcome === 'duplicate copies'
          ? [42, 43].map(id => ({ id, headerMessageId: 'sample@example.invalid',
            folder: { id: folderId, accountId: 'account' }, tags: ['manual'] })) : []
      }));
      messages.move = async (ids, folder) => {
        moves.push({ ids, folder });
        if (outcome === 'cancelled') {
          await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
          throw new DOMException('private response', 'AbortError');
        }
        // The original ID can still be visible while a copied message has
        // not reached the destination index. Neither view proves rejection.
        if (outcome === 'lost reply') throw new Error('private server error');
      };
      const result = await dispatch(apply);
      assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
      assert.deepEqual(writes, mode === 'move' ? [] : [{ id: 9, tags: ['classified'] }]);
      assert.equal(headers.mock.callCount(), 0);
      assert.equal(query.mock.callCount(), { cancelled: 1, 'lost reply': 4, 'duplicate copies': 2 }[outcome]);
      assert.equal(result.phase, outcome === 'cancelled' ? 'cancelled' : 'done');
      assert.deepEqual([result.ok, result.fail, result.moved, result.unconfirmedMoves], [0, 1, 0, 1]);
      assert.deepEqual([result.uncheckedDestinations, result.imapTagChecks], [0, 0]);
      assert.deepEqual(result.unconfirmedRows, [1]);
      assert.equal(settings.lastBatch.unconfirmedMoves, 1);
      assert.equal('unconfirmedRows' in settings.lastBatch, false);
      assert.equal(settings.noTagFailures, undefined);
      assert.match(result.failDetails[0].reason, outcome === 'duplicate copies' ? /multiple|more than one/i : /confirm/i);
      assert.doesNotMatch(JSON.stringify(settings.lastBatch), /private|Aborted with status/);
      assert.match(notices.at(-1), /1 move.*both folders.*cop/i);
      assert.doesNotMatch(notices.at(-1), /1 moved|1 failed|cross-account|private|@|#1/i);
    });
  }
}

for (const scenario of ['unique', 'empty', 'paged', 'error', 'existing', 'no Message-ID', 'paused', 'late duplicates']) {
  test(`a successful IMAP request checks the copy count without applying tags: ${scenario}`, async t => {
    const paused = scenario === 'paused';
    const { dispatch, start, settings, messages, moves, writes, notices } =
      await taggingFixture(t, paused ? 'tag_move' : 'move');
    if (paused) settings.noTagAccounts = ['account'];
    if (scenario === 'no Message-ID') messages.getFull = async () => ({ parts: [], headers: {} });
    settings.maxAttempts = 3;
    const apply = await start();
    const headers = t.mock.method(messages, 'getHeaders');
    const candidate = { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' } };
    let polls = 0;
    messages.query = async () => {
      if (!moves.length) return { messages: scenario === 'existing' ? [candidate] : [] };
      polls++;
      if (scenario === 'error') throw new Error('private mailbox path');
      if (scenario === 'empty' || polls === 1) return { messages: [] };
      if (scenario === 'paged') return { id: 'cursor', messages: [candidate] };
      if (scenario === 'late duplicates') return { id: 'cursor', messages: [candidate, { ...candidate, id: 43 }] };
      return { messages: [candidate] };
    };
    const result = await dispatch(apply);
    const multiple = scenario === 'late duplicates';
    const unchecked = !multiple && scenario !== 'unique' && !paused;
    assert.equal(polls, ({ existing: 0, 'no Message-ID': 0, error: 1, empty: 4 })[scenario] ?? 2);
    assert.equal(moves.length, 1);
    assert.deepEqual([writes, headers.mock.callCount()], [[], 0]);
    assert.deepEqual([result.ok, result.moved, result.fail, result.unconfirmedMoves],
      multiple ? [0, 0, 1, 1] : [1, 1, 0, 0]);
    assert.deepEqual([result.imapTagChecks, result.uncheckedDestinations], [0, Number(unchecked)]);
    assert.equal(settings.lastBatch.uncheckedDestinations, Number(unchecked));
    assert.equal(settings.noTagFailures, undefined);
    assert.equal(/duplicate copies.*tags/i.test(notices.at(-1)), unchecked);
    assert.doesNotMatch(notices.at(-1), /private mailbox|checked locally/);
  });
}

test('a lost IMAP reply can be confirmed later without resending or guessing which copy to repair', async t => {
  const { dispatch, start, settings, messages, moves, writes } = await taggingFixture(t, 'tag_move');
  settings.maxAttempts = 3;
  const apply = await start();
  const get = messages.get;
  const copy = { id: 42, headerMessageId: 'sample@example.invalid',
    folder: { id: 'archive', accountId: 'account' }, tags: ['manual'] };
  let refreshed = false;
  messages.move = async (ids, folder) => {
    moves.push({ ids, folder });
    throw new Error('reply lost');
  };
  messages.get = async id => {
    if (id === 42) return { ...copy, tags: writes.find(w => w.id === 42)?.tags || copy.tags };
    if (refreshed) throw new Error('Message not found');
    return get(id);
  };
  messages.query = async ({ folderId }) => {
    const visible = refreshed && folderId === 'archive';
    if (moves.length) refreshed = true;
    return { messages: visible ? [copy] : [] };
  };
  const result = await dispatch(apply);
  assert.deepEqual([result.ok, result.fail, result.moved, result.unconfirmedMoves, result.imapTagChecks], [1, 0, 1, 0, 1]);
  assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }, { id: 42, tags: ['manual', 'classified'] }]);
});

test('preflight retries, a lost reply, new copies and a transfer share one ordered review count', async t => {
  const { dispatch, settings, messages, writes, moves, notices } = await taggingFixture(t, 'move');
  settings.maxAttempts = 3;
  const selections = [11, 12, 13, 14, 15].map(id => ({ id }));
  const header = id => 'message-' + id + '@example.invalid';
  messages.getFull = async id => ({ parts: [], headers: { 'message-id': ['<' + header(id) + '>'] } });
  await dispatch({ type: 'ea.batch.startWith', messages: selections });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  const items = review.reviewItems.map(({ id }) => ({ id, tags: id === 12 ? [] : ['classified'] }));
  let failedRead = false;
  messages.get = async id => {
    if (id === 11 && !failedRead) {
      failedRead = true;
      throw new Error('temporary failure before submission');
    }
    return { id, folder: { id: 'inbox', accountId: id === 14 ? 'other' : 'account' },
      headerMessageId: header(id), tags: ['manual'] };
  };
  messages.move = async ([id]) => {
    moves.push(id);
    if (id === 11 || id === 13) throw new Error('private server error');
  };
  messages.query = async ({ folderId, headerMessageId }) => {
    const sent = moves.find(id => header(id) === headerMessageId);
    if (!sent || sent === 11) return { messages: [] };
    const ids = sent === 13 ? [36, 37] : [44];
    return { messages: ids.map(id => ({ id, headerMessageId, folder: { id: folderId } })) };
  };
  const state = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items });
  assert.deepEqual(moves, [13, 14, 15, 11]);
  assert.deepEqual(writes, []);
  assert.deepEqual([state.total, state.ok, state.fail, state.moved, state.unconfirmedMoves], [5, 1, 4, 1, 3]);
  assert.deepEqual(state.unconfirmedRows, [1, 3, 4]);
  assert.match(state.failDetails.find(d => d.n === 3).reason, /multiple/i);
  assert.equal(settings.lastBatch.unconfirmedMoves, 3);
  assert.equal('unconfirmedRows' in settings.lastBatch, false);
  assert.match(notices.at(-1), /1 processed, 1 moved, 1 failed.*3 move.*review/);
  assert.doesNotMatch(notices.at(-1), /private|@|#1/);
});

test('an unknown account type cannot turn an empty local index into permission to resend', async t => {
  const { dispatch, start, settings, messages, writes } = await taggingFixture(t, 'move');
  settings.maxAttempts = 10;
  messenger.accounts.list = async () => { throw new Error('offline'); };
  const move = t.mock.method(messages, 'move', async () => { throw new Error('temporarily busy'); });
  const result = await dispatch(await start());
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual([result.ok, result.fail, result.moved, result.unconfirmedMoves], [0, 1, 0, 1]);
  assert.deepEqual(writes, []);
});

test('a completed move with an unindexed destination never reports a local tag check for that copy', async t => {
  const { dispatch, start, settings, moves, writes, notices } = await taggingFixture(t, 'tag_move');
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved, moves.length, writes.length], [1, 0, 1, 1, 1]);
  assert.deepEqual([result.imapTagChecks, result.uncheckedDestinations], [0, 1]);
  assert.equal(settings.lastBatch.uncheckedDestinations, 1);
  assert.equal(settings.noTagFailures, undefined);
  assert.match(notices.at(-1), /could not verify.*destination folder.*duplicate copies.*tags/i);
  assert.doesNotMatch(notices.at(-1), /checked locally/);
});

test('a reused tag key cannot apply an unrelated label after review or degrade an account', async t => {
  const { dispatch, start, messages, writes, settings, moves } = await taggingFixture(t, 'tag_move');
  const apply = await start();
  messages.tags.list = async () => [{ key: 'classified', tag: 'Private' }];
  const result = await dispatch(apply);
  assert.deepEqual([result.fail, result.ok], [1, 0]);
  assert.match(result.failDetails[0].reason, /definition/i);
  assert.deepEqual([writes, moves], [[], []]);
  assert.equal(settings.noTagFailures, undefined);
});

test('removing a pre-existing tag never counts as a rejected write', async t => {
  const { dispatch, start, messages, writes, settings } = await taggingFixture(t);
  const apply = await start();
  let reads = 0;
  messages.get = async id => ({ id, accountId: 'account', tags: reads++ ? ['manual'] : ['manual', 'classified'] });
  const result = await dispatch(apply);
  assert.deepEqual([result.fail, result.ok], [1, 0]);
  assert.deepEqual(writes, []);
  assert.equal(settings.noTagFailures, undefined);
});

test('a successful local folder operation does not display an IMAP warning', async t => {
  const { dispatch, start, notices } = await taggingFixture(t);
  messenger.accounts.list = async () => [{ id: 'account', type: 'none' }];
  const result = await dispatch(await start());
  assert.equal(result.imapTagChecks, 0);
  assert.doesNotMatch(notices.at(-1), /IMAP/);
});

test('three retries count one verified missing tag, then skip only that account without rewriting a failure marker', async t => {
  const { dispatch, start, settings, messages, writes, moves, saves } = await taggingFixture(t, 'tag_move');
  Object.assign(settings, { noTagFailures: { account: 2, other: 1 }, maxAttempts: 3 });
  messages.get = async id => ({ id, accountId: 'account', folder: { id: 'inbox' },
    headerMessageId: 'sample@example.invalid', tags: ['manual'] });
  const first = await dispatch(await start());
  assert.deepEqual([first.ok, first.fail, first.moved, first.imapTagChecks], [0, 1, 0, 0]);
  assert.match(first.failDetails[0].reason, /missing/i);
  assert.doesNotMatch(first.failDetails[0].reason, /manual|classified/);
  assert.deepEqual(writes, Array.from({ length: 3 }, () => ({ id: 9, tags: ['manual', 'classified'] })));
  assert.deepEqual(moves, []);
  assert.deepEqual(saves.filter(s => s.noTagFailures || s.noTagAccounts),
    [{ noTagAccounts: ['account'], noTagFailures: { account: 3, other: 1 } }]);
  assert.equal(first.skippedNotes.length, 1);
  const next = await dispatch(await start());
  assert.deepEqual([next.ok, next.fail, next.moved, next.imapTagChecks], [1, 0, 1, 0]);
  assert.equal(next.skippedNotes.length, 1);
  assert.equal(writes.length, 3);
  assert.equal(settings.noTagFailures.account, 3);
});

for (const saveHistory of [true, false]) {
  test(`repeated account skips never crowd out later history warnings (saved: ${saveHistory})`, async t => {
    const { dispatch, settings, messages, writes, moves } = await taggingFixture(t, 'tag_move');
    settings.noTagFailures = { other: 2 };
    messenger.accounts.list = async () => [
      { id: 'account', type: 'imap', identities: [{ email: 'private@qq.com' }] },
      { id: 'other', type: 'imap' }
    ];
    const save = messenger.storage.local.set;
    messenger.storage.local.set = async values => {
      if (!saveHistory && values.noTagFailures) throw new Error('storage unavailable');
      await save(values);
    };
    messages.get = async id => ({ id, accountId: id === 10 ? 'other' : 'account',
      folder: { id: 'archive' }, tags: ['manual'] });
    await dispatch({ type: 'ea.batch.startWith', messages: Array.from({ length: 10 }, (_, i) => ({ id: i + 1 })) });
    await tick();
    const review = await dispatch({ type: 'ea.batch.status' });
    const result = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items: review.reviewItems });
    assert.deepEqual([result.ok, result.fail, result.moved], [9, 1, 0]);
    assert.deepEqual(writes, [{ id: 10, tags: ['manual', 'classified'] }]);
    assert.deepEqual(moves, []);
    assert.deepEqual(result.skippedNotes, settings.lastBatch.skippedNotes);
    assert.equal(result.skippedNotes.length, 3);
    assert.match(result.skippedNotes[0], /QQ/);
    assert.match(result.skippedNotes[1], saveHistory ? /paused/i : /could not save/i);
    assert.match(result.skippedNotes[2], /9 .*already in the target/i);
    assert.doesNotMatch(result.skippedNotes.join(' '), /private|@/);
  });
}

test('a final tag mismatch is counted by account and by row across a mixed batch', async t => {
  const { dispatch, messages, settings, saves, writes } = await taggingFixture(t);
  Object.assign(settings, { noTagFailures: { account: 1, other: 1, previous: 3 }, noTagAccounts: ['previous'] });
  messages.get = async id => ({ id, accountId: id === 11 ? 'other' : 'account', tags: ['manual'] });
  await dispatch({ type: 'ea.batch.startWith', messages: [9, 10, 11].map(id => ({ id })) });
  await tick();
  const review = await dispatch({ type: 'ea.batch.status' });
  const result = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items: review.reviewItems });
  assert.deepEqual([result.fail, result.ok, writes.length], [3, 0, 3]);
  assert.deepEqual(settings.noTagFailures, { account: 3, other: 2, previous: 3 });
  assert.deepEqual(settings.noTagAccounts, ['previous', 'account']);
  assert.equal(saves.filter(s => s.noTagFailures || s.noTagAccounts).length, 1);
});

for (const fault of ['write rejected', 'no original tags', 'no readback', 'definition removed',
  'account changed', 'folder changed', 'Message-ID changed', 'move error']) {
  test(`tag skips need an actual mismatch, never infer one from ${fault}`, async t => {
    const { dispatch, start, messages, writes, settings } = await taggingFixture(t, 'tag_move');
    settings.noTagFailures = { account: 2 };
    const apply = await start();
    const get = messages.get, list = messages.tags.list;
    if (fault === 'write rejected') messages.update = async () => { throw new Error('Tag not applied: unavailable'); };
    if (fault === 'move error') messages.move = async () => { throw new Error('Tag not applied: not a tag failure'); };
    if (fault === 'definition removed') messages.tags.list = async () => writes.length ? [] : list();
    messages.get = async id => {
      const meta = await get(id);
      if (fault === 'no original tags' || (fault === 'no readback' && writes.length)) return { ...meta, tags: null };
      if (fault === 'account changed' && writes.length) return { ...meta, accountId: 'other', tags: ['manual'] };
      if (fault === 'folder changed' && writes.length) return { ...meta, folder: { id: 'different' }, tags: ['manual'] };
      if (fault === 'Message-ID changed' && writes.length) return { ...meta, headerMessageId: 'different@example.invalid', tags: ['manual'] };
      return fault === 'definition removed' ? { ...meta, tags: ['manual'] } : meta;
    };
    const result = await dispatch(apply);
    assert.deepEqual([result.fail, result.moved], [1, 0]);
    assert.deepEqual(settings.noTagFailures, { account: 2 });
    assert.equal(settings.noTagAccounts, undefined);
    if (fault !== 'move error') assert.ok(!writes.some(w => w.tags.includes('processing_failed')));
    if (fault === 'no original tags') assert.deepEqual(writes, []);
  });
}

test('a skipped IMAP account never receives a failure label, even on a rejected move-only action', async t => {
  const { dispatch, start, settings, messages, writes } = await taggingFixture(t, 'move');
  settings.noTagAccounts = ['account'];
  messages.move = async () => { throw new Error('busy'); };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.deepEqual(writes, []);
});

// The destination index can change while Thunderbird fetches the actual
// headers. A stale messages.get(id) can still describe the first candidate.
for (const reply of ['accepted', 'lost']) {
  for (const change of ['duplicate', 'replacement', 'wrong folder', 'gone', 'partial page', 'query error',
    'new manual tags', 'manual tag removed', 'cancel recheck']) {
    test(`before tag repair (MOVE reply ${reply}): ${change}`, async t => {
      const { dispatch, start, messages, moves, writes, settings, notices } = await taggingFixture(t, 'tag_move');
      settings.maxAttempts = 3;
      const apply = await start();
      const copy = { id: 42, headerMessageId: 'sample@example.invalid',
        folder: { id: 'archive', accountId: 'account' }, tags: ['keep', 'manual'] };
      const second = { ...copy, id: 43 };
      let headerRead = false;
      let definitionsRead = false;
      const rechecks = [];
      const targetReads = [];
      const get = messages.get, getHeaders = messages.getHeaders;
      const list = messages.tags.list;
      messages.tags.list = async () => {
        if (headerRead) definitionsRead = true;
        return list();
      };
      messages.move = async (ids, folder) => {
        moves.push({ ids, folder });
        if (reply === 'lost') throw new Error('reply lost');
      };
      messages.getHeaders = async id => {
        assert.equal(id, copy.id);
        headerRead = true;
        return getHeaders(id);
      };
      messages.query = async ({ folderId }) => {
        if (!moves.length || folderId === 'inbox') return { messages: [] };
        if (!headerRead) return { messages: [copy] };
        rechecks.push({ definitionsRead });
        if (change === 'duplicate') return { id: 'cursor', messages: [copy, second] };
        if (change === 'replacement') return { messages: [second] };
        if (change === 'wrong folder') return { messages: [{ ...copy, folder: { id: 'elsewhere' } }] };
        if (change === 'gone') return { messages: [] };
        if (change === 'partial page') return { id: 'cursor', messages: [copy] };
        if (change === 'query error') throw new Error('temporary lookup failure');
        if (change === 'cancel recheck') await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
        return { messages: [copy] };
      };
      const latest = change === 'manual tag removed' ? ['keep'] :
        change === 'new manual tags' ? ['keep', 'manual', 'recent'] : copy.tags;
      messages.get = async id => {
        if (id === 9) {
          if (moves.length) throw new Error('Message not found');
          return get(id);
        }
        targetReads.push(id);
        return { ...copy, tags: writes.find(w => w.id === id)?.tags || latest };
      };
      const result = await dispatch(apply);
      const repaired = ['manual tag removed', 'new manual tags'].includes(change);
      const cancelled = change === 'cancel recheck';
      const unresolved = change === 'duplicate' || (reply === 'lost' && !repaired);
      assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
      assert.deepEqual(writes, [{ id: 9, tags: ['classified'] },
        ...(repaired ? [{ id: 42, tags: [...latest, 'classified'] }] : [])]);
      assert.deepEqual(targetReads, repaired ? [42, 42] : []);
      assert.deepEqual(rechecks, [{ definitionsRead: true }]);
      assert.equal(result.phase, cancelled ? 'cancelled' : 'done');
      assert.deepEqual([result.ok, result.fail, result.moved, result.unconfirmedMoves],
        unresolved ? [0, 1, 0, 1] : [1, 0, 1, 0]);
      assert.deepEqual(result.unconfirmedRows, unresolved ? [1] : []);
      assert.equal(result.uncheckedDestinations, !unresolved && !repaired ? 1 : 0);
      assert.equal(result.imapTagChecks, repaired ? 1 : 0);
      assert.equal(settings.lastBatch.unconfirmedMoves, result.unconfirmedMoves);
      assert.equal(settings.lastBatch.uncheckedDestinations, result.uncheckedDestinations);
      assert.equal(settings.noTagFailures, undefined);
      assert.doesNotMatch(notices.at(-1), /temporary lookup|@/);
      if (change === 'duplicate') assert.match(result.failDetails[0].reason, /multiple/i);
    });
  }
}

// After a lost reply, even an intact copy or a move-only review depends on
// the header read. Older hosts use getFull for that read.
for (const action of ['move', 'tag_move']) {
  test(`a second copy during getFull invalidates late confirmation without tag repair: ${action}`, async t => {
    const { dispatch, start, messages, moves, writes, reads } = await taggingFixture(t, action);
    const apply = await start();
    delete messages.getHeaders;
    const get = messages.get;
    const copy = { ...await get(9), id: 42, folder: { id: 'archive' }, tags: ['classified'] };
    messages.move = async (ids, folder) => {
      moves.push({ ids, folder });
      throw new Error('reply lost');
    };
    messages.get = async id => {
      if (moves.length) throw new Error('Message not found');
      return get(id);
    };
    messages.query = async ({ folderId }) => {
      if (!moves.length || folderId !== 'archive') return { messages: [] };
      return { messages: reads.includes(42) ? [copy, { ...copy, id: 43 }] : [copy] };
    };
    const result = await dispatch(apply);
    assert.deepEqual(reads, [9, 42]);
    assert.deepEqual(result.unconfirmedRows, [1]);
    assert.match(result.failDetails[0].reason, /multiple/i);
    assert.deepEqual([result.ok, result.fail, result.moved, result.imapTagChecks], [0, 1, 0, 0]);
    assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
    assert.deepEqual(writes, action === 'move' ? [] : [{ id: 9, tags: ['classified'] }]);
  });
}

for (const change of ['removed during headers', 'added then removed', 'removed before retry', 'completed manually']) {
  test(`a partially tagged destination respects reviewed tag edits: ${change}`, async t => {
    const { dispatch, start, messages, moves, writes, settings } = await taggingFixture(t, 'tag_move');
    settings.customTags.push({ key: 'chosen', name: 'Chosen', folder: 'archive' });
    const list = messages.tags.list;
    messages.tags.list = async () => [...await list(), { key: 'chosen', tag: 'Chosen' }];
    const apply = await start();
    apply.items[0].tags.push('chosen');
    const copy = { id: 42, headerMessageId: 'sample@example.invalid',
      folder: { id: 'archive', accountId: 'account' } };
    const get = messages.get, getHeaders = messages.getHeaders;
    const completed = change === 'completed manually';
    const retry = change === 'removed before retry';
    if (retry) {
      settings.maxAttempts = 3;
      messages.move = async (ids, folder) => {
        moves.push({ ids, folder });
        throw new Error('reply lost');
      };
    }
    let reads = 0;
    let tags = change === 'added then removed' ? ['manual'] : ['manual', 'chosen'];
    messages.query = async ({ folderId }) => ({
      messages: moves.length && folderId === 'archive' ? [{ ...copy, tags }] : []
    });
    messages.getHeaders = async id => {
      reads++;
      tags = retry || change === 'removed during headers' ? ['manual'] : ['manual', 'chosen'];
      if (retry && reads === 1) throw new Error('temporary header failure');
      return getHeaders(id);
    };
    messages.get = async id => {
      if (id !== 9) return { ...copy, tags: completed ? ['manual', 'classified', 'chosen'] : ['manual'] };
      if (moves.length) throw new Error('Message not found');
      return get(id);
    };
    const result = await dispatch(apply);
    assert.equal(reads, retry ? 2 : 1);
    assert.equal(moves.length, 1);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified', 'chosen'] }]);
    assert.deepEqual([result.ok, result.fail, result.moved, result.unconfirmedMoves], [1, 0, 1, 0]);
    assert.equal(result.uncheckedDestinations, completed ? 0 : 1);
    assert.equal(result.imapTagChecks, completed ? 1 : 0);
    assert.equal(settings.noTagFailures, undefined);
    assert.equal('seenDestinationTags' in settings.lastBatch.reviewItems[0], false);
  });
}

for (const outcome of ['missing', 'rejected', 'different copy', 'delayed', 'paused', 'cancelled',
  'removed after repair', 'removed on another copy', 'manual label removed', 'addition only', 'no old tags']) {
  test(`post-MOVE tag repair is verified without ever replaying a completed move: ${outcome}`, async t => {
    const { dispatch, start, settings, messages, writes, moves } = await taggingFixture(t, 'tag_move');
    settings.maxAttempts = 3;
    if (outcome === 'paused') settings.noTagAccounts = ['other'];
    const apply = await start();
    const get = messages.get, update = messages.update;
    const candidate = { id: 42, headerMessageId: 'sample@example.invalid',
      folder: { id: 'archive', accountId: 'other' }, tags: ['manual'] };
    const listeners = new Set();
    messages.onUpdated = {
      addListener: fn => listeners.add(fn),
      removeListener: fn => listeners.delete(fn)
    };
    let checks = 0;
    messages.query = async () => ({ messages: moves.length ? [candidate] : [] });
    messages.get = async id => {
      if (id !== 42) return get(id);
      if (writes.length === 2) {
        checks++;
        if (outcome === 'different copy') return { ...candidate, headerMessageId: 'changed@example.invalid' };
        if (outcome === 'delayed' && checks === 3) return { ...candidate, tags: writes[1].tags };
      }
      return candidate;
    };
    messages.update = async (id, value) => {
      await update(id, value);
      if (id !== 42) return;
      // Thunderbird can notify an addition even when STORE didn't persist it.
      for (const changed of listeners) {
        if (outcome === 'missing') continue;
        changed(candidate, value, { tags: candidate.tags });
        if (outcome === 'removed after repair') changed(candidate, { tags: candidate.tags }, value);
        if (outcome === 'removed on another copy') changed({ ...candidate, id: 43 }, { tags: [] }, value);
        if (outcome === 'manual label removed') changed(candidate, { tags: ['classified'] }, value);
        if (outcome === 'no old tags') changed(candidate, { tags: candidate.tags });
      }
      if (outcome === 'rejected') throw new Error('Tag not applied: rejected');
      if (outcome === 'cancelled') await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    };
    const result = await dispatch(apply);
    assert.equal(result.phase, outcome === 'cancelled' ? 'cancelled' : 'done');
    assert.deepEqual(moves, [{ ids: [9], folder: 'archive' }]);
    assert.equal(result.moved, 1);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified'] },
      ...(outcome === 'paused' ? [] : [{ id: 42, tags: ['manual', 'classified'] }])]);
    assert.equal(listeners.size, 0);
    assert.equal(checks, { rejected: 0, 'different copy': 1, delayed: 3, paused: 0, cancelled: 0 }[outcome] ?? 5);
    if (outcome === 'delayed' || outcome === 'cancelled') {
      assert.deepEqual([result.ok, result.fail], [1, 0]);
    } else {
      assert.deepEqual([result.ok, result.fail], [0, 1]);
      assert.match(result.failDetails[0].reason, /moved.*destination/i);
    }
    const counted = ['missing', 'removed on another copy', 'manual label removed', 'addition only', 'no old tags'].includes(outcome);
    assert.deepEqual(settings.noTagFailures, counted ? { other: 1 } : undefined,
      'only a verified destination mismatch can count against the receiving IMAP account');
  });
}

for (const otherMissing of [false, true]) {
  test(`a repair readback proves only the keys it actually saw: other missing=${otherMissing}`, async t => {
    const { dispatch, start, settings, messages, writes, moves } = await taggingFixture(t, 'tag_move');
    settings.customTags.push({ key: 'chosen', name: 'Chosen', folder: 'archive' });
    const list = messages.tags.list;
    messages.tags.list = async () => [...await list(), { key: 'chosen', tag: 'Chosen' }];
    const apply = await start();
    apply.items[0].tags.push('chosen');
    const get = messages.get;
    const copy = { ...await get(9), id: 42, folder: { id: 'archive', accountId: 'account' } };
    messages.query = async () => ({ messages: moves.length ? [copy] : [] });
    let checks = 0;
    messages.get = async id => {
      if (id === 9) return get(id);
      if (writes.length < 2) return copy;
      // The first added key disappears before the next read. Only a second
      // key that never appears can count against this account.
      const tags = ++checks === 1 ? ['classified'] : otherMissing ? [] : ['chosen'];
      return { ...copy, tags };
    };
    const result = await dispatch(apply);
    assert.deepEqual([result.moved, result.fail, result.ok, result.imapTagChecks], [1, 1, 0, 0]);
    assert.equal(checks, 5);
    assert.equal(moves.length, 1);
    assert.deepEqual(writes.map(w => w.id), [9, 42]);
    assert.deepEqual(settings.noTagFailures, otherMissing ? { account: 1 } : undefined);
  });
}

test('a failed tag attempt followed by success never increments the account counter', async t => {
  const { dispatch, start, messages, settings, writes } = await taggingFixture(t);
  Object.assign(settings, { maxAttempts: 2, noTagFailures: { account: 2 } });
  messages.get = async id => ({ id, accountId: 'account',
    tags: writes.length === 2 ? writes[1].tags : ['manual'] });
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, writes.length, result.imapTagChecks], [1, 0, 2, 1]);
  assert.deepEqual(settings.noTagFailures, { account: 2 });
  assert.equal(settings.noTagAccounts, undefined);
});

test('a cancelled retry never carries forward the initial tag mismatch', async t => {
  const { dispatch, start, messages, settings, writes } = await taggingFixture(t);
  Object.assign(settings, { maxAttempts: 2, noTagFailures: { account: 2 } });
  const apply = await start();
  const update = messages.update;
  messages.get = async id => ({ id, accountId: 'account', tags: ['manual'] });
  messages.update = async (id, value) => {
    await update(id, value);
    if (writes.length === 2) await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
  };
  const result = await dispatch(apply);
  assert.deepEqual([result.phase, result.fail, writes.length], ['cancelled', 1, 2]);
  assert.deepEqual(settings.noTagFailures, { account: 2 });
  assert.equal(settings.noTagAccounts, undefined);
});

test('reset during application cannot restore the old history when the batch finishes', async t => {
  const { dispatch, start, settings, messages } = await taggingFixture(t);
  Object.assign(settings, { noTagFailures: { account: 2, other: 3 }, noTagAccounts: ['other'] });
  const update = messages.update;
  messages.get = async id => ({ id, accountId: 'account', tags: [] });
  messages.update = async (...args) => {
    await update(...args);
    assert.equal(await dispatch({ type: 'ea.tags.resetDegrade' }), true);
  };
  const result = await dispatch(await start());
  assert.deepEqual([result.phase, result.fail], ['done', 1]);
  assert.deepEqual(settings.noTagFailures, {});
  assert.deepEqual(settings.noTagAccounts, []);
  assert.deepEqual(result.skippedNotes, []);
});

test('a reset queued during a count write is applied last and leaves the batch result intact', async t => {
  const { dispatch, start, settings, messages } = await taggingFixture(t);
  Object.assign(settings, { noTagFailures: { account: 2 } });
  const save = messenger.storage.local.set;
  let reset;
  messenger.storage.local.set = async data => {
    if (data.noTagFailures?.account === 3) {
      reset = dispatch({ type: 'ea.tags.resetDegrade' });
      await tick();
    }
    return save(data);
  };
  messages.get = async id => ({ id, accountId: 'account', tags: [] });
  const result = await dispatch(await start());
  assert.equal(await reset, true);
  assert.deepEqual(settings.noTagFailures, {});
  assert.deepEqual(settings.noTagAccounts, []);
  assert.deepEqual([settings.lastBatch.fail, result.phase], [1, 'done']);
});

test('failed history persistence does not lose the batch or block a later reset', async t => {
  const { dispatch, start, settings, messages } = await taggingFixture(t);
  Object.assign(settings, { noTagFailures: { account: 2 } });
  const save = messenger.storage.local.set;
  messenger.storage.local.set = async data => {
    if (data.noTagFailures?.account === 3) throw new Error('storage unavailable');
    return save(data);
  };
  messages.get = async id => ({ id, accountId: 'account', tags: [] });
  const result = await dispatch(await start());
  assert.deepEqual([result.phase, result.fail, result.ok, settings.lastBatch.fail], ['done', 1, 0, 1]);
  assert.match(result.skippedNotes[0], /could not save/i);
  assert.deepEqual(settings.noTagFailures, { account: 2 });
  assert.equal(await dispatch({ type: 'ea.tags.resetDegrade' }), true);
  assert.deepEqual(settings.noTagFailures, {});
});

for (const ids of [[], ['<sample@example.invalid>', '<another@example.invalid>']]) {
  test(`a reviewed message with ${ids.length} Message-ID headers cannot identify a destination copy`, async t => {
    const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
    messages.getFull = async () => ({ parts: [], headers: { 'message-id': ids } });
    const query = t.mock.method(messages, 'query');
    const read = t.mock.method(messages, 'getHeaders');
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.moved, result.fail], [1, 1, 0]);
    assert.equal(moves.length, 1);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
    assert.equal(query.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
  });
}

for (const scenario of ['different headers', 'timeout', 'unreadable', 'cancelled', 'unchanged', 'legacy host', 'tags intact']) {
  test(`cached summary matches the source but actual headers still matter: ${scenario}`, async t => {
    const { dispatch, start, settings, messages, writes } = await setup(t, 'tag_move');
    settings.maxAttempts = 3;
    const headers = {
      'message-id': ['<sample@example.invalid>'], subject: ['Same size'], from: ['test@example.invalid'],
      to: ['private@example.invalid'], date: ['Wed, 01 Jan 2025 12:00:00 +0000']
    };
    const different = { ...headers, subject: ['Other one'] };
    const full = t.mock.method(messages, 'getFull', async id => ({
      parts: [], headers: id === 9 ? headers : different
    }));
    const apply = await start();
    const get = messages.get;
    const timedOut = scenario === 'timeout';
    const move = t.mock.method(messages, 'move', async () => {
      if (timedOut) throw new DOMException('timeout', 'TimeoutError');
    });
    const fields = { subject: 'Same size', size: 304, headerMessageId: 'sample@example.invalid' };
    const copy = { ...fields, id: 42, folder: { id: 'archive' },
      tags: scenario === 'tags intact' ? ['classified'] : ['manual'] };
    messages.get = async id => {
      if (id !== 9) return { ...copy, tags: writes.find(w => w.id === id)?.tags || copy.tags };
      if (move.mock.callCount()) throw new Error('Message not found');
      return { ...await get(id), ...fields };
    };
    messages.query = async ({ folderId }) => ({
      messages: move.mock.callCount() && folderId === 'archive' ? [copy] : []
    });
    const read = t.mock.fn(async id => {
      assert.equal(id, 42);
      if (scenario === 'unreadable') throw new Error('offline');
      if (scenario === 'cancelled') await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
      if (scenario === 'unchanged') copy.tags.push('recent');
      return scenario === 'different headers' || timedOut ? different : headers;
    });
    if (scenario !== 'legacy host') messages.getHeaders = read;
    else delete messages.getHeaders;
    const result = await dispatch(apply);
    assert.equal(move.mock.callCount(), 1);
    assert.deepEqual([result.ok, result.moved, result.fail], timedOut ? [0, 0, 1] : [1, 1, 0]);
    assert.equal(result.phase, scenario === 'cancelled' ? 'cancelled' : 'done');
    assert.equal(read.mock.callCount(), ['legacy host', 'tags intact'].includes(scenario) ? 0 : 1);
    assert.deepEqual(full.mock.calls.map(c => c.arguments[0]), scenario === 'legacy host' ? [9, 42] : [9]);
    assert.deepEqual(writes, [
      { id: 9, tags: ['classified'] },
      ...(scenario === 'unchanged' ? [{ id: 42, tags: ['manual', 'recent', 'classified'] }] : [])
    ]);
    if (timedOut) assert.match(result.failDetails[0].reason, /could not confirm.*copy/i);
    assert.ok(!JSON.stringify(result).includes('private@example.invalid'));
  });
}

test('a real wait timeout can be confirmed after the original MOVE promise settles late', async t => {
  const { dispatch, start, settings, messages, writes } = await setup(t, 'tag_move');
  settings.maxAttempts = 2;
  const get = messages.get;
  let complete;
  let delivered = false;
  const move = t.mock.method(messages, 'move', () => new Promise(resolve => {
    complete = () => { delivered = true; resolve(); };
  }));
  const delay = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => delay(fn, complete && !delivered && ms === 30000 ? 5 : ms));
  messages.get = async id => {
    if (id === 9 && delivered) throw new Error('Message not found: 9.');
    const meta = await get(id);
    return { ...meta, folder: { id: id === 9 ? 'inbox' : 'archive' },
      tags: id === 9 || meta.tags.length ? meta.tags : ['manual'] };
  };
  const folders = [];
  messages.query = async ({ folderId }) => {
    folders.push(folderId);
    if (complete && !delivered) {
      complete(); // The first destination read was already in progress.
      return { messages: [] };
    }
    return { messages: delivered && folderId === 'archive' ? [await messages.get(42)] : [] };
  };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 1]);
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual(folders, ['archive', 'archive', 'inbox', 'archive', 'archive']);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }, { id: 42, tags: ['manual', 'classified'] }]);
});

for (const when of ['move', 'source', 'source folder']) {
  test(`cancellation during ${when} stops before the next confirmation request`, async t => {
    const { dispatch, start, messages, writes } = await setup(t, 'move');
    const apply = await start();
    const cancel = () => dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    const actions = [];
    messages.get = async id => {
      if (!actions.length) return { id, folder: { id: 'inbox' }, headerMessageId: 'sample@example.invalid' };
      actions.push('source');
      if (when === 'source') await cancel();
      throw new Error('Message not found');
    };
    messages.move = async () => {
      actions.push('move');
      if (when === 'move') await cancel();
      throw new DOMException('wait expired', 'TimeoutError');
    };
    messages.query = async ({ folderId }) => {
      if (actions.length) {
        actions.push(folderId === 'inbox' ? 'source folder' : 'destination');
        if (when === 'source folder') await cancel();
      }
      return { messages: [] };
    };
    const result = await dispatch(apply);
    const order = ['move', 'source', 'source folder'];
    assert.deepEqual(actions, order.slice(0, order.indexOf(when) + 1));
    assert.deepEqual([result.phase, result.ok, result.fail, result.moved], ['cancelled', 0, 1, 0]);
    assert.deepEqual(writes, []);
  });
}

test('a confirmed rejection after the final attempt still marks the original as failed', async t => {
  const { dispatch, start, messages, writes } = await setup(t, 'move');
  messages.move = async () => { throw new Error('temporarily busy'); };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.deepEqual(writes, [{ id: 9, tags: ['processing_failed'] }]);
});

test('a failed batch uses the migrated marker and keeps existing manual tags', async t => {
  const { dispatch, start, messages, writes, settings } = await setup(t, 'move');
  await tick();
  const marker = 'processing_failed_ai2';
  settings.tagKeys = { processing_failed: marker };
  const tags = [
    { key: 'classified', tag: 'Classified' },
    { key: 'processing_failed', tag: 'Private' },
    { key: 'processing_failed_ai', tag: 'Travel' },
    { key: marker, tag: '处理失败' }
  ];
  messages.tags.list = async () => structuredClone(tags);
  messages.tags.create = async (key, tag) => { tags.push({ key, tag }); };
  messenger.storage.local.set = async values => Object.assign(settings, values);
  await dispatch({ type: 'ea.tags.ensure' });
  assert.equal(settings.tagKeys.processing_failed, marker);
  assert.equal(tags.length, 4);
  const read = messages.get;
  messages.get = async id => ({ ...await read(id), tags: ['processing_failed_ai'] });
  messages.move = async () => { throw new Error('temporarily busy'); };
  const apply = await start();
  const review = await dispatch({ type: 'ea.batch.status' });
  assert.equal(review.catalog[marker].reserved, true);
  const result = await dispatch(apply);
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.deepEqual(writes, [{ id: 9, tags: ['processing_failed_ai', marker] }]);
});

for (const [change, override] of [
  ['changed folder', { folder: { id: 'elsewhere' } }],
  ['different header', { headerMessageId: 'other@example.invalid' }],
  ['unreadable tags', { tags: null }]
]) {
  test(`a stale destination read never triggers retagging: ${change}`, async t => {
    const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
    const get = messages.get;
    const copy = { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' } };
    messages.get = async id => id === 9 ? get(id) : { ...copy, tags: ['manual'], ...override };
    messages.query = async () => ({ messages: moves.length ? [copy] : [] });
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 1]);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
  });
}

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

test('a legacy rule mapped to the failure label cannot turn it into a filing destination', async t => {
  const { settings, start, dispatch, writes, moves } = await setup(t, 'tag_move');
  settings.customTags.push({ key: 'legacy_rule', name: 'Processing Failed', folder: 'archive' });
  settings.tagKeys = { processing_failed: 'failure_real', legacy_rule: 'failure_real' };
  const apply = await start();
  const before = await dispatch({ type: 'ea.batch.status' });
  assert.equal(before.catalog.failure_real.reserved, true);
  assert.equal(before.catalog.failure_real.folderId, undefined);
  const rejected = await dispatch({ ...apply, items: [{ id: 9, tags: ['failure_real'] }] });
  assert.equal(rejected.reviewConflict, true);
  assert.deepEqual([writes, moves], [[], []]);
});

function sourceIn(messages, folderId) {
  const get = messages.get;
  messages.get = async id => ({ ...await get(id), folder: { id: folderId, accountId: 'account' } });
}

for (const action of ['tag_move', 'move']) {
  test(`${action}: a message already in its chosen folder is processed without claiming a move`, async t => {
    const { dispatch, start, messages, moves, writes } = await setup(t, action);
    sourceIn(messages, 'archive');
    const queries = t.mock.method(messages, 'query');
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 0]);
    assert.match(result.skippedNotes.join(' '), /already in the target folder/i);
    assert.equal(queries.mock.callCount(), 0);
    assert.deepEqual(moves, []);
    assert.deepEqual(writes, action === 'move' ? [] : [{ id: 9, tags: ['classified'] }]);
  });

  test(`${action}: a folder that forbids deletion cannot silently turn MOVE into COPY`, async t => {
    const { dispatch, start, moves, writes, settings } = await setup(t, action);
    settings.maxAttempts = 3;
    const checks = [];
    messenger.folders.getFolderCapabilities = async id => {
      checks.push(id);
      return { canDeleteMessages: false };
    };
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
    assert.match(result.failDetails[0].reason, /source folder/i);
    assert.deepEqual(checks, ['inbox']);
    assert.deepEqual(moves, []);
    assert.deepEqual(writes, action === 'move' ? [] : [{ id: 9, tags: ['classified'] }]);
  });
}

test('a rejected move rechecks delete rights before retrying and leaves manual tags alone', async t => {
  const { dispatch, start, settings, messages, writes } = await setup(t, 'move');
  settings.maxAttempts = 3;
  let attempts = 0;
  messenger.folders.getFolderCapabilities = async () => ({ canDeleteMessages: attempts === 0 });
  messages.move = async () => {
    attempts++;
    throw new Error('temporarily busy');
  };
  const result = await dispatch(await start());
  assert.equal(attempts, 1);
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.match(result.failDetails[0].reason, /source folder/i);
  assert.deepEqual(writes, []);
});

test('cancelling during a folder capability read prevents the move', async t => {
  const { dispatch, start, moves, writes } = await setup(t, 'move');
  const apply = await start();
  messenger.folders.getFolderCapabilities = async () => {
    await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    return { canDeleteMessages: true };
  };
  const result = await dispatch(apply);
  assert.deepEqual([result.phase, result.ok, result.fail, result.moved], ['cancelled', 0, 1, 0]);
  assert.deepEqual([moves, writes], [[], []]);
});

test('a fast MOVE can finish before Thunderbird indexes the destination headers', async t => {
  const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
  const get = messages.get;
  let polls = 0;
  const copy = { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' } };
  messages.query = async () => ({ messages: moves.length && ++polls >= 3 ? [copy] : [] });
  messages.get = async id => id === 9 ? get(id) : { ...copy, tags: writes.find(w => w.id === id)?.tags || ['manual'] };
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [1, 0, 1]);
  assert.equal(moves.length, 1);
  assert.equal(polls, 4); // two empty polls, the candidate and the pre-repair recheck
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }, { id: 42, tags: ['manual', 'classified'] }]);
});

for (const missing of ['source folder', 'capability API', 'delete flag', 'connection']) {
  test(`missing ${missing} prevents an unverified move and a failure tag`, async t => {
    const { dispatch, start, messages, moves, writes, settings } = await setup(t, 'move');
    settings.maxAttempts = 3;
    if (missing === 'source folder') sourceIn(messages, undefined);
    if (missing === 'capability API') delete messenger.folders.getFolderCapabilities;
    if (missing === 'delete flag') messenger.folders.getFolderCapabilities = async () => ({});
    if (missing === 'connection') messenger.folders.getFolderCapabilities = async () => { throw new Error('offline'); };
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
    assert.match(result.failDetails[0].reason, /could not check/i);
    assert.deepEqual([moves, writes], [[], []]);
  });
}

for (const folder of ['archive', 'auto']) {
  test(`two same-ID rows targeting ${folder} cannot retag even the first visible match`, async t => {
    const { dispatch, settings, messages, writes, moves } = await setup(t, 'tag_move');
    settings.customTags[0].folder = folder;
    messenger.accounts.get = async () => ({ rootFolder: { id: 'root' } });
    messenger.folders.getSubFolders = async () => [{ name: 'Classified', id: 'archive' }];
    const get = messages.get;
    const first = { id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' }, tags: ['manual'] };
    messages.get = async id => id === first.id ? first : get(id);
    messages.query = async () => ({ messages: moves.length ? [first] : [] });
    await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }, { id: 10 }] });
    await tick();
    const review = await dispatch({ type: 'ea.batch.status' });
    assert.ok(!JSON.stringify(review).includes('sample@example.invalid'));
    const result = await dispatch({ type: 'ea.batch.apply', batchId: review.batchId, items: review.reviewItems });
    assert.deepEqual([result.ok, result.fail, result.moved], [2, 0, 2]);
    assert.deepEqual(moves.map(move => move.ids), [[9], [10]]);
    assert.deepEqual(writes.map(write => write.id), [9, 10]);
  });
}

test('an automatic destination is not created when a move would only make a copy', async t => {
  const { dispatch, start, settings, moves, writes } = await setup(t, 'move');
  settings.customTags[0].folder = 'auto';
  messenger.accounts.get = async () => ({ rootFolder: { id: 'root' } });
  messenger.folders.getSubFolders = async () => [];
  messenger.folders.create = t.mock.fn(async () => ({ id: 'created' }));
  messenger.folders.getFolderCapabilities = async () => ({ canDeleteMessages: false });
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.equal(messenger.folders.create.mock.callCount(), 0);
  assert.deepEqual([moves, writes], [[], []]);
});

for (const change of [
  { subject: 'Older copy' }, { author: 'other@example.invalid' },
  { date: new Date('2025-01-01') }, { size: 334 }, { subject: undefined }
]) {
  const field = Object.keys(change)[0];
  const variant = change[field] === undefined ? 'missing' : 'different';
  test(`no tag repair when a late same-ID copy has a ${variant} ${field}`, async t => {
    const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
    const get = messages.get;
    const original = {
      subject: 'Source', author: 'from@example.invalid', date: new Date('2025-05-01'), size: 331
    };
    const moved = {
      ...original, id: 42, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' }, tags: ['manual']
    };
    messages.get = async id => id === 9 ? { ...await get(id), ...original } : { ...moved, ...change };
    messages.query = async () => ({ messages: moves.length ? [moved] : [] });
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.moved, result.fail], [1, 1, 0]);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
  });
}

test('a timeout cannot be confirmed by a different message with the same Message-ID', async t => {
  const { dispatch, start, messages, settings, writes } = await setup(t, 'move');
  settings.maxAttempts = 3;
  const get = messages.get;
  const move = t.mock.method(messages, 'move', async () => { throw new DOMException('timeout', 'TimeoutError'); });
  messages.get = async id => {
    if (move.mock.callCount()) throw new Error('Message not found');
    return { ...await get(id), subject: 'Source' };
  };
  const other = { id: 42, folder: { id: 'archive' }, headerMessageId: 'sample@example.invalid', subject: 'Older copy' };
  messages.query = async ({ folderId }) => ({
    messages: move.mock.callCount() && folderId === 'archive' ? [other] : []
  });
  const result = await dispatch(await start());
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual([result.ok, result.moved, result.fail], [0, 0, 1]);
  assert.deepEqual(writes, []);
});

test('cancelling after MOVE stops polling before another header lookup or tag repair', async t => {
  const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
  const apply = await start();
  let polls = 0;
  messages.query = async () => {
    if (moves.length) {
      polls++;
      await dispatch({ type: 'ea.batch.cancel', batchId: apply.batchId });
    }
    return { messages: [] };
  };
  const result = await dispatch(apply);
  assert.deepEqual([result.phase, result.ok, result.fail, result.moved], ['cancelled', 1, 0, 1]);
  assert.equal(polls, 1);
  assert.equal(moves.length, 1);
  assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
});

for (const [why, change] of [
  ['different size', { size: 99 }],
  ['missing Message-ID', { headerMessageId: undefined }],
  ['missing folder', { folder: undefined }]
]) {
  test(`a conflicting destination query cannot be erased by a later read: ${why}`, async t => {
    const { dispatch, start, messages, moves, writes } = await setup(t, 'tag_move');
    const get = messages.get;
    const moved = { id: 42, folder: { id: 'archive' }, headerMessageId: 'sample@example.invalid', size: 100 };
    messages.query = async () => ({ messages: moves.length ? [{ ...moved, ...change }] : [] });
    messages.get = async id => id === 9 ? { ...await get(id), size: 100 } : { ...moved, tags: ['manual'] };
    const result = await dispatch(await start());
    assert.deepEqual([result.ok, result.moved, result.fail], [1, 1, 0]);
    assert.equal(moves.length, 1);
    assert.deepEqual(writes, [{ id: 9, tags: ['classified'] }]);
  });
}

test('a retry cannot use the same source id after its Message-ID disappears', async t => {
  const { dispatch, start, settings, messages, writes } = await setup(t, 'move');
  settings.maxAttempts = 3;
  const get = messages.get;
  const move = t.mock.method(messages, 'move', async () => { throw new Error('busy'); });
  messages.get = async id => move.mock.callCount() ? { id, folder: { id: 'inbox' }, tags: [] } : get(id);
  const result = await dispatch(await start());
  assert.deepEqual([result.ok, result.fail, result.moved], [0, 1, 0]);
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual(writes, []);
});
