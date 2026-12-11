import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { latamDefaults } from '../src/commissions.mjs';

test('Recebimentos renderiza partindo de Leads mesmo sem Map.groupBy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'handa-ui-'));
  const original = Map.groupBy;
  const originalFetch = globalThis.fetch;
  const elements = new Map();
  const listeners = new Map();
  const user = { id: 1, name: 'João Bertoni', role: 'admin' };
  const leads = [];
  const recoveries = [{ id: 1, lead: 10, artist: 'Artista exemplo', rep: 2, amount: 1000000, recovered: '2024-02-01',
    due: null, status: 'paid', rate: 1000, commission: 100000, paid_on: '2024-03-01', payment_reference: 'REF-001',
    split: [{ role: 'partner', user: 2, rate: 600, commission: 60000 },
      { role: 'team_lead', user: 3, rate: 100, commission: 10000 }, { role: 'manager', user: 1, rate: 300, commission: 30000 }] },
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
      json: async () => path.endsWith('/session') ? { user } : ['/api/sdr/queue', '/api/strategy'].includes(path) ? [] :
        path === '/api/partner/performance' ? { conversion: [], closing: null, contacted: { day: 0, week: 0, month: 0, semester: 0 }, leads: [] } : {
        user, leads: [...leads], reps: [], managers: [user], rate: 1000, commissionTotals: { expected: 0, pending: 0, paid: 100000 },
        recoveries: [...recoveries], markets: ['BR'], latam_rates: latamDefaults,
      },
    });
    await import(pathToFileURL(join(dir, 'app.mjs')));
    const go = page => listeners.get('click')({
      target: { closest: () => ({ classList: { contains: () => false }, dataset: { page } }) },
      preventDefault() {},
    });
    await go('leads');
    assert.match(node('main').innerHTML, /<h1>Leads<\/h1>/);
    assert.doesNotMatch(node('main').innerHTML, /Acesso restrito à gestão/);
    await go('wallet');
    assert.match(node('main').innerHTML, /<h1>Recebimentos<\/h1>/);
    assert.match(node('main').innerHTML, /Artista exemplo/);
    assert.match(node('main').innerHTML, /Pool LatAm[\s\S]*1\.000,00[\s\S]*600,00[\s\S]*100,00[\s\S]*300,00/);
    assert.match(node('main').innerHTML, /<th scope="col">Status<\/th>/);
    assert.match(node('main').innerHTML, /REF-001/);
    assert.match(node('main').innerHTML, /01\/02\/2024/);
    assert.match(node('main').innerHTML, /01\/03\/2024/);
    assert.match(node('main').innerHTML, /Data não registrada/);
    assert.match(node('main').innerHTML, /Pendente · a receber/);
    assert.match(node('main').innerHTML, /Previsto · estimativa/);
    recoveries.length = 0;
    await go('wallet');
    for (const [locale, hint, badge] of [
      ['pt-BR', 'Disponível quando um lead chegar a Contrato assinado.', 'Acesso restrito à gestão'],
      ['en', 'Available once a lead reaches Contract signed.', 'Management only'],
      ['es', 'Disponible cuando un lead llegue a Contrato firmado.', 'Solo gestión'],
    ]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      const rendered = node('main').innerHTML;
      assert.ok(rendered.includes(badge));
      assert.ok(rendered.includes(`data-action="recovery" disabled title="${hint}" aria-describedby="recovery-entry-hint"`));
      assert.ok(rendered.includes(`<p id="recovery-entry-hint">${hint}</p>`));
      assert.ok(rendered.match(/<div class="empty">([^<]+)<\/div>/)[1].includes(hint));
    }
    leads.push({ stage: 'signed' });
    await go('wallet');
    assert.match(node('main').innerHTML, /data-action="recovery">/);
    assert.doesNotMatch(node('main').innerHTML, /recovery-entry-hint/);
    user.role = 'partner';
    await go('wallet');
    for (const [locale, role, pay, rate] of [
      ['pt-BR', 'Perfil', 'Remuneração padrão', 'Fechamento CRM'],
      ['en', 'Role', 'Standard compensation', 'CRM close'],
      ['es', 'Perfil', 'Remuneración estándar', 'Cierre CRM'],
    ]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      assert.ok(node('main').innerHTML.includes(`${role}:</strong> Partner`));
      assert.ok(node('main').innerHTML.includes(`${pay}:</strong> ${rate}: 6%`));
    }
    assert.match(node('nav').innerHTML, /data-page="performance"/);
    assert.match(node('nav').innerHTML, /data-page="strategy"/);
    const partnerWallet = node('main').innerHTML;
    await go('strategy');
    assert.match(node('main').innerHTML, /<h1>Estrategia<\/h1>/);
    assert.doesNotMatch(node('main').innerHTML, /Solo gestión|data-form="strategy-decision"/);
    await go('performance');
    assert.match(node('main').innerHTML, /<h1>Rendimiento<\/h1>/);
    await go('wallet');
    assert.equal(node('main').innerHTML, partnerWallet);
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

test('representante criado aparece de imediato no cadastro de artistas', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = await mkdtemp(join(tmpdir(), 'handa-ui-'));
  const originalFetch = globalThis.fetch;
  const originalFormData = globalThis.FormData;
  const elements = new Map();
  const listeners = new Map();
  const user = { id: 1, name: 'João Bertoni', role: 'admin' };
  const manager = { id: 6, name: 'Outra gerente', role: 'admin' };
  const rep = { id: 5, name: 'Nova representante', email: 'rep@example.test', role: 'partner', active: 1 };
  const reps = [];
  const leads = [];
  const markets = ['BR', 'MX'];
  const performanceRequests = [];
  let walletRequests = 0;
  let selectedPartnerInBrazil = true;
  let leadDetail;
  let artistAgent = null;
  const signingWrites = [];
  let signingForms = [];
  let invalidSigningInputs = [];
  let signingError = false;
  const signingErrorBox = { isConnected: true };
  let download;
  const node = id => {
    if (!elements.has(id)) elements.set(id, { removeAttribute() {}, focus() {}, classList: { toggle() {} },
      querySelector() {}, querySelectorAll: selector => selector === '[data-signing-terms]' ? signingForms : invalidSigningInputs,
      contains: () => true,
      showModal() { this.open = true; }, close() { this.open = false; }, innerHTML: '' });
    return elements.get(id);
  };
  try {
    await Promise.all(['public/app.mjs', 'public/i18n.mjs', 'src/domain.mjs'].map(file =>
      cp(new URL('../' + file, import.meta.url), join(dir, file.split('/').pop()))));
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      getElementById: node, addEventListener: (name, listener) => listeners.set(name, listener),
      createElement: () => ({ click() { download = { url: this.href, filename: this.download }; } }),
    } });
    globalThis.FormData = class {
      constructor(form) { this.form = form; }
      [Symbol.iterator]() { return Object.entries(this.form.values)[Symbol.iterator](); }
      getAll(key) { return this.form.values[key]; }
    };
    globalThis.fetch = async (path, { method, headers, body }) => {
      if (path.startsWith('/api/leads/10') && method !== 'GET') signingWrites.push([path, JSON.parse(body)]);
      if (path === '/api/leads/10/signing' && method === 'POST' && signingError) {
        return { ok: false, json: async () => ({ error: 'A comissão não pode ultrapassar a taxa da Handa.' }) };
      }
      if (path === '/api/bdr/ingest') {
        assert.equal(method, 'POST');
        assert.equal(headers['Content-Type'], 'text/csv');
        assert.equal(body, 'name,country\n"CSV artist",BR');
        return { ok: true, json: async () => ({ queued: 1, duplicate: 0, invalid: 0, runId: 'csv-fixture', items: [] }) };
      }
      if (path === '/api/users' && method === 'POST') {
        reps.push(rep);
        return { ok: true, json: async () => ({ user: rep, temporaryPassword: 'senha temporária de teste' }) };
      }
      if (path.startsWith('/api/performance?')) {
        performanceRequests.push(path);
        if (markets.length === 1) return { ok: true, json: async () => ({ country: 'BR', partners: [
          { id: rep.id, name: rep.name, stages: [], months: [] },
        ] }) };
      }
      if (path.startsWith('/api/bootstrap?scope=')) {
        const scope = path.split('=').at(-1);
        if (scope === 'wallet') walletRequests++;
        return { ok: true, json: async () => ({
          user, reps: reps.slice(), managers: [user, manager], rate: 1000, markets: markets.slice(), latam_rates: latamDefaults,
          ...(scope === 'wallet' ? { recoveries: [], leads: [leadDetail] } : {}),
          ...(['approvals', 'pipeline'].includes(scope) ? { leads: leads.filter(lead => scope !== 'approvals' || lead.signing_status === 'pending')
            .map(lead => ({ ...lead })) } : {}),
        }) };
      }
      return { ok: true, json: async () => ({
        '/api/session': { user },
        '/api/bootstrap': { user, leads: leads.map(lead => ({ ...lead })), reps: reps.slice(), managers: [user, manager], rate: 1000, recoveries: [], markets: markets.slice() },
        '/api/leads/10': { lead: leadDetail, activity: [], artist_agent: artistAgent },
        '/api/leads/10/signing': { artist: 'Artista recém-enviado', origin: 'handa', handa_route: 'handoff',
          rep: rep.id, segment: leadDetail?.segment, fee: 2000,
          split: [{ role: 'partner', user: rep.id, rate: 600 }, { role: 'manager', user: user.id, rate: 400 }] },
        '/api/alerts': [{ lead: 10, artist: 'Artista recém-enviado', created: '2026-03-10T12:00:00.000Z',
          flags: [{ 'pt-BR': 'Revisar promessas' }] }],
        '/api/performance?': { country: 'BR', partners: [{ id: rep.id, name: rep.name, recovered: 12345, stages: [], months: [] },
          { id: 7, name: 'Selecionado', stages: [], months: [] },
          { id: 8, name: 'Não selecionado', stages: [], months: [] }] },
        '/api/performance?country=BR': { country: 'BR', partners: [{ id: rep.id, name: rep.name, recovered: 12345, stages: [], months: [] },
          ...(selectedPartnerInBrazil ? [{ id: 7, name: 'Selecionado', stages: [], months: [] }] : []),
          { id: 8, name: 'Não selecionado', stages: [], months: [] }] },
        '/api/performance?country=MX': { country: 'MX', partners: [{ id: 9, name: 'Partner MX', stages: [], months: [] }] },
        '/api/leads/10/meetings': [{ created: '2026-03-10T12:00:00.000Z', source: 'manual', transcript: 'Transcrição de teste',
          analysis: { summary: { 'pt-BR': 'Resumo de teste' }, critiques: {}, suggestions: {}, flags: [] } }],
        '/api/reports?': { conversion: [], partners: [], recoveries: [
          { artist: 'Split receipt', rep: null, commission: 100000, amount: 1000000,
            split: [{ role: 'partner', commission: 60000 }, { role: 'team_lead', commission: 10000 }, { role: 'manager', commission: 30000 }] },
          { artist: 'Old receipt', rep: rep.id, commission: 800, amount: 10000 },
        ], leads: [
          { id: 10, name: 'Artista recém-enviado', created: '2026-03-10 01:00:00', next_contact: '2026-03-10' },
        ] },
        '/api/bdr?country=': [],
        '/api/users': [user, ...reps],
        '/api/strategy': [{ id: 'fixture', title: 'Playbook BR', body: 'Treinamento local', country: 'BR',
          status: 'submitted', submitted_name: rep.name, submitted_role: 'team_lead', pending_role: 'admin', can_decide: true,
          submitted_at: '2026-03-10T12:00:00.000Z' }],
      })[path] };
    };
    await import(pathToFileURL(join(dir, 'app.mjs')));
    const click = async dataset => listeners.get('click')({
      target: { closest: () => ({ classList: { contains: () => false }, dataset }) },
      preventDefault() {},
    });
    await click({ page: 'users' });
    for (const [locale, team, org] of [['en', 'Team', 'Org chart'], ['es', 'Equipo', 'Organigrama'], ['pt-BR', 'Equipe', 'Organograma']]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      assert.ok(node('main').innerHTML.includes(`<h1>${team}</h1>`));
      assert.ok(node('main').innerHTML.includes(`data-action="org-chart">${org}</button>`));
      await click({ action: 'org-chart' });
      assert.match(node('dialog').innerHTML, /6%.*1%.*3%/);
    }
    await click({ page: 'strategy' });
    for (const [locale, strategy, badge] of [['en', 'Strategy', 'Management only'], ['es', 'Estrategia', 'Solo gestión'], ['pt-BR', 'Estratégia', 'Acesso restrito à gestão']]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      assert.ok(node('main').innerHTML.includes(`<h1>${strategy}</h1>`));
      assert.ok(node('main').innerHTML.includes(badge));
    }
    assert.match(node('main').innerHTML, /data-form="strategy-submit"/);
    assert.doesNotMatch(node('main').innerHTML, /data-form="strategy-decision"/);
    const form = { querySelector: () => ({}), dataset: { form: 'new-user' }, values: rep };
    await listeners.get('submit')({ target: { closest: () => form }, preventDefault() {} });
    await click({ page: 'users' });
    assert.match(node('main').innerHTML, /Nova representante[\s\S]*Partner[\s\S]*Remuneração padrão: Fechamento CRM: 6% · Lead próprio: 8%/);
    leads.push({ id: 10, name: 'Artista recém-enviado', rep: rep.id, stage: 'splits_confirmed', signing_status: 'pending',
      updated: '2026-03-10 12:00:00', signing_requested_at: '2026-03-10 12:00:00',
      icp_score: 76, icp_reasons: '["streaming","catalog"]' });
    leads.unshift({ id: 11, name: 'Artista sem evidência', rep: rep.id, stage: 'prospecting',
      updated: '2026-03-11 12:00:00', icp_score: 0, icp_reasons: '["insufficient"]' });
    leads.unshift({ id: 12, name: 'Artista em avaliação', rep: rep.id, stage: 'prospecting', tier: 'B',
      updated: '2026-03-11 12:00:00', icp_score: 50, icp_reasons: '["streaming"]' });
    await click({ page: 'approvals' });
    assert.match(node('main').innerHTML, /Artista recém-enviado/);
    assert.match(node('main').innerHTML, /Playbook BR/);
    assert.match(node('main').innerHTML, /Team Lead do país/);
    assert.match(node('main').innerHTML, /Aguardando LATAM Manager/);
    assert.match(node('main').innerHTML, /data-form="strategy-decision"/);
    leadDetail = { ...leads.find(lead => lead.id === 10), segment: 'b2c', origin: 'handa', created: '2026-03-10 12:00:00' };
    await click({ action: 'detail', id: '10' });
    assert.match(node('dialog').innerHTML, /class="dialog-body"><section[^>]*><h3>Agente \/ Empresário<\/h3>[\s\S]*Nenhum contato[\s\S]*data-form="artist-agent"[\s\S]*Nome completo/);
    assert.doesNotMatch(node('dialog').innerHTML, /Canal Handa|data-form="(?:origin|deal-split|handa-route)"/);
    artistAgent = { name: 'Public Agent', agency: 'Booking Office', email: 'office@example.test', phone: '+55 11 2345-6789',
      source: 'https://example.test/booking' };
    for (const [locale, heading, field] of [
      ['en', 'Agent / Manager', 'Professional name'], ['es', 'Agente / Mánager', 'Nombre profesional'],
      ['pt-BR', 'Agente / Empresário', 'Nome profissional'],
    ]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      await click({ action: 'detail', id: '10' });
      const html = node('dialog').innerHTML;
      assert.ok(html.includes(`<h3>${heading}</h3>`));
      assert.ok(html.includes(`${field}<input name="name"`));
      for (const value of Object.values(artistAgent)) assert.ok(html.includes(value));
    }
    leadDetail.segment = 'b2b';
    await click({ action: 'detail', id: '10' });
    assert.doesNotMatch(node('dialog').innerHTML, /Agente \/ Empresário|Canal Handa|data-form="deal-split"/);
    await click({ action: 'approve-signing', id: '10' });
    assert.match(node('dialog').innerHTML, /Remuneração na assinatura[\s\S]*Partner · Nova representante · 6%[\s\S]*LATAM Manager · João Bertoni · 4%/);
    assert.match(node('dialog').innerHTML, /data-form="handa-route"[\s\S]*Salvar canal Handa[\s\S]*data-form="deal-split"[\s\S]*data-form="signing-confirm"/);
    assert.deepEqual(signingWrites, []);
    const signingForm = (form, values, saved = values) => ({
      dataset: { form, id: '10', mode: 'approve', stage: '', signingTerms: JSON.stringify(saved) },
      querySelector: selector => selector === '.form-error' ? signingErrorBox : selector === 'input:invalid' ? null : {},
      elements: { namedItem: () => ({}) }, reportValidity: () => true, values,
    });
    const submit = form => listeners.get('submit')({ target: { closest: () => form }, preventDefault() {} });
    const split = signingForm('deal-split', { deal_fee_pct: '23', deal_partner_pct: '9' }, { deal_fee_pct: '', deal_partner_pct: '' });
    const origin = signingForm('origin', { origin: 'partner' }, { origin: 'handa' });
    signingForms = [signingForm('handa-route', { route: '', partner: '5' }), origin, split];
    await submit(origin);
    assert.deepEqual(signingWrites.splice(0), [['/api/leads/10/origin', { origin: 'partner' }]]);
    origin.dataset.signingTerms = JSON.stringify(origin.values);
    await submit(split);
    split.dataset.signingTerms = JSON.stringify(split.values);
    const confirm = signingForm('signing-confirm', {});
    await submit(confirm);
    assert.deepEqual(signingWrites, [['/api/leads/10/split', { deal_fee_pct: 2300, deal_partner_pct: 900 }],
      ['/api/leads/10/signing', { decision: 'approve' }]]);
    await click({ action: 'approve-signing', id: '10' });
    origin.values = { origin: 'handa' };
    split.values = { ...split.values, deal_fee_pct: '' };
    let invalidReports = 0;
    const incompleteFee = { validity: { badInput: true }, reportValidity() { invalidReports++; return false; } };
    invalidSigningInputs = [incompleteFee];
    split.reportValidity = incompleteFee.reportValidity;
    const dialogBeforeInvalidSave = node('dialog').innerHTML;
    await submit(origin);
    assert.equal(node('dialog').innerHTML, dialogBeforeInvalidSave);
    await submit(confirm);
    assert.equal(invalidReports, 2);
    assert.equal(signingWrites.length, 2);
    invalidSigningInputs = [];
    split.reportValidity = () => true;
    split.values = { deal_fee_pct: '24', deal_partner_pct: '10' };
    const atomicRequest = ['/api/leads/10/signing', { decision: 'approve', terms: {
      origin: { origin: 'handa' }, split: { deal_fee_pct: 2400, deal_partner_pct: 1000 },
    } }];
    signingError = true;
    await submit(confirm);
    assert.deepEqual(signingWrites.slice(2), [atomicRequest]);
    assert.equal(signingErrorBox.textContent, 'A comissão não pode ultrapassar a taxa da Handa.');
    assert.equal(node('dialog').open, true);
    signingError = false;
    await submit(confirm);
    assert.deepEqual(signingWrites.slice(3), [atomicRequest]);
    signingForms = [];
    await click({ page: 'leads' });
    assert.match(node('main').innerHTML, /Artista recém-enviado/);
    assert.match(node('main').innerHTML, /Artista recém-enviado[\s\S]*Artista sem evidência[\s\S]*Evidência insuficiente/);
    for (const [locale, label, reasons, band] of [
      ['en', 'ICP score', 'Streaming audience · Music catalog', 'High'],
      ['es', 'Puntuación ICP', 'Audiencia en plataformas · Catálogo musical', 'Alta'],
      ['pt-BR', 'Pontuação ICP', 'Audiência nas plataformas · Catálogo musical', 'Alta'],
    ]) {
      await listeners.get('change')({ target: { dataset: { locale: '' }, value: locale } });
      assert.ok(node('main').innerHTML.includes(`title="${reasons}" aria-label="${label}: 76/100 · ${band} · ${reasons}">76/100 · ${band}</span>`));
    }
    const filter = (id, value) => listeners.get('change')({ target: { dataset: {}, id, value } });
    const minimum = value => listeners.get('input')({ target: { hasAttribute: () => false, id: 'icp-minimum', value } });
    assert.match(node('main').innerHTML, /Artista recém-enviado[\s\S]*Artista em avaliação[\s\S]*Artista sem evidência/);
    await click({ action: 'icp-sort' });
    assert.match(node('results').innerHTML, /Artista em avaliação[\s\S]*Artista recém-enviado[\s\S]*Artista sem evidência/);
    await filter('icp-filter', 'medium');
    assert.match(node('results').innerHTML, /50\/100 · Média/);
    minimum('51');
    assert.doesNotMatch(node('results').innerHTML, /Artista em avaliação/);
    minimum('40');
    await filter('tier-filter', 'A');
    assert.doesNotMatch(node('results').innerHTML, /Artista em avaliação/);
    await filter('tier-filter', '');
    assert.match(node('results').innerHTML, /Artista em avaliação/);
    minimum('');
    await filter('icp-filter', '');
    await click({ page: 'funnel' });
    assert.match(node('main').innerHTML, /Artista recém-enviado[\s\S]*>76\/100 · Alta<\/span>/);
    assert.match(node('main').innerHTML, /Artista em avaliação[\s\S]*Artista sem evidência/);
    await listeners.get('change')({ target: { dataset: { move: '10' }, value: 'signed' } });
    assert.match(node('dialog').innerHTML, /data-form="signing-confirm" data-id="10" data-mode="move" data-stage="signed"/);
    assert.equal(signingWrites.length, 4);
    leadDetail = { ...leads.find(lead => lead.id === 10), stage: 'signed', segment: 'b2b', commission_rep: rep.id, country: 'US',
      created: '2026-03-10 12:00:00', icp_snapshot: JSON.stringify({ score: 82, verdict: 'high', reasons: ['streaming'],
        at: '2026-03-09 12:00:00', formulaVersion: 2, version: 0 }) };
    await click({ action: 'detail', id: '10' });
    assert.match(node('dialog').innerHTML, /Avaliação de prospecção[\s\S]*82\/100 · Alta aderência[\s\S]*Fórmula v2 · Pesos v0[\s\S]*09\/03\/2026/);
    for (const role of ['admin', 'gestor']) {
      user.role = role;
      await click({ action: 'detail', id: '10' });
      assert.match(node('dialog').innerHTML, /<h3>Contrato assinado<\/h3>\s*<button[^>]*data-action="correct-signing"[^>]*>Corrigir comissão/);
      assert.doesNotMatch(node('dialog').innerHTML, /data-form="handa-route"|data-form="deal-split"/);
      await click({ action: 'correct-signing', id: '10' });
      assert.match(node('dialog').innerHTML, /Corrigir comissão[\s\S]*data-form="handa-route"[\s\S]*data-form="deal-split"/);
      assert.doesNotMatch(node('dialog').innerHTML, /data-form="signing-confirm"/);
    }
    user.role = 'partner';
    await click({ action: 'detail', id: '10' });
    assert.doesNotMatch(node('dialog').innerHTML, /correct-signing|Corrigir comissão/);
    user.role = 'admin';
    await click({ action: 'recovery', lead: '10' });
    assert.equal(walletRequests, 1);
    assert.match(node('dialog').innerHTML, /<option value="10" selected>Artista recém-enviado<\/option>/);
    await click({ action: 'edit', id: '10' });
    assert.match(node('dialog').innerHTML, /<option selected disabled>US<\/option>/);
    assert.match(node('dialog').innerHTML, /<option value="signed" selected>/);
    assert.match(node('dialog').innerHTML, /A comissão continua com Nova representante/);
    await click({ action: 'new' });
    assert.match(node('dialog').innerHTML, /<option value="5">Nova representante<\/option>/);
    assert.match(node('dialog').innerHTML, /<option value="6">Outra gerente<\/option>/);
    await click({ page: 'reports' });
    await click({ action: 'report-export', id: 'leads' });
    assert.equal(download.filename, 'handa-leads.csv');
    const csv = await (await originalFetch(download.url)).text();
    assert.match(csv, /;"10\/03\/2026";"";"09\/03\/2026"\r?$/m);
    await click({ action: 'report-export', id: 'recoveries' });
    assert.equal(download.filename, 'handa-recoveries.csv');
    const receiptsCsv = await (await originalFetch(download.url)).text();
    assert.match(receiptsCsv, /"Partner";"Team Lead do país";"LATAM Manager"\r?$/m);
    assert.match(receiptsCsv, /"Split receipt";"";"Pool LatAm";"10\.000,00";"1\.000,00";.*;"600,00";"100,00";"300,00"\r?$/m);
    assert.match(receiptsCsv, /"Old receipt";"";"Nova representante";"100,00";"8,00";.*;"";"";""\r?$/m);
    await click({ page: 'alerts' });
    assert.match(node('main').innerHTML, /Revisar promessas/);
    await click({ action: 'meetings', id: '10' });
    assert.match(node('dialog').innerHTML, /Resumo de teste/);
    assert.match(node('dialog').innerHTML, /Informei o artista que a reunião foi gravada/);
    await click({ page: 'performance' });
    assert.match(node('main').innerHTML, /US\$\s123,45/);
    assert.doesNotMatch(node('main').innerHTML, /&lt;span/);
    assert.match(node('main').innerHTML, /<option value="BR" selected>Brasil<\/option>/);
    assert.doesNotMatch(node('main').innerHTML, /Todos os países|value="AR"/);
    const compare = { querySelector: () => ({}), dataset: { form: 'performance-compare' }, values: { partner: ['5', '7'] } };
    await listeners.get('submit')({ target: { closest: () => compare }, preventDefault() {} });
    await click({ action: 'performance-export' });
    assert.equal(download.filename, 'handa-performance.csv');
    const performanceCsv = await (await originalFetch(download.url)).text();
    assert.match(performanceCsv, /"Nova representante"[\s\S]*"Selecionado"/);
    assert.doesNotMatch(performanceCsv, /Não selecionado/);
    selectedPartnerInBrazil = false;
    await click({ page: 'performance' });
    assert.match(node('main').innerHTML, /data-form="performance-compare"/);
    assert.match(node('main').innerHTML, /<th scope="col">Nova representante<\/th>/);
    assert.doesNotMatch(node('main').innerHTML, /value="7"/);
    selectedPartnerInBrazil = true;
    await click({ page: 'performance' });
    assert.match(node('main').innerHTML, /value="7" > Selecionado/);
    assert.doesNotMatch(node('main').innerHTML, /<th scope="col">Selecionado<\/th>/);
    const market = { querySelector: () => ({}), dataset: { form: 'performance-filters' }, values: { from: '', to: '', country: 'MX' } };
    await listeners.get('submit')({ target: { closest: () => market }, preventDefault() {} });
    assert.match(node('main').innerHTML, /<option value="MX" selected>México<\/option>/);
    assert.match(node('main').innerHTML, /Partner MX/);
    assert.doesNotMatch(node('main').innerHTML, /Nova representante|Selecionado/);
    await click({ action: 'performance-export' });
    const mexicoCsv = await (await originalFetch(download.url)).text();
    assert.match(mexicoCsv, /"Partner MX"/);
    assert.doesNotMatch(mexicoCsv, /Nova representante|Selecionado/);
    markets.pop();
    await click({ page: 'leads' });
    await click({ page: 'performance' });
    assert.match(node('main').innerHTML, /<option value="BR" selected>Brasil<\/option>/);
    assert.doesNotMatch(node('main').innerHTML, /México|Partner MX/);
    await click({ page: 'performance' });
    assert.deepEqual(performanceRequests.slice(-2), ['/api/performance?country=MX', '/api/performance?country=BR']);
    await click({ page: 'prospecting' });
    const upload = { querySelector: () => ({}), dataset: { form: 'bdr-ingest' },
      values: { file: new File(['name,country\n"CSV artist",BR'], 'bdr.csv') } };
    await listeners.get('submit')({ target: { closest: () => upload }, preventDefault() {} });
    assert.match(node('main').innerHTML, /Importadas: 1 · Duplicadas: 0 · Inválidas: 0[\s\S]*csv-fixture/);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.FormData = originalFormData;
    delete globalThis.document;
    await rm(dir, { recursive: true, force: true });
  }
});
