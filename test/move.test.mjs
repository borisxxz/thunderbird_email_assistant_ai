import test from 'node:test';
import assert from 'node:assert/strict';
import { findMovedMessage, moveWithConfirmation } from '../src/core/move.js';

function fixture() {
  const item = { id: 9, hmid: 'sample@example.invalid' };
  const state = { calls: 0, present: true, matches: [] };
  const messages = {
    async move(ids, folder) {
      state.calls++;
      assert.deepEqual(ids, [9]);
      assert.equal(folder, 'archive');
      if (state.error) throw state.error;
    },
    async get(id) {
      assert.equal(id, 9);
      if (!state.present) throw new Error('Message not found');
      return { id };
    },
    async query(filter) {
      assert.deepEqual(filter, { folderId: 'archive', headerMessageId: item.hmid });
      return { id: state.nextPage, messages: state.matches };
    }
  };
  return { item, state, messages,
    run: () => moveWithConfirmation(messages, item, 'archive', task => task, 30000) };
}

test('a transient rejection is retried when the original is still present', async () => {
  const { state, run } = fixture();
  state.error = new Error('temporarily busy');
  await assert.rejects(run(), /temporarily busy/);
  state.error = null;
  await run();
  assert.equal(state.calls, 2);
});

test('time out, then confirm late delivery without repeating the move', async () => {
  const { state, run } = fixture();
  state.error = new DOMException('wait expired', 'TimeoutError');
  await assert.rejects(run(), { name: 'TimeoutError' });
  state.present = false;
  await assert.rejects(run(), /could not be confirmed/);
  state.matches = [{ id: 14 }];
  assert.deepEqual(await run(), { id: 14 });
  assert.equal(state.calls, 1);
});

test('missing source with zero or ambiguous matches never counts as moved', async () => {
  const { state, run, messages, item } = fixture();
  state.error = new Error('connection lost');
  state.present = false;
  await assert.rejects(run(), /could not be confirmed/);
  state.matches = [{ id: 11 }, { id: 12 }];
  await assert.rejects(run(), /could not be confirmed/);
  state.matches.pop();
  state.nextPage = 'another-page';
  assert.equal(await findMovedMessage(messages, 'archive', item.hmid, x => x), null);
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
