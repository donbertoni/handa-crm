import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { importSnapshot, snapshot } from '../scripts/migrate-sqlite-to-pg.mjs';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';
import { bootstrapPostgres, openPostgres } from '../src/postgres.mjs';
import { verificationQuotaColumns } from '../src/verification.mjs';

const url = process.env.HANDA_TEST_DATABASE_URL;
const migrationUrl = process.env.HANDA_TEST_MIGRATION_URL;
function localFixture(value) {
  const parsed = new URL(value);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.match(parsed.pathname, /fixture$/);
  return value;
}

test('PostgreSQL: autenticação, lead e comissões pelo mesmo servidor', { skip: !url }, async t => {
  const store = await openPostgres(localFixture(url));
  const server = createApp(store, { verificationInterval: 0, sdrInterval: 0,
    gemini: { async draft() { return { subject: 'Olá', body: 'Mensagem' }; } },
    agentToken: 'fixture-token', verificationAdapters: {
    youtube: { available: true, search: async () => [], linked: subject => subject.youtube_url && { url: subject.youtube_url },
      fetch: async (identity, spend) => await spend('youtube', 1) ?
        [{ field: 'youtube_views', value: 100, url: identity.url, method: 'measured' }] : [] },
  } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await store.close(); });
  assert.equal(await store.withConnection(db => db.prepare('SELECT 1 FROM users LIMIT 1').get()), undefined);
  const email = 'manager@example.test';
  const initial = 'senha temporária da fixture';
  await bootstrapPostgres(store, email, initial);
  await bootstrapPostgres(store);
  const base = 'http://127.0.0.1:' + server.address().port;
  await store.withConnection(async () => {
    const response = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.test', password: initial }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 401);
  }, true);
  const health = await fetch(base + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  async function call(path, { body, method = body ? 'POST' : 'GET', cookie, status = 200 } = {}) {
    const res = await fetch(base + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body && JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return { result, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const first = await call('login', { body: { email, password: initial } });
  await call('bootstrap', { cookie: first.cookie, status: 403 });
  const { cookie } = await call('change-password', { cookie: first.cookie, body: { password: 'senha definitiva da fixture' } });
  await store.withConnection(async db => {
    const insert = db.prepare(`INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created)
      VALUES (?, 'fixture', 'BR', ?, '{"unscored":true}', '2026-01-01')`);
    await insert.run('artist', JSON.stringify({ name: 'Artist' }));
    await insert.run('label', JSON.stringify({ name: 'Nul\0Label', segment: 'b2b' }));
  }, true);
  assert.deepEqual((await call('bdr?segment=b2c', { cookie })).result.map(row => row.id), ['artist']);
  const { result: labels } = await call('bdr?segment=b2b', { cookie });
  assert.deepEqual(labels.map(row => row.payload.name), ['Nul\0Label']);
  await store.withConnection(async db => {
    await db.prepare("DELETE FROM bdr_candidates WHERE run_id = 'fixture'").run();
    await db.prepare('UPDATE settings SET rate = rate WHERE id = 1').run();
    const statuses = await Promise.all(Array.from({ length: 4 }, () => call('icp', { cookie })));
    assert.ok(statuses.every(({ result }) => result.queued === 0));
  }, true);
  const { result: user } = await call('users', { cookie, body: { role: 'partner', name: 'Rep teste', email: 'rep@example.test' }, status: 201 });
  const { result: lead } = await call('leads', { cookie, body: { name: 'Artista Postgres', rep: user.user.id, stage: 'signed', tier: 'A' }, status: 201 });
  await call('leads/' + lead.id + '/handa-route', { cookie, method: 'PATCH', body: { route: 'handoff', partner: user.user.id } });
  const sdrLead = 'sdr/leads/' + lead.id;
  await call('leads/' + lead.id, { cookie, method: 'PATCH', body: { country: 'BR' } });
  const { result: draft } = await call(sdrLead + '/drafts', { cookie, body: { kind: 'first_contact' }, status: 201 });
  await call(sdrLead + '/drafts/' + draft.id, { cookie, method: 'PATCH', body: { action: 'approve', channel: 'copy' } });
  await call(sdrLead + '/drafts/' + draft.id, { cookie, method: 'PATCH', body: { action: 'sent' } });
  const body = { lead: lead.id, amount: 999999999999, status: 'pending', recovered: '2024-02-01' };
  await call('recoveries', { cookie, body, status: 201 });
  await call('recoveries', { cookie, body, status: 409 });
  const { result: overview } = await call('bootstrap', { cookie });
  assert.equal(overview.leads[0].commission_rep, user.user.id);
  assert.equal(overview.recoveries[0].amount, body.amount);
  assert.equal(overview.commissionTotals.pending, 100000000000);
  assert.deepEqual(overview.recoveries[0].split.map(({ rate }) => rate), [600, 400]);
  const { result: detail } = await call('leads/' + lead.id, { cookie });
  assert.equal(detail.activity[0].authorName, 'João Bertoni');
  for (const field of ['partner_sourced_pct', 'handa_supplied_pct']) {
    const { result } = await call('settings', { cookie, method: 'PATCH', body: { [field]: 2100 }, status: 400 });
    assert.equal(result.code, 'commission_above_fee');
  }
  await store.withConnection(db => db.prepare('UPDATE settings SET rate = 2500, handa_supplied_pct = 2400 WHERE id = 1').run(), true);
  for (const origin of ['partner', 'handa']) {
    const { result: signed } = await call('leads', { cookie, body: { name: 'Legacy rate ' + origin, rep: user.user.id, stage: 'signed', tier: 'A', origin }, status: 201 });
    if (origin === 'handa') await call('leads/' + signed.id + '/handa-route', { cookie, method: 'PATCH', body: { route: 'handoff', partner: user.user.id } });
    const { result: receipt } = await call('recoveries', { cookie, body: { ...body, lead: signed.id }, status: 201 });
    assert.deepEqual(await store.withConnection(db => db.prepare('SELECT rate, fee_pct FROM recoveries WHERE id = ?').get(receipt.id)),
      { rate: origin === 'partner' ? 800 : 600, fee_pct: 2000 });
  }
  await call('leads/' + lead.id, { cookie, method: 'PATCH', body: { youtube_url: 'https://www.youtube.com/@artista' } });
  await call('bdr/chat', { cookie, body: { action: 'search', name: 'Artist', country: 'BR' } });
  assert.equal((await call('bdr/chat', { cookie })).result.turns.length, 1);
  assert.equal((await fetch(base + '/api/agent/tick', { method: 'POST', headers: { Authorization: 'Bearer fixture-token' } })).status, 202);
  for (let i = 0; i < 100; i++) {
    const { result } = await call('leads/' + lead.id, { cookie });
    if (result.verification.evidence.length) {
      assert.equal(result.verification.evidence[0].value, 100);
      assert.equal(result.lead.youtube_views, 100);
      return;
    }
    await setTimeout(20);
  }
  assert.fail('verification queue did not persist the evidence');
});

test('PostgreSQL: importa snapshot SQLite sem sobrescrever e mantém as sequências', { skip: !migrationUrl }, async t => {
  const store = await openPostgres(localFixture(migrationUrl));
  const db = openDb(':memory:');
  t.after(async () => { db.close(); await store.close(); });
  db.prepare('UPDATE users SET email = ?, password_hash = ?, active = 1 WHERE id = 1').run('move@example.test', hashPassword('senha da migração'));
  db.exec("INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, tier) VALUES (109, 'Artista migrado', '', '', '', '', '', '', '', '', '', 1, '', 'new', 'B')");
  db.exec(`INSERT INTO icp_proposals (id, base_version, weights, rationale, model, status, requested_by, requested_at, decided_by, decided_at)
    VALUES (8, 0, '{}', 'Rationale', 'flash', 'approved', 1, '2026-01-01 00:00:00', 1, '2026-01-02 00:00:00'),
           (9, 8, '{}', 'Next proposal', 'flash', 'pending', 1, '2026-01-03 00:00:00', NULL, NULL);
    UPDATE leads SET icp_version = 8, segment = 'b2b', business_type = 'label', roster_size = 22,
      deal_fee_pct = 1900, split_approved_by = 1, split_approved_at = '2026-01-02' WHERE id = 109`);
  db.exec(`INSERT INTO agent_sources (source, budget, used, chat_used, discovery_used) VALUES ('youtube', 800, 112, 100, 11);
    INSERT INTO verification_jobs (kind, target, source, next_at, status) VALUES ('lead', '109', 'youtube', '2026-01-01', 'queued');
    INSERT INTO verification_evidence (id, kind, target, source, field, value, url, verified_at, method)
      VALUES ('evidence', 'lead', '109', 'youtube', 'youtube_views', '100', 'https://www.youtube.com/@artist', '2026-01-01', 'measured');
    INSERT INTO bdr_chats (owner, transcript, quota_day, quota_used) VALUES (1, '{}', '2026-01-01', 100);
    INSERT INTO bdr_discovery_config (id, daily_cap) VALUES (1, 4);
    INSERT INTO bdr_discovery_runs (id, day, country, started, status, found, explanation_pending)
      VALUES ('run', '2026-01-01', 'BR', '2026-01-01', 'completed', 3, 1);
    INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created)
      VALUES ('BR', 'artist', '{}', '[]', '2026-01-01');
    UPDATE settings SET sdr_followup_days = 5 WHERE id = 1;
    UPDATE leads SET handa_route = 'direct' WHERE id = 109;
    INSERT INTO sdr_drafts (id, lead, kind, status, language, subject, body, instruction_version, created_at)
      VALUES ('first', 109, 'first_contact', 'sent', 'pt-BR', 'Subject', 'Body', 0, '2026-01-01');
    INSERT INTO sdr_drafts (id, lead, parent, kind, status, language, subject, body, instruction_version, created_at)
      VALUES ('follow', 109, 'first', 'follow_up', 'draft', 'pt-BR', 'Subject', 'Body', 0, '2026-01-05');
    INSERT INTO sdr_events (id, draft, event, at) VALUES ('event', 'follow', 'generated', '2026-01-05');
    INSERT INTO sdr_contacts (id, lead, kind, value, source_url, listed_at)
      VALUES ('contact', 109, 'email', 'booking@example.test', 'https://example.test/booking', '2026-01-01');
    INSERT INTO sdr_contact_checks (lead, day) VALUES (109, '2026-01-01')`);
  const data = await snapshot(db);
  data.leads[0].notes = 'Grupo / nicho: G3';
  const derived = { ...data, leads: [{ ...data.leads[0], spreadsheet_rank: 'G3' }] };
  assert.deepEqual(await importSnapshot(store, data), { users: 1, settings: 1, leads: 1, activity: 0, recoveries: 0, icp_proposals: 2,
    document_versions: 0, onboarding_invites: 0, onboarding_submissions: 0,
    agent_sources: 1, verification_jobs: 1, verification_evidence: 1, bdr_chats: 1, bdr_discovery_config: 1, bdr_discovery_runs: 1, bdr_discovery_pending: 1,
    sdr_drafts: 2, sdr_events: 1, sdr_contacts: 1, sdr_contact_checks: 1 });
  assert.deepEqual(await importSnapshot(store, data), { alreadyImported: true });
  const restored = await store.withConnection(snapshot);
  assert.equal(JSON.stringify(restored), JSON.stringify(derived));
  assert.deepEqual(await importSnapshot(store, derived), { alreadyImported: true });
  const legacy = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  await store.withConnection(conn => conn.prepare("UPDATE imports SET fingerprint = ? WHERE name = 'initial-snapshot'").run(legacy), true);
  assert.deepEqual(await importSnapshot(store, derived), { alreadyImported: true });
  await assert.rejects(importSnapshot(store, { ...derived, leads: [{ ...derived.leads[0], spreadsheet_rank: 'G4' }] }), /não está vazio/);
  await store.withConnection(conn => conn.prepare("UPDATE leads SET notes = ?, spreadsheet_rank = '' WHERE id = 109")
    .run('Outra nota\nGrupo / nicho: G2 · MPB'), true);
  const dir = await mkdtemp(join(tmpdir(), 'handa-artist-restore-'));
  try {
    const backupPath = join(dir, 'original.sqlite3');
    openDb(backupPath, { demo: false }).close();
    const script = fileURLToPath(new URL('../scripts/backfill-imported-artists.mjs', import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [script, backupPath, '--apply', '0'.repeat(64)], {
      env: { ...process.env, DATABASE_URL: localFixture(migrationUrl) },
    }), /prévia mudou/);
    assert.equal(await store.withConnection(async db =>
      (await db.prepare('SELECT spreadsheet_rank FROM leads WHERE id = 109').get()).spreadsheet_rank), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await store.withConnection(async (_, client) => {
    for (const [table, column] of verificationQuotaColumns) await client.query(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }, true);
  const reopened = await openPostgres(localFixture(migrationUrl));
  try {
    const migrated = await reopened.withConnection(snapshot);
    assert.equal(migrated.leads[0].spreadsheet_rank, 'G2');
    assert.equal(migrated.agent_sources[0].used, 112);
    assert.equal(migrated.agent_sources[0].chat_used, 0);
    assert.equal(migrated.agent_sources[0].discovery_used, 0);
    assert.equal(migrated.bdr_chats[0].transcript, '{}');
    assert.equal(migrated.bdr_chats[0].quota_used, 0);
    assert.equal(migrated.bdr_discovery_runs[0].explanation_pending, 0);
  } finally {
    await reopened.close();
  }
  await store.withConnection(async db => {
    await db.prepare('SELECT source FROM agent_sources').all();
    await db.prepare('SELECT owner FROM bdr_chats').all();
    const concurrent = await openPostgres(localFixture(migrationUrl));
    await concurrent.close();
  });
  const userId = await store.withConnection(async conn => (await conn.prepare("INSERT INTO users (name, role) VALUES ('Outro usuário', 'partner') RETURNING id").get()).id, true);
  assert.equal(userId, 2);
  await assert.rejects(importSnapshot(store, { ...data, leads: [] }), /não está vazio/);
});
