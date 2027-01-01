import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHANGELOG } from '../src/core/changelog.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const repo = 'thunderbird_email_assistant_ai';
const base = 'email_assistant';
const manifest = JSON.parse(read('manifest.json'));
const cnb = JSON.parse(read('updates-cnb.json'));
const gecko = manifest.browser_specific_settings.gecko;
const transition = ['0.0.29', '0.0.30'];

test('the release version and both localized notes are ready before packaging', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(manifest.version, transition[1]);
  for (const entry of [pkg, lock, lock.packages['']]) assert.equal(entry.version, manifest.version);
  const notes = CHANGELOG[manifest.version];
  for (const locale of ['en', 'zh-CN']) {
    assert.ok(Array.isArray(notes?.[locale]) && notes[locale].length > 0, 'missing notes for ' + locale);
    assert.ok(notes[locale].every(line => typeof line === 'string' && line.trim()));
  }
  assert.notDeepEqual(notes.en, notes['zh-CN']);
});

test('host access and compose remain optional, with no permission to send or save mail', () => {
  assert.deepEqual(manifest.permissions, [
    'messagesRead', 'messagesUpdate', 'messagesMove', 'accountsRead', 'accountsFolders',
    'storage', 'notifications', 'messagesTags', 'messagesTagsList', 'mailTabs'
  ]);
  assert.deepEqual(manifest.optional_permissions, ['http://*/*', 'https://*/*', 'compose']);
});

test('CNB advertises this release or its verified predecessor with matching identity and filename', () => {
  assert.equal(manifest.homepage_url, 'https://github.com/borisxxz/' + repo);
  assert.equal(gecko.update_url, manifest.homepage_url + '/releases/latest/download/updates.json');
  assert.equal(gecko.id, 'email-assistant@borisxxz.github.io');
  assert.deepEqual(Object.keys(cnb.addons), [gecko.id]);
  // While publishing, the live feed must still advertise the previously verified XPI.
  const version = cnb.addons[gecko.id].updates[0].version;
  assert.ok(version === manifest.version ||
    (manifest.version === transition[1] && version === transition[0]));
  const link = 'https://cnb.cool/boris007/' + repo + '/-/releases/download/v' +
    version + '/' + base + '-' + version + '-cnb.xpi';
  assert.deepEqual(cnb.addons[gecko.id].updates.map(x => [x.version, x.update_link]), [[version, link]]);
});

test('both release recipes keep the expected update feed and filename', () => {
  const github = read('.github/workflows/release.yml');
  const cnbRecipe = read('.cnb.yml');
  const cnbFeed = 'https://cnb.cool/boris007/' + repo + '/-/git/raw/main/updates-cnb.json';
  assert.ok(cnbRecipe.includes(gecko.update_url));
  assert.ok(cnbRecipe.includes(cnbFeed));
  assert.ok(github.includes('CNB_REPO="boris007/' + repo + '"'));
  assert.ok(github.includes('REPO="borisxxz/' + repo + '"'));
  assert.ok(github.includes('https://cnb.cool/${CNB_REPO}/-/git/raw/main/updates-cnb.json'));
  assert.ok(github.includes('/releases/download/${TAG}/' + base + '-${VER}-github.xpi'));
  for (const recipe of [github, cnbRecipe]) {
    assert.ok(recipe.includes(base + '-${VER}-cnb.xpi'));
  }
});

test('both build services package each channel with the installed tools', () => {
  const { scripts } = JSON.parse(read('package.json'));
  assert.match(scripts.package, /^web-ext build\b/);
  for (const file of ['AGENTS.md', '项目交接.md', 'src/', 'node_modules/', 'test/', 'scripts/', 'updates-cnb.json']) {
    assert.ok(scripts.package.includes('"' + file + '"'), 'missing package exclusion for ' + file);
  }
  for (const file of ['.github/workflows/release.yml', '.cnb.yml']) {
    const recipe = read(file);
    assert.equal(recipe.match(/\bnpm run package\b/g)?.length, 2);
    assert.doesNotMatch(recipe, /\bnpx\b[^\n]*\bweb-ext\b/);
  }
});

test('the manual CNB check runs only on upstream main and cannot publish', () => {
  const workflow = read('.github/workflows/release.yml').replaceAll('\r', '');
  const job = workflow.split('\n  check-cnb:\n')[1].split('\n  sync-cnb:\n')[0];
  assert.equal(job.match(/^    if: (.+)$/m)[1], "github.event_name == 'workflow_dispatch'" +
    " && github.ref == 'refs/heads/main' && github.repository == 'borisxxz/" + repo + "'");
  assert.match(job, /^    permissions: \{\}$/m);
  assert.doesNotMatch(job, /uses:|gh release|mirror-tag\.sh|git tag|git commit/);
  assert.ok(job.includes('CNB_TOKEN: ${{ secrets.CNB_TOKEN }}'));
  assert.ok(job.includes('git config http.followRedirects false'));
  const remotes = workflow.match(/git remote add cnb .+/g);
  assert.deepEqual(remotes, Array(2).fill('git remote add cnb "https://cnb@cnb.cool/boris007/' + repo + '.git"'));
  assert.deepEqual(job.match(/git push [^)]*/g), [
    'git push --dry-run --no-follow-tags --porcelain cnb "$GITHUB_SHA:refs/heads/main" 2>/dev/null'
  ]);
});

test('only upstream tag pushes may run the official CNB mirror', () => {
  const job = read('.github/workflows/release.yml').split('  sync-cnb:')[1];
  assert.ok(job.includes('bash test/mirror-tag.sh "$GITHUB_REF_NAME" "$RUNNER_TEMP"/verified/*-cnb.xpi'));
  const condition = job.match(/^    if: (.+)$/m)[1];
  assert.equal(condition, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')" +
    " && github.repository == 'borisxxz/" + repo + "'");
});

test('release writes never mirror all tags or force-update another ref', () => {
  const workflow = read('.github/workflows/release.yml');
  const mirror = read('test/mirror-tag.sh');
  const cnbBuild = read('.cnb.yml');
  assert.doesNotMatch(workflow + mirror, /--force|--tags\b|git push .*\+/);
  assert.match(mirror, /git merge-base --is-ancestor/);
  assert.ok(mirror.includes('git ls-remote --refs origin "refs/tags/$tag"'));
  assert.ok(mirror.includes('git push --no-follow-tags cnb "$source_tag:refs/tags/$tag"'));
  assert.ok(workflow.includes('bash test/mirror-tag.test.sh'));
  assert.ok(workflow.includes("if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')"));
  assert.ok(workflow.includes('gh release create "$tag" --verify-tag --draft'));
  assert.ok(workflow.includes('python3 test/mirror-feed.test.py'));
  const promote = mirror.indexOf('release-check.py promote');
  assert.ok(promote >= 0 && promote < mirror.indexOf('git add -- updates-cnb.json'));
  assert.ok(promote < mirror.indexOf('git push --no-follow-tags cnb "$github_main:refs/heads/main"'));
  assert.ok(cnbBuild.indexOf('package cnb-flavored') < cnbBuild.indexOf('type: git:release'));
  assert.ok(cnbBuild.includes('test "$CNB_BRANCH" = "v$VER"'));
});
