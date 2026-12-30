import test from 'node:test';
import assert from 'node:assert/strict';

async function fixture(t) {
  const requests = [];
  const select = {
    options: [], value: '',
    replaceChildren() { this.options = []; this.value = ''; },
    appendChild(option) { this.options.push(option); }
  };
  const globals = {
    document: {
      addEventListener() {}, createElement: () => ({}),
      getElementById(id) { assert.equal(id, 'tag-folder'); return select; }
    },
    messenger: { accounts: { list: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) } }
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = globalThis[key];
    t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
    globalThis[key] = value;
  }
  const { fillFolderSelect } = await import(`../src/options/options.js?case=${encodeURIComponent(t.name)}`);
  return { requests, select, fillFolderSelect };
}

const accounts = [{ name: 'Fixture', rootFolder: { id: 'archive', path: '/Archive' } }];

test('an unavailable saved destination survives a failed list and can be refreshed', async t => {
  const { requests, select, fillFolderSelect } = await fixture(t);
  t.mock.method(console, 'error', () => {});
  const first = fillFolderSelect('archive');
  requests[0].reject(new Error('offline'));
  await first;
  assert.equal(select.value, 'archive');
  assert.match(select.options.find(o => o.value === 'archive').textContent, /unavailable/i);
  const retry = fillFolderSelect('archive');
  requests[1].resolve(accounts);
  await retry;
  assert.equal(select.value, 'archive');
  assert.deepEqual(select.options.map(o => o.value), ['auto', 'none', 'archive']);
  assert.equal(select.options.at(-1).textContent, 'Fixture/Archive');
});

test('a quick save and a late folder list cannot reuse another tag destination', async t => {
  const { requests, select, fillFolderSelect } = await fixture(t);
  const first = fillFolderSelect('archive');
  assert.equal(select.value, 'archive');
  const second = fillFolderSelect('none');
  assert.equal(select.value, 'none');
  requests[1].resolve([]);
  await second;
  requests[0].resolve(accounts);
  await first;
  assert.equal(select.value, 'none');
  assert.deepEqual(select.options.map(o => o.value), ['auto', 'none']);
});

test('legacy empty destinations default to auto but explicit edits win while loading', async t => {
  const { requests, select, fillFolderSelect } = await fixture(t);
  const loading = fillFolderSelect('');
  assert.equal(select.value, 'auto');
  select.value = 'none';
  requests[0].resolve(accounts);
  await loading;
  assert.equal(select.value, 'none');
});
