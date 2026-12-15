import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { translate } from '../public/i18n.mjs';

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
  const user = { role: 'admin', name: 'Admin Fixture', locale: 'pt-BR' };
  const lead = { id: 1, name: 'Artist Fixture', genre: 'Rock', segment: 'b2c', stage: 'prospecting', created: '2026-01-01', updated: '2026-01-01',
    ipi: '00000000023', notes: 'Estrutura / fonte: Produtor independente RJ' };
  const evidence = [
    { field: 'genre', source: 'spreadsheet', method: 'imported', value: 'Rock', url: 'spreadsheet:fixture' },
    { field: '<next-field>', source: 'musicbrainz', method: 'listed', value: 'a value' },
    { field: 'musicbrainz_rights', source: 'musicbrainz', method: 'listed',
      value: { ipis: ['00000000012'], isnis: ['0000000123486830'], worksWithoutIswc: 2 }, url: 'https://musicbrainz.org/artist/fixture' },
  ].map(row => ({ ...row, verified_at: '2026-01-01T00:00:00Z' }));
  const bootstrap = { user, leads: [lead], reps: [], managers: [], recoveries: [], markets: ['BR'],
    agentGoals: { bdrTarget: 20, sdrTarget: 10, queued: 4, approved: 3, sent: 2 } };
  const row = { id: 'fixture', country: 'BR', payload: { name: 'New Artist', segment: 'b2b', publisher_profile: 'independent_publisher' },
    priority: { publisher: 2, recovery: 2 },
    evaluation: { unscored: true }, verification: { evidence: [{ ...evidence[2], value: { ipis: [], isnis: [], worksWithoutIswc: 0 } }] } };
  const chat = { turns: [], candidates: [], result: { draft: { artist: 'Chat Artist' }, evaluation: { unscored: true },
    evidence: [{ ...evidence[2], value: { ipis: ['00000000077'], isnis: ['0000000123486830'], worksWithoutIswc: 2 } }] } };
  const globals = {
    document: { documentElement: {}, getElementById: element, addEventListener(event, handler) { handlers[event] = handler; } },
    FormData: class { constructor(form) { return new Map(Object.entries(form.fields)); } },
    fetch: async path => Response.json(path === '/api/leads/1' ? { lead, activity: [], verification: { evidence } } :
      path === '/api/sdr/queue' ? [] : path.startsWith('/api/bdr?') ? [row] : path === '/api/bdr/chat' ? chat : bootstrap),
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
  assert.match(element('dialog').innerHTML, /YouTube: Não se aplica \(produtor\)/);
  assert.match(element('dialog').innerHTML, /Gravadora \/ Distribuidora \/ Editora/);
  const expectLinks = html => {
    for (const url of ['https://ecadnet.ecad.org.br/', 'https://iswcnet.cisac.org/', 'https://portal.themlc.com/search']) {
      assert.ok(html.includes(`href="${url}" target="_blank" rel="noopener noreferrer"`), url);
    }
  };
  const detail = element('dialog').innerHTML;
  for (const text of ['00000000023', '00000000012', '0000000123486830', 'IPI não vinculado no MusicBrainz',
    'Obras sem ISWC no MusicBrainz: 2']) assert.ok(detail.includes(text), text);
  expectLinks(detail);
  const nav = { dataset: { page: 'prospecting' }, classList: { contains: () => false } };
  await handlers.click({ target: { closest: () => nav }, preventDefault() {} });
  const queue = element('main').innerHTML;
  assert.match(queue, /IPI não encontrado/);
  assert.doesNotMatch(queue, /IPI não vinculado no MusicBrainz/);
  expectLinks(queue);
  const form = { dataset: { form: 'bdr-chat-search' }, fields: { name: 'Chat Artist', country: 'BR' },
    closest() { return this; }, querySelector() { return {}; } };
  await handlers.submit({ target: form, preventDefault() {} });
  for (const [value, signal, publisher, priority] of [['pt-BR', 'Obras sem ISWC no MusicBrainz: 2', 'Editora independente', 'Prioridade: recuperação'],
    ['en', 'Works without ISWC in MusicBrainz: 2', 'Independent publisher', 'Priority: royalty recovery'],
    ['es', 'Obras sin ISWC en MusicBrainz: 2', 'Editorial independiente', 'Prioridad: recuperación']]) {
    await handlers.change({ target: { dataset: { locale: '' }, value } });
    const chatHtml = element('main').innerHTML.split('class="bdr-item"')[0];
    for (const label of ['00000000077', '0000000123486830', signal]) assert.ok(chatHtml.includes(label), label);
    for (const label of [publisher, priority]) assert.ok(element('main').innerHTML.includes(label), label);
  }
  nav.dataset.page = 'dashboard';
  await handlers.click({ target: { closest: () => nav }, preventDefault() {} });
  for (const [value, bdr, sdr] of [['pt-BR', 'BDR: 4 de 20 sugestões colocadas na fila', 'SDR: 2 de 10 contatos com envio registrado'],
    ['en', 'BDR: 4 of 20 suggestions queued', 'SDR: 2 of 10 contacts logged as sent'],
    ['es', 'BDR: 4 de 20 sugerencias añadidas a la cola', 'SDR: 2 de 10 contactos con envío registrado']]) {
    await handlers.change({ target: { dataset: { locale: '' }, value } });
    const html = element('main').innerHTML;
    for (const label of [bdr, sdr]) assert.ok(html.includes(label), label);
  }
});

test('royalty recovery signals are translated in all three locales', () => {
  for (const [locale, expected] of [
    ['pt-BR', ['Sinais de recuperação de royalties', 'IPI não encontrado', 'IPI não vinculado no MusicBrainz', 'Obras sem ISWC no MusicBrainz: 2']],
    ['en', ['Royalty recovery signals', 'IPI not found', 'IPI not linked in MusicBrainz', 'Works without ISWC in MusicBrainz: 2']],
    ['es', ['Señales de recuperación de regalías', 'IPI no encontrado', 'IPI no vinculado en MusicBrainz', 'Obras sin ISWC en MusicBrainz: 2']],
  ]) {
    const keys = ['Sinais de recuperação de royalties', 'IPI não encontrado', 'IPI não vinculado no MusicBrainz', 'Obras sem ISWC no MusicBrainz: {count}'];
    assert.deepEqual(keys.map(key => translate(locale, key, { count: 2 })), expected);
  }
  assert.equal(translate('en', 'Não se aplica (produtor)'), 'Not applicable (producer)');
  assert.equal(translate('es', 'Não se aplica (produtor)'), 'No aplica (productor)');
});
