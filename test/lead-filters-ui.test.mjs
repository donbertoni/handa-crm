import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('Partners can combine genre and segment on Funnel and Leads without spreadsheet ranks', async t => {
  const handlers = {};
  const requests = [];
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { focus() {}, removeAttribute() {} });
    return nodes.get(id);
  };
  const user = { role: 'partner', name: 'Partner Fixture', locale: 'pt-BR' };
  const leads = [
    { name: 'Indie Fixture', genre: 'Rock', segment: 'b2c' },
    { name: 'Label Fixture', genre: ' rock ', segment: 'b2b' },
    { name: 'Jazz Fixture', genre: 'Jazz', segment: 'b2b' },
    { name: 'Unspecified Fixture', genre: ' ', segment: 'b2c' },
  ].map((lead, id) => ({ ...lead, id, stage: 'prospecting', updated: '2026-01-01', spreadsheet_rank: 'G4' }));
  const globals = {
    document: { documentElement: {}, getElementById: node, addEventListener(event, handler) { handlers[event] = handler; } },
    fetch: async path => {
      requests.push(path);
      return Response.json(path === '/api/session' ? { user } : { user, leads });
    },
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
  const click = button => handlers.click({ target: { closest: () => button }, preventDefault() {} });
  const page = name => click({ classList: { contains: () => false }, dataset: { page: name } });
  const buttons = ['', 'b2c', 'b2b'].map(segment => ({
    dataset: { action: 'filter-segment', segment }, classList: { contains: () => false },
    setAttribute(key, value) { this[key] = value; },
    parentElement: { querySelectorAll: () => buttons },
  }));
  const genre = value => handlers.change({ target: { id: 'genre-filter', dataset: {}, value } });
  for (const view of ['funnel', 'leads']) {
    await page(view);
    const html = node('main').innerHTML;
    assert.match(html, /Todos os gêneros/);
    assert.deepEqual([...html.match(/<select id="genre-filter".*?<\/select>/s)[0].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)]
      .map(match => match.slice(1)), [['', 'Todos os gêneros'], ['jazz', 'Jazz'], ['rock', 'Rock']]);
    assert.match(html, /B2C \(individuais\)/);
    assert.match(html, /B2B \(corporativos\)/);
    assert.doesNotMatch(html, /rank-filter|segment-filter|Classificação na planilha|G4/);

    await genre('rock');
    assert.match(node('results').innerHTML, /Indie Fixture/);
    assert.match(node('results').innerHTML, /Label Fixture/);
    await click(buttons[2]);
    assert.deepEqual(buttons.map(button => button['aria-pressed']), ['false', 'false', 'true']);
    assert.match(node('results').innerHTML, /Label Fixture/);
    assert.doesNotMatch(node('results').innerHTML, /Indie Fixture|Jazz Fixture|Unspecified Fixture/);
    await click(buttons[1]);
    assert.match(node('results').innerHTML, /Indie Fixture/);
    assert.doesNotMatch(node('results').innerHTML, /Label Fixture/);
    await click(buttons[0]);
    await genre('');
    assert.match(node('results').innerHTML, /Jazz Fixture/);
    assert.match(node('results').innerHTML, /Unspecified Fixture/);
  }
  assert.deepEqual(requests, ['/api/session', '/api/bootstrap', '/api/bootstrap?scope=pipeline', '/api/bootstrap?scope=pipeline']);
});
