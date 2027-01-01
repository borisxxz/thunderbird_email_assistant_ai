import test from 'node:test';
import assert from 'node:assert/strict';
import { accessFor } from '../src/core/automation.js';
import { hasHostAccess, retireLegacyHosts } from '../src/core/host-access.js';
import { listModels, testConnection } from '../src/core/connection.js';
import { PROVIDERS, providerEndpoint } from '../src/core/config.js';
import { PROVIDER_ENGINES } from '../src/providers/index.js';
import { postJson } from '../src/providers/utils.js';

const legacy = ['http://*/*', 'https://*/*'];
const host = 'https://example.invalid/*';
const provider = { provider: 'custom', customBaseUrl: 'https://example.invalid:8443/v1', customModel: 'fixture' };
const access = accessFor(provider.customBaseUrl);

function fixture(t, initial) {
  const before = globalThis.messenger;
  const grants = new Set(initial);
  const permissions = {
    getAll: async () => ({ origins: [...grants], permissions: ['messagesRead', 'storage'] }),
    // A broad grant also makes contains() return true in Thunderbird.
    contains: async ({ origins }) => origins.every(origin =>
      grants.has(origin) || grants.has(new URL(origin).protocol + '//*/*')),
    remove: t.mock.fn(async ({ origins }) => {
      for (const origin of origins) grants.delete(origin);
      return true;
    }),
    request: t.mock.fn()
  };
  globalThis.messenger = { permissions };
  t.after(() => {
    if (before) globalThis.messenger = before;
    else delete globalThis.messenger;
    assert.equal(permissions.request.mock.callCount(), 0, 'checks and migration must never prompt');
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, json: async () => ({ data: [{ id: 'fixture' }] })
  }));
  return { grants, permissions, fetch };
}

async function expectBlocked(fetch) {
  await assert.rejects(postJson('fixture', provider.customBaseUrl, {}, {}), /Host access/);
  await assert.rejects(testConnection(provider), /Host access/);
  await assert.rejects(listModels(provider), /Host access/);
  assert.equal(fetch.mock.callCount(), 0);
}

test('inherited all-sites access cannot authorize any request before or after cleanup', async t => {
  const { permissions, fetch } = fixture(t, legacy);
  assert.equal(await permissions.contains(access), true);
  await expectBlocked(fetch);
  assert.equal(await retireLegacyHosts(), true);
  assert.equal(await permissions.contains(access), false);
  await expectBlocked(fetch);
  assert.deepEqual(permissions.remove.mock.calls.map(call => call.arguments), [[{ origins: legacy }]]);
});

test('only the granted legacy patterns are removed, even when cleanup runs again', async t => {
  const keep = [host, 'http://localhost/*', 'https://other.invalid/*'];
  const { grants, permissions } = fixture(t, [...keep, legacy[0]]);
  assert.equal(await hasHostAccess(access), false);
  assert.equal(await retireLegacyHosts(), true);
  assert.equal(await retireLegacyHosts(), true);
  assert.deepEqual(permissions.remove.mock.calls.map(call => call.arguments), [[{ origins: [legacy[0]] }]]);
  assert.deepEqual([...grants], keep);
  assert.equal(await hasHostAccess(access), true);
});

test('a failed removal or stale readback blocks requests until a successful retry', async t => {
  const { permissions, fetch } = fixture(t, [...legacy, host]);
  const remove = permissions.remove;
  for (const broken of [async () => { throw new Error('unavailable'); }, async () => true]) {
    permissions.remove = broken;
    assert.equal(await retireLegacyHosts(), false);
    await expectBlocked(fetch);
  }
  permissions.remove = remove;
  assert.equal(await retireLegacyHosts(), true);
  assert.equal(await hasHostAccess(access), true);
});

test('missing or unreadable permission data never falls back to network access', async t => {
  const { permissions, fetch } = fixture(t, [host]);
  for (const getAll of [undefined, async () => ({}), async () => { throw new Error('unavailable'); }]) {
    permissions.getAll = getAll;
    assert.equal(await retireLegacyHosts(), false);
    await expectBlocked(fetch);
  }
  assert.equal(permissions.remove.mock.callCount(), 0);
  delete globalThis.messenger;
  await expectBlocked(fetch);
});

test('a concrete grant covers the same scheme and hostname until revoked', async t => {
  const { permissions, grants, fetch } = fixture(t, [host]);
  assert.equal(await retireLegacyHosts(), true);
  assert.equal(permissions.remove.mock.callCount(), 0);
  assert.equal(await hasHostAccess(accessFor('https://example.invalid/other')), true);
  for (const url of ['http://example.invalid', 'https://sub.example.invalid', 'https://*.invalid', 'file:///tmp']) {
    assert.equal(await hasHostAccess(accessFor(url)), false);
  }
  await postJson('fixture', provider.customBaseUrl, {}, {});
  await testConnection(provider);
  assert.deepEqual(await listModels(provider), ['fixture']);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init.method]), [
    [provider.customBaseUrl, 'POST'], [provider.customBaseUrl + '/chat/completions', 'POST'],
    [provider.customBaseUrl + '/models', 'GET']
  ]);
  grants.clear();
  assert.equal(await hasHostAccess(access), false);
});

test('changing forms while a host check is pending prevents probes and model requests', async t => {
  const { permissions, fetch } = fixture(t, [host]);
  for (const send of [testConnection, listModels, (config, signal) =>
    postJson('test', config.customBaseUrl, {}, {}, 1000, { signal, canSend: async () => true })]) {
    const controller = new AbortController();
    permissions.contains = async () => {
      controller.abort();
      return true;
    };
    await assert.rejects(send(provider, controller.signal), { name: 'AbortError' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a per-window abort stays attached until the JSON body is read', { timeout: 2000 }, async t => {
  const { fetch } = fixture(t, [host]);
  const controller = new AbortController();
  fetch.mock.mockImplementation(async (_, { signal }) => ({
    ok: true,
    json: () => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      setImmediate(() => controller.abort());
    })
  }));
  const guard = { signal: controller.signal, timeoutMs: 1000 };
  await assert.rejects(postJson('test', provider.customBaseUrl, {}, {}, 1000, guard), { name: 'AbortError' });
});

test('a delayed response body times out independently of the next request', { timeout: 2000 }, async t => {
  const { fetch } = fixture(t, [host]);
  fetch.mock.mockImplementationOnce(async (_, { signal }) => ({
    ok: true,
    json: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }));
  await assert.rejects(postJson('test', provider.customBaseUrl, {}, {}, 1000, { timeoutMs: 10 }), /timed out/);
  assert.deepEqual(await postJson('test', provider.customBaseUrl, {}, {}, 1000, {}), { data: [{ id: 'fixture' }] });
});

test('the preview URL matches connection, summary and suggestion requests for all seven providers', async t => {
  const { fetch } = fixture(t, [host]);
  const paths = {
    custom: 'chat/completions', ollama: 'api/generate', openai: 'responses',
    gemini: 'models/test-$&:generateContent', claude: 'v1/messages',
    deepseek: 'chat/completions', mistral: 'chat/completions'
  };
  const text = '{"work":true}';
  fetch.mock.mockImplementation(async () => ({
    ok: true,
    json: async () => ({
      models: [{ name: model }], response: text, choices: [{ message: { content: text } }],
      content: [{ type: 'text', text }], candidates: [{ content: { parts: [{ text }] } }],
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }]
    })
  }));
  const model = 'test-$&';
  assert.equal(Object.keys(PROVIDERS).length, 7);
  for (const [name, meta] of Object.entries(PROVIDERS)) {
    const base = provider.customBaseUrl;
    const full = base + '/' + paths[name];
    for (const address of name === 'ollama' ? [base, full] : [base]) {
      const url = ' ' + address + '/// ';
      const settings = { provider: name, [name + 'BaseUrl']: url,
        [name + 'ApiKey']: 'sample', [name + 'Model']: model };
      assert.equal(providerEndpoint(meta, url, model), full, name);
      const before = fetch.mock.callCount();
      await testConnection(settings);
      const engine = PROVIDER_ENGINES[name];
      assert.equal(await engine.summarize(settings, 'test'), text);
      const result = await engine.analyze(settings, { headers: {}, body: 'local', attachments: [] }, []);
      assert.deepEqual(result, { work: true });
      const calls = fetch.mock.calls.slice(before);
      assert.deepEqual(calls.map(call => call.arguments[0]), [full, full, full], name);
      for (const { arguments: [, init] } of calls) {
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
      }
      if (name === 'ollama') {
        assert.deepEqual(await listModels(settings), [model]);
        assert.equal(fetch.mock.calls.at(-1).arguments[0], base + '/api/tags');
      }
    }
  }
});
