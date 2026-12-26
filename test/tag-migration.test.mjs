import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureTagsExist } from '../src/core/tags.js';

function fixture(t, initial, settings = {}) {
  const tags = initial.map(tag => ({ ...tag }));
  const stored = { language: 'en', customTags: [], tagKeys: {}, ...settings };
  const writes = [];
  const original = globalThis.messenger;
  t.after(() => {
    if (original === undefined) delete globalThis.messenger;
    else globalThis.messenger = original;
  });
  globalThis.messenger = {
    storage: { local: {
      get: async defaults => ({ ...defaults, ...stored }),
      set: async values => Object.assign(stored, values)
    } },
    messages: { tags: {
      list: async () => tags.map(tag => ({ ...tag })),
      async create(key, name) {
        writes.push(['create', key, name]);
        if (tags.some(tag => tag.key === key)) throw new Error('duplicate tag key');
        tags.push({ key, tag: name });
      },
      async update(key, values) {
        writes.push(['update', key, values.tag]);
        Object.assign(tags.find(tag => tag.key === key), values);
      }
    } }
  };
  return { tags, stored, writes };
}

const failure = { key: 'processing_failed', tag: 'Processing Failed' };
const work = { key: 'work', name: 'Work' };

test('startup recovers from an interrupted migration and reuses an existing manual tag', async t => {
  const { writes, stored } = fixture(t, [failure, { key: 'manual', tag: 'Work' }],
    { customTags: [work], tagMigrationBusy: true });
  await ensureTagsExist();
  assert.equal(stored.tagKeys.work, 'manual');
  assert.deepEqual(writes, []);
});

test('simultaneous migration requests never create the same tag twice', async t => {
  const { writes, stored } = fixture(t, [failure], { customTags: [work] });
  await Promise.all([ensureTagsExist(), ensureTagsExist()]);
  assert.deepEqual(writes, [['create', 'work', 'Work']]);
  assert.equal(stored.tagKeys.work, 'work');
});

test('custom labels survive a collision with the failure tag and its fallback key', async t => {
  const initial = [
    { key: 'processing_failed', tag: 'Processing Failed / keep' },
    { key: 'processing_failed_ai', tag: 'Private' }
  ];
  const { writes, stored, tags } = fixture(t, initial);
  await ensureTagsExist();
  await ensureTagsExist();
  assert.deepEqual(tags.slice(0, 2), initial);
  assert.deepEqual(writes, [['create', 'processing_failed_ai2', 'Processing Failed']]);
  assert.equal(stored.tagKeys.processing_failed, 'processing_failed_ai2');
});

test('a previous language label is updated without changing its real key', async t => {
  const { writes, stored } = fixture(t, [{ key: 'processing_failed', tag: '处理失败' }]);
  await ensureTagsExist();
  assert.deepEqual(writes, [['update', 'processing_failed', 'Processing Failed']]);
  assert.equal(stored.tagKeys.processing_failed, 'processing_failed');
});

test('a failed storage write does not block a later migration retry', async t => {
  const { writes, stored } = fixture(t, [failure], { customTags: [work] });
  const local = globalThis.messenger.storage.local;
  const save = local.set;
  local.set = async () => { throw new Error('temporary storage failure'); };
  await assert.rejects(ensureTagsExist(), /temporary storage failure/);
  local.set = save;
  await ensureTagsExist();
  assert.equal(stored.tagKeys.work, 'work');
  assert.deepEqual(writes, [['create', 'work', 'Work']]);
});
