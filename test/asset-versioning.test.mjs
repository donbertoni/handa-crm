import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { translate } from '../public/i18n.mjs';

test('production build versions stylesheet, entrypoints and their module dependencies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'handa-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const build = fileURLToPath(new URL('../build.mjs', import.meta.url));
  execFileSync(process.execPath, [build], { env: { ...process.env, HANDA_BUILD_DIR: root } });
  const read = name => readFile(join(root, name), 'utf8');
  const html = await read('index.html');
  const version = html.match(/\/app\.mjs\?v=([a-f0-9]{16})"/)?.[1];
  assert.ok(version);
  for (const asset of ['/style.css', '/i18n.mjs']) assert.ok(html.includes(asset + '?v=' + version + '"'));
  const onboarding = await read('onboarding.html');
  for (const asset of ['/style.css', '/onboarding.mjs']) assert.ok(onboarding.includes(asset + '?v=' + version + '"'));
  const app = await read('app.mjs');
  for (const asset of ['./domain.mjs', './i18n.mjs']) assert.ok(app.includes(asset + '?v=' + version + "'"));
  assert.ok((await read('onboarding.mjs')).includes('./i18n.mjs?v=' + version + "'"));
});

test('missing or non-string translation keys do not throw', () => {
  for (const value of [undefined, null, 42, {}, false]) assert.equal(translate('en', value), '');
  assert.equal(translate('en', 'Custom {name}', { name: 'value' }), 'Custom value');
});
