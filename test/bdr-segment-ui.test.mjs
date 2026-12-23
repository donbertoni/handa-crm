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
  const bootstrap = { user, leads: [], recoveries: [], managers: [], markets: ['BR'],
    reps: [{ id: 1, name: 'Active Partner', active: 1 }, { id: 2, name: 'Inactive Partner', active: 0 }] };
  const chatActions = [];
  let outOfIcp = false;
  const profile = { source: 'youtube', name: 'Channel Fixture', url: 'https://www.youtube.com/channel/fixture',
    thumbnail: 'https://yt3.ggpht.com/channel', subscribers: 25 };
  let chat = { turns: [{ name: 'Old Search Fixture', country: 'BR', count: 1 }], candidates: [profile] };
  const rows = [
    { id: 'artist', country: 'BR', referring_partner_active: false, payload: { name: 'Legacy Artist', referring_partner: 2 } },
    { id: 'company', country: 'BR', referring_partner_active: true, payload: { name: 'Publisher Fixture', segment: 'b2b', referring_partner: 1 } },
  ].map(row => ({ ...row, evaluation: { unscored: true }, verification: { jobs: [{ source: 'youtube', status: 'unavailable' }] } }));
  const globals = {
    document: { documentElement: {}, getElementById: node, querySelector() { return null; },
      addEventListener(event, handler) { handlers[event] = handler; } },
    FormData: class { constructor(form) { return new Map(Object.entries(form.fields)); } },
    async fetch(path, options) {
      requests.push(path);
      if (path === '/api/partner/performance') return Response.json({
        conversion: [{ stage: 'prospecting', entered: 2, advanced: 1, conversion: 0.5 }], closing: 0.5,
        contacted: { day: 1, week: 2, month: 3, semester: 4 }, leads: [{ name: 'Own Lead Fixture', contacts: 3 }],
      });
      if (path === '/api/sdr/queue') return Response.json([{ lead: 1, name: 'Draft Fixture', kind: 'first_contact', status: 'draft' }]);
      if (path === '/api/strategy') return Response.json([]);
      if (path.startsWith('/api/bdr?')) {
        const params = new URL(path, 'https://example.test').searchParams;
        if (params.get('status') === 'dismissed') return Response.json([
          { id: 'discarded', country: 'BR', payload: { artist: 'Excluded Fixture' }, decision_reason: 'Incompatível com o ICP' },
        ]);
        const segment = params.get('segment');
        return Response.json(rows.filter(row => !segment || (row.payload.segment ?? 'b2c') === segment));
      }
      if (path === '/api/bdr/chat') {
        if (options.method === 'POST') {
          const input = JSON.parse(options.body);
          chatActions.push(input);
          if (input.action === 'search') chat = { turns: [{ name: input.name, country: input.country, count: 1 }], candidates: [profile] };
          if (input.action === 'dismiss') chat = { turns: [], candidates: [], dismissed: true };
          if (['clear', 'exclude'].includes(input.action)) chat = { turns: [], candidates: [] };
          if (input.action === 'select') chat = { ...chat, result: { evaluationId: 'evaluation-fixture', draft: { artist: profile.name },
            evaluation: outOfIcp ? { score: 0, verdict: 'low', reasons: ['out_of_icp'] } :
              { score: 65, verdict: 'medium', reasons: ['streaming'] }, evidence: [] } };
        }
        return Response.json(chat);
      }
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
  assert.equal(node('breadcrumb').textContent, 'Approvals');
  assert.match(node('main').innerHTML, /Draft Fixture/);
  const click = dataset => handlers.click({ target: { closest: () => ({ dataset, classList: { contains: () => false } }) },
    preventDefault() {} });
  await click({ page: 'prospecting' });
  const html = () => node('main').innerHTML;
  const links = () => [...node('nav').innerHTML.matchAll(/data-page="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(links(), ['approvals', 'dashboard', 'alerts', 'prospecting', 'sdr', 'icp', 'leads', 'funnel', 'import',
    'wallet', 'reports', 'performance', 'users', 'strategy', 'documents', 'settings']);
  assert.deepEqual([...node('nav').innerHTML.matchAll(/role="group" aria-label="([^"]+)"/g)].map(match => match[1]),
    ['Home', 'Agents', 'Sales', 'Finance', 'Management', 'Help']);
  assert.equal(node('breadcrumb').textContent, 'BDR agent');
  assert.match(html(), /<h1>BDR agent<\/h1>/);
  assert.match(html(), /data-segment="" aria-pressed="true">All/);
  assert.match(html(), /Legacy Artist/);
  assert.match(html(), /YouTube: No data verified/);
  assert.doesNotMatch(html(), /Old Search Fixture|Channel Fixture/);
  assert.ok(!requests.includes('/api/bdr/chat'));
  assert.match(html(), /Publisher Fixture/);
  const approval = id => html().match(new RegExp(`<form data-form="bdr-approve" data-id="${id}"[^>]*>([\\s\\S]*?)</form>`))[1];
  assert.match(approval('artist'), /<select name="rep" required><option value="" selected>Select<\/option><option value="1">Active Partner<\/option>/);
  assert.doesNotMatch(approval('artist'), /Inactive Partner/);
  assert.match(approval('company'), /Partner: Active Partner/);
  assert.doesNotMatch(approval('company'), /<select/);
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
  assert.match(html(), /<details class="panel document-section"\s*><summary>Manual assessment/);
  assert.match(html(), /<details class="optional-fields"><summary>Import suggestions \(JSON\/CSV\)/);
  const submit = (key, fields, id) => {
    const controls = {};
    const form = { fields, dataset: { form: key, id }, closest() { return this; },
      querySelector: selector => controls[selector] ??= {} };
    return handlers.submit({ target: form, preventDefault() {} });
  };
  const search = () => submit('bdr-chat-search', { name: 'Fixture', country: 'BR' });
  await search();
  assert.match(html(), /This is the artist/);
  assert.match(html(), /25 subscribers/);
  assert.match(html(), /<img src="https:\/\/yt3\.ggpht\.com\/channel"/);
  assert.match(html(), /href="https:\/\/www\.youtube\.com\/channel\/fixture"/);
  assert.doesNotMatch(html(), /profile_youtube|Assess selected profile|bdr-chat-result/);
  await submit('bdr-chat-dismiss', {});
  assert.match(html(), /No profile confirmed/);
  assert.doesNotMatch(html(), /This is the artist|<strong>Fixture<\/strong>/);
  await search();
  await submit('bdr-chat-select', {}, '0');
  assert.match(html(), /class="bdr-chat-result"/);
  assert.match(html(), /65\/100/);
  assert.match(html(), /Royalty recovery signals/i);
  assert.match(html(), /data-action="bdr-chat-create"/);
  assert.match(html(), /data-action="bdr-chat-suggest"/);
  assert.doesNotMatch(html(), /This is the artist/);
  assert.match(html(), /Clear chat/);
  await submit('bdr-chat-clear', {});
  assert.doesNotMatch(html(), /bdr-chat-result|<strong>Fixture<\/strong>/);
  assert.deepEqual(chatActions.map(row => row.action), ['search', 'dismiss', 'search', 'select', 'clear']);
  assert.ok(chatActions.filter(row => row.action === 'search').every(row => row.fresh));
  assert.deepEqual(chatActions.find(row => row.action === 'select').indices, [0]);
  outOfIcp = true;
  await search();
  await submit('bdr-chat-select', {}, '0');
  assert.doesNotMatch(html(), /data-action="bdr-chat-(?:create|suggest)"/);
  assert.match(html(), /data-action="bdr-chat-exclude">Exclude/);
  await click({ action: 'bdr-chat-exclude' });
  assert.deepEqual(chatActions.at(-1), { action: 'exclude', evaluationId: 'evaluation-fixture' });
  assert.doesNotMatch(html(), /bdr-chat-result|<strong>Fixture<\/strong>/);
  await click({ action: 'filter-bdr-status', segment: 'dismissed' });
  assert.match(html(), /Excluded Fixture/);
  assert.match(html(), /data-form="bdr-restore" data-id="discarded"/);
  assert.doesNotMatch(html(), /Legacy Artist/);
  for (const [role, locale, expected, label, landing] of [
    ['gestor', 'es', ['approvals', 'dashboard', 'alerts', 'prospecting', 'sdr', 'icp', 'leads', 'funnel',
      'wallet', 'reports', 'performance', 'users', 'strategy', 'documents', 'settings'], 'Inicio', 'Aprobaciones'],
    ['partner', 'pt-BR', ['funnel', 'leads', 'prospecting', 'wallet', 'performance', 'strategy', 'documents'], 'Agente BDR', 'Meu funil'],
  ]) {
    Object.assign(user, { role, locale });
    await submit('login', {});
    assert.deepEqual(links(), expected);
    assert.match(node('nav').innerHTML, new RegExp(label));
    assert.equal(node('breadcrumb').textContent, landing);
    if (role === 'gestor') assert.match(html(), /Draft Fixture/);
    assert.doesNotMatch(html(), /data-form="bdr-ingest"/);
  }
  await click({ page: 'performance' });
  assert.ok(requests.includes('/api/partner/performance'));
  assert.ok(!requests.some(path => path.startsWith('/api/performance?')));
  assert.match(html(), /Conversão em contrato<\/h2><p>50%/);
  assert.match(html(), /Semana atual<\/th><td>2<\/td>/);
  assert.match(html(), /Own Lead Fixture<\/th><td>3<\/td>/);
  assert.doesNotMatch(html(), /data-form="performance-compare"|data-form="performance-filters"/);
});
