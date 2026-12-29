import test from 'node:test';
import assert from 'node:assert/strict';

test('the panel keeps Start and Retry in the source window and applies the displayed review only', async t => {
  const element = () => ({
    children: [], dataset: {}, style: { setProperty() {} },
    addEventListener(type, cb) { this[type] = cb; },
    setAttribute(key, value) { this[key] = value; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(child) { this.append(child); return child; },
    replaceChildren() { this.children.length = 0; },
  });
  const controls = {};
  const node = id => controls[id] ??= element();
  const events = [], queries = [];
  let sourceOpen = true;
  let status = { phase: 'idle' }, poll;
  const globals = {
    document: {
      ...element(), documentElement: {}, getElementById: node,
      querySelectorAll: () => [], createElement: element, createTextNode: text => text
    },
    window: element(), location: { search: '?win=1' },
    messenger: {
      runtime: {
        sendMessage: async msg => { events.push(msg); return status; }
      },
      storage: { local: { get: async defaults => ({ ...defaults, language: 'en', batchAction: 'tag' }) } },
      mailTabs: {
        async query(filter) {
          queries.push(filter);
          if (filter.windowId === 1) return sourceOpen ? [{ id: 10 }] : [];
          return [{ id: 20 }];
        },
        getSelectedMessages: async id => ({ messages: [{ id }] })
      }
    }
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = globalThis[key];
    t.after(() => { if (old === undefined) delete globalThis[key]; else globalThis[key] = old; });
    globalThis[key] = value;
  }
  t.mock.method(globalThis, 'setTimeout', fn => { poll = fn; });
  await import('../src/popup/popup.js');
  await document.DOMContentLoaded();
  await node('btn-start').click();
  assert.equal(events.at(-1).messages[0].id, 10);
  assert.equal(events.at(-1).batchAction, 'tag');
  sourceOpen = false;
  await node('btn-retry').click();
  assert.deepEqual(events.at(-1).messages, []);
  assert.ok(queries.every(q => q.windowId === 1));

  status = { phase: 'analyzing', batchId: 1, total: 1, current: 0 };
  await poll();
  await node('btn-cancel').click();
  assert.deepEqual(events.at(-1), { type: 'ea.batch.cancel', batchId: 1 });

  status = {
    phase: 'reviewing', batchId: 1, batchAction: 'tag',
    reviewItems: [{ id: 9, subject: 'Old', tags: ['classified'] }],
    catalog: { classified: { name: 'Classified', folderId: 'archive' } }
  };
  await poll();
  assert.match(node('review-desc').textContent, /Tag only/);
  assert.equal(node('review-list').children[0].children.length, 2);
  status = { ...status, batchId: 2, batchAction: 'move', reviewItems: [{ id: 17, tags: ['classified'] }] };
  await poll();
  assert.match(node('review-desc').textContent, /Move only/);
  assert.equal(node('review-list').children[0].children[1].textContent, '→ archive');
  await node('btn-apply').click();
  const apply = events.at(-1);
  assert.equal(apply.type, 'ea.batch.apply');
  assert.equal(apply.batchId, 2);
  assert.equal(apply.items[0].id, 17);
});
