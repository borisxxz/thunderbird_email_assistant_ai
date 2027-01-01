import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('web-ext can parse HTML and report inline scripts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'email-assistant-lint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 2, name: 'Parser fixture', version: '1.0',
    browser_action: { default_popup: 'popup.html' },
  }));
  writeFileSync(join(dir, 'popup.html'),
    '<!doctype html><title>Example</title><script>document.title = "Demo";</script>');

  // A successful build alone never exercises the HTML selector engine used by lint.
  const cli = fileURLToPath(new URL('bin/web-ext.js', import.meta.resolve('web-ext')));
  const output = execFileSync(process.execPath, [
    cli, 'lint', '--source-dir', dir, '--output=json', '--no-config-discovery', '--no-input',
  ], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const result = JSON.parse(output);
  assert.deepEqual(result.errors, []);
  assert.ok(result.warnings.some(w => w.code === 'INLINE_SCRIPT' && w.file === 'popup.html'));
});
