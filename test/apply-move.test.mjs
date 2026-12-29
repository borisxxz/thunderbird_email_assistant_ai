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
  ['auto', 'tag_move', false, true]
]) {
  test(`late move: ${folder}, ${batchAction}, skipTags=${skipTags}, cancel=${cancel}`, async t => {
    let dispatch;
    let moves = 0;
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
        getSubFolders: async () => [{ name: tag.name, id: 'archive' }]
      },
      messages: {
        tags: { list: async () => [
          { key: tag.key, tag: tag.name }, { key: 'processing_failed', tag: 'Processing Failed' }
        ] },
        getFull: async () => ({ parts: [], headers: {} }),
        async get(id) {
          if (id === 9 && moves) throw new Error('Message not found');
          return { id, accountId: 'account', headerMessageId: 'sample@example.invalid',
            tags: id === 10 ? ['manual'] : (writes[0]?.tags || []) };
        },
        async update(id, { tags }) { writes.push({ id, tags }); },
        async move() {
          moves++;
          throw new DOMException('IMAP timeout', 'TimeoutError');
        },
        async query(filter) {
          queries.push(filter);
          if (!moves) return { messages: [] }; // No pre-existing copy.
          if (cancel && queries.length === 3) await dispatch({ type: 'ea.batch.cancel', batchId: status.batchId });
          return { messages: queries.length === 2 ? [] : [{ id: 10 }] };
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
    assert.deepEqual(queries, Array(3).fill({
      folderId: 'archive', headerMessageId: 'sample@example.invalid'
    }));
    assert.deepEqual([result.ok, result.moved, result.fail], [1, 1, 0]);
    assert.equal(result.phase, cancel ? 'cancelled' : 'done');
    assert.deepEqual(writes, batchAction === 'tag_move' && !skipTags ? [
      { id: 9, tags: [tag.key] },
      ...(cancel ? [] : [{ id: 10, tags: ['manual', tag.key] }])
    ] : []);
  });
}
