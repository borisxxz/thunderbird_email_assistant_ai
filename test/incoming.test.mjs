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
  const listeners = {};
  const api = globalThis.messenger = {
    accounts: { get: async id => ({ id, type: 'imap' }) },
    permissions: { getAll: async () => accessFor(state.customBaseUrl), contains: async () => true, request: t.mock.fn(),
      onRemoved: { addListener(fn) { listeners.removed = fn; } } },
    storage: { local: { get: async defaults => structuredClone({ ...defaults, ...state }) },
      onChanged: { addListener(fn) { listeners.changed = fn; } } },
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
  return { run, handler, folder, api, state, message, analyze, writes, listeners };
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
test('a legacy wildcard never permits reading, paging or tagging incoming mail', async t => {
  const { run, api, writes, analyze } = fixture(t);
  api.permissions.getAll = async () => ({ origins: ['https://*/*'] });
  const get = t.mock.method(api.messages, 'get');
  const full = t.mock.method(api.messages, 'getFull');
  const next = t.mock.method(api.messages, 'continueList');
  await run('next');
  for (const fn of [get, full, next, analyze]) assert.equal(fn.mock.callCount(), 0);
  assert.deepEqual(writes, []);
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
for (const change of ['revoke', 'port']) {
  test(`${change} during the body read stops before sending or continuing the list`, async t => {
    const { run, state, api, analyze, writes } = fixture(t);
    const full = t.mock.method(api.messages, 'getFull', async () => {
      if (change === 'revoke') api.permissions.contains = async () => false;
      else {
        state.customBaseUrl = 'https://example.invalid:8443/v1';
        state.autoTag = { ...autoDestination(state), accounts: ['a'] };
      }
      return { headers: {}, parts: [{ contentType: 'text/plain', body: 'synthetic' }] };
    });
    const next = t.mock.method(api.messages, 'continueList');
    await run('next');
    assert.equal(full.mock.callCount(), 1);
    assert.equal(analyze.mock.callCount(), 0);
    assert.equal(next.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });
}
test('a cursor without messages cannot bypass host consent', async t => {
  const { handler, folder, api, analyze } = fixture(t);
  api.permissions.contains = async () => false;
  const next = t.mock.method(api.messages, 'continueList');
  await handler(folder, { id: 'next', messages: [] });
  assert.equal(next.mock.callCount(), 0);
  assert.equal(analyze.mock.callCount(), 0);
});
test('a host removal event stops pending body processing before the next metadata read', async t => {
  const { run, state, api, analyze, writes, listeners } = fixture(t);
  const get = t.mock.method(api.messages, 'get');
  api.messages.getFull = async () => {
    listeners.removed(accessFor(state.customBaseUrl));
    return { headers: {}, parts: [] };
  };
  await run('next');
  assert.equal(get.mock.callCount(), 1);
  assert.equal(analyze.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});
test('an empty first page can reach mail, but an empty page after revocation cannot advance', async t => {
  const { handler, folder, api, analyze, writes } = fixture(t);
  const next = t.mock.method(api.messages, 'continueList', async id => {
    if (id === 'first') return { id: 'second', messages: [{ id: 7 }] };
    api.permissions.contains = async () => false;
    return { id: 'third', messages: [] };
  });
  await handler(folder, { id: 'first', messages: [] });
  assert.deepEqual(next.mock.calls.map(call => call.arguments[0]), ['first', 'second']);
  assert.equal(analyze.mock.callCount(), 1);
  assert.deepEqual(writes.map(([id]) => id), [7]);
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

test('a key change while the provider awaits its final host check prevents fetch', async t => {
  const realAnalyze = PROVIDER_ENGINES.custom.analyze;
  const { run, state, api, analyze, writes } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 400 }));
  analyze.mock.mockImplementation((...args) => {
    api.permissions.contains = async () => { state.customApiKey = 'replacement'; return true; };
    return realAnalyze(...args);
  });
  await run('next');
  assert.equal(analyze.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('every analysis and summary adapter checks the task after host access and before fetch', async t => {
  const events = [];
  globalThis.messenger = { permissions: {
    getAll: async () => accessFor(settings().customBaseUrl),
    contains: async () => { events.push('host'); return true; }
  } };
  t.after(() => { delete globalThis.messenger; });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  const requestGuard = { canSend: async () => { events.push('task'); return false; } };
  for (const [provider, engine] of Object.entries(PROVIDER_ENGINES)) {
    const config = { provider, requestGuard, [provider + 'Model']: 'demo',
      [provider + 'BaseUrl']: 'https://example.invalid/v1', [provider + 'ApiKey']: 'fixture' };
    await assert.rejects(engine.analyze(config, { headers: {}, body: 'synthetic', attachments: [] }, []),
      { name: 'AbortError' }, provider);
    assert.deepEqual(events.splice(0), ['host', 'task'], provider);
    await assert.rejects(engine.summarize(config, 'synthetic'), { name: 'AbortError' }, provider);
    assert.deepEqual(events.splice(0), ['host', 'task'], provider);
  }
  assert.equal(fetch.mock.callCount(), 0);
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

test('a new key can classify the same ID before the old request settles, without duplicate work', async t => {
  const { run, api, state, writes, analyze } = fixture(t);
  const next = t.mock.method(api.messages, 'continueList');
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let finishOld, finishNew;
  analyze.mock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  analyze.mock.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }), 1);
  state.customApiKey = 'fixture-a';
  const old = run('next');
  await tick();
  state.customApiKey = 'fixture-b';
  state.autoTag = { ...autoDestination(state), accounts: ['a'] };
  const fresh = run();
  await tick();
  finishOld({ work: true });
  await old;
  assert.deepEqual(writes, []);
  assert.equal(next.mock.callCount(), 0);
  assert.deepEqual(analyze.mock.calls.map(call => call.arguments[0].customApiKey), ['fixture-a', 'fixture-b']);
  await run(); // Old cleanup must not release the new task's reservation.
  finishNew({ work: true });
  await fresh;
  assert.equal(analyze.mock.callCount(), 2);
  assert.deepEqual(writes, [[1, { tags: ['manual', 'work_ai'] }]]);
});

for (const change of ['stop', 'remove host', 'pause tagging']) {
  test(`${change} then restore identical settings while a result is pending invalidates that result`, async t => {
    const { run, api, state, writes, analyze, listeners } = fixture(t);
    const next = t.mock.method(api.messages, 'continueList');
    analyze.mock.mockImplementationOnce(async () => {
      if (change === 'stop') {
        const saved = state.autoTag;
        state.autoTag = null;
        listeners.changed?.({ autoTag: { oldValue: saved, newValue: null } }, 'local');
        state.autoTag = saved;
        listeners.changed?.({ autoTag: { oldValue: null, newValue: saved } }, 'local');
      } else if (change === 'pause tagging') {
        listeners.changed({ noTagAccounts: { newValue: ['a'] }, noTagFailures: { newValue: { a: 3 } } }, 'local');
        listeners.changed({ noTagAccounts: { newValue: [] }, noTagFailures: { newValue: {} } }, 'local');
      } else {
        listeners.removed?.(accessFor(state.customBaseUrl));
      }
      return { work: true };
    });
    await run('next');
    assert.equal(next.mock.callCount(), 0);
    assert.deepEqual(writes, []);
    await run();
    assert.deepEqual(writes.map(([id]) => id), [1]);
  });
}

test('unrelated settings and permissions do not stop an authorized run', async t => {
  const { run, state, writes, analyze, listeners } = fixture(t);
  analyze.mock.mockImplementationOnce(async () => {
    listeners.changed({ tagKeys: { newValue: structuredClone(state.tagKeys) }, noTagAccounts: { newValue: ['b'] },
      noTagFailures: { newValue: { a: 1, b: 3 } },
      language: { newValue: 'zh_CN' }, ollamaApiKey: { newValue: 'fixture' } }, 'local');
    listeners.changed({ noTagAccounts: { newValue: [] }, noTagFailures: { newValue: {} } }, 'local');
    listeners.changed({ autoTag: { newValue: null } }, 'sync');
    listeners.removed(accessFor('https://other.invalid/v1'));
    return { work: true };
  });
  await run('next');
  assert.deepEqual(writes.map(([id]) => id), [1, 2]);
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

test('incoming mail skips truncated and refused classifications and continues with the next message', async t => {
  const realAnalyze = PROVIDER_ENGINES.custom.analyze;
  const { handler, folder, analyze, writes } = fixture(t);
  analyze.mock.mockImplementation(realAnalyze);
  const content = '{"work":true}';
  const replies = [
    { finish_reason: 'length', message: { content } },
    { finish_reason: 'stop', message: { refusal: 'private', content } },
    { finish_reason: 'stop', message: { content } }
  ];
  const warnings = t.mock.method(console, 'warn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [replies.shift()] }));
  await handler(folder, { messages: [{ id: 1 }, { id: 2 }, { id: 4 }] });
  assert.equal(fetch.mock.callCount(), 3);
  assert.deepEqual(writes, [[4, { tags: ['manual', 'work_ai'] }]]);
  assert.equal(warnings.mock.callCount(), 2);
  for (const call of warnings.mock.calls) assert.doesNotMatch(call.arguments.join(' '), /private|work/);
});

for (const email of ['test@qq.com', ' Test@VIP.QQ.COM ', 'test@foxmail.com', 'test@gmail.com', 'test@googlemail.com']) {
  test(`the built-in tagging rule for ${email.trim()} stops incoming work before reading or paging`, async t => {
    const { run, api, writes, analyze } = fixture(t);
    const account = t.mock.method(api.accounts, 'get', async id => ({ id, identities: [{ email }] }));
    const get = t.mock.method(api.messages, 'get');
    const full = t.mock.method(api.messages, 'getFull');
    const page = t.mock.method(api.messages, 'continueList');
    const access = t.mock.method(api.permissions, 'contains');
    await run('next');
    assert.deepEqual(account.mock.calls[0].arguments, ['a', false]);
    for (const read of [get, full, page, access, analyze]) assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(writes, []);
  });
}

test('unavailable or stale account information cannot authorize new mail', async t => {
  const { run, api, writes, analyze } = fixture(t);
  const get = t.mock.method(api.messages, 'get');
  t.mock.method(console, 'warn', () => {});
  for (const account of [null, { id: 'someone-else' }, new Error('offline')]) {
    api.accounts.get = async () => {
      if (account instanceof Error) throw account;
      return account;
    };
    await run();
  }
  assert.equal(get.mock.callCount(), 0);
  assert.equal(analyze.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('a learned pause during the account lookup invalidates the old run even after a quick reset', async t => {
  const { run, api, writes, analyze, listeners } = fixture(t);
  const get = t.mock.method(api.messages, 'get');
  api.accounts.get = async id => {
    listeners.changed({ noTagAccounts: { newValue: [id] } }, 'local');
    listeners.changed({ noTagAccounts: { newValue: [] } }, 'local');
    return { id };
  };
  await run();
  assert.equal(get.mock.callCount(), 0);
  assert.equal(analyze.mock.callCount(), 0);
  assert.deepEqual(writes, []);
});

test('incoming matching uses the exact domain and ignores secondary aliases', async t => {
  const { run, api, writes, analyze } = fixture(t);
  api.accounts.get = async id => ({ id, name: 'test@qq.com',
    identities: [{ email: 'test@gmail.com.invalid' }, { email: 'alias@qq.com' }] });
  await run();
  assert.equal(analyze.mock.callCount(), 1);
  assert.deepEqual(writes, [[1, { tags: ['manual', 'work_ai'] }]]);
});
