import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('lead detail opens with spreadsheet genre evidence and unrecognized verification fields', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handlers = {};
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {
      classList: { toggle() {} }, focus() {}, querySelector() { return null; },
      removeAttribute() {}, showModal() { this.open = true; },
    });
    return nodes.get(id);
  };
  const user = { role: 'partner', name: 'Partner Fixture', locale: 'pt-BR' };
  const lead = { id: 1, name: 'Artist Fixture', genre: 'Rock', segment: 'b2c', stage: 'prospecting', created: '2026-01-01', updated: '2026-01-01' };
  const evidence = [
    { field: 'genre', source: 'spreadsheet', method: 'imported', value: 'Rock', url: 'spreadsheet:fixture' },
    { field: '<next-field>', source: 'musicbrainz', method: 'listed', value: 'a value' },
  ].map(row => ({ ...row, verified_at: '2026-01-01T00:00:00Z' }));
  const globals = {
    document: { documentElement: {}, getElementById: element, addEventListener(event, handler) { handlers[event] = handler; } },
    fetch: async path => Response.json(path === '/api/leads/1' ? { lead, activity: [], verification: { evidence } } : { user, leads: [lead] }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './domain.mjs' && context.parentURL === new URL('../public/app.mjs', import.meta.url).href) {
        return nextResolve(new URL('../src/domain.mjs', import.meta.url).href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  await import('../public/app.mjs');
  const button = { dataset: { action: 'detail', id: '1' }, classList: { contains: () => false } };
  await handlers.click({ target: { closest: () => button }, preventDefault() {} });
  assert.equal(element('dialog').open, true, element('toast').textContent);
  assert.match(element('dialog').innerHTML, /Gênero musical:<\/strong> Rock · Importado da planilha/);
  assert.match(element('dialog').innerHTML, /&lt;next-field&gt;:<\/strong> a value/);
});
