import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('BDR Suggestions requests all, artist, and business rows from the API', async t => {
  const handlers = {}, nodes = new Map(), requests = [];
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { focus() {}, removeAttribute() {} });
    return nodes.get(id);
  };
  const user = { role: 'admin', name: 'Admin Fixture', locale: 'en' };
  const bootstrap = { user, leads: [], recoveries: [], reps: [], managers: [], markets: ['BR'] };
  const rows = [
    { id: 'artist', country: 'BR', payload: { name: 'Legacy Artist' } },
    { id: 'company', country: 'BR', payload: { name: 'Publisher Fixture', segment: 'b2b' } },
  ].map(row => ({ ...row, evaluation: { unscored: true } }));
  const globals = {
    document: { documentElement: {}, getElementById: node, querySelector() { return null; },
      addEventListener(event, handler) { handlers[event] = handler; } },
    async fetch(path) {
      requests.push(path);
      if (path.startsWith('/api/bdr?')) {
        const segment = new URL(path, 'https://example.test').searchParams.get('segment');
        return Response.json(rows.filter(row => !segment || (row.payload.segment ?? 'b2c') === segment));
      }
      if (path === '/api/bdr/chat') return Response.json({ turns: [], candidates: [] });
      return Response.json(bootstrap);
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
  const click = dataset => handlers.click({ target: { closest: () => ({ dataset, classList: { contains: () => false } }) },
    preventDefault() {} });
  await click({ page: 'prospecting' });
  const html = () => node('main').innerHTML;
  assert.match(html(), /data-segment="" aria-pressed="true">All/);
  assert.match(html(), /Legacy Artist/);
  assert.match(html(), /Publisher Fixture/);
  const filter = segment => click({ action: 'filter-bdr-segment', segment });
  await filter('b2c');
  assert.match(html(), /Legacy Artist/);
  assert.doesNotMatch(html(), /Publisher Fixture/);
  await filter('b2b');
  assert.match(html(), /Publisher Fixture/);
  assert.doesNotMatch(html(), /Legacy Artist/);
  await filter('');
  assert.match(html(), /Legacy Artist/);
  assert.match(html(), /Publisher Fixture/);
  assert.deepEqual(requests.filter(path => path.startsWith('/api/bdr?')), [
    '/api/bdr?country=&segment=', '/api/bdr?country=&segment=b2c', '/api/bdr?country=&segment=b2b', '/api/bdr?country=&segment=',
  ]);
});
