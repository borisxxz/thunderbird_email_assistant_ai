#!/usr/bin/env node
// Usage: node scripts/verify-release.mjs [vX.Y.Z | X.Y.Z] [--wait]
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import AdmZip from 'adm-zip';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const id = manifest.browser_specific_settings.gecko.id;
const github = 'https://github.com/borisxxz/thunderbird_email_assistant_ai';
const cnb = 'https://cnb.cool/boris007/thunderbird_email_assistant_ai/-';
const feeds = {
  github: github + '/releases/latest/download/updates.json',
  cnb: cnb + '/git/raw/main/updates-cnb.json',
};
const sha256 = data => createHash('sha256').update(data).digest('hex');
const MiB = 1024 * 1024;

// Only report diagnostics we control. Network errors can contain signed URLs,
// and invalid responses may contain arbitrary text.
class CheckError extends Error {}
function check(condition, message) {
  if (!condition) throw new CheckError(message);
}

export function parseArgs(args) {
  const versions = args.filter(arg => arg !== '--wait');
  const waitCount = args.length - versions.length;
  const match = /^v?(\d+\.\d+\.\d+)$/.exec(versions[0] ?? manifest.version);
  check(match && versions.length <= 1 && waitCount <= 1,
    'Usage: node scripts/verify-release.mjs [vX.Y.Z | X.Y.Z] [--wait]');
  return { version: match[1], wait: waitCount === 1 };
}

async function download(url, limit) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(25000) });
    check(response.status === 200, 'HTTP ' + response.status);
    check(!response.redirected || response.url.startsWith('https://'), 'insecure redirect');
    check(response.body, 'empty response');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= limit, 'response too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    if (err instanceof CheckError) throw err;
    // Some networks can reach GitHub only via curl. Preserve the binary body.
    const { stdout } = await promisify(execFile)('curl', [
      '-q', '-fsSL', '--proto', '=https', '--max-time', '25', '--max-filesize', String(limit),
      '--write-out', '%{http_code}', url,
    ], { encoding: 'buffer', windowsHide: true, maxBuffer: limit + 3 });
    check(stdout.subarray(-3).toString() === '200', 'unexpected HTTP status');
    return stdout.subarray(0, -3);
  }
}

function checkFeed(bytes, version, link) {
  const { addons } = JSON.parse(bytes);
  const updates = addons?.[id]?.updates;
  check(Object.keys(addons ?? {}).length === 1 && Array.isArray(updates) && updates.length === 1,
    'expected one update for this extension');
  check(updates[0]?.version === version, 'expected version ' + version);
  check(updates[0].update_link === link, 'wrong download link');
}

function inspectXpi(bytes, version, channel) {
  const files = new Map();
  let item;
  let size = 0;
  for (const entry of new AdmZip(bytes).getEntries()) {
    if (entry.isDirectory) continue;
    size += entry.header.size;
    check(size <= 32 * MiB, 'unpacked XPI too large');
    const data = entry.getData();
    check(data.length === entry.header.size && crc32(data) === entry.header.crc, 'corrupt XPI entry');
    if (entry.entryName === 'manifest.json') item = JSON.parse(data);
    else files.set(entry.entryName, sha256(data));
  }
  const gecko = item?.browser_specific_settings?.gecko;
  check(gecko?.id === id, 'missing manifest or wrong extension ID');
  check(item.version === version, 'wrong package version');
  check(gecko.update_url === feeds[channel], 'wrong package update URL');
  const required = [item.background?.page, 'background-bundle.js', item.options_ui?.page,
    ...Object.values(item.icons ?? {})];
  check(required.every(name => files.has(name)), 'missing extension entry');

  // A public version may predate the working tree. Compare the published
  // manifests to one another, including permissions, except for the feed.
  delete gecko.update_url;
  return { manifest: item, files };
}

async function verify(name, run) {
  try {
    return { name, ok: true, ...await run() };
  } catch (err) {
    return { name, ok: false, detail: err instanceof CheckError ? err.message : 'unavailable or invalid response' };
  }
}

export async function verifyRelease(version) {
  const base = '/releases/download/v' + version + '/email_assistant-' + version;
  const gh = github + base + '-github.xpi';
  const cn = cnb + base + '-cnb.xpi';
  const feed = (name, channel, link) => verify(name, async () => {
    checkFeed(await download(feeds[channel], MiB), version, link);
    return { detail: 'version ' + version };
  });
  const results = await Promise.all([
    feed('GitHub updates.json', 'github', gh),
    feed('CNB updates-cnb.json', 'cnb', cn),
  ]);
  // During propagation, wait for both feeds before downloading any packages.
  if (results.some(r => !r.ok)) return results;

  const xpi = (name, channel, url) => verify(name, async () => {
    const bytes = await download(url, 8 * MiB);
    const contents = inspectXpi(bytes, version, channel);
    return { contents, detail: bytes.length + ' bytes, SHA-256 ' + sha256(bytes) };
  });
  const packages = await Promise.all([
    xpi('GitHub -github.xpi', 'github', gh),
    xpi('GitHub -cnb.xpi', 'cnb', github + base + '-cnb.xpi'),
    xpi('CNB -cnb.xpi', 'cnb', cn),
  ]);
  results.push(...packages);
  if (packages.every(r => r.ok)) {
    const ok = packages.every(r => isDeepStrictEqual(r.contents, packages[0].contents));
    results.push({ name: 'Cross-channel contents', ok, detail: ok ? 'match' : 'manifest or files differ' });
  }
  return results;
}

async function main() {
  const { version, wait } = parseArgs(process.argv.slice(2));
  console.log(`Verifying release v${version} on both channels...`);
  const deadline = Date.now() + 20 * 60 * 1000;
  do {
    const results = await verifyRelease(version);
    for (const { name, ok, detail } of results) {
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${detail})`);
    }
    if (results.every(r => r.ok)) {
      console.log(`Release v${version} is live on both channels.`);
      return;
    }
    if (!wait) return 1;
    await sleep(Math.min(30000, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  console.error(`Timed out waiting for v${version} to go live.`);
  return 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = await main() ?? 0;
  } catch (err) {
    console.error(err instanceof CheckError ? err.message : 'Release verification failed.');
    process.exitCode = 1;
  }
}
