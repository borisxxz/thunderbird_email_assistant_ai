import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ENGINES } from '../src/providers/index.js';

// Drive the real background message listener. A timed-out MOVE is already on
// the server, but its destination entry appears only on the second post-MOVE query.
for (const [folder, batchAction, skipTags, cancel = false] of [
  ['archive', 'move', false],
  ['auto', 'move', false],
  ['archive', 'tag_move', true],
  ['auto', 'tag_move', false],
  ['auto', 'tag_move', false, 'query'],
  ['auto', 'tag_move', false, 'headers']
]) {
  test(`late move: ${folder}, ${batchAction}, skipTags=${skipTags}, cancel=${cancel}`, async t => {
    let dispatch;
    let moves = 0;
    const headerReads = [];
    const queries = [];
    const writes = [];
    const tag = { key: 'classified', name: 'Classified', folder };
    const settings = {
      customTags: [tag], tagKeys: {}, language: 'en', lastSeenVersion: '1.0.0',
      batchAction, maxAttempts: 3, provider: 'custom',
      noTagAccounts: skipTags ? ['account'] : []
    };
    const listener = { addListener() {} };
    const previous = globalThis.messenger;
    t.after(() => {
      if (previous === undefined) delete globalThis.messenger;
      else globalThis.messenger = previous;
    });
    t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network access'));
    t.mock.method(PROVIDER_ENGINES.custom, 'analyze', async () => ({ classified: true }));
    const delay = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => delay(fn, ms === 100 ? 1 : ms));
    globalThis.messenger = {
      browserAction: { onClicked: listener }, tabs: { onRemoved: listener },
      messageDisplayAction: { onClicked: listener },
      runtime: {
        onMessage: { addListener(fn) { dispatch = fn; } },
        getManifest: () => ({ version: '1.0.0' }), getURL: path => path
      },
      notifications: { create() {} },
      storage: { local: { get: async defaults => ({ ...defaults, ...settings }), set: async () => {} } },
      accounts: { list: async () => [], get: async () => ({ rootFolder: { id: 'root' } }) },
      folders: {
        get: async () => ({ accountId: 'account', path: '/Classified' }),
        getFolderCapabilities: async () => ({ canDeleteMessages: true }),
        getSubFolders: async () => [{ name: tag.name, id: 'archive' }]
      },
      messages: {
        tags: { list: async () => [
          { key: tag.key, tag: tag.name }, { key: 'processing_failed', tag: 'Processing Failed' }
        ] },
        getFull: async () => ({ parts: [], headers: { 'message-id': ['<sample@example.invalid>'] } }),
        async getHeaders(id) {
          headerReads.push(id);
          if (cancel === 'headers') await dispatch({ type: 'ea.batch.cancel', batchId: status.batchId });
          return { 'message-id': ['<sample@example.invalid>'] };
        },
        async get(id) {
          if (id === 9 && moves) throw new Error('Message not found');
          return { id, folder: { accountId: 'account', id: id === 9 ? 'inbox' : 'archive' }, headerMessageId: 'sample@example.invalid',
            tags: writes.find(w => w.id === id)?.tags || (id === 10 ? ['manual'] : []) };
        },
        async update(id, { tags }) { writes.push({ id, tags }); },
        async move() {
          moves++;
          throw new DOMException('IMAP timeout', 'TimeoutError');
        },
        async query(filter) {
          queries.push(filter);
          if (!moves || filter.folderId === 'inbox') return { messages: [] };
          if (cancel === 'query' && queries.length === 5) await dispatch({ type: 'ea.batch.cancel', batchId: status.batchId });
          return { messages: queries.length === 3 ? [] : [
            { id: 10, folder: { id: 'archive' }, headerMessageId: 'sample@example.invalid' }
          ] };
        }
      }
    };
    await import(`../src/background.js?test=${folder}-${batchAction}-${cancel}`);
    await dispatch({ type: 'ea.batch.startWith', messages: [{ id: 9 }] });
    await new Promise(resolve => setImmediate(resolve));
    const status = await dispatch({ type: 'ea.batch.status' });
    assert.equal(status.phase, 'reviewing');
    assert.deepEqual(status.reviewItems[0].tags, [tag.key]);
    const result = await dispatch({ type: 'ea.batch.apply', batchId: status.batchId, items: status.reviewItems });
    assert.equal(moves, 1);
    const folders = ['archive', 'inbox', 'archive', 'inbox', 'archive'];
    if (!cancel) folders.push('archive'); // recheck uniqueness after reading the headers
    assert.deepEqual(queries, folders.map(folderId => ({
      folderId, headerMessageId: 'sample@example.invalid'
    })));
    // Without the final lookup a lost reply remains unresolved. Cancellation
    // must not start another read, a repair or a retry.
    assert.deepEqual(headerReads, cancel === 'query' ? [] : [10]);
    assert.deepEqual([result.ok, result.moved, result.fail], cancel ? [0, 0, 1] : [1, 1, 0]);
    assert.deepEqual(result.unconfirmedRows, cancel ? [1] : []);
    assert.equal(result.phase, cancel ? 'cancelled' : 'done');
    assert.deepEqual(writes, batchAction === 'tag_move' && !skipTags ? [
      { id: 9, tags: [tag.key] },
      ...(cancel ? [] : [{ id: 10, tags: ['manual', tag.key] }])
    ] : []);
  });
}
