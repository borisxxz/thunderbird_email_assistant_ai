import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import AdmZip from 'adm-zip';
import { parseArgs, verifyRelease } from '../scripts/verify-release.mjs';

const local = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const { id, update_url: githubFeed } = local.browser_specific_settings.gecko;
const version = '7.8.9';
const cnb = 'https://cnb.cool/boris007/thunderbird_email_assistant_ai/-';
const cnbFeed = cnb + '/git/raw/main/updates-cnb.json';
const base = '/releases/download/v7.8.9/email_assistant-7.8.9';
const githubXpi = local.homepage_url + base + '-github.xpi';
const mirrorXpi = local.homepage_url + base + '-cnb.xpi';
const cnbXpi = cnb + base + '-cnb.xpi';

function feed(link, change = {}) {
  return JSON.stringify({ addons: { [id]: { updates: [{ version, update_link: link, ...change }] } } });
}

function xpi(url, change = {}) {
  const manifest = structuredClone(local);
  manifest.version = version;
  manifest.browser_specific_settings.gecko.update_url = url;
  change.edit?.(manifest);
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
  for (const name of [manifest.background.page, manifest.options_ui.page, ...Object.values(manifest.icons)]) {
    zip.addFile(name, Buffer.from(name));
  }
  if (!change.missing) zip.addFile('background-bundle.js', Buffer.from(change.code ?? 'code'));
  if (change.comment) zip.addZipComment(change.comment);
  return zip.toBuffer();
}

// Exact URL matching keeps these tests offline, including the two CNB builds.
function fixture(t) {
  const files = new Map([
    [githubFeed, feed(githubXpi)], [cnbFeed, feed(cnbXpi)],
    [githubXpi, xpi(githubFeed)], [mirrorXpi, xpi(cnbFeed, { comment: 'mirror' })], [cnbXpi, xpi(cnbFeed)],
  ]);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options?.method ?? 'GET']);
    if (!files.has(url)) return new Response(null, { status: 404 });
    const data = files.get(url);
    return data instanceof Response ? data : new Response(data);
  });
  return { files, calls };
}

test('release CLI accepts tag and numeric versions and defaults only when omitted', () => {
  assert.deepEqual(parseArgs([]), { version: local.version, wait: false });
  assert.deepEqual(parseArgs(['--wait']), { version: local.version, wait: true });
  assert.deepEqual(parseArgs(['v7.8.9', '--wait']), { version, wait: true });
  assert.deepEqual(parseArgs(['--wait', '7.8.9']), { version, wait: true });
  for (const args of [['v7.8'], ['7.8.9x'], [''], ['--unknown'], ['7.8.9', 'v7.8.9'], ['--wait', '--wait']]) {
    assert.throws(() => parseArgs(args), /Usage/);
  }
});

test('checks both feeds and three full XPI downloads, ignoring ZIP metadata', async t => {
  const { files, calls } = fixture(t);
  assert.ok(!files.get(mirrorXpi).equals(files.get(cnbXpi)));
  const results = await verifyRelease(version);
  assert.ok(results.every(r => r.ok));
  assert.equal(results.filter(r => /SHA-256 [a-f0-9]{64}/.test(r.detail)).length, 3);
  assert.deepEqual(calls, [...files.keys()].map(url => [url, 'GET']));
});

test('rejects ambiguous feeds, other extensions, stale versions and wrong links before downloading', async t => {
  const { files, calls } = fixture(t);
  const update = { version, update_link: githubXpi };
  for (const bad of [
    JSON.stringify({ addons: { other: { updates: [update] } } }),
    JSON.stringify({ addons: { [id]: { updates: [update, update] } } }),
    feed(githubXpi, { version: '7.8.8' }), feed(cnbXpi), feed(mirrorXpi), 'not JSON',
  ]) {
    files.set(githubFeed, bad);
    const failed = (await verifyRelease(version)).filter(r => !r.ok);
    assert.deepEqual(failed.map(r => r.name), ['GitHub updates.json']);
  }
  assert.ok(calls.every(([url]) => url === githubFeed || url === cnbFeed));
});

test('rejects non-XPI responses and invalid packages without printing their content', async t => {
  const { files } = fixture(t);
  for (const bad of [
    new Response('private text', { status: 404 }), new Response(null), '<html>private text</html>',
    Buffer.alloc(8 * 1024 * 1024 + 1), xpi(cnbFeed).subarray(0, 100), xpi(githubFeed),
    xpi(cnbFeed, { edit: m => { m.version = '7.8.8'; } }),
    xpi(cnbFeed, { edit: m => { m.browser_specific_settings.gecko.id = 'private text'; } }),
    xpi(cnbFeed, { missing: true }),
  ]) {
    files.set(mirrorXpi, bad);
    const failed = (await verifyRelease(version)).filter(r => !r.ok);
    assert.deepEqual(failed.map(r => r.name), ['GitHub -cnb.xpi']);
    assert.doesNotMatch(failed[0].detail, /private text/);
  }
});

test('rejects different permissions or file contents across correctly routed packages', async t => {
  const { files } = fixture(t);
  for (const change of [{ edit: m => { m.permissions.push('tabs'); } }, { code: 'other' }]) {
    files.set(cnbXpi, xpi(cnbFeed, change));
    const failed = (await verifyRelease(version)).filter(r => !r.ok);
    assert.deepEqual(failed.map(r => r.name), ['Cross-channel contents']);
  }
});

test('rejects a corrupt ZIP directory even if the local entry still decompresses', async t => {
  const { files } = fixture(t);
  const archive = files.get(githubXpi);
  const central = archive.indexOf('PK\x01\x02');
  assert.ok(central >= 0);
  archive[central + 16] ^= 1; // Change just the central directory CRC-32.
  const failed = (await verifyRelease(version)).filter(r => !r.ok);
  assert.deepEqual(failed.map(r => r.name), ['GitHub -github.xpi']);
});
