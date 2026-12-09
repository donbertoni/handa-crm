import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

test('Recebimentos renderiza partindo de Leads mesmo sem Map.groupBy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'handa-ui-'));
  const original = Map.groupBy;
  const originalFetch = globalThis.fetch;
  const elements = new Map();
  const listeners = new Map();
  const user = { id: 1, name: 'João Bertoni', role: 'manager' };
  const node = id => {
    if (!elements.has(id)) elements.set(id, { removeAttribute() {}, focus() {}, innerHTML: '' });
    return elements.get(id);
  };
  try {
    await Promise.all(['public/app.mjs', 'src/domain.mjs'].map(file =>
      cp(new URL('../' + file, import.meta.url), join(dir, file.split('/').pop()))));
    Map.groupBy = undefined;
    Object.defineProperties(globalThis, {
      document: { configurable: true, value: { getElementById: node, addEventListener: (name, listener) => listeners.set(name, listener) } },
    });
    globalThis.fetch = async path => ({
      ok: true,
      json: async () => path.endsWith('/session') ? { user } : {
        user, leads: [], reps: [], rate: 1000,
        recoveries: [{ id: 1, lead: 10, artist: 'Artista exemplo', rep: 2, amount: 1000000, recovered: '2024-02-01',
          due: null, status: 'paid', rate: 1000, commission: 100000, paid_on: '2024-03-01', payment_reference: 'REF-001' }],
      },
    });
    await import(pathToFileURL(join(dir, 'app.mjs')));
    const go = page => listeners.get('click')({
      target: { closest: () => ({ classList: { contains: () => false }, dataset: { page } }) },
      preventDefault() {},
    });
    await go('leads');
    assert.match(node('main').innerHTML, /<h1>Leads<\/h1>/);
    await go('wallet');
    assert.match(node('main').innerHTML, /<h1>Recebimentos<\/h1>/);
    assert.match(node('main').innerHTML, /Artista exemplo/);
    assert.match(node('main').innerHTML, /<th scope="col">Status<\/th>/);
    assert.match(node('main').innerHTML, /REF-001/);
    assert.match(node('main').innerHTML, /Pendente · a receber/);
    assert.match(node('main').innerHTML, /Previsto · estimativa/);
  } finally {
    Map.groupBy = original;
    globalThis.fetch = originalFetch;
    delete globalThis.document;
    await rm(dir, { recursive: true, force: true });
  }
});
