import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectDestination, moveIdentity, moveIsUnconfirmed, moveWithConfirmation } from '../src/core/move.js';

const destination = id => ({ id, headerMessageId: 'sample@example.invalid', folder: { id: 'archive' } });

function fixture() {
  const headers = { 'message-id': ['<sample@example.invalid>'] };
  const item = { id: 9, hmid: 'sample@example.invalid', identity: moveIdentity(headers), localMove: true };
  const state = { calls: 0, present: true, matches: [] };
  const messages = {
    async getHeaders() { return headers; },
    async move(ids, folder) {
      state.calls++;
      assert.deepEqual(ids, [9]);
      assert.equal(folder, 'archive');
      if (state.error) throw state.error;
    },
    async get(id) {
      assert.equal(id, 9);
      if (!state.present) throw new Error('Message not found');
      return { id, headerMessageId: item.hmid, folder: { id: 'inbox' } };
    },
    async query(filter) {
      assert.deepEqual(filter, { folderId: 'archive', headerMessageId: item.hmid });
      return { id: state.nextPage, messages: state.matches };
    }
  };
  return { item, state, messages,
    run: () => moveWithConfirmation(messages, item, 'archive', task => task, 30000) };
}

test('a local rejection is retried when the original is still present', async () => {
  const { state, run } = fixture();
  state.error = new Error('temporarily busy');
  await assert.rejects(run(), /temporarily busy/);
  state.error = null;
  await run();
  assert.equal(state.calls, 2);
});

for (const error of [new Error('temporarily busy'), new DOMException('cancelled', 'AbortError')]) {
  test(`an IMAP ${error.name} cannot authorize a replay or a failure marker while both indexes are stale`, async () => {
    const { state, item, run } = fixture();
    item.localMove = false;
    state.error = error;
    await assert.rejects(run(), error);
    assert.equal(moveIsUnconfirmed(item), true);
    state.error = null;
    await assert.rejects(run(), error);
    assert.equal(moveIsUnconfirmed(item), true);
    state.present = false;
    state.matches = [destination(14)];
    assert.deepEqual(await run(), destination(14));
    assert.equal(moveIsUnconfirmed(item), false);
    assert.equal(state.calls, 1);
  });
}

test('time out, then confirm late delivery without repeating the move', async () => {
  const { state, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  await assert.rejects(run(), { name: 'TimeoutError' });
  state.present = false;
  await assert.rejects(run(), /could not be confirmed/);
  state.matches = [destination(14)];
  assert.deepEqual(await run(), destination(14));
  assert.equal(state.calls, 1);
});

test('a text-only timeout cannot cause a second MOVE while the source is visible', async () => {
  const { state, run } = fixture();
  state.error = new Error('server timed out');
  await assert.rejects(run(), /timed out/);
  await assert.rejects(run(), /timed out/);
  assert.equal(state.calls, 1);
});

test('a rejection after the copy arrived waits for source removal without resending', async () => {
  const { state, run } = fixture();
  state.error = new Error('connection closed');
  state.matches = [destination(14)];
  await assert.rejects(run(), /connection closed/);
  state.present = false;
  assert.deepEqual(await run(), destination(14));
  assert.equal(state.calls, 1);
});

test('a copy appearing between attempts prevents a retry even after an initially empty check', async () => {
  const { state, run } = fixture();
  state.error = new Error('temporarily busy');
  await assert.rejects(run(), /temporarily busy/);
  state.matches = [destination(14)];
  await assert.rejects(run(), /temporarily busy/);
  state.present = false;
  assert.deepEqual(await run(), destination(14));
  assert.equal(state.calls, 1);
});

test('a different single match on the next poll cannot replace a previous candidate', async () => {
  const { state, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  state.matches = [destination(14)];
  await assert.rejects(run(), { name: 'TimeoutError' });
  state.present = false;
  state.matches = [destination(15)];
  await assert.rejects(run(), /could not be confirmed/);
  assert.equal(state.calls, 1);
});

test('a missing source ID does not confirm a move while a copy remains in the source folder', async () => {
  const { item, state, messages, run } = fixture();
  item.sourceFolderId = 'inbox';
  state.error = new DOMException('wait expired', 'TimeoutError');
  state.present = false;
  state.matches = [destination(14)];
  const query = messages.query;
  const folders = [];
  messages.query = async filter => {
    folders.push(filter.folderId);
    assert.equal(filter.headerMessageId, item.hmid);
    return filter.folderId === 'inbox' ? { messages: [{ id: 23 }] } : query(filter);
  };
  await assert.rejects(run(), /could not be confirmed/);
  assert.ok(folders.includes('inbox'));
  assert.equal(state.calls, 1);
});

test('once multiple copies have been seen a later survivor is still ambiguous', async () => {
  const { state, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  state.present = false;
  state.matches = [destination(14), destination(15)];
  await assert.rejects(run(), /could not be confirmed/);
  state.matches.pop();
  await assert.rejects(run(), /could not be confirmed/);
  assert.equal(state.calls, 1);
});

test('an unrelated lookup error is not evidence that the source message is gone', async () => {
  const { state, messages, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  state.matches = [destination(14)];
  messages.get = async () => { throw new Error('Folder not found'); };
  await assert.rejects(run(), /Folder not found/);
  assert.equal(state.calls, 1);
});

test('a missing response from a source lookup is not proof of deletion', async () => {
  const { state, messages, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  state.matches = [destination(14)];
  messages.get = async () => null;
  await assert.rejects(run(), /could not be confirmed/);
  assert.equal(state.calls, 1);
});

test('conflicting or incomplete destination results are not relocation candidates', async () => {
  const { item, state, messages } = fixture();
  for (const match of [{}, { id: 14 }, { ...destination(14), external: true },
    { ...destination(14), folder: { id: 'inbox' } }, { ...destination(14), folder: undefined },
    { ...destination(14), headerMessageId: 'other@example.invalid' }, { ...destination(14), headerMessageId: undefined }]) {
    state.matches = [match];
    assert.deepEqual(await inspectDestination(messages, 'archive', item.hmid, x => x), { match: null, multiple: false });
  }
});

test('missing source with zero or ambiguous matches never counts as moved', async () => {
  const { state, run, messages, item } = fixture();
  state.error = new Error('connection lost');
  state.present = false;
  await assert.rejects(run(), /could not be confirmed/);
  state.matches = [destination(11), destination(12)];
  await assert.rejects(run(), /could not be confirmed/);
  state.matches.pop();
  state.nextPage = 'another-page';
  assert.deepEqual(await inspectDestination(messages, 'archive', item.hmid, x => x), { match: null, multiple: false });
  item.hmid = '';
  await assert.rejects(run(), /could not be confirmed/);
  assert.equal(state.calls, 1);
});

test('cancellation does not start another IMAP request', async () => {
  const { state, run, messages } = fixture();
  state.error = new DOMException('cancelled', 'AbortError');
  messages.get = () => assert.fail('unexpected read');
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(state.calls, 1);
});

test('relocation polling stops at the first ambiguous page, even if only one copy would remain', async () => {
  for (const page of [
    { messages: [destination(7), destination(8)] },
    { id: 'cursor', messages: [destination(7), destination(8)] },
    { id: 'cursor', messages: [destination(7)] },
    { id: 'cursor', messages: [] },
    { messages: [{ ...destination(7), folder: { id: 'other' } }] },
    {}
  ]) {
    const responses = [{ messages: [] }, page, { messages: [destination(7)] }];
    const api = { query: async () => responses.shift() };
    const delays = [];
    const { match, multiple } = await inspectDestination(api, 'archive', 'sample@example.invalid', x => x, async ms => {
      delays.push(ms);
      return true;
    });
    assert.equal(match, null);
    assert.equal(multiple, page.messages?.length > 1);
    assert.equal(delays.length, 1);
    assert.equal(responses.length, 1);
  }
});

test('relocation polling is bounded and cancellation stops before another query', async () => {
  for (const proceed of [false, true]) {
    let queries = 0;
    const api = { query: async () => { queries++; return { messages: [] }; } };
    const delays = [];
    const { match } = await inspectDestination(api, 'archive', 'sample', x => x, async ms => {
      delays.push(ms);
      return proceed;
    });
    assert.equal(match, null);
    assert.equal(queries, proceed ? 4 : 1);
    assert.deepEqual(delays, proceed ? [200, 400, 800] : [200]);
  }
});

test('a copy arriving during the permission check stops a retry', async () => {
  const { item, messages, state, run } = fixture();
  state.error = new Error('busy');
  await assert.rejects(run(), /busy/);
  state.error = null;
  const beforeSend = async () => { state.matches = [destination(42)]; };
  await assert.rejects(moveWithConfirmation(messages, item, 'archive', x => x, 30000, undefined, beforeSend), /busy/);
  assert.equal(state.calls, 1);
});

test('slow successful empty queries share a single ten-second relocation budget', async t => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const timeouts = [];
  const api = { query: async () => ({ messages: [] }) };
  const withTimeout = (task, ms) => {
    timeouts.push(ms);
    now += 4800;
    return task;
  };
  const { match } = await inspectDestination(api, 'archive', 'sample', withTimeout, async ms => {
    now += ms;
    return true;
  });
  assert.equal(match, null);
  assert.deepEqual(timeouts, [10000, 5000]);
});
