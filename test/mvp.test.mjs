import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { latamDefaults } from '../src/commissions.mjs';
import { openDb } from '../src/db.mjs';
import { createCleanup, firefliesEncryption } from '../src/meetings.mjs';
import { createPublicContactCollector } from '../src/public-contacts.mjs';
import { strategyRoute } from '../src/strategy.mjs';
import { addVerificationEvidence, createVerification } from '../src/verification.mjs';
import { createVerificationSources } from '../src/verification-sources.mjs';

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
  return { db, request, admin, gestor, first, second, base: 'http://127.0.0.1:' + server.address().port };
}

test('Render rights backfill requires an Admin session, shares preview quota, and applies only reviewed evidence', async t => {
  const token = 'fixture-rights-agent';
  const calls = [];
  const musicbrainz = { available: true, async rightsLookup(lead, spend) {
    assert.equal(await spend('musicbrainz', 1), true);
    calls.push(lead.id);
    return [{ field: 'musicbrainz_rights', value: { ipis: ['00000000123'], isnis: ['0000000107280584'], worksWithoutIswc: 1 },
      url: 'https://musicbrainz.org/artist/fixture', method: 'listed' }];
  } };
  const { base, db, request, admin, gestor, first } = await setup(t, { agentToken: token, verificationAdapters: { musicbrainz },
    verificationInterval: 0, discoveryInterval: 0 });
  const route = 'agent/rights-backfill/';
  const agent = async (mode, input, status, key = token) => {
    const res = await fetch(base + '/api/' + route + mode, { method: 'POST', body: JSON.stringify(input),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key } });
    assert.equal(res.status, status);
    return res.json();
  };
  for (const mode of ['preview', 'apply']) {
    await request(route + mode, null, 401, {});
    await request(route + mode, gestor, 403, {});
    await request(route + mode, first, 403, {});
    await agent(mode, {}, 401, 'wrong');
    await agent(mode, {}, 401);
  }
  const ids = [];
  for (const name of ['First', 'Second', 'Third']) {
    const { id } = await request('leads', admin, 201, { name: name + ' Private', artist: name + ' Stage', country: 'BR',
      links: 'https://musicbrainz.org/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da', ipi: '00000000999', rep: 3 });
    ids.push(id);
    db.prepare('UPDATE leads SET icp_score = 74 WHERE id = ?').run(id);
  }
  const state = () => ['leads', 'verification_evidence'].map(table => db.prepare('SELECT * FROM ' + table).all());
  const used = () => db.prepare("SELECT used FROM agent_sources WHERE source = 'musicbrainz'").get().used;
  db.prepare("INSERT INTO agent_sources (source, enabled, budget) VALUES ('musicbrainz', 1, 3)").run();
  const before = state();
  const batch = await request(route + 'preview', admin, 200, {});
  assert.deepEqual([batch.eligible, batch.processed, batch.done, batch.requests], [3, 2, false, 2]);
  assert.equal(used(), 2);
  assert.equal((await request(route + 'apply', admin, 409, { runId: batch.runId, backupConfirmed: true })).error, 'clean_preview_required');
  const preview = await request(route + 'preview', admin, 200, { runId: batch.runId });
  assert.deepEqual([preview.processed, preview.done, preview.ipiFound, preview.isniFound, preview.worksMissingIswc], [3, true, 3, 3, 3]);
  assert.deepEqual(state(), before);
  assert.equal(used(), 3);
  const verifier = createVerification({ adapters: { musicbrainz }, read: fn => fn(db), write: fn => fn(db) });
  assert.equal(await verifier.spend('musicbrainz', 1), false);
  assert.equal((await request(route + 'apply', admin, 409, { runId: batch.runId })).error, 'backup_confirmation_required');
  db.prepare("UPDATE agent_sources SET enabled = 0 WHERE source = 'musicbrainz'").run();
  db.prepare('UPDATE leads SET artist = ? WHERE id = ?').run('New Stage', ids[2]);
  const beforeApply = state()[0];
  const apply = { runId: batch.runId, backupConfirmed: true };
  assert.equal((await request(route + 'apply', admin, 200, apply)).done, false);
  const done = await request(route + 'apply', admin, 200, apply);
  assert.deepEqual([done.done, done.verified, done.changedOrVerified, done.ipiFound, done.worksMissingIswc], [true, 2, 1, 2, 2]);
  assert.deepEqual(done.top10.map(row => row.id), ids.slice(0, 2));
  assert.deepEqual(calls, ids);
  assert.deepEqual(state()[0], beforeApply);
  assert.equal(used(), 3);
});

test('Render rights backfill stops at the first 503 and rejects applying partial results', async t => {
  let calls = 0;
  const musicbrainz = { available: true, async rightsLookup(_lead, spend) {
    await spend('musicbrainz', 1);
    if (++calls === 2) throw new Error('HTTP 503');
    return [];
  } };
  const { db, request, admin } = await setup(t, { verificationAdapters: { musicbrainz }, verificationInterval: 0, discoveryInterval: 0 });
  for (const name of ['First', 'Second', 'Third']) {
    await request('leads', admin, 201, { name: name + ' Private', artist: name + ' Stage', country: 'BR', rep: 3 });
  }
  const route = 'agent/rights-backfill/';
  const preview = await request(route + 'preview', admin, 503, {});
  assert.deepEqual([preview.stopped, preview.done, preview.processed, preview.requests], ['musicbrainz_503', false, 1, 2]);
  await request(route + 'preview', admin, 503, { runId: preview.runId });
  await request(route + 'apply', admin, 409, { runId: preview.runId, backupConfirmed: true });
  assert.equal(calls, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM verification_evidence').get().n, 0);
  assert.equal(db.prepare("SELECT used FROM agent_sources WHERE source = 'musicbrainz'").get().used, 2);
});

test('Render rights backfill stops on the live quota without requesting or applying more', async t => {
  let calls = 0;
  const musicbrainz = { available: true, async rightsLookup(_lead, spend) {
    await spend('musicbrainz', 1);
    calls++;
    return [];
  } };
  const { db, request, admin } = await setup(t, { verificationAdapters: { musicbrainz }, verificationInterval: 0, discoveryInterval: 0 });
  await request('leads', admin, 201, { name: 'Private Name', artist: 'Public Stage', country: 'BR', rep: 3 });
  db.prepare("INSERT INTO agent_sources (source, enabled, budget) VALUES ('musicbrainz', 1, 1)").run();
  const route = 'agent/rights-backfill/';
  const preview = await request(route + 'preview', admin, 429, {});
  assert.deepEqual([preview.stopped, preview.processed, preview.requests], ['quota', 0, 0]);
  assert.deepEqual([preview.needed, preview.available], [2, 1]);
  await request(route + 'apply', admin, 409, { runId: preview.runId, backupConfirmed: true });
  assert.equal(calls, 0);
  assert.equal(db.prepare("SELECT used FROM agent_sources WHERE source = 'musicbrainz'").get().used, 0);
});

test('Render rights backfill rechecks the remaining quota before each batch', async t => {
  let calls = 0;
  const musicbrainz = { available: true, async rightsLookup(_lead, spend) {
    for (let i = 0; i < 2; i++) {
      assert.equal(await spend('musicbrainz', 1), true);
      calls++;
    }
    return [];
  } };
  const { db, request, admin } = await setup(t, { verificationAdapters: { musicbrainz }, verificationInterval: 0, discoveryInterval: 0 });
  for (const name of ['First', 'Second', 'Third']) {
    await request('leads', admin, 201, { name: name + ' Private', artist: name + ' Stage', country: 'BR', rep: 3 });
  }
  db.prepare("INSERT INTO agent_sources (source, enabled, budget) VALUES ('musicbrainz', 1, 6)").run();
  const route = 'agent/rights-backfill/';
  const first = await request(route + 'preview', admin, 200, {});
  assert.deepEqual([first.done, first.processed, first.requests], [false, 2, 4]);
  const verifier = createVerification({ adapters: { musicbrainz }, read: fn => fn(db), write: fn => fn(db) });
  assert.equal(await verifier.spend('musicbrainz', 1), true);
  const next = await request(route + 'preview', admin, 429, { runId: first.runId });
  assert.deepEqual([next.stopped, next.processed, next.requests, next.needed, next.available], ['quota', 2, 4, 2, 1]);
  assert.equal(calls, 4);
  assert.equal(db.prepare("SELECT used FROM agent_sources WHERE source = 'musicbrainz'").get().used, 5);
});

test('rights preview searches the committed CSV artist spelling, not manually edited or civil-only names', async t => {
  const queries = [];
  const { musicbrainz } = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, wait: async () => {},
    async request(raw) {
      queries.push(new URL(raw).searchParams.get('query'));
      return Response.json({ artists: [] });
    } });
  const { request, admin } = await setup(t, { verificationAdapters: { musicbrainz }, verificationInterval: 0, discoveryInterval: 0 });
  const csv = (contents, commit = true) => request('leads/import', admin, 201, { filename: 'leads.csv',
    file: Buffer.from(contents).toString('base64'), commit });
  const { results } = await csv('Artista / Selo;País\nÁgua Viva;BR\nOutro Palco;BR');
  await csv('Nome civil;País\nNo Public Term;BR');
  await csv('Artista / Selo;País\nDo Not Save;BR', false);
  await request('leads', admin, 201, { name: 'Manual Same Name', artist: 'Manual Same Name', country: 'BR', source: 'leads.csv', rep: 1 });
  await request('leads/' + results[0].id, admin, 200, { artist: 'agua   viva' }, 'PATCH');
  await request('leads/' + results[1].id, admin, 200, { artist: 'Unverified Manual Edit' }, 'PATCH');
  const report = await request('agent/rights-backfill/preview', admin, 200, {});
  assert.deepEqual([report.done, report.eligible, report.skippedNoPublicTerm], [true, 1, 3]);
  assert.deepEqual(queries, ['artist:"Água Viva" AND country:BR']);
});

test('changing the public lead identity clears rights evidence and supersedes in-flight lookup claims', async t => {
  const { db, request, admin } = await setup(t, { verificationAdapters: {} });
  const link = 'https://musicbrainz.org/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const nextLink = 'https://musicbrainz.org/artist/46f0f4cd-8aab-4b33-b698-f459faf64190';
  const { id } = await request('leads', admin, 201, { name: 'Legal Name Fixture', artist: 'Stage One', country: 'BR', links: link, ipi: '00000000234', rep: 3 });
  const at = '2026-01-01T00:00:00.000Z';
  const rights = { source: 'musicbrainz', field: 'musicbrainz_rights', value: { ipis: ['00000000123'] }, url: link, method: 'listed', verified_at: at };
  await addVerificationEvidence(db, 'lead', id, [rights, { ...rights, field: 'musicbrainz_releases', value: 5 }]);
  db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status, claim)
    VALUES ('lead', ?, 'musicbrainz', ?, 'running', 'old-claim')`).run(String(id), at);
  await request('leads/' + id, admin, 200, { links: link + ' https://example.test/' }, 'PATCH');
  assert.equal((await request('leads/' + id, admin, 200)).verification.evidence.length, 2);
  await request('leads/' + id, admin, 200, { links: '  ' + link.toUpperCase() + '  ' }, 'PATCH');
  assert.equal((await request('leads/' + id, admin, 200)).verification.evidence.length, 2);
  for (const update of [{ artist: 'Stage Two' }, { links: nextLink }]) {
    await request('leads/' + id, admin, 200, update, 'PATCH');
    const detail = await request('leads/' + id, admin, 200);
    assert.equal(detail.lead.ipi, '00000000234');
    assert.deepEqual(detail.verification.evidence.map(row => row.field), ['musicbrainz_releases']);
    assert.deepEqual(detail.verification.jobs, [{ source: 'musicbrainz', status: 'queued', error: null, last_run: null }]);
    assert.equal(db.prepare('SELECT claim FROM verification_jobs WHERE target = ?').get(String(id)).claim, null);
    await addVerificationEvidence(db, 'lead', id, [rights]);
  }
});

test('correcting a B2B label name clears MusicBrainz rights evidence', async t => {
  const { db, request, admin } = await setup(t, { verificationAdapters: {} });
  const { id } = await request('leads', admin, 201, {
    name: 'Old Label Name', segment: 'b2b', business_type: 'label', country: 'BR', rep: 3,
  });
  await addVerificationEvidence(db, 'lead', id, [{
    source: 'musicbrainz', field: 'musicbrainz_rights', value: { ipis: ['00000000123'] },
    url: 'https://musicbrainz.org/label/46f0f4cd-8aab-4b33-b698-f459faf64190',
    method: 'listed', verified_at: '2026-01-01T00:00:00.000Z',
  }]);
  await request('leads/' + id, admin, 200, { name: 'Correct Label Name' }, 'PATCH');
  const detail = await request('leads/' + id, admin, 200);
  assert.equal(detail.lead.name, 'Correct Label Name');
  assert.deepEqual(detail.verification.evidence, []);
});

test('replacing or removing the MusicBrainz label link clears only agent-owned publisher work counts', async t => {
  const { db, request, admin } = await setup(t, { verificationAdapters: {} });
  const link = 'https://musicbrainz.org/label/46f0f4cd-8aab-4b33-b698-f459faf64190';
  const replacement = 'https://musicbrainz.org/label/5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  for (const [newLink, name] of [[replacement, 'Replacement'], ['', 'Removal']]) {
    const { id } = await request('leads', admin, 201, { name, segment: 'b2b', business_type: 'catalog_owner',
      publisher_profile: 'publisher', country: 'BR', links: link, publisher_work_count: 120, rep: 3 });
    const detail = () => request('leads/' + id, admin, 200);
    db.prepare('UPDATE leads SET verification_owners = ?, icp_score = 90, icp_pending_revision = NULL WHERE id = ?')
      .run(JSON.stringify({ publisher_work_count: 'musicbrainz' }), id);
    await addVerificationEvidence(db, 'lead', id, [{ source: 'musicbrainz', field: 'publisher_work_count',
      value: 120, url: link, method: 'measured', verified_at: '2026-01-01T00:00:00.000Z' }]);
    await request('leads/' + id, admin, 200, { links: '  ' + link.toUpperCase() + ' https://example.test/  ' }, 'PATCH');
    const same = await detail();
    assert.equal(same.lead.publisher_work_count, 120);
    assert.equal(same.verification.evidence[0].value, 120);
    await request('leads/' + id, admin, 200, { links: newLink }, 'PATCH');
    const updated = await detail();
    assert.equal(updated.lead.publisher_work_count, null);
    assert.ok(updated.lead.icp_pending_revision);
    assert.equal(db.prepare('SELECT verification_owners FROM leads WHERE id = ?').get(id).verification_owners, null);
    assert.deepEqual(updated.verification.evidence, []);
    await request('leads/' + id, admin, 200, { links: link, publisher_work_count: 200 }, 'PATCH');
    await request('leads/' + id, admin, 200, { links: newLink }, 'PATCH');
    assert.equal((await detail()).lead.publisher_work_count, 200);
  }
});

test('Country Team Leads are scoped and new receipts snapshot the LatAm pool', async t => {
  const { db, request, admin, gestor, first, second } = await setup(t);
  const profile = { name: 'Brazil Team Lead', email: 'team@example.test', role: 'team_lead' };
  await request('users', admin, 400, profile);
  const { user: team, temporaryPassword } = await request('users', admin, 201, { ...profile, market: 'BR' });
  const temporary = await request('login', null, 200, { email: profile.email, password: temporaryPassword });
  await request('change-password', temporary, 200, { password: 'permanent fixture password' });
  const teamSession = await request('login', null, 200, { email: profile.email, password: 'permanent fixture password' });
  await request('users/' + team.id, admin, 400, { ...profile, market: '' }, 'PATCH');
  await request('users/' + team.id, gestor, 403, { ...profile, market: 'MX' }, 'PATCH');
  db.prepare("UPDATE users SET market = CASE id WHEN 3 THEN 'BR' ELSE 'MX' END WHERE id IN (3, 4)").run();
  assert.deepEqual((await request('users', teamSession, 200)).map(({ id }) => id), [3]);
  const idea = { title: 'Local onboarding', body: 'Pair new Partners with an experienced closer.', country: 'BR' };
  assert.deepEqual(await request('strategy', first, 200), []);
  const { id: partnerIdea } = await request('strategy', first, 201, idea);
  await request('strategy', teamSession, 403, { ...idea, country: 'MX' });
  const { id: brazilIdea } = await request('strategy', teamSession, 201, idea);
  const { id: mexicoIdea } = await request('strategy', gestor, 201, { ...idea, country: 'MX' });
  const { id: adminIdea } = await request('strategy', admin, 201, idea);
  assert.deepEqual(new Set((await request('strategy', teamSession, 200)).map(row => row.id)), new Set([partnerIdea, brazilIdea, adminIdea]));
  assert.deepEqual((await request('strategy', first, 200)).map(row => row.id), [partnerIdea]);
  assert.deepEqual(await request('strategy', second, 200), []);
  assert.equal((await request('strategy', admin, 200)).length, 4);
  assert.deepEqual(new Set((await request('strategy', gestor, 200)).map(row => row.id)), new Set([mexicoIdea, adminIdea]));
  await request('strategy/' + adminIdea, admin, 403, { status: 'approved' }, 'PATCH');
  await request('strategy/' + mexicoIdea, gestor, 403, { status: 'approved' }, 'PATCH');
  await request('strategy/' + adminIdea, gestor, 200, { status: 'approved' }, 'PATCH');
  await request('strategy/' + partnerIdea, admin, 200, { status: 'rejected' }, 'PATCH');
  await request('strategy/' + partnerIdea, gestor, 409, { status: 'approved' }, 'PATCH');
  await request('strategy/' + brazilIdea, gestor, 403, { status: 'rejected' }, 'PATCH');
  await request('strategy/' + brazilIdea, teamSession, 403, { status: 'approved' }, 'PATCH');
  await request('strategy/' + brazilIdea, admin, 200, { status: 'approved', note: 'Pilot approved' }, 'PATCH');
  const escalated = (await request('strategy', gestor, 200)).find(row => row.id === brazilIdea);
  assert.deepEqual([escalated.pending_role, escalated.can_decide, escalated.latam_by, escalated.latam_note],
    ['gestor', true, 1, 'Pilot approved']);
  await request('strategy/' + brazilIdea, admin, 403, { status: 'rejected' }, 'PATCH');
  await request('strategy/' + brazilIdea, gestor, 200, { status: 'approved', note: 'Final approval' }, 'PATCH');
  await request('strategy/' + brazilIdea, admin, 409, { status: 'rejected' }, 'PATCH');
  const approved = (await request('strategy', teamSession, 200)).find(row => row.id === brazilIdea);
  assert.deepEqual([approved.submitted_by, approved.submitted_role, approved.decided_by, approved.decided_role, approved.status, approved.decision_note],
    [team.id, 'team_lead', 2, 'gestor', 'approved', 'Final approval']);
  assert.ok(approved.decided_at >= approved.submitted_at);
  const create = (name, rep, country = 'BR', origin = 'handa') =>
    request('leads', admin, 201, { name, rep, country, origin, stage: 'signed' });
  const { id: crm } = await create('CRM Partner close', 3);
  const { id: own } = await create('Partner own lead', 3, 'BR', 'partner');
  const { id: local } = await create('Country Team Lead close', team.id);
  const { id: direct } = await create('Manager direct close', 1, 'MX');
  const { id: fallback } = await create('CRM without Team Lead', 4, 'MX');
  const { id: ownFallback } = await create('Partner lead without Team Lead', 4, 'MX', 'partner');
  for (const [id, partner] of [[crm, 3], [local, team.id], [fallback, 4]]) {
    await request('leads/' + id + '/handa-route', admin, 200, { route: 'handoff', partner }, 'PATCH');
  }
  assert.deepEqual((await request('bootstrap?scope=pipeline', teamSession, 200)).leads.map(({ id }) => id).sort(), [crm, own, local]);
  await request('leads/' + crm, teamSession, 200);
  await request('leads/' + direct, teamSession, 404);
  await request('leads/' + crm, teamSession, 404, { country: 'BR' }, 'PATCH');
  await request('leads/' + local, teamSession, 403, { country: 'MX' }, 'PATCH');
  await request('reports', teamSession, 403);
  await request('settings', teamSession, 403);
  await request('users/3', admin, 200, { name: 'first', email: 'first@example.test', role: 'team_lead', market: 'MX' }, 'PATCH');
  await request('leads/' + crm, admin, 200, { rep: 1, notes: 'Follow-up reassigned after signing' }, 'PATCH');
  assert.deepEqual({ ...db.prepare('SELECT commission_rep, commission_role FROM leads WHERE id = ?').get(crm) },
    { commission_rep: 3, commission_role: 'partner' });
  assert.equal((await request('leads/' + crm, admin, 200)).lead.commission_role, 'partner');
  db.prepare('UPDATE leads SET commission_role = NULL WHERE id = ?').run(ownFallback);
  await request('leads/' + ownFallback, admin, 200, { notes: 'Do not backfill on edit' }, 'PATCH');
  assert.equal(db.prepare('SELECT commission_role FROM leads WHERE id = ?').get(ownFallback).commission_role, null);
  db.prepare("UPDATE leads SET commission_role = 'partner' WHERE id = ?").run(ownFallback);
  await request('users/3', admin, 200, { name: 'first', email: 'first@example.test', role: 'partner', market: 'BR' }, 'PATCH');
  await request('leads/' + crm, admin, 200, { rep: 3 }, 'PATCH');
  const legacy = db.prepare("INSERT INTO recoveries (lead, rep, amount, status, rate) VALUES (?, 3, 10000, 'expected', 875) RETURNING *").get(crm);
  const receipt = (lead, amount = 1000000) => request('recoveries', admin, 201,
    { lead, amount, status: 'pending', recovered: '2024-02-01', due: '2024-03-01' });
  const inserted = {};
  for (const [lead, expected] of [
    [crm, [[3, 600], [team.id, 100], [1, 300]]],
    [own, [[3, 800], [team.id, 50], [1, 150]]],
    [local, [[team.id, 700], [1, 300]]],
    [direct, [[1, 1000]]],
    [fallback, [[4, 600], [1, 400]]],
    [ownFallback, [[4, 800], [1, 200]]],
  ]) {
    const { id } = await receipt(lead);
    inserted[lead] = id;
    const row = db.prepare('SELECT latam_split, fee_pct FROM recoveries WHERE id = ?').get(id);
    assert.equal(row.fee_pct, 2000);
    assert.deepEqual(JSON.parse(row.latam_split).map(slice => [slice.user, slice.rate]), expected);
  }
  const teamWallet = await request('bootstrap?scope=wallet', teamSession, 200);
  const staffWallet = await request('bootstrap?scope=wallet', admin, 200);
  const staffReport = await request('reports', gestor, 200);
  for (const rows of [staffWallet.recoveries, staffReport.recoveries]) {
    const row = rows.find(row => row.id === inserted[crm]);
    assert.equal(row.rep, null);
    assert.equal(row.rate, 1000);
    assert.equal(row.commission, 100000);
  }
  const filteredReport = await request('reports?partner=3', gestor, 200);
  assert.ok(filteredReport.recoveries.some(row => row.id === inserted[crm]));
  assert.equal(filteredReport.partners[0].commission, 140000);
  assert.deepEqual(teamWallet.recoveries.map(row => row.rate).sort((a, b) => a - b), [700, 700, 850, 875]);
  for (const field of ['rate', 'latam_rates', 'handa_fee_pct', 'handa_supplied_pct']) {
    assert.equal(Object.hasOwn(teamWallet, field), false);
    assert.equal(Object.hasOwn(staffWallet, field), true);
  }
  assert.equal(teamWallet.commissionTotals.pending, 85000);
  assert.ok(teamWallet.recoveries.filter(row => row.split).every(row =>
    row.due === '2024-03-01' && row.split.every(slice => [3, team.id].includes(slice.user))));
  const partnerSession = await request('login', null, 200, { email: 'first@example.test', password: 'long fixture password' });
  assert.ok((await request('bootstrap?scope=wallet', partnerSession, 200)).recoveries.every(row => row.split?.every(slice => slice.user === 3) ?? true));
  assert.equal((await request('bootstrap?scope=wallet', second, 200)).recoveries.length, 2);
  const config = { ...latamDefaults, crm_partner: 650 };
  await request('settings', gestor, 400, { latam_rates: { ...config, crm_partner: 950 } }, 'PATCH');
  assert.deepEqual((await request('settings', gestor, 200, { latam_rates: config }, 'PATCH')).latam_rates, config);
  const { id: updated } = await receipt(crm, 2000000);
  assert.equal(db.prepare('SELECT rate FROM recoveries WHERE id = ?').get(updated).rate, 650);
  assert.equal(db.prepare('SELECT rate FROM recoveries WHERE id = ?').get(inserted[crm]).rate, 600);
  assert.deepEqual(db.prepare('SELECT * FROM recoveries WHERE id = ?').get(legacy.id), legacy);
  await request('users/' + team.id, admin, 200, { ...profile, market: 'MX' }, 'PATCH');
  await request('bootstrap', teamSession, 401);
  const replacement = { ...profile, email: 'replacement@example.test', market: 'MX' };
  assert.equal((await request('users', admin, 409, replacement)).error, 'Já existe um Team Lead ativo neste país.');
  const { user: otherTeam } = await request('users', admin, 201, { ...replacement, market: 'BR' });
  await request('users/' + otherTeam.id, admin, 409, replacement, 'PATCH');
  await request('users/' + team.id, admin, 200, { active: false }, 'PATCH');
  await request('users/' + otherTeam.id, admin, 200, replacement, 'PATCH');
  await request('users/' + team.id + '/reset-password', admin, 409, {});
});

test('deleting a lead removes cached translations of its fields and cascading activities', async t => {
  const { db, request, admin } = await setup(t);
  const { id } = await request('leads', admin, 201, { name: 'Deleted fixture', rep: 3, notes: 'Lead note', contact_note: 'Follow up note' });
  await request('strategy', admin, 201, { title: 'Lead note', body: 'Shared Strategy text', country: 'BR' });
  await request('leads/' + id + '/activity', admin, 201, { note: 'Activity note' });
  db.prepare('UPDATE leads SET signing_reason = ?, icp_reasons = ? WHERE id = ?')
    .run('Decision note', JSON.stringify(['ICP reason']), id);
  db.prepare("INSERT INTO activity (lead, author, event, body) VALUES (?, 1, 'signing_rejected', ?)").run(id, 'Assinatura rejeitada: Historical note');
  const insert = db.prepare('INSERT INTO content_translations VALUES (?, ?, ?)');
  for (const text of ['Lead note', 'Follow up note', 'Activity note', 'Decision note', 'Historical note', 'ICP reason', 'Unrelated']) {
    for (const locale of ['en', 'es', 'pt-BR']) insert.run(createHash('sha256').update(text).digest('hex'), locale, text);
  }
  await request('leads/' + id, admin, 200, undefined, 'DELETE');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity WHERE lead = ?').get(id).n, 0);
  assert.deepEqual(db.prepare('SELECT translated FROM content_translations ORDER BY translated').all().map(row => row.translated),
    [...Array(3).fill('Lead note'), ...Array(3).fill('Unrelated')]);
});

test('replacing a contact note or rescoring prunes only unreferenced translations', async t => {
  const { db, request, admin } = await setup(t, { gemini: { async score() { return { reasons: ['streaming'], model: 'fixture' }; } } });
  const { id } = await request('leads', admin, 201, { name: 'Updated fixture', rep: 3, contact_note: 'Obsolete contact note' });
  const { id: shared } = await request('leads', admin, 201, { name: 'Shared fixture', rep: 3 });
  const reasons = db.prepare('UPDATE leads SET icp_reasons = ? WHERE id = ?');
  reasons.run(JSON.stringify(['Old reason', 'Shared reason']), id);
  reasons.run(JSON.stringify(['Shared reason']), shared);
  const insert = db.prepare('INSERT INTO content_translations VALUES (?, ?, ?)');
  for (const text of ['Obsolete contact note', 'Old reason', 'Shared reason']) {
    insert.run(createHash('sha256').update(text).digest('hex'), 'en', text);
  }
  await request('leads/' + id, admin, 200, { contact_note: 'New contact note', spotify_monthly_listeners: 4000 }, 'PATCH');
  const cache = db.prepare('SELECT translated FROM content_translations ORDER BY translated');
  for (let i = 0; i < 20 && cache.all().some(row => row.translated === 'Old reason'); i++) await setTimeout(10);
  assert.deepEqual(cache.all().map(row => row.translated), ['Shared reason']);
  assert.deepEqual(JSON.parse(db.prepare('SELECT icp_reasons FROM leads WHERE id = ?').get(id).icp_reasons), ['streaming']);
});

test('Strategy, lead notes and free-text ICP reasons use persisted lazy translations', async t => {
  const calls = [];
  const { db, request, admin, first } = await setup(t, { gemini: { async translate(items, locale) {
    calls.push([locale, ...items.map(item => item.text)]);
    if (locale === 'es') throw new Error('Gemini HTTP 429');
    return items.map(({ id, text }) => ({ id, translation: locale === 'pt-BR' ? 'Ideia compartilhada' : 'English: ' + text }));
  } } });
  const text = 'Shared idea';
  const reason = 'Audiência em crescimento';
  const { id } = await request('leads', admin, 201, { name: 'Translation fixture', rep: 3, notes: text });
  await request('strategy', first, 201, { title: text, body: text, country: 'BR' });
  db.prepare('UPDATE leads SET icp_score = 70, icp_reasons = ? WHERE id = ?').run(JSON.stringify(['streaming', reason]), id);
  assert.equal(calls.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM content_translations').get().n, 0);
  for (let i = 0; i < 20; i++) {
    const [proposal] = await request('strategy', first, 200);
    if (proposal.localized?.title) break;
    await setTimeout(10);
  }
  assert.equal((await request('strategy', first, 200))[0].localized.title, 'Ideia compartilhada');
  assert.deepEqual(calls, [['pt-BR', text]]);
  await request('locale', admin, 200, { locale: 'en' }, 'PATCH');
  let view;
  for (let i = 0; i < 20; i++) {
    view = await request('leads/' + id, admin, 200);
    if (view.lead.localized.notes && view.lead.localized.icp_reasons[1] !== reason) break;
    await setTimeout(10);
  }
  assert.equal(view.lead.notes, text);
  assert.equal(view.lead.localized.notes, 'English: ' + text);
  assert.equal(view.activity[0].localized.body, 'English: ' + text);
  assert.deepEqual((await request('icp/explain/' + id, admin, 200)).reasons, ['streaming', 'English: ' + reason]);
  assert.equal((await request('strategy', admin, 200))[0].localized.body, 'English: ' + text);
  assert.deepEqual(calls.filter(([locale]) => locale === 'en').flatMap(([, ...texts]) => texts).sort(), [text, reason].sort());
  await request('locale', admin, 200, { locale: 'es' }, 'PATCH');
  const [fallback] = await request('strategy', admin, 200);
  assert.equal(fallback.title, text);
  assert.equal(fallback.localized, undefined);
  const spanish = db.prepare("SELECT translated FROM content_translations WHERE locale = 'es'");
  for (let i = 0; i < 20 && (!calls.some(([locale]) => locale === 'es') || spanish.get()); i++) await setTimeout(10);
  assert.equal(calls.filter(([locale]) => locale === 'es').length, 1);
  assert.equal(spanish.get(), undefined);
});

test('Gemini batches match by ID when middle items are omitted or invalid', async t => {
  const calls = [];
  const { db, request, first, admin } = await setup(t, { gemini: { async translate(items) {
    calls.push(items.map(item => item.text));
    return items.filter(item => calls.length > 1 || item.text !== 'Shared body')
      .map(({ id, text }) => ({ id, translation: calls.length === 1 && text === 'Invalid note' ? 'x'.repeat(5001) : 'PT: ' + text }))
      .reverse();
  } } });
  const { id } = await request('strategy', first, 201, { title: 'Shared title', body: 'Shared body', country: 'BR' });
  await request('strategy/' + id, admin, 200, { status: 'approved', note: 'Valid note' }, 'PATCH');
  db.prepare('UPDATE strategy_ideas SET decision_note = ? WHERE id = ?').run('Invalid note', id);
  await request('strategy', first, 200);
  const entries = db.prepare('SELECT translated FROM content_translations');
  for (let i = 0; i < 20 && !entries.all().some(row => row.translated); i++) await setTimeout(10);
  assert.deepEqual(entries.all().map(row => row.translated).sort(), ['PT: Shared title', 'PT: Valid note']);
  const [partial] = await request('strategy', first, 200);
  assert.equal(partial.localized.title, 'PT: Shared title');
  assert.equal(partial.body, 'Shared body');
  assert.equal(partial.localized.body, undefined);
  assert.equal(partial.localized.latam_note, 'PT: Valid note');
  assert.equal(partial.localized.decision_note, undefined);
  for (let i = 0; i < 20 && !entries.all().some(row => row.translated === 'PT: Shared body'); i++) await setTimeout(10);
  const [complete] = await request('strategy', first, 200);
  assert.equal(complete.localized.body, 'PT: Shared body');
  assert.equal(complete.localized.decision_note, 'PT: Invalid note');
  assert.deepEqual(calls, [['Shared title', 'Shared body', 'Valid note', 'Invalid note'], ['Shared body', 'Invalid note']]);
});

test('additive Strategy migration preserves four legacy proposals and their decision history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handa-strategy-'));
  const file = join(dir, 'legacy.sqlite');
  const legacy = openDb(file);
  legacy.exec(`
    INSERT INTO users (id, name, role) VALUES (2, 'Partner', 'partner'), (3, 'Team Lead', 'team_lead'), (4, 'Handa Global', 'gestor');
    ALTER TABLE strategy_ideas DROP COLUMN submitted_role;
    ALTER TABLE strategy_ideas DROP COLUMN latam_by;
    ALTER TABLE strategy_ideas DROP COLUMN latam_at;
    ALTER TABLE strategy_ideas DROP COLUMN latam_note;
    ALTER TABLE strategy_ideas DROP COLUMN decided_role;
    INSERT INTO strategy_ideas VALUES
      ('one', 'One', 'BR', 'Idea one', 1, '2026-01-01', 'submitted', NULL, NULL, NULL),
      ('two', 'Two', 'BR', 'Idea two', 2, '2026-01-02', 'submitted', NULL, NULL, NULL),
      ('three', 'Three', 'BR', 'Idea three', 3, '2026-01-03', 'submitted', NULL, NULL, NULL),
      ('four', 'Four', 'MX', 'Idea four', 4, '2026-01-04', 'rejected', 1, '2026-01-05', 'Previous decision');
  `);
  const original = legacy.prepare('SELECT * FROM strategy_ideas ORDER BY id').all();
  legacy.close();
  const db = openDb(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const migrated = db.prepare('SELECT * FROM strategy_ideas ORDER BY id').all();
  assert.deepEqual(migrated.map(({ submitted_role, latam_by, latam_at, latam_note, decided_role, ...row }) => ({ ...row })),
    original.map(row => ({ ...row })));
  const rows = await strategyRoute(db, { id: 1, role: 'admin' }, 'GET', '/api/strategy', {}, ['BR', 'MX']);
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, [row.submitted_role, row.pending_role, row.decided_role]])),
    { one: ['admin', 'gestor', null], two: ['partner', 'admin', null], three: ['team_lead', 'admin', null], four: ['gestor', null, 'admin'] });
});

test('B2B lead validation, split approval, receipt snapshots and segment analytics are server enforced', async t => {
  const { db, request, admin, gestor, first, second } = await setup(t);
  const company = { name: 'Fixture label', country: 'BR', rep: 3, segment: 'b2b', business_type: 'label', stage: 'signed', roster_size: 50 };
  await request('leads', admin, 400, { ...company, business_type: '' });
  await request('leads', admin, 403, { ...company, deal_partner_pct: 500 });
  const { id: unsigned } = await request('leads', admin, 201, { ...company, name: 'Unsigned label', stage: 'prospecting' });
  await request('leads/' + unsigned + '/handa-route', gestor, 200, { route: 'handoff', partner: 3 }, 'PATCH');
  const { lead: preview } = await request('leads/' + unsigned, first, 200);
  assert.equal(preview.partner_commission_pct, undefined);
  const signing = 'leads/' + unsigned + '/signing';
  assert.deepEqual((await request(signing, gestor, 200)).split.map(({ role, rate }) => [role, rate]),
    [['partner', 600], ['manager', 400]]);
  assert.deepEqual(await request(signing, first, 200), { artist: 'Unsigned label', hasCommission: true, split: [] });
  await request(signing, second, 404);
  await request('leads/' + unsigned + '/split', admin, 200, { deal_fee_pct: 2300, deal_partner_pct: 900 }, 'PATCH');
  const custom = await request(signing, gestor, 200);
  assert.equal(custom.fee, 2300);
  assert.deepEqual(custom.split, [{ role: 'partner', user: 3, rate: 900 }]);
  await request('leads/' + unsigned, admin, 200, { stage: 'splits_confirmed' }, 'PATCH');
  await request(signing, first, 201, { decision: 'request' });
  const terms = { origin: { origin: 'partner' }, split: { deal_fee_pct: 800, deal_partner_pct: 900 },
    'handa-route': { route: 'direct' } };
  const signingState = () => ({ ...db.prepare(`SELECT origin, handa_route, deal_fee_pct, deal_partner_pct,
    signing_status, workflow_stage FROM leads WHERE id = ?`).get(unsigned) });
  const before = signingState();
  await request(signing, first, 403, terms, 'PATCH');
  await request(signing, gestor, 400, terms, 'PATCH');
  assert.deepEqual(signingState(), before);
  await request(signing, gestor, 400, { decision: 'approve', terms });
  assert.deepEqual(signingState(), before);
  await request(signing, gestor, 201, { decision: 'approve', terms: { ...terms, split: { deal_fee_pct: 2400, deal_partner_pct: 1000 } } });
  assert.deepEqual(signingState(), { origin: 'partner', handa_route: 'direct', deal_fee_pct: 2400, deal_partner_pct: 1000,
    signing_status: 'approved', workflow_stage: 'signed' });
  const { id } = await request('leads', admin, 201, company);
  await request('leads/' + id + '/handa-route', gestor, 200, { route: 'handoff', partner: 3 }, 'PATCH');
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
    [[600, 2000], [650, 1900]]);
  const { lead: partner, recoveries } = await request('leads/' + id, first, 200);
  assert.equal(partner.partner_commission_pct, undefined);
  assert.equal(partner.deal_fee_pct, undefined);
  assert.equal(partner.split_approved_by, undefined);
  assert.ok(recoveries.every(row => !Object.hasOwn(row, 'fee_pct')));
  await request('leads/' + id, first, 403, { segment: 'b2c' }, 'PATCH');
  const report = await request('reports?segment=b2b', gestor, 200);
  assert.deepEqual(report.leads.map(row => row.id), [unsigned, id]);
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
  const rights = { source: 'musicbrainz', field: 'musicbrainz_rights', value: { ipis: ['00000000123'], isnis: [], worksWithoutIswc: 1 },
    url: 'https://musicbrainz.org/artist/fixture', method: 'listed', verified_at: '2026-01-01T00:00:00.000Z' };
  await addVerificationEvidence(db, 'bdr', pending.id, [rights]);
  for (let i = 0; i < 25 && !requests.some(row => row.signal.country === 'BR'); i++) await setTimeout(10);
  assert.ok(requests.some(row => row.signal.country === 'BR' && row.signal.spotifyMonthlyListeners === 360000));
  await request('bdr/' + pending.id + '/approve', first, 403, {});
  const approved = await request('bdr/' + pending.id + '/approve', gestor, 201, {});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE lead = ? AND event LIKE 'bdr_discovery_approved:%'").get(approved.id).n, 0);
  await request('leads/' + approved.id, null, 401);
  await request('leads/' + approved.id, first, 404);
  const saved = (await request('leads/' + approved.id, admin, 200)).lead;
  assert.equal(saved.origin, 'handa');
  assert.equal(saved.country, 'BR');
  assert.ok(saved.enrichment_sources.includes(item.name_source_url));
  assert.deepEqual((await request('leads/' + approved.id, admin, 200)).verification.evidence, [rights]);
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

test('navigation bootstrap scopes dashboard, pipeline and workspace data without broadening access', async t => {
  const { request, admin, first } = await setup(t);
  const { id } = await request('leads', admin, 201, { name: 'Scoped Lead', rep: 1, notes: 'Full detail only', country: 'BR' });
  const full = await request('bootstrap', admin, 200);
  assert.equal(full.leads.find(lead => lead.id === id).notes, 'Full detail only');
  const workspace = await request('bootstrap?scope=workspace', admin, 200);
  assert.ok(workspace.user && workspace.markets && workspace.reps);
  for (const key of ['leads', 'recoveries', 'agentGoals']) assert.equal(Object.hasOwn(workspace, key), false);
  const pipeline = await request('bootstrap?scope=pipeline', admin, 200);
  assert.equal(pipeline.leads.find(lead => lead.id === id).name, 'Scoped Lead');
  assert.equal(Object.hasOwn(pipeline.leads.find(lead => lead.id === id), 'notes'), false);
  assert.equal(Object.hasOwn(pipeline, 'recoveries'), false);
  const dashboard = await request('bootstrap?scope=dashboard', admin, 200);
  assert.ok(dashboard.agentGoals);
  assert.ok(Array.isArray(dashboard.recoveries));
  const partner = await request('bootstrap?scope=pipeline', first, 200);
  assert.ok(partner.leads.every(lead => lead.rep === partner.user.id));
  assert.ok(!partner.leads.some(lead => lead.id === id));
});

test('Static files revalidate and retain security headers on cache hits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'handa-static-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [['/', 'index.html'], ['/app.mjs', 'app.mjs'], ['/style.css', 'style.css'], ['/i18n.mjs', 'i18n.mjs']];
  await Promise.all(files.map(([, file]) => writeFile(join(root, file), 'First ' + file)));
  const version = '0123456789abcdef';
  await writeFile(join(root, 'asset-version.txt'), version);
  const previous = process.env.HANDA_BUILD_DIR;
  process.env.HANDA_BUILD_DIR = root;
  let base;
  try { ({ base } = await setup(t)); }
  finally {
    if (previous == null) delete process.env.HANDA_BUILD_DIR;
    else process.env.HANDA_BUILD_DIR = previous;
  }
  const versioned = await fetch(base + '/app.mjs?v=' + version);
  assert.equal(versioned.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await fetch(base + '/?v=' + version)).headers.get('cache-control'), 'no-cache');
  assert.equal((await fetch(base + '/app.mjs?v=abcdef0123456789')).headers.get('cache-control'), 'no-cache');
  assert.equal((await fetch(base + '/healthz?v=' + version)).headers.get('cache-control'), 'no-store');
  for (const [path, file] of files) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    const etag = response.headers.get('etag');
    const csp = response.headers.get('content-security-policy');
    assert.ok(etag && csp);
    assert.equal(await response.text(), 'First ' + file);
    const cached = await fetch(base + path, { headers: { 'If-None-Match': 'W/' + etag } });
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('content-security-policy'), csp);
    assert.equal(await cached.text(), '');
    await writeFile(join(root, file), 'New ' + file);
    const updated = await fetch(base + path, { headers: { 'If-None-Match': etag } });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.headers.get('etag'), etag);
    assert.equal(await updated.text(), 'New ' + file);
  }
});

test('SDR uses public inputs, requires approval, and queues follow-ups without sending', async t => {
  const prompts = [];
  const { db, request, admin, gestor, first, second, base: origin } = await setup(t, {
    agentToken: 'fixture-sdr', sdrInterval: 0, verificationAdapters: {},
    gemini: { async draft(input) { prompts.push(input); return { subject: 'Hola', body: 'Mensaje', model: 'fixture' }; } },
    collectPublicContacts: async urls => urls.map(source => ({ source, kind: 'email', value: 'booking@example.test' })),
  });
  db.prepare("UPDATE users SET market = 'AR' WHERE id = 2").run();
  const { id } = await request('leads', admin, 201, { name: 'Private legal name', artist: 'Public Artist',
    notes: 'Private notes', country: 'MX', rep: 3 });
  const lead = 'leads/' + id, base = 'sdr/' + lead, drafts = base + '/drafts';
  assert.equal((await request(lead, admin, 200)).lead.handa_route, 'direct');
  await request(lead + '/handa-route', first, 403, { route: 'handoff', partner: 3 }, 'PATCH');
  await request(lead, admin, 200, { stage: 'signed' }, 'PATCH');
  await request('recoveries', admin, 201, { lead: id, amount: 10000, status: 'pending', recovered: '2024-02-01' });
  await request(lead + '/handa-route', gestor, 200, { route: 'handoff', partner: 3 }, 'PATCH');
  await request('recoveries', admin, 201, { lead: id, amount: 20000, status: 'pending', recovered: '2024-02-01' });
  assert.deepEqual(db.prepare('SELECT rate, fee_pct FROM recoveries WHERE lead = ? ORDER BY id').all(id).map(row => [row.rate, row.fee_pct]),
    [[0, 2000], [600, 2000]]);
  await request(base, second, 404);
  await request('sdr/settings', gestor, 403);
  assert.equal((await request('sdr/settings', admin, 200)).sdr_followup_days, 4);
  const { id: key } = await request(drafts, gestor, 201, { kind: 'first_contact' });
  assert.equal(prompts[0].publicName, 'Public Artist');
  assert.equal(prompts[0].language, 'es');
  assert.doesNotMatch(JSON.stringify(prompts), /Private|example\.test/);
  const preview = (await request(base, gestor, 200)).drafts[0];
  assert.match(preview.body, /Descubre gratis si tienes regalías por cobrar: https:\/\/handa\.app\/#check$/);
  assert.equal(preview.signature, 'Atentamente,\ngestor - Gerencia de Handa — Argentina');
  const draft = drafts + '/' + key;
  const decide = (body, status = 200) => request(draft, gestor, status, body, 'PATCH');
  await decide({ action: 'sent' }, 409);
  const site = 'https://example.test/booking';
  db.prepare("INSERT INTO verification_evidence (kind, target, field, source, value, url, verified_at, method) VALUES ('lead', ?, 'official_website', 'musicbrainz', ?, ?, '2024-02-01T00:00:00.000Z', 'listed')")
    .run(String(id), JSON.stringify(site), site);
  const [contact] = await request(base + '/contacts', gestor, 201, {});
  assert.equal(contact.source_url, site);
  assert.ok(contact.listed_at);
  await decide({ action: 'approve', channel: 'email' }, 400);
  await request(base + '/contacts/' + contact.id, gestor, 200, {}, 'PATCH');
  await decide({ action: 'approve', channel: 'email', body: 'Edited' });
  assert.equal((await request(base, gestor, 200)).drafts[0].destination, 'booking@example.test');
  await decide({ action: 'sent' });
  db.prepare("UPDATE sdr_drafts SET sent_at = '2020-01-01' WHERE id = ?").run(key);
  const tick = await fetch(origin + '/api/agent/tick', { method: 'POST', headers: { Authorization: 'Bearer fixture-sdr' } });
  assert.equal(tick.status, 202);
  let followUp;
  for (let i = 0; i < 20 && !followUp; i++) {
    followUp = (await request('sdr/queue', gestor, 200)).find(row => row.kind === 'follow_up');
    if (!followUp) await setTimeout(10);
  }
  assert.equal(followUp?.status, 'draft');
  await request(drafts, gestor, 201, { kind: 'reply', parent: key, classification: 'interested', text: 'Private inbound text' });
  assert.equal(prompts.at(-1).classification, 'interested');
  assert.doesNotMatch(JSON.stringify(prompts), /Private|example\.test/);
  const detail = await request(base, gestor, 200);
  assert.equal(detail.drafts.find(row => row.id === followUp.id).status, 'superseded');
  assert.ok(detail.events.some(row => row.draft === followUp.id && row.event === 'superseded'));
  assert.ok(detail.events.some(row => row.event === 'sent' && row.actor === 2));
  assert.ok(detail.events.some(row => row.event === 'edit' && row.actor === 2));
});

test('the BDR queue prioritizes publishers and recovery evidence without changing scores', async t => {
  const { db, request, admin, gestor } = await setup(t, {
    verificationAdapters: {}, sdrInterval: 0, gemini: { async draft() { return { body: 'fixture', model: 'fixture' }; } },
  });
  const b2b = { country: 'BR', segment: 'b2b', business_type: 'catalog_owner', catalog_release_count: 240 };
  const batch = await request('bdr/ingest', admin, 201, [
    { ...b2b, name: 'Independent Publisher', publisher_profile: 'independent_publisher', global_subpublishing: 'none' },
    { ...b2b, name: 'Recovery Prospect', catalog_release_count: 100 },
    { ...b2b, name: 'Higher Score' },
    { ...b2b, name: 'Warner Chappell Brasil' },
    { country: 'BR', name: 'Legacy Artist' },
    { country: 'BR', name: 'Current Artist' },
  ]);
  const [publisher, recovery, higher, major, legacyArtist, currentArtist] = batch.items;
  assert.equal(major.status, 'invalid');
  db.prepare('UPDATE bdr_candidates SET payload = ? WHERE id = ?')
    .run(JSON.stringify({ country: 'BR', name: 'Legacy Artist' }), legacyArtist.id);
  const before = JSON.parse(db.prepare('SELECT evaluation FROM bdr_candidates WHERE id = ?').get(recovery.id).evaluation).score;
  await addVerificationEvidence(db, 'bdr', recovery.id, [
    { source: 'musicbrainz', field: 'musicbrainz_rights', value: { ipis: ['00000000123'], worksWithoutIswc: 1 },
      url: 'https://musicbrainz.org/label/fixture', method: 'listed', verified_at: '2026-01-01T00:00:00.000Z' },
  ]);
  const queue = await request('bdr', gestor, 200);
  assert.deepEqual(queue.filter(row => row.payload.segment === 'b2b').map(row => row.id), [publisher.id, recovery.id, higher.id]);
  assert.deepEqual(new Set(queue.filter(row => row.payload.segment === 'b2c').map(row => row.id)), new Set([legacyArtist.id, currentArtist.id]));
  assert.deepEqual(queue.map(row => row.payload.segment), ['b2c', 'b2b', 'b2c', 'b2b', 'b2b']);
  assert.ok(queue[3].evaluation.score < queue[4].evaluation.score);
  assert.equal(queue[3].evaluation.score, before);
  db.exec(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 500)
    INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created)
    SELECT 'newer-' || n, 'batch', 'BR', '{"name":"Newer","segment":"b2b"}', '{"unscored":true}', '2099-01-01' FROM numbers;
    INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created)
    VALUES ('other-country', 'batch', 'MX', '{"name":"Other country"}', '{"unscored":true}', '2099-01-01');`);
  const artists = await request('bdr?country=BR&segment=b2c', gestor, 200);
  assert.deepEqual(new Set(artists.map(row => row.id)), new Set([legacyArtist.id, currentArtist.id]));
  await request('bdr?segment=invalid', gestor, 400);
  db.prepare(`INSERT INTO bdr_discovery_runs (id, day, country, started, status)
    VALUES ('discovery', '2026-01-01', 'BR', '2026-01-01T00:00:00Z', 'completed')`).run();
  db.prepare("UPDATE bdr_candidates SET run_id = 'discovery', model = 'fixture' WHERE id = ?").run(publisher.id);
  const { id } = await request('bdr/' + publisher.id + '/approve', gestor, 201, {});
  const approval = db.prepare("SELECT at FROM activity WHERE lead = ? AND event = ?").get(id, 'bdr_discovery_approved:' + publisher.id);
  assert.ok(approval.at >= db.prepare('SELECT created FROM leads WHERE id = ?').get(id).created);
  const { lead } = await request('leads/' + id, admin, 200);
  assert.equal(lead.publisher_profile, 'independent_publisher');
  assert.equal(lead.global_subpublishing, 'none');
  const base = 'sdr/leads/' + id;
  await request(base + '/drafts', admin, 201, { kind: 'first_contact' });
  const { drafts: [draft] } = await request(base, admin, 200);
  assert.match(draft.body, /auditoria e administração autoral internacional/);
  assert.doesNotMatch(draft.body, /distribuição|sem subedição/i);
});

test('staff see daily agent progress, and only Admin can change the targets', async t => {
  const { db, request, admin, gestor, first } = await setup(t, {
    verificationAdapters: {}, sdrInterval: 0,
    gemini: { async draft() { return { body: 'Mensagem', model: 'fixture' }; } },
  });
  const goals = async cookie => (await request('bootstrap', cookie, 200)).agentGoals;
  const settings = cookie => request('bootstrap?scope=settings', cookie, 200);
  const defaults = { bdrTarget: 20, sdrTarget: 10, queued: 0, approved: 0, sent: 0 };
  assert.deepEqual(await goals(admin), defaults);
  assert.deepEqual(await goals(gestor), defaults);
  assert.equal(await goals(first), undefined);
  const initialSettings = await settings(admin);
  assert.deepEqual(initialSettings.agentGoals, defaults);
  for (const key of ['leads', 'recoveries']) assert.equal(Object.hasOwn(initialSettings, key), false);
  for (const cookie of [gestor, first]) assert.equal(Object.hasOwn(await settings(cookie), 'agentGoals'), false);
  const update = (cookie, status, body) => request('agent/goals', cookie, status, body, 'PATCH');
  const targets = { bdrTarget: 15, sdrTarget: 12 };
  await update(first, 403, targets);
  await update(gestor, 403, targets);
  await update(admin, 400, { ...targets, bdrTarget: 21 });
  await update(admin, 400, { ...targets, sdrTarget: 0 });
  assert.deepEqual(await update(admin, 200, targets), { ...defaults, ...targets });
  assert.deepEqual((await settings(admin)).agentGoals, { ...defaults, ...targets });

  const now = new Date().toISOString(), day = now.slice(0, 10), yesterday = new Date(Date.now() - 86400000).toISOString();
  const run = db.prepare("INSERT INTO bdr_discovery_runs (id, day, country, started, status, queued) VALUES (?, ?, ?, ?, 'completed', ?)");
  run.run('today-br', day, 'BR', now, 2);
  run.run('today-ar', day, 'AR', now, 3);
  run.run('yesterday', yesterday.slice(0, 10), 'BR', yesterday, 8);
  const contact = async name => {
    const { id: leadId } = await request('leads', first, 201, { name, country: 'BR' });
    const base = 'sdr/leads/' + leadId + '/drafts';
    const { id } = await request(base, first, 201, { kind: 'first_contact' });
    return { id, leadId, decide: (cookie, status, action) => request(base + '/' + id, cookie, status, { action, channel: 'copy' }, 'PATCH') };
  };
  const sent = await contact('Sent fixture');
  const approved = await contact('Approved fixture');
  const past = await contact('Older fixture');
  await sent.decide(first, 409, 'sent');
  await sent.decide(gestor, 200, 'approve');
  await sent.decide(first, 200, 'sent');
  await approved.decide(gestor, 200, 'approve');
  await past.decide(gestor, 200, 'approve');
  await past.decide(first, 200, 'sent');
  db.prepare("UPDATE sdr_events SET at = ? WHERE draft = ?").run(yesterday, past.id);
  db.prepare("INSERT INTO sdr_events (id, draft, event, at) VALUES (?, ?, 'approve', ?)").run('duplicate-approve', sent.id, now);
  assert.deepEqual(await goals(gestor), { ...targets, queued: 5, approved: 2, sent: 1 });
  assert.equal(await goals(first), undefined);
});

test('approved WhatsApp destination must remain valid on the lead', async t => {
  const { db, request, admin, first } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft() { return { body: 'Mensagem', model: 'fixture' }; } },
  });
  const { id } = await request('leads', first, 201, { name: 'Phone fixture', country: 'BR', email: 'manual@example.test' });
  const base = 'sdr/leads/' + id;
  const { id: key } = await request(base + '/drafts', first, 201, { kind: 'first_contact' });
  const approve = status => request(base + '/drafts/' + key, admin, status, { action: 'approve', channel: 'whatsapp' }, 'PATCH');
  await approve(400);
  db.prepare("UPDATE leads SET phone = ? WHERE id = ?").run('+55 (11) 99999-0000', id);
  await approve(200);
  assert.equal((await request(base, first, 200)).drafts[0].destination, '5511999990000');
  db.prepare("UPDATE leads SET phone = ? WHERE id = ?").run('+55 (11) 99999-0001', id);
  const [row] = (await request(base, first, 200)).drafts;
  assert.equal(row.status, 'approved');
  assert.equal(row.destination, null);
  await request(base + '/drafts/' + key, first, 200, { action: 'sent' }, 'PATCH');
});

test('approved email survives capitalization and whitespace changes, but not a new address', async t => {
  const { db, request, admin, first } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft() { return { body: 'Mensagem', model: 'fixture' }; } },
  });
  const { id } = await request('leads', first, 201, { name: 'Email fixture', country: 'BR', email: 'CONTACT@example.test' });
  const base = 'sdr/leads/' + id;
  const { id: key } = await request(base + '/drafts', first, 201, { kind: 'first_contact' });
  await request(base + '/drafts/' + key, admin, 200, { action: 'approve', channel: 'email' }, 'PATCH');
  const update = db.prepare('UPDATE leads SET email = ? WHERE id = ?');
  update.run('  contact@EXAMPLE.TEST  ', id);
  const [row] = (await request(base, first, 200)).drafts;
  assert.equal(row.destination, 'CONTACT@example.test');
  update.run('different@example.test', id);
  assert.equal((await request(base, first, 200)).drafts[0].destination, null);
});

test('approved copy uses the most recently confirmed contact when the lead has no valid email', async t => {
  const { db, request, admin, first } = await setup(t, { verificationAdapters: {}, gemini: null });
  const { id } = await request('leads', first, 201, { name: 'Contact priority', country: 'BR' });
  db.prepare(`INSERT INTO sdr_contacts (id, lead, kind, value, source_url, listed_at, confirmed_at)
    VALUES ('collected-later', ?, 'email', 'older@example.test', 'https://example.test', '2026-01-02', '2026-01-02'),
    ('confirmed-later', ?, 'email', 'current@example.test', 'https://example.test', '2026-01-01', '2026-01-03')`).run(id, id);
  const base = 'sdr/leads/' + id;
  const { id: key } = await request(base + '/drafts', first, 201, { kind: 'first_contact' });
  await request(base + '/drafts/' + key, admin, 200, { action: 'approve', channel: 'copy' }, 'PATCH');
  assert.equal((await request(base, first, 200)).drafts[0].email, 'current@example.test');
});

test('B2C staff can save a sourced agent and SDR drafts route to that agent only after approval', async t => {
  const { request, admin, gestor, first, second } = await setup(t, { verificationInterval: 0, sdrInterval: 0 });
  const { id } = await request('leads', first, 201, { name: 'Private fixture name', artist: 'Artist Stage Name',
    country: 'BR', email: 'artist@example.test' });
  const lead = 'leads/' + id;
  const sdr = 'sdr/' + lead;
  assert.equal((await request(lead, admin, 200)).artist_agent, null);
  const contact = { name: 'Public Agent', agency: 'Office', email: 'booking@example.test', phone: '+55 (11) 99999-0000',
    source: 'https://artist.example.test/booking' };
  const save = (as, status, input = contact, path = lead) => request(path + '/artist-agent', as, status, input, 'PATCH');
  await save(first, 403);
  await save(admin, 400, { ...contact, source: '' });
  await save(admin, 400, { ...contact, source: 'https://www.themlc.com/' });
  const { id: direct } = await request(sdr + '/drafts', first, 201, { kind: 'first_contact' });
  await save(gestor, 200);
  await request(sdr + '/drafts/' + direct, gestor, 409, { action: 'approve', channel: 'email' }, 'PATCH');
  await request(sdr + '/drafts/' + direct, gestor, 200, { action: 'discard' }, 'PATCH');
  assert.deepEqual((await request(lead, first, 200)).artist_agent, { ...contact, phone: '+5511999990000' });
  await request(lead, second, 404);
  const { id: label } = await request('leads', admin, 201, { name: 'Label artist agent fixture',
    country: 'BR', rep: 3, segment: 'b2b', business_type: 'label' });
  await save(admin, 404, contact, 'leads/' + label);
  assert.equal((await request('leads/' + label, admin, 200)).artist_agent, null);
  const { id: draft } = await request(sdr + '/drafts', first, 201, { kind: 'first_contact' });
  const pending = (await request(sdr, first, 200)).drafts.find(row => row.id === draft);
  assert.equal(pending.body, '');
  const preview = (await request(sdr, gestor, 200)).drafts.find(row => row.id === draft);
  assert.match(preview.body, /catálogo de Artist Stage Name/);
  assert.match(preview.body, /execução pública e direitos mecânicos/);
  assert.match(preview.body, /https:\/\/handa\.app\/#check/);
  assert.doesNotMatch(preview.body, /Private fixture name/);
  await request(sdr + '/drafts/' + draft, first, 403, { action: 'approve', channel: 'email' }, 'PATCH');
  await request(sdr + '/drafts/' + draft, gestor, 200, { action: 'approve', channel: 'copy' }, 'PATCH');
  const approved = (await request(sdr, first, 200)).drafts.find(row => row.id === draft);
  assert.equal(approved.email, contact.email);
  assert.equal(approved.whatsapp, '5511999990000');
  assert.match(approved.signature, /Handa/);
  await save(admin, 200, {});
  const cleared = (await request(sdr, first, 200)).drafts.find(row => row.id === draft);
  assert.equal(cleared.email, contact.email);
});

test('an approved agent contact and its follow-up and reply keep the conversation destination', async t => {
  const { request, admin, first } = await setup(t, { verificationInterval: 0, sdrInterval: 0 });
  const { id } = await request('leads', first, 201, { name: 'Artist conversation', country: 'BR' });
  const sdr = 'sdr/leads/' + id, drafts = sdr + '/drafts';
  const save = email => request('leads/' + id + '/artist-agent', admin, 200,
    { email, phone: '+5511999990000', source: 'https://artist.example.test/booking' }, 'PATCH');
  const decide = (key, action, channel, status = 200) =>
    request(drafts + '/' + key, admin, status, { action, channel }, 'PATCH');
  await save('original@example.test');
  const newFirstContact = () => request(drafts, first, 201, { kind: 'first_contact' });
  const { id: stale } = await newFirstContact();
  await save('intermediate@example.test');
  await decide(stale, 'approve', 'copy', 409);
  await decide(stale, 'discard');
  await save('original@example.test');
  const { id: firstContact } = await newFirstContact();
  await decide(firstContact, 'approve', 'copy');
  await save('replacement@example.test');
  const lookup = async key => (await request(sdr, first, 200)).drafts.find(row => row.id === key);
  assert.equal((await lookup(firstContact)).email, 'original@example.test');
  await decide(firstContact, 'sent');
  const { id: followup } = await request(drafts, first, 201, { kind: 'follow_up', parent: firstContact });
  await decide(followup, 'approve', 'email');
  await save('another@example.test');
  assert.equal((await lookup(followup)).destination, 'original@example.test');
  await decide(followup, 'sent');
  const { id: reply } = await request(drafts, first, 201, { kind: 'reply', parent: followup, classification: 'interested' });
  await decide(reply, 'approve', 'whatsapp', 400);
  await decide(reply, 'approve', 'email');
  assert.equal((await lookup(reply)).destination, 'original@example.test');
});

test('Partners can request and log approved drafts only on their own lead', async t => {
  const { db, request, admin, gestor, first, second } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft() { return { subject: 'Olá', body: 'Mensagem', model: 'fixture' }; } },
  });
  const { id } = await request('leads', first, 201, { name: 'Fixture artist', country: 'BR', email: 'manual@example.test' });
  const base = 'sdr/leads/' + id, drafts = base + '/drafts';
  await request('sdr/queue', first, 403);
  await request(base, second, 404);
  await request(drafts, second, 404, { kind: 'first_contact' });
  const { id: key } = await request(drafts, first, 201, { kind: 'first_contact' });
  assert.equal((await request('sdr/queue', gestor, 200))[0].id, key);
  const draft = drafts + '/' + key;
  for (const action of ['approve', 'edit', 'discard']) await request(draft, first, 403, { action }, 'PATCH');
  await request(draft, first, 409, { action: 'sent' }, 'PATCH');
  await request(draft, second, 404, { action: 'sent' }, 'PATCH');
  await request(base + '/contacts', first, 403, {});
  await request(base + '/contacts/unlisted', first, 403, {}, 'PATCH');
  db.prepare("INSERT INTO sdr_contacts (id, lead, kind, value, source_url, listed_at) VALUES ('private-to-staff', ?, 'email', 'listed@example.test', 'https://example.test/', '2026-01-01')").run(id);
  const pending = await request(base, first, 200);
  assert.equal(pending.drafts[0].status, 'draft');
  assert.equal(pending.drafts[0].subject, '');
  assert.equal(pending.drafts[0].body, '');
  assert.equal(pending.drafts[0].destination, undefined);
  assert.deepEqual(pending.contacts, []);
  assert.equal(pending.drafts[0].signature, 'Att,\nfirst - Representante da Handa — Brasil');
  await request(draft, admin, 200, { action: 'approve', channel: 'email' }, 'PATCH');
  const approved = await request(base, first, 200);
  assert.equal(approved.drafts[0].destination, 'manual@example.test');
  assert.equal(approved.drafts[0].signature, 'Att,\nfirst - Representante da Handa — Brasil');
  assert.equal((await request(base, admin, 200)).drafts[0].signature, 'Att,\nJoão Bertoni - LATAM Manager of Handa');
  await request(draft, first, 200, { action: 'sent' }, 'PATCH');
  const logged = await request(base, first, 200);
  assert.equal(logged.drafts[0].status, 'sent');
  assert.equal(logged.drafts[0].destination, undefined);
  assert.ok(logged.events.some(row => row.event === 'sent' && row.actor === 3));
  const sent = (await request(base, admin, 200)).events.find(row => row.event === 'sent');
  assert.deepEqual(JSON.parse(sent.details), { signature: 'Att,\nfirst - Representante da Handa — Brasil' });
  const followUp = await request(drafts, first, 201, { kind: 'follow_up', parent: key });
  await request(drafts + '/' + followUp.id, admin, 200, { action: 'approve', channel: 'copy' }, 'PATCH');
  const copy = (await request(base, first, 200)).drafts.find(row => row.id === followUp.id);
  assert.equal(copy.email, 'manual@example.test');
  assert.equal(copy.whatsapp, null);
  const reply = await request(drafts, first, 201, { kind: 'reply', parent: key, classification: 'not_now' });
  const afterReply = await request(base, first, 200);
  assert.equal(afterReply.drafts.find(row => row.id === reply.id).body, '');
  const staffReply = (await request(base, admin, 200)).drafts.find(row => row.id === reply.id);
  assert.equal(staffReply.body, 'Obrigado pela resposta. Podemos retomar em outro momento.');
  assert.equal(afterReply.drafts.find(row => row.id === reply.id).signature, 'Att,\nfirst - Representante da Handa — Brasil');
  assert.equal(afterReply.drafts.find(row => row.id === followUp.id).status, 'superseded');
  assert.ok(afterReply.events.some(row => row.draft === followUp.id && row.event === 'superseded' && row.actor === 3));
  assert.deepEqual((await request('sdr/queue', gestor, 200)).map(row => row.id), [reply.id]);
  await request(drafts + '/' + followUp.id, first, 409, { action: 'sent' }, 'PATCH');
  await request('leads/' + id, admin, 200, { rep: 4 }, 'PATCH');
  await request(base, first, 404);
  assert.equal((await request(base, second, 200)).drafts.length, 3);
});

test('the SDR scheduler queues a template follow-up for approval without Gemini', async t => {
  const { db, request, admin } = await setup(t, { gemini: null, sdrInterval: 20, verificationAdapters: {} });
  const { id } = await request('leads', admin, 201, { name: 'Template follow-up', country: 'BR', rep: 3 });
  const base = 'sdr/leads/' + id;
  const { id: key } = await request(base + '/drafts', admin, 201, { kind: 'first_contact' });
  await request(base + '/drafts/' + key, admin, 200, { action: 'approve', channel: 'copy' }, 'PATCH');
  await request(base + '/drafts/' + key, admin, 200, { action: 'sent' }, 'PATCH');
  db.prepare("UPDATE sdr_drafts SET sent_at = '2020-01-01' WHERE id = ?").run(key);
  let followUp;
  for (let i = 0; i < 40 && !followUp; i++) {
    followUp = (await request(base, admin, 200)).drafts.find(row => row.kind === 'follow_up');
    if (!followUp) await setTimeout(10);
  }
  assert.equal(followUp?.status, 'draft');
  assert.equal(followUp.model, null);
  assert.equal(followUp.sent_at, null);
});

test('the SDR daily target caps new lead approvals and scheduled follow-ups across ticks', async t => {
  const { db, request, admin, base } = await setup(t, {
    agentToken: 'daily-sdr-fixture', gemini: null, sdrInterval: 0, verificationAdapters: {},
  });
  const fixture = async name => {
    const { id: lead } = await request('leads', admin, 201, { name, country: 'BR', rep: 3 });
    const drafts = 'sdr/leads/' + lead + '/drafts';
    const { id } = await request(drafts, admin, 201, { kind: 'first_contact' });
    return { id, lead, drafts };
  };
  const decide = (drafts, id, action, status = 200) =>
    request(drafts + '/' + id, admin, status, { action, channel: 'copy' }, 'PATCH');
  const due = [await fixture('First due lead'), await fixture('Second due lead')];
  for (const { id, drafts } of due) {
    await decide(drafts, id, 'approve');
    await decide(drafts, id, 'sent');
    db.prepare("UPDATE sdr_events SET at = '2020-01-01' WHERE draft = ?").run(id);
  }
  db.prepare("UPDATE sdr_drafts SET sent_at = '2020-01-01'").run();
  await request('agent/goals', admin, 200, { bdrTarget: 2, sdrTarget: 1 }, 'PATCH');
  const tick = async () => {
    const response = await fetch(base + '/api/agent/tick', { method: 'POST', headers: { Authorization: 'Bearer daily-sdr-fixture' } });
    assert.equal(response.status, 202);
  };
  const queued = () => db.prepare("SELECT id, lead, status, sent_at FROM sdr_drafts WHERE kind = 'follow_up' AND created_by IS NULL").all();
  await tick();
  for (let i = 0; i < 40 && !queued().length; i++) await setTimeout(10);
  assert.equal(queued().length, 1);
  const [followUp] = queued();
  assert.equal(followUp.status, 'draft');
  assert.equal(followUp.sent_at, null);
  await tick();
  assert.deepEqual(await request('sdr/queue', admin, 200).then(rows => rows.map(row => row.id)), [followUp.id]);
  const one = await fixture('First approval lead');
  const two = await fixture('Second approval lead');
  await decide(one.drafts, one.id, 'approve');
  await decide(two.drafts, two.id, 'approve', 429);
  assert.equal(db.prepare('SELECT status FROM sdr_drafts WHERE id = ?').get(two.id).status, 'draft');
  await decide(followUp.lead === due[0].lead ? due[0].drafts : due[1].drafts, followUp.id, 'approve', 429);
  db.prepare("UPDATE sdr_events SET at = '2020-01-01' WHERE draft = ?").run(one.id);
  await decide(two.drafts, two.id, 'approve');
});

test('SDR uses the official Handa offer and does not pass through invented model claims', async t => {
  const retries = [];
  const { request, admin } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft(lead, _instruction, options) {
      retries.push(options.retry);
      assert.equal(lead.publicName, 'Fixture label');
      assert.equal(lead.segment, 'b2b');
      assert.equal(lead.businessType, 'label');
      return { subject: 'Solução B2C', body: 'Oferecemos distribuição e otimização de catálogo.' };
    } },
  });
  const { id } = await request('leads', admin, 201, { name: 'Fixture label', country: 'BR', segment: 'b2b', business_type: 'label', rep: 3 });
  await request(`sdr/leads/${id}/drafts`, admin, 201, { kind: 'first_contact' });
  const { drafts: [draft], events: [event] } = await request('sdr/leads/' + id, admin, 200);
  assert.doesNotMatch(draft.subject + draft.body, /b2b|b2c|distribuição|otimização/i);
  assert.match(draft.body, /execução pública e direitos mecânicos.*obras do catálogo e dos compositores/);
  assert.match(draft.body, /Descubra gratuitamente se você tem royalties a receber: https:\/\/handa\.app\/#check$/);
  assert.equal(draft.signature, 'Att,\nJoão Bertoni - LATAM Manager of Handa');
  assert.deepEqual(retries, [false, true]);
  assert.equal(draft.model, null);
  assert.deepEqual(JSON.parse(event.details), { classification: null, knowledgeVersion: 2, instructionVersion: 0, source: 'template' });
});

test('SDR rejects invented services in Spanish and English and retries even if only the subject is unsafe', async t => {
  const attempts = [];
  const { request, admin } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft(input, _instruction, { retry }) {
      attempts.push([input.language, retry]);
      const isSpanish = input.language === 'es';
      return { subject: !retry && !isSpanish ? 'Playlist pitching and release promotion' : '',
        body: isSpanish ? retry ? 'Me gustaría conversar sobre regalías de autor.' : 'Ofrecemos distribución y promoción.'
          : 'I’d like to discuss songwriting royalties.', model: 'fixture' };
    } },
  });
  for (const [country, opening] of [['MX', 'Me gustaría conversar sobre regalías de autor.'], ['HT', 'I’d like to discuss songwriting royalties.']]) {
    const { id } = await request('leads', admin, 201, { name: 'Fixture artist ' + country, artist: 'Fixture artist ' + country, country, rep: 3 });
    const base = 'sdr/leads/' + id;
    await request(base + '/drafts', admin, 201, { kind: 'first_contact' });
    const { drafts: [draft], events: [event] } = await request(base, admin, 200);
    assert.ok(draft.body.startsWith(opening + '\n\n'));
    assert.doesNotMatch(draft.subject + draft.body, /playlist|release promotion|distribución|promoción/i);
    assert.equal(draft.model, 'fixture');
    assert.equal(JSON.parse(event.details).source, 'model');
  }
  assert.deepEqual(attempts, [['es', false], ['es', true], ['en', false], ['en', true]]);
});

test('SDR rejects overlapping generation and shares the Partner chat quota', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0;
  const { db, request, first, second } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft() {
      calls++;
      started.resolve();
      await finish.promise;
      return { subject: '', body: 'Tudo bem?' };
    } },
  });
  const lead = async name => (await request('leads', first, 201, { name, country: 'BR' })).id;
  const one = await lead('Artist'), two = await lead('Other ensemble');
  const day = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT INTO bdr_chats (owner, transcript, quota_day, quota_used) VALUES (3, ?, ?, 299)").run('{"turns":["preserved"]}', day);
  const generate = (id, cookie, status) => request(`sdr/leads/${id}/drafts`, cookie, status, { kind: 'first_contact' });
  const inFlight = generate(one, first, 201);
  try {
    await started.promise;
    await generate(one, first, 409);
    await generate(one, second, 404);
    await generate(two, first, 429);
  } finally {
    finish.resolve();
    await inFlight;
  }
  assert.equal(calls, 1);
  assert.deepEqual({ ...db.prepare('SELECT transcript, quota_used FROM bdr_chats WHERE owner = 3').get() },
    { transcript: '{"turns":["preserved"]}', quota_used: 300 });
});

test('SDR logs and supersedes outreach even when the Partner has no draft quota', async t => {
  let calls = 0;
  const { db, request, admin, first } = await setup(t, {
    verificationAdapters: {}, gemini: { async draft(input) {
      calls++;
      return { subject: '', body: input.kind === 'follow_up' ? 'Retomo meu contato sobre royalties autorais.' : 'Tudo bem?' };
    } },
  });
  const { id } = await request('leads', first, 201, { name: 'Artist', country: 'BR' });
  const base = 'sdr/leads/' + id;
  const draft = (kind, extra) => request(base + '/drafts', first, 201, { kind, ...extra });
  const decide = (id, action, cookie, status = 200) =>
    request(base + '/drafts/' + id, cookie, status, { action, channel: 'copy' }, 'PATCH');
  const firstContact = await draft('first_contact');
  await decide(firstContact.id, 'approve', admin);
  await decide(firstContact.id, 'sent', first);
  const followUp = await draft('follow_up', { parent: firstContact.id });
  await decide(followUp.id, 'approve', admin);
  db.prepare('UPDATE bdr_chats SET quota_used = 300 WHERE owner = 3').run();
  const reply = await draft('reply', { parent: firstContact.id, classification: 'no' });
  assert.equal(reply.quotaExhausted, true);
  const detail = await request(base, admin, 200);
  assert.equal(detail.drafts.find(row => row.id === reply.id).status, 'reply_logged');
  assert.deepEqual(JSON.parse(detail.events.find(row => row.draft === reply.id).details), { classification: 'no' });
  assert.equal(detail.drafts.find(row => row.id === followUp.id).status, 'superseded');
  await decide(followUp.id, 'sent', first, 409);
  assert.equal(calls, 2);
});

test('public contacts check robots, spend per fetch, and keep only labeled professional links', async () => {
  const seen = [];
  const collect = createPublicContactCollector({ fetchPage: async url => {
    seen.push(url.pathname);
    return { status: 200, body: url.pathname === '/robots.txt' ? 'User-agent: *\nDisallow: /blocked' :
      '<a href="mailto:booking@example.test">Email</a><a href="mailto:personal@example.test">Personal</a><a href="https://wa.me/5511999999999">Booking</a>' };
  } });
  let units = 0;
  assert.deepEqual((await collect(['https://example.test/blocked', 'https://example.test/official', 'https://example.test/third'],
    async () => ++units <= 2)).map(row => row.value), ['booking@example.test', '+5511999999999']);
  assert.deepEqual(seen, ['/robots.txt', '/official']);
  assert.equal(units, 2);
});

test('Partner Performance returns only owned leads and contacts logged by that Partner', async t => {
  const { db, request, admin, gestor, first, second } = await setup(t);
  const make = (cookie, name) => request('leads', cookie, 201, { name, country: 'BR' });
  const own = await make(first, 'Own signed');
  const open = await make(first, 'Own open');
  const other = await make(second, 'Other Partner lead');
  const demo = await make(first, 'Demo lead');
  db.prepare('UPDATE leads SET is_demo = 1 WHERE id = ?').run(demo.id);
  const owner = db.prepare('SELECT rep FROM leads WHERE id = ?').get(own.id).rep;
  const otherOwner = db.prepare('SELECT rep FROM leads WHERE id = ?').get(other.id).rep;
  const contact = (lead, cookie, contacted = true) => request('leads/' + lead.id + '/activity', cookie, 201, { note: 'Logged entry', contacted });
  await contact(own, first);
  await contact(own, first, false);
  await contact(open, admin);
  await contact(other, second);
  db.prepare("UPDATE leads SET stage = 'signed', workflow_stage = 'signed' WHERE id = ?").run(own.id);
  const stage = db.prepare("INSERT INTO activity (lead, author, body, event, from_stage, to_stage, partner_id) VALUES (?, 1, '', 'stage', ?, ?, ?)");
  stage.run(own.id, 'prospecting', 'verified', owner);
  stage.run(own.id, 'verified', 'signed', owner);
  stage.run(open.id, 'prospecting', 'verified', otherOwner);
  const sent = db.prepare(`INSERT INTO sdr_drafts (id, lead, kind, status, language, subject, body, instruction_version, created_at, sent_at, sent_by)
    VALUES (?, ?, 'first_contact', 'sent', 'pt-BR', '', '', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?)`);
  sent.run('own-send', own.id, owner);
  sent.run('other-send', open.id, otherOwner);
  const result = await request('partner/performance?partner=' + otherOwner, first, 200);
  assert.deepEqual(result.leads, [{ id: open.id, name: 'Own open', contacts: 0 }, { id: own.id, name: 'Own signed', contacts: 2 }]);
  assert.equal(result.closing, 0.5);
  assert.deepEqual(result.conversion.slice(0, 2), [
    { stage: 'prospecting', entered: 2, advanced: 1, conversion: 0.5 },
    { stage: 'verified', entered: 1, advanced: 1, conversion: 1 },
  ]);
  assert.deepEqual(result.contacted, { day: 1, week: 1, month: 1, semester: 1 });
  assert.deepEqual((await request('partner/performance', second, 200)).leads, [{ id: other.id, name: 'Other Partner lead', contacts: 1 }]);
  const inherited = await make(second, 'Inherited verified lead');
  stage.run(inherited.id, 'prospecting', 'verified', otherOwner);
  db.prepare("UPDATE leads SET rep = ?, stage = 'diagnosis', workflow_stage = 'verified' WHERE id = ?").run(owner, inherited.id);
  const afterTransfer = await request('partner/performance', first, 200);
  assert.deepEqual(afterTransfer.conversion.slice(0, 2), [
    { stage: 'prospecting', entered: 2, advanced: 1, conversion: 0.5 },
    { stage: 'verified', entered: 2, advanced: 1, conversion: 0.5 },
  ]);
  await request('partner/performance', null, 401);
  await request('partner/performance', admin, 403);
  await request('partner/performance', gestor, 403);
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
  const profile = { name: 'gestor', email: 'gestor@example.test', role: 'gestor' };
  await request('users/2', gestor, 400, { ...profile, market: 'XX' }, 'PATCH');
  await request('users/2', gestor, 200, { ...profile, market: 'MX' }, 'PATCH');
  assert.deepEqual(await request('performance', gestor, 200), mexico);
  await request('users/2', admin, 200, { ...profile, market: 'BR' }, 'PATCH');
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
  await request('leads/' + recovered.id + '/handa-route', admin, 200, { route: 'handoff', partner: rep('third') }, 'PATCH');
  await request('recoveries', admin, 201, { lead: recovered.id, amount: 10000, status: 'pending', recovered: '2024-02-01' });
  db.prepare('DELETE FROM activity WHERE lead = ?').run(recovered.id);
  for (const lead of [signed, recovered]) await request('leads/' + lead.id, admin, 200, { rep: rep('second') }, 'PATCH');

  const { partners } = await request('performance?country=BR', gestor, 200);
  const metrics = row => [row.name, row.leads, row.contracts, row.recovered, row.commission];
  assert.deepEqual(partners.map(metrics), [['first', 0, 1, 0, 0], ['second', 2, 0, 0, 0], ['third', 0, 0, 10000, 600]]);
  assert.equal(partners[0].months[0].contracts, 1);
  assert.equal(partners[2].months[0].commission, 600);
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
      assert.doesNotMatch(policy, /PRIVATE PLAYBOOK FIXTURE/);
      if (auditFails) throw new Error('model unavailable');
      return view;
    } },
  });
  store = db;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText('Do not guarantee amounts. PRIVATE PLAYBOOK FIXTURE', { font });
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
