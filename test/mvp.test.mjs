import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';
import { createCleanup, firefliesEncryption } from '../src/meetings.mjs';

async function setup(t, options = {}) {
  const db = openDb(':memory:');
  const password = 'long fixture password';
  const hash = hashPassword(password);
  db.prepare("UPDATE users SET email = 'admin@example.test', password_hash = ?, active = 1, must_change = 0 WHERE id = 1").run(hash);
  for (const name of ['gestor', 'first', 'second', 'third']) {
    db.prepare('INSERT INTO users (name, role, email, password_hash, active, must_change) VALUES (?, ?, ?, ?, 1, 0)')
      .run(name, name === 'gestor' ? name : 'partner', name + '@example.test', hash);
  }
  const server = createApp(db, { gemini: null, ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const request = async (path, cookie, status, body, method = body === undefined ? 'GET' : 'POST', contentType = 'application/json') => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': contentType },
      body: body === undefined || contentType === 'text/csv' ? body : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, path + ': ' + JSON.stringify(data));
    return path === 'login' ? res.headers.get('set-cookie').split(';')[0] : data;
  };
  const login = name => request('login', null, 200, { email: name + '@example.test', password });
  const [admin, gestor, first, second] = await Promise.all(['admin', 'gestor', 'first', 'second'].map(login));
  return { db, request, admin, gestor, first, second };
}

test('B2B lead validation, split approval, receipt snapshots and segment analytics are server enforced', async t => {
  const { db, request, admin, gestor, first } = await setup(t);
  const company = { name: 'Fixture label', country: 'BR', rep: 3, segment: 'b2b', business_type: 'label', stage: 'signed', roster_size: 50 };
  await request('leads', admin, 400, { ...company, business_type: '' });
  await request('leads', admin, 403, { ...company, deal_partner_pct: 500 });
  const { id } = await request('leads', admin, 201, company);
  const consumer = await request('leads', admin, 201, { name: 'Fixture artist', country: 'BR', rep: 3 });
  const receipt = (amount) => ({ lead: id, amount, status: 'pending', recovered: '2024-02-01' });
  await request('recoveries', admin, 201, receipt(10000));
  await request('leads/' + id + '/split', first, 403, { deal_partner_pct: 500 }, 'PATCH');
  await request('leads/' + consumer.id + '/split', admin, 400, { deal_partner_pct: 500 }, 'PATCH');
  await request('leads/' + id + '/split', gestor, 400, { deal_fee_pct: 500, deal_partner_pct: 600 }, 'PATCH');
  await request('leads/' + id + '/split', gestor, 200, { deal_fee_pct: 1900, deal_partner_pct: 650 }, 'PATCH');
  await request('recoveries', admin, 201, receipt(20000));
  const saved = db.prepare('SELECT split_approved_by, split_approved_at FROM leads WHERE id = ?').get(id);
  assert.equal(saved.split_approved_by, 2);
  assert.ok(saved.split_approved_at);
  assert.deepEqual(db.prepare('SELECT rate, fee_pct FROM recoveries WHERE lead = ? ORDER BY id').all(id).map(row => [row.rate, row.fee_pct]),
    [[800, 2000], [650, 1900]]);
  const { lead: partner, recoveries } = await request('leads/' + id, first, 200);
  assert.equal(partner.partner_commission_pct, 650);
  assert.equal(partner.deal_fee_pct, undefined);
  assert.equal(partner.split_approved_by, undefined);
  assert.ok(recoveries.every(row => !Object.hasOwn(row, 'fee_pct')));
  await request('leads/' + id, first, 403, { segment: 'b2c' }, 'PATCH');
  const report = await request('reports?segment=b2b', gestor, 200);
  assert.deepEqual(report.leads.map(row => row.id), [id]);
  assert.equal(report.recoveries.length, 2);
  assert.equal((await request('performance?country=BR&segment=b2c', gestor, 200)).partners[0].leads, 1);
});

test('Prospecting snapshots are server-owned; LATAM markets scope leads, assessment and BDR', async t => {
  const requests = [];
  const { db, request, admin, gestor, first, second } = await setup(t, {
    gemini: { model: 'fixture', score: async (signal, weights, guidance) => {
      requests.push({ signal, guidance });
      return { reasons: ['streaming'] };
    } },
  });
  const { markets } = await request('bootstrap', first, 200);
  assert.equal(markets.length, 21);
  assert.ok(markets.includes('PR') && markets.includes('HT'));
  await request('markets', gestor, 403, { markets: ['BR'] }, 'PATCH');
  await request('markets', admin, 200, { markets: ['BR', 'MX'] }, 'PATCH');
  await request('icp/assess', first, 400, { country: 'PR', spotify_monthly_listeners: 4000 });
  await request('agent-instructions', admin, 201, { agent: 'icp', instruction: 'Fixture guidance' });
  const evaluation = await request('icp/assess', first, 200, { country: 'México', spotify_monthly_listeners: 4000, email: 'private@example.test' });
  assert.equal(evaluation.country, 'MX');
  assert.deepEqual(requests[0], { signal: { tier: null, spreadsheetRank: null, genre: null, country: 'MX',
    youtubeViews: null, spotifyMonthlyListeners: 4000, usListeners: null, usShareBps: null, usPotential: null,
    catalogTracks: null, catalogAgeYears: null, publishingOwnership: null, audienceGrowth: null, stage: null }, guidance: 'Fixture guidance' });
  await request('leads', second, 400, { name: 'Not mine', country: 'MX', evaluationId: evaluation.evaluationId });
  const { id } = await request('leads', first, 201, { name: 'My target', country: 'MX', spotify_monthly_listeners: 4000,
    evaluationId: evaluation.evaluationId });
  assert.deepEqual(JSON.parse(db.prepare('SELECT icp_snapshot FROM leads WHERE id = ?').get(id).icp_snapshot),
    Object.fromEntries(Object.entries(evaluation).filter(([key]) => key !== 'evaluationId')));
  const { lead } = await request('leads/' + id, first, 200);
  assert.equal(lead.icp_score, evaluation.score);
  assert.equal(lead.icp_version, evaluation.version);
  assert.equal(lead.icp_formula_version, evaluation.formulaVersion);
  assert.equal(lead.icp_scored_at, evaluation.at);
  assert.equal(lead.icp_pending_revision, null);
  assert.equal(requests.length, 1);
  assert.equal((await request('bootstrap', first, 200)).leads.find(row => row.id === id).icp_score, evaluation.score);
  await request('agent-instructions', admin, 201, { agent: 'icp', instruction: 'Updated fixture guidance' });
  await request('leads', first, 201, { name: 'Regular pipeline lead', country: 'MX', spotify_monthly_listeners: 9010 });
  for (let i = 0; i < 25 && !requests.some(row => row.signal.spotifyMonthlyListeners === 9010); i++) await setTimeout(10);
  assert.equal(requests.find(row => row.signal.spotifyMonthlyListeners === 9010)?.guidance, 'Updated fixture guidance');
  const prePipeline = await request('icp/assess', first, 200, { country: 'MX', spotify_monthly_listeners: 9020 });
  const verified = await request('leads', first, 201, { name: 'Already verified artist', country: 'MX', stage: 'verified',
    spotify_monthly_listeners: 9020, evaluationId: prePipeline.evaluationId });
  for (let i = 0; i < 25 && !requests.some(row => row.signal.spotifyMonthlyListeners === 9020 && row.signal.stage === 'verified'); i++) await setTimeout(10);
  assert.ok(requests.some(row => row.signal.spotifyMonthlyListeners === 9020 && row.signal.stage === 'verified'));
  const verifiedLead = (await request('leads/' + verified.id, first, 200)).lead;
  assert.equal(verifiedLead.icp_pending_revision, null);
  assert.equal(verifiedLead.icp_score, prePipeline.score);
  assert.equal(JSON.parse(verifiedLead.icp_snapshot).signals.stage, null);
  await request('leads', first, 400, { name: 'Replay', country: 'MX', evaluationId: evaluation.evaluationId });
  assert.equal((await request('reports?country=BR', admin, 200)).leads.length, 0);

  const item = { name: 'Candidate', country: 'Brazil', spotify_monthly_listeners: 360000, icp_score: 100,
    spotify_url: 'https://example.test/profile', name_source_url: 'https://example.test/source' };
  await request('bdr/ingest', gestor, 403, [item]);
  await request('bdr', first, 403);
  const imported = await request('bdr/ingest', admin, 201, [item, item, { name: 'Different legal name', artist: 'My target', country: 'MX' }, { ...item, country: 'CU' }]);
  assert.deepEqual([imported.queued, imported.duplicate, imported.invalid], [1, 2, 1]);
  const [pending] = await request('bdr?country=BR', gestor, 200);
  assert.equal(pending.run_id, imported.runId);
  assert.equal(pending.evaluation.formulaVersion, 2);
  assert.notEqual(pending.evaluation.score, 100);
  for (let i = 0; i < 25 && !requests.some(row => row.signal.country === 'BR'); i++) await setTimeout(10);
  assert.ok(requests.some(row => row.signal.country === 'BR' && row.signal.spotifyMonthlyListeners === 360000));
  await request('bdr/' + pending.id + '/approve', first, 403, {});
  const approved = await request('bdr/' + pending.id + '/approve', gestor, 201, {});
  await request('leads/' + approved.id, null, 401);
  await request('leads/' + approved.id, first, 404);
  const saved = (await request('leads/' + approved.id, admin, 200)).lead;
  assert.equal(saved.origin, 'handa');
  assert.equal(saved.country, 'BR');
  assert.ok(saved.enrichment_sources.includes(item.name_source_url));
  assert.equal((await request('bootstrap', admin, 200)).handa_supplied_pct, 800);
  const csv = await request('bdr/ingest', admin, 201, 'name,country,tracks\nDeclined,MX,40', 'POST', 'text/csv');
  await request('bdr/' + csv.items[0].id + '/dismiss', gestor, 201, { reason: 'Fixture reason' });
  const late = await request('bdr/ingest', admin, 201, [{ name: 'Late candidate', country: 'BR' }]);
  await request('leads', first, 201, { name: 'Different name', artist: 'Late candidate', country: 'BR' });
  const conflict = await request('bdr/' + late.items[0].id + '/approve', gestor, 409, {});
  assert.ok(conflict.existing.id);
  assert.equal(db.prepare('SELECT status FROM bdr_candidates WHERE id = ?').get(late.items[0].id).status, 'duplicate');
  assert.deepEqual(await request('bdr', admin, 200), []);
  await request('leads', first, 201, { name: 'Mç-X', country: 'BR' });
  await request('leads', second, 409, { name: 'MC   X', country: 'BR' });
  const normalized = await request('bdr/ingest', admin, 201, [{ name: 'MC X', country: 'BR' }]);
  assert.equal(normalized.duplicate, 1);
  await request('leads', first, 201, { name: '?!', country: 'BR' });
  await request('leads', second, 409, { name: ' ?! ', country: 'BR' });
  const punctuation = await request('bdr/ingest', admin, 201, [{ name: '?!', country: 'BR' }, { name: '!!!', country: 'BR' }]);
  assert.deepEqual([punctuation.duplicate, punctuation.queued], [1, 1]);
});

test('Performance is staff-only and compares Partners in one enabled market', async t => {
  const { request, admin, gestor, first, second } = await setup(t);
  await request('leads', first, 201, { name: 'Brazil test', country: 'BR' });
  await request('leads', second, 201, { name: 'Mexico test', country: 'MX' });
  await request('performance?country=BR', first, 403);
  await request('performance', second, 403);
  assert.deepEqual(await request('performance', null, 401), { error: 'Entre para acessar o CRM.', code: 'authentication_required' });
  await request('performance?country=BR,MX', admin, 400);
  const staff = await request('performance?country=BR', admin, 200);
  assert.equal(staff.country, 'BR');
  assert.deepEqual(staff.partners.map(row => row.name), ['first']);
  assert.equal(staff.partners.find(row => row.name === 'first').leads, 1);
  assert.equal(staff.partners.find(row => row.name === 'first').recovered, 0);
  assert.equal(staff.partners.find(row => row.name === 'first').commission, 0);
  assert.deepEqual(await request('performance', gestor, 200), staff);
  assert.deepEqual(await request('performance?country=', gestor, 200), staff);
  assert.doesNotMatch(JSON.stringify(staff), /second|third|Brazil test/);
  const third = await request('login', null, 200, { email: 'third@example.test', password: 'long fixture password' });
  await request('leads', second, 201, { name: 'Second BR lead', country: 'BR' });
  await request('leads', third, 201, { name: 'Third BR lead', country: 'BR' });
  const mexico = await request('performance?country=MX', gestor, 200);
  assert.equal(mexico.country, 'MX');
  assert.deepEqual(mexico.partners.map(row => [row.name, row.leads]), [['second', 1]]);
  assert.deepEqual((await request('performance?from=2000-01-01&to=2001-01-01', gestor, 200)).partners
    .map(row => [row.name, row.leads]), [['first', 0], ['second', 0], ['third', 0]]);
  await request('markets', admin, 200, { markets: ['MX', 'AR'] }, 'PATCH');
  assert.deepEqual(await request('performance?country=BR', gestor, 200), mexico);
  assert.deepEqual(await request('performance', gestor, 200), mexico);
  await request('markets', admin, 200, { markets: [] }, 'PATCH');
  assert.deepEqual(await request('performance', gestor, 200), { country: null, partners: [] });
  assert.deepEqual(await request('performance?country=MX', gestor, 200), { country: null, partners: [] });
});

test('Performance credits signing and recovery Partners after their leads are reassigned', async t => {
  const { db, request, admin, gestor } = await setup(t);
  const { reps } = await request('bootstrap', admin, 200);
  const rep = name => reps.find(row => row.name === name).id;
  const signed = await request('leads', admin, 201, { name: 'Signed in Brazil', country: 'BR', rep: rep('first'), stage: 'signed' });
  const recovered = await request('leads', admin, 201, { name: 'Recovered in Brazil', country: 'BR', rep: rep('third'), stage: 'signed' });
  await request('recoveries', admin, 201, { lead: recovered.id, amount: 10000, status: 'pending', recovered: '2024-02-01' });
  db.prepare('DELETE FROM activity WHERE lead = ?').run(recovered.id);
  for (const lead of [signed, recovered]) await request('leads/' + lead.id, admin, 200, { rep: rep('second') }, 'PATCH');

  const { partners } = await request('performance?country=BR', gestor, 200);
  const metrics = row => [row.name, row.leads, row.contracts, row.recovered, row.commission];
  assert.deepEqual(partners.map(metrics), [['first', 0, 1, 0, 0], ['second', 2, 0, 0, 0], ['third', 0, 0, 10000, 800]]);
  assert.equal(partners[0].months[0].contracts, 1);
  assert.equal(partners[2].months[0].commission, 800);
  assert.deepEqual((await request('performance?country=MX', gestor, 200)).partners, []);
});

test('Fireflies cleanup only runs after the local meeting and audit commit; failures are retried', async t => {
  const key = Buffer.alloc(32, 4).toString('base64');
  const transcript = `Discussed guarantees. o'neil+team%test@example.test "quoted name"@example.test +55 (11) 99123-4567 CPF 123.456.789-09`;
  const localized = { 'pt-BR': 'Revisar promessas', es: 'Revisar promesas', en: 'Review promises' };
  const view = { summary: localized, critiques: localized, suggestions: localized, flags: [localized] };
  let store, failures = 0, pulls = 0, auditFails = false, dbAfterDelete;
  const fireflies = {
    pull: async (secret, id) => { assert.equal(secret, 'fixture-fireflies-key'); assert.equal(id, 'test-meeting'); pulls++; return transcript; },
    remove: async (secret, id) => {
      assert.equal(secret, 'fixture-fireflies-key');
      dbAfterDelete = store.prepare('SELECT transcript, analysis FROM meetings WHERE external_id = ?').get(id);
      assert.equal(store.isTransaction, false);
      if (failures++ === 0) throw new Error('temporary');
    },
  };
  const { db, request, admin, gestor, first, second } = await setup(t, {
    firefliesKey: key, fireflies, gemini: { audit: async (redacted, policy) => {
      assert.doesNotMatch(redacted, /example|o'neil|quoted name|99123|789/);
      assert.match(redacted, /\[email\] \[email\]/);
      assert.match(policy, /Do not guarantee/);
      if (auditFails) throw new Error('model unavailable');
      return view;
    } },
  });
  store = db;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText('Do not guarantee amounts.', { font });
  await request('documents/versions', admin, 200, { kind: 'playbook', label: 'Test policy', pdf: await pdf.saveAsBase64() });
  const { id } = await request('leads', first, 201, { name: 'Meeting test', country: 'BR' });
  await request('leads/' + id + '/meetings', second, 404);
  await request('leads/' + id + '/meetings', first, 400, { transcript });
  await request('leads/' + id + '/meetings', first, 201, { consent: true, transcript });
  await request('alerts', first, 403);
  assert.equal((await request('alerts', gestor, 200)).length, 1);
  await request('leads/' + id + '/meetings', gestor, 503, { source: 'fireflies', externalId: 'test-meeting', consent: true });
  assert.equal(pulls, 0);
  await request('fireflies/settings', first, 403);
  const settings = await request('fireflies/settings', admin, 200, { key: 'fixture-fireflies-key' }, 'PATCH');
  assert.deepEqual(settings, { configured: true, encryptionReady: true, deleteAfter: true });
  assert.doesNotMatch(db.prepare('SELECT ciphertext FROM fireflies_config').get().ciphertext, /fixture/);
  await request('leads/' + id + '/meetings', first, 403, { source: 'fireflies', externalId: 'test-meeting', consent: true });
  auditFails = true;
  await request('leads/' + id + '/meetings', gestor, 503, { source: 'fireflies', externalId: 'test-meeting', consent: true });
  assert.equal(failures, 0);
  auditFails = false;
  await request('leads/' + id + '/meetings', gestor, 201, { source: 'fireflies', externalId: 'test-meeting', consent: true });
  for (let i = 0; i < 25 && !dbAfterDelete; i++) await setTimeout(10);
  assert.equal(dbAfterDelete.transcript, transcript);
  assert.deepEqual(JSON.parse(dbAfterDelete.analysis), view);
  assert.ok((await request('alerts', admin, 200)).some(item => item.cleanup && item.attempts === 1));
  const retry = createCleanup({ write: fn => fn(db), fireflies, encryption: firefliesEncryption(key), now: () => Date.now() + 60000 });
  await request('fireflies/settings', admin, 200, { deleteAfter: false }, 'PATCH');
  await retry();
  assert.equal(failures, 1);
  await request('fireflies/settings', admin, 200, { deleteAfter: true }, 'PATCH');
  await retry();
  assert.equal(failures, 2);
  assert.equal(db.prepare("SELECT delete_state FROM meetings WHERE external_id = 'test-meeting'").get().delete_state, 'deleted');
  await request('leads/' + id, admin, 409, undefined, 'DELETE');
});
