import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_CUSTOM_TAGS, FAILED_TAG } from '../src/core/config.js';

const currentVersion = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).version;
let serial = 0;
function startupFixture(t, initial = {}, initialTags = []) {
  const prior = globalThis.messenger;
  const stored = structuredClone(initial);
  const tags = structuredClone(initialTags);
  const writes = [], navigations = [];
  const request = t.mock.fn(), remove = t.mock.fn(), touchedMail = t.mock.fn();
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected model request'));
  const errors = t.mock.method(console, 'error', () => {});
  const listener = { addListener() {} };
  let dispatch;
  let version = currentVersion;
  globalThis.messenger = {
    storage: { local: {
      async get(defaults) {
        return structuredClone(Object.fromEntries(Object.entries(defaults).map(([key, fallback]) =>
          [key, Object.hasOwn(stored, key) ? stored[key] : fallback])));
      },
      async set(values) {
        writes.push(Object.keys(values));
        Object.assign(stored, structuredClone(values));
      }
    } },
    permissions: { getAll: async () => ({ origins: [] }), request, remove },
    browserAction: { onClicked: listener }, messageDisplayAction: { onClicked: listener },
    tabs: { onRemoved: listener },
    runtime: {
      onMessage: { addListener(handler) { dispatch = handler; } },
      getManifest: () => ({ version }), getURL: file => file
    },
    windows: { create: async ({ type, url }) => navigations.push([type, url]) },
    messages: {
      onNewMailReceived: listener, getFull: touchedMail, update: touchedMail, move: touchedMail,
      tags: {
        list: async () => structuredClone(tags),
        async create(key, tag, color) {
          assert.ok(!tags.some(item => item.key === key || item.tag === tag), 'duplicate tag');
          tags.push({ key, tag, color });
        },
        async update(key, values) { Object.assign(tags.find(item => item.key === key), values); }
      }
    }
  };
  t.after(() => {
    if (prior === undefined) delete globalThis.messenger;
    else globalThis.messenger = prior;
    for (const fn of [request, remove, fetch, touchedMail, errors]) assert.equal(fn.mock.callCount(), 0);
  });

  async function boot(nextVersion = version) {
    version = nextVersion;
    dispatch = null;
    await import('../src/background.js?startup=' + ++serial);
    // Let the real initialization settle without opening options or requesting
    // a tag sync. Both would mask a missing cold-start migration.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof dispatch, 'function');
    assert.equal((await dispatch({ type: 'ea.batch.status' })).phase, 'idle');
  }
  return { boot, stored, tags, navigations, writes, ensure: () => dispatch({ type: 'ea.tags.ensure' }) };
}

test('a blank profile has all default labels before opening options, welcomes once and stays quiet on restart', async t => {
  const { boot, tags, stored, navigations, writes, ensure } = startupFixture(t);
  await boot();
  const defaults = DEFAULT_CUSTOM_TAGS.map(({ key, name, color }) => ({ key, tag: name, color }));
  assert.deepEqual(defaults.map(tag => tag.tag), ['Advertisement', 'Business', 'Service Important']);
  assert.deepEqual(tags.slice(0, 3), defaults);
  assert.equal(tags.length, 4);
  assert.equal(tags[3].key, FAILED_TAG.key);
  assert.deepEqual(stored.tagKeys, Object.fromEntries(tags.map(tag => [tag.key, tag.key])));
  assert.equal(stored.lastSeenVersion, currentVersion);
  assert.equal(stored.provider, undefined);
  assert.equal(stored.autoTag, undefined);
  assert.deepEqual(navigations, [['popup', 'changelog.html']]);

  const before = structuredClone(tags);
  writes.length = 0;
  await boot();
  await Promise.all([ensure(), ensure(), ensure()]);
  assert.deepEqual(writes, []);
  assert.deepEqual(tags, before);
  assert.equal(navigations.length, 1);
});

test('cold start reuses a manual name, avoids key collisions and preserves the complete saved profile', async t => {
  const existing = [
    { key: 'private', tag: 'Business', color: '#A046B8', ordinal: 'preset' },
    { key: 'is_advertise', tag: 'Personal', color: '#990022' },
    { key: 'is_advertise_ai', tag: 'Travel', color: '#778899' }
  ];
  const initial = {
    lastSeenVersion: currentVersion, customTags: DEFAULT_CUSTOM_TAGS.map(tag => ({ ...tag, folder: 'keep' })),
    provider: 'custom', customBaseUrl: 'http://127.0.0.1:1/v1', customModel: 'fixture', customApiKey: 'synthetic',
    noTagFailures: { local: 2 }, batchAction: 'tag_move', autoTag: null, temperature: 0, maxTokens: 123
  };
  const { boot, stored, tags, writes, navigations } = startupFixture(t, {
    ...initial, tagKeys: { is_business: 'obsolete', other: 'existing' }
  }, existing);
  await boot();
  assert.equal(stored.tagKeys.is_business, 'private');
  assert.equal(stored.tagKeys.is_advertise, 'is_advertise_ai2');
  assert.equal(stored.tagKeys.other, 'existing');
  assert.deepEqual(tags.slice(0, existing.length), existing);
  assert.equal(tags.length, existing.length + 3);
  writes.length = 0;
  await boot();
  assert.deepEqual(writes, []);
  assert.deepEqual(navigations, []);
  for (const [key, value] of Object.entries(initial)) assert.deepEqual(stored[key], value, key);
});

test('only an actual version increase shows notes again after the welcome window', async t => {
  const { boot, navigations, stored } = startupFixture(t, { customTags: [] });
  await boot('0.0.28');
  await boot('0.0.28');
  assert.equal(navigations.length, 1);
  await boot('0.0.29');
  await boot('0.0.29');
  assert.equal(navigations.length, 2);
  await boot('0.0.30');
  await boot('0.0.30');
  assert.equal(navigations.length, 3);
  await boot('0.0.31');
  await boot('0.0.31');
  assert.equal(navigations.length, 4);
  await boot(currentVersion);
  await boot(currentVersion);
  assert.deepEqual(navigations, Array(5).fill(['popup', 'changelog.html']));
  assert.equal(stored.lastSeenVersion, currentVersion);
  assert.deepEqual(stored.customTags, []);
  assert.deepEqual(Object.keys(stored.tagKeys), [FAILED_TAG.key]);
});
