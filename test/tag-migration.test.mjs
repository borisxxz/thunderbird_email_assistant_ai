import assert from 'node:assert/strict';
import test from 'node:test';
import { initVersionTracking } from '../src/core/updates.js';
import { setLanguage } from '../src/core/i18n.js';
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
      async create(key, name, color) {
        writes.push(['create', key, name]);
        if (tags.some(tag => tag.key === key || tag.tag === name)) throw new Error('duplicate tag');
        tags.push({ key, tag: name, color });
      },
      async update(key, values) {
        writes.push(['update', key, values.tag]);
        if (tags.some(tag => tag.key !== key && tag.tag === values.tag)) throw new Error('duplicate tag');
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

test('a temporarily unreadable tag registry preserves manual mappings and account pauses', async t => {
  const { stored, writes } = fixture(t, [failure, { key: 'manual', tag: 'Work' }], {
    customTags: [work], tagKeys: { work: 'manual' }, noTagAccounts: ['a'], noTagFailures: { a: 3, b: 1 }
  });
  const before = structuredClone(stored);
  const list = messenger.messages.tags.list;
  t.mock.method(console, 'error', () => {});
  messenger.messages.tags.list = async () => { throw new Error('registry unavailable'); };
  await ensureTagsExist();
  assert.deepEqual(stored, before);
  messenger.messages.tags.list = list;
  await ensureTagsExist();
  assert.equal(stored.tagKeys.work, 'manual');
  assert.deepEqual(stored.noTagAccounts, before.noTagAccounts);
  assert.deepEqual(stored.noTagFailures, before.noTagFailures);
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

test('an upgrade and restart preserve folder choices, manual keys and account exceptions', async t => {
  const settings = {
    customTags: [{ ...work, folder: 'archive' }, { key: 'personal', name: 'Personal', folder: 'none' }],
    noTagAccounts: ['fixture'], noTagFailures: { fixture: 3 }, batchAction: 'tag_move'
  };
  const { stored, writes } = fixture(t, [failure, { key: 'manual', tag: 'Work' }], {
    ...structuredClone(settings), lastSeenVersion: '0.0.28', tagKeys: { work: 'manual' }
  });
  globalThis.messenger.runtime = { getManifest: () => ({ version: '0.0.29' }) };
  const startup = () => Promise.all([initVersionTracking(), ensureTagsExist()]);
  assert.deepEqual((await startup())[0], { previous: '0.0.28', current: '0.0.29' });
  assert.equal((await startup())[0], null);
  for (const [key, value] of Object.entries(settings)) assert.deepEqual(stored[key], value);
  assert.equal(stored.tagKeys.work, 'manual');
  assert.deepEqual(writes, [['create', 'personal', 'Personal']]);
});

const occupied = [
  { key: 'processing_failed', tag: 'Manual', color: '#123456' },
  { key: 'processing_failed_ai', tag: 'Another', color: '#654321' }
];

async function syncInChinese() {
  await setLanguage('zh-CN');
  try {
    await Promise.all([ensureTagsExist(), ensureTagsExist()]);
  } finally {
    await setLanguage('en');
  }
}

test('a generated failure tag keeps its fallback key when the language changes twice', async t => {
  const { tags, stored, writes } = fixture(t, occupied);
  await ensureTagsExist();
  const key = stored.tagKeys.processing_failed;
  assert.equal(key, 'processing_failed_ai2');
  const marker = tags.find(tag => tag.key === key);
  marker.color = '#AABBCC';
  marker.ordinal = 'user-order';
  await syncInChinese();
  assert.equal(stored.tagKeys.processing_failed, key);
  assert.equal(marker.tag, '处理失败');
  await ensureTagsExist();
  assert.deepEqual(tags, [...occupied, { key, tag: failure.tag, color: '#AABBCC', ordinal: 'user-order' }]);
  assert.deepEqual(writes, [['create', key, failure.tag], ['update', key, '处理失败'], ['update', key, failure.tag]]);
});

for (const key of ['manual', 'processing_failed', 'processing_failed_ai2']) {
  test(`a reused manual label keeps its name and style after a language change (${key})`, async t => {
    const original = { key, tag: failure.tag, color: '#B71C1C', ordinal: 'private' };
    const { tags, writes, stored } = fixture(t, [original]);
    await ensureTagsExist();
    await syncInChinese();
    assert.equal(stored.tagKeys.processing_failed, key);
    assert.equal(stored.managedFailureTagKey, '');
    assert.deepEqual(tags, [original]);
    assert.deepEqual(writes, []);
  });
}

test('a translated name already in use never redirects the failure marker to a different manual tag', async t => {
  const manual = { key: 'user_cn', tag: '处理失败', color: '#123456' };
  const { tags, stored, writes } = fixture(t, [manual]);
  await ensureTagsExist();
  assert.equal(stored.tagKeys.processing_failed, failure.key);
  await syncInChinese();
  assert.equal(stored.tagKeys.processing_failed, failure.key);
  assert.deepEqual(tags[0], manual);
  assert.deepEqual(writes, [['create', failure.key, failure.tag]]);
});

test('a previously mapped fallback stays usable on upgrade without claiming a manual tag', async t => {
  const key = 'processing_failed_ai2';
  const before = [...occupied, { key, tag: failure.tag, color: '#987654' }];
  const { tags, stored, writes } = fixture(t, before, { tagKeys: { processing_failed: key } });
  await syncInChinese();
  assert.equal(stored.tagKeys.processing_failed, key);
  assert.deepEqual(tags, before);
  assert.deepEqual(writes, []);
});

test('a user rename of a generated marker releases the key without changing that tag back', async t => {
  const { stored, tags } = fixture(t, occupied);
  await ensureTagsExist();
  const first = stored.tagKeys.processing_failed;
  const prior = tags.find(tag => tag.key === first);
  prior.tag = 'Keep this name';
  await ensureTagsExist();
  const next = stored.tagKeys.processing_failed;
  assert.equal(next, 'processing_failed_ai3');
  await syncInChinese();
  assert.equal(prior.tag, 'Keep this name');
  assert.equal(stored.tagKeys.processing_failed, next);
  assert.equal(tags.length, 4);
});

test('failed tag creation leaves a newer mapping in place and still migrates the other tags', async t => {
  const { stored, tags } = fixture(t, [], {
    customTags: [work, { key: 'other', name: 'Other' }],
    tagKeys: { work: 'obsolete' }
  });
  const api = globalThis.messenger.messages.tags;
  const create = api.create;
  const errors = t.mock.method(console, 'error', () => {});
  api.create = async (key, name, color) => {
    if (key !== work.key) return create(key, name, color);
    tags.push({ key: 'manual', tag: name });
    stored.tagKeys = { ...stored.tagKeys, work: 'manual' };
    throw new Error('tag created in another window');
  };
  await ensureTagsExist();
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(stored.tagKeys, { work: 'manual', other: 'other', processing_failed: failure.key });
});

test('failed localization keeps a recovered marker usable and retries the name on the next sync', async t => {
  const marker = { ...failure, tag: '处理失败', color: '#B71C1C' };
  const { stored, tags } = fixture(t, [marker], {
    tagKeys: { processing_failed: 'obsolete' }, managedFailureTagKey: failure.key
  });
  const api = globalThis.messenger.messages.tags;
  const update = api.update;
  const errors = t.mock.method(console, 'error', () => {});
  api.update = async () => { throw new Error('transient error'); };
  await ensureTagsExist();
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(stored.tagKeys.processing_failed, failure.key);
  assert.deepEqual(tags, [marker]);
  api.update = update;
  await ensureTagsExist();
  assert.deepEqual(tags, [{ ...marker, tag: failure.tag }]);
});

test('an owned fallback recovers a lost mapping on language change even if the original key is free', async t => {
  const { stored, tags, writes } = fixture(t, occupied);
  await ensureTagsExist();
  const key = stored.tagKeys.processing_failed;
  tags.splice(0, occupied.length);
  stored.tagKeys = {};
  await syncInChinese();
  assert.equal(stored.tagKeys.processing_failed, key);
  assert.equal(stored.managedFailureTagKey, key);
  assert.equal(tags.length, 1);
  assert.deepEqual(writes, [['create', key, failure.tag], ['update', key, '处理失败']]);
});

test('a legacy mapping alone cannot claim an individually ordered manual label', async t => {
  const manual = { ...failure, color: '#B71C1C', ordinal: 'private' };
  const { stored, tags, writes } = fixture(t, [manual], { tagKeys: { processing_failed: failure.key } });
  await syncInChinese();
  assert.deepEqual(tags, [manual]);
  assert.deepEqual(writes, []);
  assert.equal(stored.managedFailureTagKey, '');
});
