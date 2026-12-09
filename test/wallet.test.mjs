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
  const leads = [];
  const recoveries = [{ id: 1, lead: 10, artist: 'Artista exemplo', rep: 2, amount: 1000000, recovered: '2024-02-01',
    due: null, status: 'paid', rate: 1000, commission: 100000, paid_on: '2024-03-01', payment_reference: 'REF-001' },
  { id: 2, lead: 11, artist: 'Artista anterior', rep: 2, amount: 10000, recovered: '2024-02-01',
    due: null, status: 'paid', rate: 1000, commission: 1000, paid_on: null }];
  const node = id => {
    if (!elements.has(id)) elements.set(id, { removeAttribute() {}, focus() {}, innerHTML: '' });
    return elements.get(id);
  };
  try {
    await Promise.all(['public/app.mjs', 'public/i18n.mjs', 'src/domain.mjs'].map(file =>
      cp(new URL('../' + file, import.meta.url), join(dir, file.split('/').pop()))));
    Map.groupBy = undefined;
    Object.defineProperties(globalThis, {
      document: { configurable: true, value: { getElementById: node, addEventListener: (name, listener) => listeners.set(name, listener) } },
    });
    globalThis.fetch = async path => ({
      ok: true,
      json: async () => path.endsWith('/session') ? { user } : {
        user, leads, reps: [], managers: [user], rate: 1000, commissionTotals: { expected: 0, pending: 0, paid: 100000 },
        recoveries,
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
    assert.match(node('main').innerHTML, /01\/02\/2024/);
    assert.match(node('main').innerHTML, /01\/03\/2024/);
    assert.match(node('main').innerHTML, /Data não registrada/);
    assert.match(node('main').innerHTML, /Pendente · a receber/);
    assert.match(node('main').innerHTML, /Previsto · estimativa/);
    recoveries.length = 0;
    for (const [locale, hint] of [
      ['pt-BR', 'Disponível quando um lead chegar a Contrato assinado.'],
      ['en', 'Available once a lead reaches Contract signed.'],
      ['es', 'Disponible cuando un lead llegue a Contrato firmado.'],
    ]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      const rendered = node('main').innerHTML;
      assert.ok(rendered.includes(`data-action="recovery" disabled title="${hint}" aria-describedby="recovery-entry-hint"`));
      assert.ok(rendered.includes(`<p id="recovery-entry-hint">${hint}</p>`));
      assert.ok(rendered.match(/<div class="empty">([^<]+)<\/div>/)[1].includes(hint));
    }
    leads.push({ stage: 'signed' });
    await go('wallet');
    assert.match(node('main').innerHTML, /data-action="recovery">/);
    assert.doesNotMatch(node('main').innerHTML, /recovery-entry-hint/);
    await listeners.get('change')({ target: { dataset: { locale: '' }, value: 'pt-BR' } });
    await listeners.get('click')({ target: { closest: () => ({ classList: { contains: () => false }, dataset: { action: 'logout' } }) } });
    assert.match(node('auth').innerHTML, /class="brand"><svg[^>]+aria-hidden="true"/);
  } finally {
    Map.groupBy = original;
    globalThis.fetch = originalFetch;
    delete globalThis.document;
    await rm(dir, { recursive: true, force: true });
  }
});

test('representante criado aparece de imediato no cadastro de artistas', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'handa-ui-'));
  const originalFetch = globalThis.fetch;
  const originalFormData = globalThis.FormData;
  const elements = new Map();
  const listeners = new Map();
  const user = { id: 1, name: 'João Bertoni', role: 'manager' };
  const manager = { id: 6, name: 'Outra gerente', role: 'manager' };
  const rep = { id: 5, name: 'Nova representante', email: 'rep@example.test', role: 'rep', active: 1 };
  const reps = [];
  const node = id => {
    if (!elements.has(id)) elements.set(id, { removeAttribute() {}, focus() {}, classList: { toggle() {} },
      querySelector() {}, showModal() { this.open = true; }, innerHTML: '' });
    return elements.get(id);
  };
  try {
    await Promise.all(['public/app.mjs', 'public/i18n.mjs', 'src/domain.mjs'].map(file =>
      cp(new URL('../' + file, import.meta.url), join(dir, file.split('/').pop()))));
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      getElementById: node, addEventListener: (name, listener) => listeners.set(name, listener),
    } });
    globalThis.FormData = class { constructor(form) { return Object.entries(form.values); } };
    globalThis.fetch = async (path, { method }) => {
      if (path === '/api/users' && method === 'POST') {
        reps.push(rep);
        return { ok: true, json: async () => ({ user: rep, temporaryPassword: 'senha temporária de teste' }) };
      }
      return { ok: true, json: async () => ({
        '/api/session': { user },
        '/api/bootstrap': { user, leads: [], reps: reps.slice(), managers: [user, manager], rate: 1000, recoveries: [] },
        '/api/users': [user, ...reps],
      })[path] };
    };
    await import(pathToFileURL(join(dir, 'app.mjs')));
    const click = async dataset => listeners.get('click')({
      target: { closest: () => ({ classList: { contains: () => false }, dataset }) },
      preventDefault() {},
    });
    await click({ page: 'users' });
    const form = { querySelector: () => ({}), dataset: { form: 'new-user' }, values: rep };
    await listeners.get('submit')({ target: { closest: () => form }, preventDefault() {} });
    await click({ page: 'leads' });
    await click({ action: 'new' });
    assert.match(node('dialog').innerHTML, /<option value="5">Nova representante<\/option>/);
    assert.match(node('dialog').innerHTML, /<option value="6">Outra gerente<\/option>/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.FormData = originalFormData;
    delete globalThis.document;
    await rm(dir, { recursive: true, force: true });
  }
});
