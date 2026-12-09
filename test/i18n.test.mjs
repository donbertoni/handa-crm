import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { dictionaries, errorCode, locales, preferredLocale, translate } from '../public/i18n.mjs';
import { parseDateEntry, parseUSD, stages, statuses } from '../src/domain.mjs';

test('interface e erros têm traduções em português, espanhol e inglês', async () => {
  const app = (await Promise.all(['app.mjs', 'onboarding.mjs'].map(file => readFile(new URL('../public/' + file, import.meta.url), 'utf8')))).join('\n');
  const required = [
    ...Array.from(app.matchAll(/\bt\("([^"]+)"(?:\)|,)/g), match => match[1]),
    ...[...stages, ...statuses].map(([, label]) => label),
  ];
  for (const locale of locales) {
    assert.deepEqual(Object.keys(dictionaries[locale]), Object.keys(dictionaries['pt-BR']));
    for (const key of [...required, ...Object.keys(dictionaries['pt-BR'])]) {
      assert.ok(dictionaries[locale][key]?.trim(), locale + ': ' + key);
    }
  }
  assert.equal(preferredLocale('fr, en;q=0.3, es-MX;q=0.9'), 'es');
  assert.equal(preferredLocale('pt-PT'), 'pt-BR');
  assert.equal(preferredLocale(), 'pt-BR');
  assert.equal(translate('en', 'E-mail ou senha inválidos.'), 'Invalid email or password.');
  assert.equal(errorCode('E-mail ou senha inválidos.'), 'invalid_credentials');
  assert.equal(parseDateEntry('12/07/2026', 'en'), '2026-12-07');
  assert.equal(parseDateEntry('12/07/2026', 'es'), '2026-07-12');
  for (const value of ['1.234,56', '1234,56', '1234.56', 'US$ 1,234.56']) assert.equal(parseUSD(value), 123456);
  assert.equal(parseUSD('1,234', 'en'), 123400);
  assert.equal(parseUSD('12,345,678', 'en'), 1234567800);
  for (const locale of ['pt-BR', 'es']) assert.throws(() => parseUSD('1,234', locale), /1\.234 ou 1234/);
});
