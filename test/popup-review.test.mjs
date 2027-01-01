import test from 'node:test';
import assert from 'node:assert/strict';

async function panel(t, search = '?win=1') {
  const element = () => ({
    children: [], dataset: {}, style: { setProperty() {} },
    addEventListener(type, cb) { this[type] = cb; },
    setAttribute(key, value) { this[key] = value; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(child) { this.append(child); return child; },
    replaceChildren() { this.children.length = 0; },
    focus() {},
  });
  const controls = {};
  const node = id => controls[id] ??= element();
  const events = [], queries = [];
  const state = { tabs: [{ id: 10 }], status: { phase: 'idle' } };
  let poll;
  const globals = {
    document: {
      ...element(), documentElement: {}, getElementById: node,
      querySelectorAll: () => [], createElement: element, createTextNode: text => text
    },
    window: element(), location: { search },
    messenger: {
      runtime: {
        sendMessage: async msg => {
          events.push(msg);
          return state.reply ? state.reply(msg) : state.status;
        }
      },
      storage: { local: { get: async defaults => ({ ...defaults, language: 'en', batchAction: 'tag' }) } },
      mailTabs: {
        async query(filter) {
          queries.push(filter);
          if (filter.windowId === 1) return state.tabs;
          return [{ id: 20 }];
        },
        getSelectedMessages: async id => ({ messages: [{ id }] }),
        onSelectedMessagesChanged: { addListener(fn) { state.select = fn; } }
      },
      tabs: { onRemoved: { addListener(fn) { state.close = fn; } } }
    }
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = globalThis[key];
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
    globalThis[key] = value;
  }
  t.mock.method(globalThis, 'setTimeout', fn => { poll = fn; });
  await import(`../src/popup/popup.js?case=${encodeURIComponent(t.name)}`);
  await document.DOMContentLoaded();
  await tick();
  return { node, state, events, queries, poll: () => poll() };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const review = (overrides = {}) => ({
  phase: 'reviewing', batchId: 1, batchAction: 'tag', reviewRevision: 0,
  reviewItems: [{ id: 9, subject: 'Old', tags: ['classified'] }],
  catalog: { classified: { name: 'Classified', folderId: 'archive' } },
  ...overrides
});

test('the panel keeps Start and Retry in the source window and applies the displayed review only', async t => {
  const { node, events, queries, poll, state } = await panel(t);
  await node('btn-start').click();
  assert.equal(events.at(-1).messages[0].id, 10);
  assert.equal(events.at(-1).batchAction, 'tag');
  state.tabs = [];
  await node('btn-retry').click();
  assert.deepEqual(events.at(-1).messages, []);
  assert.ok(queries.every(q => q.windowId === 1));

  state.status = { phase: 'analyzing', batchId: 1, total: 1, current: 0 };
  await poll();
  await node('btn-cancel').click();
  assert.deepEqual(events.at(-1), { type: 'ea.batch.cancel', batchId: 1 });

  state.status = review();
  await poll();
  assert.match(node('review-desc').textContent, /Tag only/);
  assert.equal(node('review-list').children[0].children[0].textContent, '#1 Old');
  assert.equal(node('review-list').children[0].children.length, 2);
  state.status = review({ batchId: 2, batchAction: 'move', reviewItems: [{ id: 17, tags: ['classified'] }] });
  await poll();
  assert.match(node('review-desc').textContent, /Move only/);
  assert.equal(node('review-list').children[0].children[0].textContent, '#1');
  assert.equal(node('review-list').children[0].children[1].textContent, '→ archive');
  await node('btn-apply').click();
  const apply = events.at(-1);
  assert.equal(apply.type, 'ea.batch.apply');
  assert.equal(apply.batchId, 2);
  assert.equal(apply.items[0].id, 17);
});

test('the source mail tab takes precedence over another active tab and closing it prevents fallback', async t => {
  const { state, node, events, queries } = await panel(t, '?win=1&tab=12');
  state.tabs = [{ id: 10, active: true }, { id: 12 }];
  const before = queries.length;
  await state.select({ id: 12, windowId: 2 });
  await state.select({ id: 10, windowId: 1 });
  assert.equal(queries.length, before);
  await node('btn-start').click();
  assert.deepEqual(events.at(-1).messages.map(m => m.id), [12]);
  state.tabs = [{ id: 10 }];
  state.close(12);
  await node('btn-retry').click();
  assert.deepEqual(events.at(-1).messages, []);
  await node('btn-refresh').click();
  assert.equal(node('popup-body').dataset.phase, 'empty');
  assert.match(node('empty-desc').textContent, /closed/);
});

test('only the initiating panel offers Retry and another panel cannot reset its error', async t => {
  const { state, node, events, poll } = await panel(t, '?win=1&tab=10');
  for (const source of [{ windowId: 2, tabId: 20 }, { windowId: 1, tabId: 11 }]) {
    state.status = { phase: 'error', batchId: 4, lastError: 'fixture', source };
    await poll();
    assert.equal(node('popup-body').dataset.phase, 'idle');
    await node('btn-refresh').click();
    assert.equal(events.some(e => e.type === 'ea.batch.reset'), false);
  }
  state.status = { ...state.status, source: { windowId: 1, tabId: 10 } };
  await poll();
  assert.equal(node('popup-body').dataset.phase, 'error');
  await node('btn-retry').click();
  const retry = events.at(-1);
  assert.deepEqual([retry.type, retry.windowId, retry.tabId, retry.retryBatchId], ['ea.batch.startWith', 1, 10, 4]);
  assert.deepEqual(retry.messages.map(m => m.id), [10]);
});

test('a pending selection cannot start twice or send mail from a tab closed during pagination', async t => {
  const { state, node, events } = await panel(t, '?win=1&tab=10');
  let release;
  messenger.mailTabs.getSelectedMessages = async () => ({ id: 'next', messages: [{ id: 91 }] });
  messenger.messages = { continueList: () => new Promise(resolve => { release = resolve; }) };
  const pending = node('btn-start').click();
  await tick();
  assert.equal(node('btn-start').disabled, true);
  await node('btn-start').click();
  state.close(10);
  release({ messages: [{ id: 92 }] });
  await pending;
  const starts = events.filter(e => e.type === 'ea.batch.startWith');
  assert.deepEqual(starts.map(s => s.messages), [[]]);
  assert.equal(node('btn-start').disabled, false);
  assert.equal(node('popup-body').dataset.phase, 'empty');
});

test('a stale confirmation reloads the current draft and requires another explicit Apply', async t => {
  const { state, node, poll, events } = await panel(t);
  state.status = review({ batchAction: 'move' });
  await poll();
  assert.match(node('btn-apply').textContent, /Move/);
  const changed = review({ batchAction: 'move', reviewRevision: 1, reviewItems: [{ id: 9, tags: [] }] });
  state.status = { ...changed, reviewConflict: true };
  await node('btn-apply').click();
  assert.equal(node('popup-body').dataset.phase, 'reviewing');
  assert.match(node('inline-status').children.at(-1), /another window/);
  assert.equal(node('review-list').children[0].children.length, 2);
  assert.equal(events.filter(e => e.type === 'ea.batch.apply').length, 1);
  state.status = review(); // delayed, older poll
  await poll();
  state.status = { phase: 'done', ok: 0, fail: 1 };
  await node('btn-apply').click();
  assert.equal(events.at(-1).reviewRevision, 1);
  assert.deepEqual(events.at(-1).items, [{ id: 9, tags: [] }]);
  assert.equal(node('popup-body').dataset.phase, 'done');
});

test('rapid tag changes serialize draft saves and cannot be confirmed mid-save', async t => {
  const { state, node, events, poll } = await panel(t);
  state.status = review({
    reviewItems: [{ id: 3, tags: [], failed: 'analysis' }, { id: 9, tags: ['classified', 'info'] }],
    catalog: { ...review().catalog, info: { name: 'Info' } }
  });
  await poll();
  const pending = [];
  state.reply = msg => msg.type === 'ea.batch.review' ? new Promise(resolve => pending.push(resolve)) : state.status;
  const remove = () => node('review-list').children[1].children.at(-1).children[0].click();
  remove();
  remove();
  assert.equal(pending.length, 1);
  assert.equal(node('btn-apply').disabled, true);
  await node('btn-apply').click();
  assert.equal(events.at(-1).type, 'ea.batch.review');
  assert.deepEqual(events.at(-1).items, [{ id: 9, tags: ['info'] }]);
  pending.shift()({ ...state.status, reviewRevision: 1 });
  await tick();
  assert.equal(events.at(-1).reviewRevision, 1);
  assert.deepEqual(events.at(-1).items, [{ id: 9, tags: [] }]);
  pending.shift()({ ...state.status, reviewRevision: 2 });
  await tick();
  assert.equal(node('btn-apply').disabled, false);
  await node('btn-review-discard').click();
  assert.equal(events.at(-1).type, 'ea.batch.reset');
  assert.equal(events.at(-1).reviewRevision, 2);
});

test('an old draft response cannot replace a new batch for the same message', async t => {
  const { state, node, events, poll } = await panel(t);
  state.status = review();
  await poll();
  let release;
  state.reply = msg => msg.type === 'ea.batch.review' ? new Promise(resolve => { release = resolve; }) : state.status;
  node('review-list').children[0].children.at(-1).children[0].click();
  state.status = review({ batchId: 2 });
  await poll();
  release(review({ reviewConflict: true }));
  await tick();
  await node('btn-apply').click();
  assert.equal(events.at(-1).batchId, 2);
  assert.deepEqual(events.at(-1).items, [{ id: 9, tags: ['classified'] }]);
});

test('a lost draft reply leaves the edit visible and a later conflict still needs confirmation', async t => {
  const { state, node, events, poll } = await panel(t);
  state.status = review();
  await poll();
  state.reply = msg => {
    if (msg.type === 'ea.batch.review') throw new Error('reply lost');
    return state.status;
  };
  node('review-list').children[0].children.at(-1).children[0].click();
  await tick();
  assert.match(node('inline-status').children.at(-1), /could not confirm/i);
  assert.equal(node('btn-apply').disabled, false);
  assert.equal(node('btn-review-discard').disabled, false);
  state.status = review({ reviewConflict: true, reviewRevision: 1 });
  await node('btn-apply').click();
  assert.deepEqual(events.at(-1).items, [{ id: 9, tags: [] }]);
  assert.match(node('inline-status').children.at(-1), /another window/);
  assert.equal(events.filter(e => e.type === 'ea.batch.apply').length, 1);
  assert.equal(node('popup-body').dataset.phase, 'reviewing');
});

test('analysis failures count once when cancelled and never introduce a fictitious row zero', async t => {
  const { state, node, poll } = await panel(t);
  state.status = { phase: 'cancelled', ok: 0, fail: 1, analysisFailed: 1 };
  await poll();
  assert.equal(node('cancelled-fail').textContent, 1);
  state.status = { phase: 'done', ok: 1, fail: 10, analysisFailed: 1,
    failDetails: Array.from({ length: 8 }, (_, i) => ({ n: i + 1, reason: 'fixture' })) };
  await poll();
  assert.equal(node('fail-num').textContent, 10);
  const lines = node('fail-details').children.map(line => line.textContent);
  assert.match(lines[0], /failed analysis/);
  assert.doesNotMatch(lines[0], /#0/);
  assert.match(lines[1], /^#1 /);
  assert.match(lines[2], /^#2 /);
  assert.match(lines[3], /8 more/);
});

test('completed and cancelled moves show review rows separately from definite failures', async t => {
  const { state, node, poll } = await panel(t);
  const status = node('inline-status');
  for (const phase of ['done', 'cancelled']) {
    state.status = { phase, ok: 2, fail: 6, moved: 1, unconfirmedMoves: 5, unconfirmedRows: [2, 3, 4, 6, 8] };
    await poll();
    assert.equal(node(phase === 'done' ? 'fail-num' : 'cancelled-fail').textContent, 6);
    assert.equal(node(phase === 'done' ? 'fail-label' : 'fail-label-2').textContent, 'Needs review');
    assert.equal(node('popup-body').dataset.checkMoves, 'true');
    assert.match(status.className, /warning/);
    assert.match(status.children.at(-1), /5 move.*review.*\(#2–#4, #6, #8\).*both folders.*number of copies/i);
    if (phase === 'done') {
      assert.match(status.children.at(-1), /1 failed/);
      assert.match(node('fail-details').children.at(-1).textContent, /6 more to review/);
    } else assert.match(node('cancelled-desc').textContent, /Failed 1/);
  }
  state.status = { phase: 'done', ok: 0, fail: 1, moved: 0, unconfirmedMoves: 1, unconfirmedRows: [1] };
  await poll();
  assert.equal(node('done-moved').hidden, true);
  assert.doesNotMatch(status.children.at(-1), /done|failed|succeeded/i);
  state.status = { phase: 'done', ok: 1, fail: 1, moved: 0 };
  await poll();
  assert.equal(node('popup-body').dataset.checkMoves, 'false');
  assert.equal(node('fail-label').textContent, 'Failed');
  assert.doesNotMatch(status.children.at(-1), /#1|both folders/i);
});

test('IMAP results qualify local checks without obscuring counts or carrying the warning into another batch', async t => {
  const { state, node, poll } = await panel(t);
  const status = node('inline-status');
  for (const phase of ['done', 'cancelled']) {
    state.status = { phase, ok: 2, fail: 1, moved: 1, imapTagChecks: 2, skippedNotes: ['Skipped by rule'] };
    await poll();
    assert.match(status.children.at(-1), /IMAP.*locally.*2.*reconnect/i);
    assert.match(status.className, /warning/);
    assert.equal(node(phase === 'done' ? 'ok-label' : 'ok-label-2').textContent, 'Processed');
    if (phase === 'done') assert.match(node('done-moved').textContent, /Moved 1.*\nSkipped by rule/);
  }
  state.status = { phase: 'done', ok: 2, fail: 0, moved: 2, imapTagChecks: 1, uncheckedDestinations: 1 };
  await poll();
  assert.match(status.children.at(-1), /verify 1.*destination folder.*copies.*tags.*IMAP.*locally/i);
  assert.match(status.className, /warning/);
  state.status = { phase: 'done', ok: 1, fail: 0, moved: 1 };
  await poll();
  assert.doesNotMatch(status.children.at(-1), /IMAP/);
  assert.match(status.className, /success/);
  assert.equal(node('ok-label').textContent, 'Succeeded');
});
