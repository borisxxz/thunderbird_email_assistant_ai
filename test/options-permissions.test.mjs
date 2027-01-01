import test from 'node:test';
import assert from 'node:assert/strict';

const origin = 'http://127.0.0.1/*';
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise the settings page's actual handlers with a deferred host prompt.
async function fixture(t, { removable = true, provider = 'custom' } = {}) {
  const controls = {};
  const element = () => ({
    children: [], dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} },
    set id(id) { this.key = id; controls[id] = this; },
    get id() { return this.key; },
    set innerHTML(value) { assert.equal(value, ''); this.children = []; },
    get firstElementChild() { return this.children[0]; },
    set value(value) { this.text = String(value); },
    get value() { return this.text || ''; },
    get childElementCount() { return this.children.length; },
    addEventListener(name, fn) { this[name] = fn; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    focus() { document.activeElement = this; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.append(node); return node; },
    replaceChildren() { this.children = []; },
    querySelector(selector) {
      for (const node of this.children) {
        if (selector === '#' + node.id || selector === `[data-lang="${node.dataset.lang}"]` ||
            (selector.startsWith('.') && node.className?.split(' ').includes(selector.slice(1)))) return node;
        const nested = node.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, ':checked');
      return this.children.map(label => label.children[0]).filter(box => box.checked);
    }
  });
  const node = id => controls[id] ??= element();
  const stored = { provider, customBaseUrl: 'http://127.0.0.1:8080/v1',
    customModel: 'old', customApiKey: 'fixture', language: 'en', customTags: [], autoTag: null };
  const grants = new Set(['http://*/*', 'https://*/*']);
  const prompts = [];
  const copies = [];
  const globals = {
    document: { ...element(), documentElement: {}, getElementById: node,
      createElement: element, createElementNS: element, querySelectorAll: () => [] },
    messenger: {
      runtime: {
        getURL: path => 'moz-extension://test-profile/' + path,
        getManifest: () => ({ version: '0.0.29' }),
        async sendMessage({ type }) {
          if (type !== 'ea.tags.resetDegrade') return;
          await messenger.storage.local.set({ noTagAccounts: [], noTagFailures: {} });
          return true;
        }
      },
      storage: { local: {
        get: async defaults => structuredClone({ ...defaults, ...stored }),
        set: async values => Object.assign(stored, structuredClone(values))
      } },
      accounts: { list: async () => [{ id: 'a', type: 'imap' }] },
      messages: { tags: { list: async () => [{ key: 'real', tag: 'Public label' }] } },
      permissions: {
        getAll: async () => ({ origins: [...grants] }),
        remove: async ({ origins }) => { if (removable) for (const host of origins) grants.delete(host); },
        contains: async () => true,
        request: access => new Promise(resolve => prompts.push({ access, resolve }))
      }
    }
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = globalThis[key];
    t.after(() => { if (before === undefined) delete globalThis[key]; else globalThis[key] = before; });
    globalThis[key] = value;
  }
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    clipboard: { writeText: async text => { copies.push(text); } }
  } });
  t.after(() => {
    if (navigatorBefore) Object.defineProperty(globalThis, 'navigator', navigatorBefore);
    else delete globalThis.navigator;
  });
  t.mock.method(globalThis, 'setTimeout', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network request'));
  t.after(() => assert.equal(fetch.mock.callCount(), 0));
  // Each page import is fresh, but Node reuses its i18n dependency across tests.
  const { setLanguage } = await import('../src/core/i18n.js');
  await setLanguage(stored.language);
  await import(`../src/options/options.js?permission=${encodeURIComponent(t.name)}`);
  await document.DOMContentLoaded();
  await tick();
  assert.deepEqual(prompts, [], 'opening settings never prompts');
  const form = node('provider-panel').children[0];
  const save = () => form.submit({ preventDefault() {} });
  const answer = (approved, granted = approved) => {
    // request() must be synchronous with the button press to keep the gesture.
    assert.equal(prompts.length, 1);
    const { access, resolve } = prompts.shift();
    assert.deepEqual(access, { origins: [origin] });
    if (granted) grants.add(origin);
    resolve(approved);
  };
  return { node, stored, form, save, answer, grants, prompts, copies };
}

test('Ollama help shows only this profile’s extension origin without requesting access or saving it', async t => {
  const { form, stored, prompts } = await fixture(t, { provider: 'ollama' });
  const help = form.querySelector('.ea-details');
  assert.match(help.children[1].textContent, /403.*OLLAMA_ORIGINS/);
  assert.equal(help.querySelector('.ea-code').textContent, 'moz-extension://test-profile');
  assert.deepEqual(prompts, []);
  assert.doesNotMatch(JSON.stringify(stored), /moz-extension/);
});

test('first save and connection actions respect denial, retain edits and require a visible grant', async t => {
  const { node, stored, save, answer, grants } = await fixture(t);
  assert.equal(grants.size, 0);
  const original = structuredClone(stored);
  node('field-model').value = 'new';
  for (const action of [save, node('test-btn').click, node('fetch-models-btn').click]) {
    const pending = action();
    answer(false);
    await pending;
    assert.deepEqual(stored, original);
    assert.equal(node('field-model').value, 'new');
    assert.equal(node('toast-wrap').children.at(-1).role, 'alert');
  }
  const stale = save();
  answer(true, false);
  await stale;
  assert.deepEqual(stored, original);
  const accepted = save();
  answer(true);
  await accepted;
  assert.equal(stored.customModel, 'new');
  assert.equal(stored.customApiKey, original.customApiKey);
  assert.equal(stored.autoTag, null);
});

test('a failed cleanup explains how to retry and blocks prompts without disabling Stop', async t => {
  const { node, stored, save, prompts } = await fixture(t, { removable: false });
  const warning = node('toast-wrap').children.at(-1);
  assert.equal(warning.role, 'alert');
  assert.match(warning.children[1].textContent, /Reopen settings/);
  node('field-model').value = 'new';
  await save();
  await node('test-btn').click();
  await node('fetch-models-btn').click();
  assert.equal(stored.customModel, 'old');
  stored.autoTag = { accounts: ['a'] };
  await node('auto-stop').click();
  assert.equal(stored.autoTag, null);
  assert.deepEqual(prompts, []);
});

test('edits while the prompt is open invalidate pending connection actions', async t => {
  const { node, stored, form, answer } = await fixture(t);
  for (const id of ['test-btn', 'fetch-models-btn']) {
    const pending = node(id).click();
    node('field-apikey').value = id;
    form.input();
    answer(true);
    await pending;
  }
  assert.equal(stored.customApiKey, 'fixture');
});

test('rotating the saved key during account approval requires a fresh opt-in and never stores it in consent', async t => {
  const { node, stored, answer } = await fixture(t);
  const select = () => { node('auto-accounts').children[0].children[0].checked = true; };
  select();
  const pending = node('auto-save').click();
  stored.customApiKey = 'replacement';
  answer(true);
  await pending;
  assert.equal(stored.autoTag, null);
  await tick();
  select();
  const fresh = node('auto-save').click();
  answer(true);
  await fresh;
  assert.deepEqual(stored.autoTag, { accounts: ['a'], provider: 'custom', url: stored.customBaseUrl, model: 'old' });
});

test('switching language keeps drafts masked and cancels an unanswered provider save', async t => {
  const { node, save, answer, stored, form } = await fixture(t);
  const values = { baseurl: 'http://127.0.0.1:9090/v2', apikey: 'unsaved', model: 'new',
    concurrency: '7', temperature: '0', maxtokens: '256', maxattempts: '4' };
  const before = structuredClone(stored);
  for (const [field, value] of Object.entries(values)) node('field-' + field).value = value;
  node('field-apikey').type = 'text';
  form.querySelector('.ea-advanced').open = true;
  node('auto-accounts').firstElementChild.firstElementChild.checked = true;
  const pending = save();
  await node('language-seg').querySelector('[data-lang="zh-CN"]').click();
  answer(true);
  await pending;
  await tick();
  assert.deepEqual(stored, { ...before, language: 'zh-CN' });
  assert.equal(document.activeElement.dataset.lang, 'zh-CN');
  assert.equal(node('field-apikey').type, 'password');
  for (const [field, value] of Object.entries(values)) assert.equal(node('field-' + field).value, value, field);
  assert.equal(node('provider-panel').querySelector('.ea-advanced').open, true);
  assert.equal(node('auto-accounts').firstElementChild.firstElementChild.checked, true);
  assert.match(node('provider-panel').querySelector('.ea-note--privacy').children[1].textContent, /邮件内容/);
  await node('language-seg').querySelector('[data-lang="en"]').click();
  assert.deepEqual(stored, before);
  assert.equal(node('field-apikey').value, 'unsaved');
});

test('field errors are cleared as edited and reset clears stale options without saving', async t => {
  const { node, save, stored, form } = await fixture(t);
  const before = structuredClone(stored);
  const base = node('field-baseurl'), model = node('field-model');
  base.value = 'bad'; model.value = '';
  await save();
  assert.equal(document.activeElement, base);
  assert.equal(base['aria-invalid'], 'true');
  assert.equal(model['aria-invalid'], 'true');
  model.value = 'edited'; model.input();
  assert.equal(model['aria-invalid'], 'false');
  assert.equal(model['aria-describedby'], undefined);
  model.value = '';
  await save();
  node('field-apikey').type = 'text';
  base.dispatchEvent = () => { base.input(); form.input(); };
  form.querySelector('.ea-save-row').children[1].click();
  assert.equal(model['aria-invalid'], 'false');
  assert.equal(base['aria-invalid'], 'false');
  assert.equal(node('field-apikey').type, 'password');
  assert.equal(node('field-apikey').value, '');
  assert.deepEqual(stored, before);
});

test('import rejects malformed and reserved definitions and does not stage failed storage writes', async t => {
  const { node, stored } = await fixture(t);
  const upload = async contents => {
    const target = { files: [{ text: async () => contents }], value: 'name.json' };
    await node('import-tags-file').change({ target });
    assert.equal(target.value, '');
    return node('toast-wrap').children.at(-1);
  };
  assert.equal((await upload('{')).role, 'alert');
  assert.equal((await upload('{}')).role, 'alert');
  const valid = { key: 'work', name: 'Test', prompt: 'private', color: '#3f6', folder: '' };
  const set = messenger.storage.local.set;
  messenger.storage.local.set = async () => { throw new Error('storage unavailable'); };
  assert.equal((await upload(JSON.stringify([valid]))).role, 'alert');
  assert.deepEqual(stored.customTags, []);
  messenger.storage.local.set = set;
  const list = [valid, ...['processing_failed', '__proto__', 'constructor', 'invalid-key'].map(key => ({ ...valid, key })),
    { ...valid, key: 'other', name: 'Processing Failed' }, { ...valid, key: 'other', name: '处理失败' }];
  const toast = await upload(JSON.stringify({ tags: list }));
  assert.match(toast.children[1].textContent, /added 1, updated 0, skipped 6/);
  assert.deepEqual(stored.customTags, [{ ...valid, color: '#33ff66', folder: 'auto' }]);
  await upload(JSON.stringify([{ ...valid, folder: 'none' }]));
  assert.equal(stored.customTags.length, 1);
  assert.equal(stored.customTags[0].folder, 'none');
});

test('diagnostics keep mappings and skip counts without copying account data or batch text', async t => {
  const { node, stored, copies } = await fixture(t);
  const address = 'private@gmail.com';
  messenger.accounts.list = async () => [{ id: 'private-id', identities: [{ email: address }] }];
  Object.assign(stored, {
    tagKeys: { work: 'real', missing: 'absent' }, noTagAccounts: ['private-id'], noTagFailures: { 'private-id': 3 },
    lastBatch: { phase: 'done', ok: 3, fail: 1, moved: 1, imapTagChecks: 2, uncheckedDestinations: 1,
      unconfirmedMoves: 1, unconfirmedRows: [987654], skippedNotes: ['PRIVATE SUBJECT ' + address],
      failDetails: [{ n: 2, reason: 'PRIVATE ERROR' }] }
  });
  await node('btn-diagnose').click();
  assert.match(copies[0], /built-in=skipReasonGmail  learned=true  failures=3/);
  assert.match(copies[0], /IMAP tags checked locally=2/);
  assert.match(copies[0], /moved messages with destination unchecked=1/);
  assert.match(copies[0], /unconfirmed moves included in fail=1/);
  assert.doesNotMatch(copies[0], /987654/);
  assert.match(copies[0], /work -> real/);
  assert.match(copies[0], /missing -> absent \(MISSING\)/);
  assert.doesNotMatch(copies[0], /private|fixture|@|127\.0\.0\.1/i);
  await node('btn-reset-degrade').click();
  assert.deepEqual(stored.noTagAccounts, []);
  assert.deepEqual(stored.noTagFailures, {});
  await node('btn-diagnose').click();
  assert.match(copies[1], /built-in=skipReasonGmail  learned=false  failures=0/);
  messenger.messages.tags.list = async () => { throw new Error('tag list unavailable'); };
  await node('btn-diagnose').click();
  assert.equal(node('toast-wrap').children.at(-1).role, 'alert');
  assert.equal(copies.length, 2);
});

test('incoming options distinguish a built-in skip from paused consent, and reset does not opt in new accounts', async t => {
  const { node, stored, prompts } = await fixture(t);
  messenger.accounts.list = async () => [
    { id: 'a', type: 'imap', name: 'Previously enabled' },
    { id: 'b', type: 'imap', identities: [{ email: 'fixture@gmail.com' }] },
    { id: 'c', type: 'imap', name: 'Not enabled' }
  ];
  const consent = { provider: 'custom', model: 'old', url: stored.customBaseUrl, accounts: ['a', 'b'] };
  Object.assign(stored, { noTagAccounts: ['a', 'c'], noTagFailures: { a: 3, c: 4 }, autoTag: structuredClone(consent) });
  await node('language-seg').querySelector('[data-lang="zh-CN"]').click();
  await tick();
  const rows = () => node('auto-accounts').children.map(label => label.children);
  const [[a, paused], [b, builtin], [c]] = rows();
  assert.equal(a.checked, true);
  assert.equal(a.disabled, false);
  assert.match(paused.textContent, /暂停.*重置.*恢复/);
  assert.equal(b.checked, false);
  assert.equal(b.disabled, true);
  assert.match(builtin.textContent, /Gmail/);
  assert.equal(c.checked, false);
  await node('btn-reset-degrade').click();
  assert.doesNotMatch(rows()[0][1].textContent, /暂停/);
  assert.deepEqual(rows().map(([box]) => box.checked), [true, false, false]);
  assert.equal(rows()[1][0].disabled, true);
  assert.deepEqual(stored.noTagAccounts, []);
  assert.deepEqual(stored.autoTag, consent);
  assert.deepEqual(prompts, []);
});

test('revoking saved consent while paused keeps incoming mail off after reset without a host prompt', async t => {
  const { node, stored, prompts } = await fixture(t);
  Object.assign(stored, { noTagAccounts: ['a'], noTagFailures: { a: 3 },
    autoTag: { provider: 'custom', model: 'old', url: stored.customBaseUrl, accounts: ['a'] } });
  await node('language-seg').querySelector('[data-lang="zh-CN"]').click();
  await tick();
  const box = () => node('auto-accounts').firstElementChild.firstElementChild;
  assert.equal(box().checked, true);
  box().checked = false;
  await node('auto-save').click();
  await tick();
  assert.equal(stored.autoTag, null);
  assert.deepEqual(stored.noTagAccounts, ['a']);
  await node('btn-reset-degrade').click();
  assert.deepEqual(stored.noTagAccounts, []);
  assert.deepEqual(stored.noTagFailures, {});
  assert.equal(stored.autoTag, null);
  assert.equal(box().checked, false);
  assert.deepEqual(prompts, []);
});

test('a failed background reset leaves pauses and counts in place and reports the failure', async t => {
  const { node, stored } = await fixture(t);
  Object.assign(stored, { noTagAccounts: ['a'], noTagFailures: { a: 3 } });
  messenger.runtime.sendMessage = async () => { throw new Error('unavailable'); };
  await node('btn-reset-degrade').click();
  assert.deepEqual(stored.noTagAccounts, ['a']);
  assert.deepEqual(stored.noTagFailures, { a: 3 });
  assert.equal(node('toast-wrap').children.at(-1).role, 'alert');
});
