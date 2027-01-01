import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import worker from '../worker.mjs';
import { openD1 } from '../src/d1.mjs';
import { hashPassword } from '../src/auth.mjs';
import { generateD1Sql, reconcileD1, snapshotManifest } from '../scripts/migrate-pg-to-d1.mjs';
import { readDocumentValue } from '../src/document-chunks.mjs';
import { getVerifications } from '../src/verification.mjs';
import { contentTranslations } from '../src/content-translations.mjs';
import { createRightsBackfill } from '../src/rights-backfill.mjs';

const schema = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
const auditSchema = readFileSync(new URL('../migrations/0002_document_audit.sql', import.meta.url), 'utf8');
const atomicSchema = readFileSync(new URL('../migrations/0003_atomic_workflows.sql', import.meta.url), 'utf8');
const password = 'synthetic fixture password';

function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  sqlite.exec(auditSchema);
  sqlite.exec(atomicSchema);
  const queries = [];
  const DB = {
    prepare(sql) {
      return { bind(...values) {
        if (values.length > 100) throw new Error('D1 bind limit exceeded');
        queries.push(sql);
        const stmt = sqlite.prepare(sql);
        return {
          async first() { return stmt.get(...values) ?? null; },
          async all() { return { results: stmt.all(...values) }; },
          async run() {
            if (/^\s*SELECT\b/i.test(sql) || sql.includes('RETURNING')) return this.all();
            const { changes, lastInsertRowid } = stmt.run(...values);
            return { meta: { changes, last_row_id: lastInsertRowid }, results: [] };
          },
        };
      } };
    },
    async batch(stmts) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of stmts) results.push(await stmt.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { DB, INITIAL_MANAGER_EMAIL: 'admin@example.test', INITIAL_MANAGER_PASSWORD: password,
    HANDA_AGENT_TOKEN: 'synthetic-agent-fixture', ASSETS: { fetch: req => Response.json(new URL(req.url).pathname) } };
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  const drain = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  const request = async (path, { method = 'GET', data, cookie, bearer, status = 200 } = {}) => {
    const response = await worker.fetch(new Request('https://crm.example.test' + path, { method,
      headers: { ...(data && { 'content-type': 'application/json' }), ...(cookie && { cookie }),
        ...(bearer && { authorization: 'Bearer ' + bearer }) },
      body: data && JSON.stringify(data),
    }), env, ctx);
    const body = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(body).slice(0, 300));
    return { body, headers: response.headers, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  return { sqlite, DB, queries, env, ctx, pending, drain, request };
}

test('D1 schema, adapter and Worker preserve routing and isolate external partners', async t => {
  const { sqlite, DB, queries, env, ctx, pending, drain, request } = fixture(t);
  assert.match(schema, /id INTEGER PRIMARY KEY AUTOINCREMENT/);
  const db = openD1(DB);
  assert.equal(db.dialect, 'd1');
  assert.equal(await db.prepare('SELECT 1 WHERE 0').get(), undefined);
  assert.deepEqual(await db.prepare('SELECT 1 WHERE 0').all(), []);
  const targets = Array.from({ length: 105 }, (_, n) => 'candidate-' + n);
  const verification = await getVerifications(db, 'bdr', targets);
  assert.deepEqual([...verification.keys()], targets);
  assert.deepEqual(verification.get(targets.at(-1)), { jobs: [], evidence: [] });
  const strategy = targets.map(title => ({ title }));
  const scheduled = [];
  const withD1 = task => task(db);
  const translations = contentTranslations(withD1, withD1, async () => [], task => scheduled.push(task));
  await translations.localize('/api/strategy', [], 'es');
  assert.equal(scheduled.length, 0);
  await translations.localize('/api/strategy', strategy, 'es');
  assert.equal(scheduled.length, 1);
  await scheduled[0]();
  const { lastInsertRowid, changes } = await db.prepare('INSERT INTO users (name, role, email, password_hash, active, must_change) VALUES (?, ?, ?, ?, 1, 0)')
    .run('Partner', 'partner', 'partner@example.test', hashPassword(password));
  assert.equal(lastInsertRowid, 2);
  assert.equal(changes, 1);
  assert.deepEqual((await request('/healthz')).body, { ok: true });
  const staticAsset = await request('/onboarding');
  assert.equal(staticAsset.body, '/onboarding.html');
  assert.match(staticAsset.headers.get('content-security-policy'), /frame-src blob:/);
  const login = await request('/api/login', { method: 'POST', data: { email: env.INITIAL_MANAGER_EMAIL, password } });
  assert.equal(login.body.user.must_change, 1);
  assert.match(login.headers.get('set-cookie'), /; Secure/);
  const { cookie: admin } = await request('/api/change-password', { method: 'POST', cookie: login.cookie, data: { password: password + ' new' } });
  const { cookie: partner } = await request('/api/login', { method: 'POST', data: { email: 'partner@example.test', password } });
  const { body: { id } } = await request('/api/leads', { method: 'POST', cookie: admin, status: 201, data: { name: 'Internal', country: 'BR', rep: 1 } });
  const { body: { id: own } } = await request('/api/leads', { method: 'POST', cookie: admin, status: 201, data: { name: 'Own', country: 'BR', rep: 2 } });
  const recovery = sqlite.prepare("INSERT INTO recoveries (lead, rep, amount, status, rate) VALUES (?, ?, 10000, 'expected', 1000)");
  recovery.run(id, 1);
  recovery.run(own, 2);
  const { body: { leads, recoveries, ...profile } } = await request('/api/bootstrap', { cookie: partner });
  assert.deepEqual(leads.map(row => row.id), [own]);
  assert.equal(profile.latam_rates, undefined);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].commission, 1000);
  for (const key of ['amount', 'rate', 'split', 'fee_pct', 'rep']) assert.equal(Object.hasOwn(recoveries[0], key), false);
  assert.equal((await request('/api/bootstrap', { cookie: admin })).body.latam_rates.crm_partner, 600);
  sqlite.prepare("INSERT INTO users (name, role, email, password_hash, active, must_change, market) VALUES ('Team', 'team_lead', ?, ?, 1, 0, 'BR')")
    .run('team@example.test', hashPassword(password));
  const { cookie: team } = await request('/api/login', { method: 'POST', data: { email: 'team@example.test', password } });
  const teamBootstrap = (await request('/api/bootstrap', { cookie: team })).body;
  for (const field of ['rate', 'partner_sourced_pct', 'handa_fee_pct', 'handa_supplied_pct', 'latam_rates']) {
    assert.equal(Object.hasOwn(teamBootstrap, field), false);
  }
  sqlite.prepare("UPDATE leads SET segment = 'b2b', origin = 'handa', workflow_stage = 'splits_confirmed', signing_status = 'pending', signing_requested_at = '2026-01-01' WHERE id = ?").run(own);
  const signing = '/api/leads/' + own + '/signing';
  await request(signing, { method: 'POST', cookie: admin, status: 400,
    data: { decision: 'approve', terms: { origin: { origin: 'partner' }, split: { deal_fee_pct: 200, deal_partner_pct: 300 } } } });
  assert.deepEqual({ ...sqlite.prepare('SELECT origin, signing_status FROM leads WHERE id = ?').get(own) },
    { origin: 'handa', signing_status: 'pending' });
  const batch = DB.batch;
  DB.batch = async statements => {
    DB.batch = batch;
    sqlite.prepare('UPDATE leads SET deal_partner_pct = ? WHERE id = ?').run(250, own);
    return batch(statements);
  };
  await request(signing, { method: 'POST', cookie: admin, status: 409, data: { decision: 'approve' } });
  assert.deepEqual({ ...sqlite.prepare('SELECT deal_partner_pct, signing_status FROM leads WHERE id = ?').get(own) },
    { deal_partner_pct: 250, signing_status: 'pending' });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM activity WHERE lead = ? AND event = 'signing_approved'").get(own).n, 0);
  await request(signing, { method: 'POST', cookie: admin, status: 201, data: { decision: 'approve' } });
  assert.equal(sqlite.prepare("SELECT author FROM activity WHERE lead = ? AND event = 'signing_approved'").get(own).author, 1);
  sqlite.prepare("UPDATE leads SET workflow_stage = 'splits_confirmed', signing_status = NULL WHERE id = ?").run(own);
  const state = () => ({ ...sqlite.prepare('SELECT deal_partner_pct, signing_status FROM leads WHERE id = ?').get(own) });
  const actions = [
    [{ method: 'PATCH', cookie: admin, data: { origin: { origin: 'partner' }, split: { deal_partner_pct: 300 } } },
      { deal_partner_pct: 300, signing_status: null }, ['Origem do lead atualizada.', 'Divisão comercial aprovada.']],
    [{ method: 'POST', cookie: partner, data: { decision: 'request' }, status: 201 },
      { deal_partner_pct: 300, signing_status: 'pending' }, ['Contrato enviado para assinatura.']],
    [{ method: 'POST', cookie: admin, data: { decision: 'reject', reason: 'Fixture' }, status: 201 },
      { deal_partner_pct: 300, signing_status: 'rejected' }, ['Assinatura rejeitada: Fixture']],
  ];
  const events = () => sqlite.prepare('SELECT body FROM activity WHERE lead = ? ORDER BY id').all(own).map(row => row.body);
  await request(signing, { method: 'PATCH', cookie: admin, data: {} });
  for (const [options, expected, added] of actions) {
    const before = state();
    const history = events();
    sqlite.exec(`CREATE TRIGGER reject_activity BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT, 'fixture audit fault'); END;`);
    await request(signing, { ...options, status: 500 });
    assert.deepEqual(state(), before);
    assert.deepEqual(events(), history);
    sqlite.exec('DROP TRIGGER reject_activity');
    await request(signing, options);
    assert.deepEqual(state(), expected);
    assert.deepEqual(events(), [...history, ...added]);
  }
  await request('/api/leads/' + id, { cookie: partner, status: 404 });
  await request('/api/documents/audit', { cookie: partner, status: 403 });
  await request('/api/leads', { bearer: env.HANDA_AGENT_TOKEN, status: 401 });
  for (const action of ['preview', 'apply']) {
    await request('/api/agent/rights-backfill/' + action, { method: 'POST', data: {}, bearer: env.HANDA_AGENT_TOKEN, status: 401 });
  }
  for (const route of ['tick', 'discovery']) {
    await request('/api/agent/' + route, { method: 'POST', status: 401 });
    await request('/api/agent/' + route, { method: 'POST', bearer: env.HANDA_AGENT_TOKEN, status: 202 });
    await drain();
  }
  for (const [cron, expected] of [['17 * * * *', /sdr_drafts/], ['43 6 * * *', /bdr_discovery_runs/]]) {
    queries.length = 0;
    worker.scheduled({ cron }, env, ctx);
    assert.ok(pending.length > 0);
    await drain();
    assert.ok(queries.some(query => expected.test(query)));
  }
  worker.scheduled({ cron: 'unknown' }, env, ctx);
  assert.equal(pending.length, 0);
});

async function pdfFixture(size = 0) {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Synthetic PDF');
  if (size) pdf.context.assign(pdf.context.nextRef(), pdf.context.stream(Buffer.alloc(size, 65)));
  return pdf.saveAsBase64({ useObjectStreams: false });
}

test('D1 onboarding reads chunked PDFs and rolls back invite consumption on submission failure', async t => {
  const { request, sqlite, env } = fixture(t);
  const { cookie: temporary } = await request('/api/login', { method: 'POST', data: { email: env.INITIAL_MANAGER_EMAIL, password } });
  const { cookie } = await request('/api/change-password', { method: 'POST', cookie: temporary, data: { password: password + ' new' } });
  const large = await pdfFixture(1_600_000);
  const post = (path, data, status) => request(path, { method: 'POST', cookie, data, status });
  const { body: agreement } = await post('/api/documents/versions', { kind: 'partner_agreement', label: 'Agreement', pdf: large });
  const { body: playbook } = await post('/api/documents/versions', { kind: 'playbook', label: 'Playbook', pdf: await pdfFixture() });
  assert.match(sqlite.prepare('SELECT pdf FROM document_versions WHERE id = ?').get(agreement.id).pdf, /^chunked:/);
  assert.ok(sqlite.prepare('SELECT MAX(length(data)) AS len FROM document_chunks').get().len <= 500_000);
  assert.equal((await request('/api/documents/versions/' + agreement.id, { cookie })).body.pdf, large);
  assert.equal((await request('/api/documents/versions/' + agreement.id, { status: 401 })).body.pdf, undefined);
  const { body: { code } } = await post('/api/documents/invites', { days: 1 });
  assert.equal((await post('/api/onboarding/open', { code })).body.agreement.pdf, large);
  const input = { code, agreement: agreement.id, playbook: playbook.id, name: 'Test Partner', cpf: '529.982.247-25',
    email: 'new@example.test', phone: '+55 00 00000-0000', accepted: true, method: 'gov' };
  const { body: prepared } = await post('/api/onboarding/prepare', input);
  assert.equal((await PDFDocument.load(Buffer.from(prepared.pdf, 'base64'))).getPageCount(), 2);
  const signed = Buffer.concat([Buffer.from(prepared.pdf, 'base64'), Buffer.from('\n% synthetic signature fixture')]).toString('base64');
  sqlite.exec("CREATE TRIGGER reject_fixture BEFORE INSERT ON onboarding_submissions BEGIN SELECT RAISE(ABORT, 'fixture error'); END;");
  await post('/api/onboarding/submit', { ...input, pdf: signed }, 500);
  assert.equal(sqlite.prepare('SELECT used_at FROM onboarding_invites').get().used_at, null);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM onboarding_submissions').get().n, 0);
  sqlite.exec('DROP TRIGGER reject_fixture');
  const { body: receipt } = await post('/api/onboarding/submit', { ...input, pdf: signed });
  await post('/api/onboarding/prepare', input, 404);
  await post('/api/onboarding/submit', { ...input, pdf: signed }, 404);
  const { id } = sqlite.prepare('SELECT id FROM onboarding_submissions').get();
  const { body: evidence } = await request('/api/documents/submissions/' + id, { cookie });
  assert.equal(evidence.pdf, signed);
  assert.equal(evidence.receipt.hash, receipt.receipt);
  assert.equal(evidence.receipt.contentMatches, true);
  assert.equal((await request('/api/documents/submissions/' + id + '/prepared', { cookie })).body.pdf, prepared.pdf);
  const audit = (await request('/api/documents/audit', { cookie })).body;
  for (const event of ['uploaded', 'opened', 'prepared', 'submitted', 'used', 'downloaded']) assert.ok(audit.some(item => item.event === event));
  assert.ok(audit.some(item => item.event === 'opened' && item.actor === null && item.actor_invite === item.subject_id));
  assert.ok(audit.some(item => item.event === 'downloaded' && item.actor === 1));
  const submission = '/api/documents/submissions/' + id;
  await request(submission, { method: 'PATCH', cookie, data: { decision: 'approve', verified: true, confirmContent: true } });
  await request(submission, { method: 'PATCH', cookie, data: { decision: 'activate' } });
  assert.equal(sqlite.prepare("SELECT actor FROM document_audit WHERE event = 'activated' AND subject = 'submission'").get().actor, 1);
  assert.throws(() => sqlite.exec('DELETE FROM document_audit'), /append-only/);
  assert.throws(() => sqlite.exec('UPDATE document_audit SET actor = NULL'), /append-only/);
});

test('Worker keeps PDFs in private R2 and attributes invite revocation', async t => {
  const { request, sqlite, env } = fixture(t);
  const objects = new Map();
  env.DOCS_BUCKET = {
    async put(key, bytes) { objects.set(key, Uint8Array.from(bytes)); },
    async get(key) { return objects.has(key) ? { arrayBuffer: async () => objects.get(key).buffer } : null; },
  };
  const { cookie: temporary } = await request('/api/login', { method: 'POST', data: { email: env.INITIAL_MANAGER_EMAIL, password } });
  const { cookie } = await request('/api/change-password', { method: 'POST', cookie: temporary, data: { password: password + ' new' } });
  const pdf = await pdfFixture();
  const { body: { id } } = await request('/api/documents/versions', { method: 'POST', cookie, data: { kind: 'partner_agreement', label: 'Private', pdf } });
  const { pdf: marker } = sqlite.prepare('SELECT pdf FROM document_versions WHERE id = ?').get(id);
  const upload = data => request('/api/documents/versions', { method: 'POST', cookie, ...data });
  const active = () => sqlite.prepare('SELECT activated_at FROM document_versions WHERE id = ?').get(id).activated_at;
  const first = active();
  const activated = () => sqlite.prepare("SELECT actor FROM document_audit WHERE subject = 'version' AND subject_id = ? AND event = 'activated' ORDER BY id").all(id).map(row => row.actor);
  assert.deepEqual(activated(), [1]);
  sqlite.exec(`CREATE TRIGGER reject_activation BEFORE INSERT ON document_audit WHEN NEW.event = 'activated'
    BEGIN SELECT RAISE(ABORT, 'fixture audit fault'); END;`);
  await upload({ data: { kind: 'partner_agreement', label: 'Reactivated', pdf }, status: 500 });
  assert.equal(active(), first);
  assert.deepEqual(activated(), [1]);
  sqlite.exec('DROP TRIGGER reject_activation');
  assert.equal((await upload({ data: { kind: 'partner_agreement', label: 'Reactivated', pdf } })).body.id, id);
  assert.ok(active() > first);
  assert.deepEqual(activated(), [1, 1]);
  assert.match(marker, /^r2:pdf\/[0-9a-f]{64}$/);
  assert.equal(Buffer.from(objects.get(marker.slice(3))).toString('base64'), pdf);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM document_chunks').get().count, 0);
  const path = '/api/documents/versions/' + id;
  await request(path, { status: 401 });
  assert.equal((await request(path, { cookie })).body.pdf, pdf);
  objects.delete(marker.slice(3));
  await request(path, { cookie, status: 500 });
  const { body: { code } } = await request('/api/documents/invites', { method: 'POST', cookie, data: { days: 1 } });
  const invite = sqlite.prepare('SELECT id FROM onboarding_invites').get().id;
  await request('/api/documents/invites/' + invite, { method: 'DELETE', cookie });
  await request('/api/onboarding/open', { method: 'POST', data: { code }, status: 404 });
  assert.equal(sqlite.prepare('SELECT revoked_by FROM onboarding_invites').get().revoked_by, 1);
  const audit = (await request('/api/documents/audit', { cookie })).body;
  assert.ok(audit.some(item => item.event === 'revoked' && item.subject_id === invite && item.actor === 1));
});

test('snapshot SQL updates seeds without cascading, loads dependent rows and preserves large documents', async t => {
  const { sqlite, DB } = fixture(t);
  const large = 'abc'.repeat(710_000);
  sqlite.exec("INSERT INTO sessions VALUES ('fixture', 1, 0)");
  const snapshot = { users: [{ id: 1, name: "João's fixture", role: 'admin' }],
    settings: [{ id: 1, rate: 55 }],
    document_versions: [{ id: 7, kind: 'playbook', label: 'fixture', pdf: large, sha256: 'hash', created_at: '2020-01-01', created_by: 1 }],
    onboarding_invites: [{ id: 9, code_hash: 'fixture', created_by: 1, created_at: '2020-01-01', expires_at: '2050-01-01', gov_agreement: 7 }],
  };
  assert.throws(() => sqlite.exec(generateD1Sql(snapshot)), /clean_target_required/);
  const sql = generateD1Sql(snapshot, { document_versions: 20 }, { cleanTarget: false });
  assert.doesNotMatch(sql, /INSERT OR (?:IGNORE|REPLACE)|PRAGMA foreign_keys\s*=\s*OFF/i);
  assert.ok(sql.split('\n').every(line => Buffer.byteLength(line) < 100_000));
  sqlite.exec(sql);
  assert.equal(sqlite.prepare('SELECT name FROM users WHERE id = 1').get().name, snapshot.users[0].name);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  assert.equal(sqlite.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get('document_versions').seq, 20);
  assert.equal(await readDocumentValue(openD1(DB), sqlite.prepare('SELECT pdf FROM document_versions').get().pdf), large);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  assert.throws(() => sqlite.exec(generateD1Sql({ onboarding_invites: [{ ...snapshot.onboarding_invites[0], id: 10, code_hash: 'other', gov_agreement: 999 }] }, {}, { cleanTarget: false })), /FOREIGN KEY/);
});

test('snapshot reconciliation checks logical PDF contents, counts and row fingerprints', async t => {
  const { sqlite, DB } = fixture(t);
  const pdf = 'abc'.repeat(170_000);
  const snapshot = {
    users: sqlite.prepare('SELECT * FROM users').all(),
    settings: sqlite.prepare('SELECT * FROM settings').all(),
    document_versions: [{ id: 7, kind: 'playbook', label: 'fixture', pdf, sha256: 'fixture hash',
      created_at: '2020-01-01', created_by: 1, activated_at: null }],
  };
  const manifest = snapshotManifest(snapshot);
  sqlite.exec(generateD1Sql(snapshot));
  const db = openD1(DB);
  assert.equal(await reconcileD1(db, manifest), Object.keys(manifest).length);
  sqlite.exec("UPDATE document_versions SET label = 'changed' WHERE id = 7");
  await assert.rejects(reconcileD1(db, manifest), /document_versions \(origem: 1, destino: 1; SHA-256 divergente\)/);
  sqlite.exec('DELETE FROM document_versions WHERE id = 7');
  await assert.rejects(reconcileD1(db, manifest), /document_versions \(origem: 1, destino: 0; SHA-256 divergente\)/);
});

test('snapshot import fails on conflicting payment references', t => {
  const { sqlite } = fixture(t);
  const lead = { name: 'Fixture', artist: '', email: '', phone: '', country: 'BR', genre: '', distributor: '', publisher: '',
    links: '', source: '', rep: 1, notes: '', stage: 'new' };
  const recovery = { rep: 1, amount: 100, status: 'paid', rate: 1000, payment_reference: 'fixture' };
  const snapshot = { users: [{ id: 1, name: 'Fixture', role: 'admin' }], leads: [{ ...lead, id: 1 }, { ...lead, id: 2 }],
    recoveries: [{ ...recovery, lead: 1 }, { ...recovery, lead: 2 }] };
  assert.throws(() => sqlite.exec(generateD1Sql(snapshot)), /UNIQUE constraint failed: recoveries.payment_reference/);
});

test('snapshot import refuses nonempty targets and re-imports', t => {
  const { sqlite } = fixture(t);
  const sql = generateD1Sql({ users: [{ id: 1, name: 'Imported', role: 'admin' }] });
  sqlite.exec(sql);
  assert.equal(sqlite.prepare('SELECT name FROM users WHERE id = 1').get().name, 'Imported');
  assert.throws(() => sqlite.exec(sql), /d1_import_guard.id/);
});

test('D1 rights backfill resumes across independent app instances', async t => {
  const { sqlite, DB } = fixture(t);
  const read = task => task(openD1(DB));
  for (const artist of ['First', 'Second', 'Third']) {
    sqlite.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
      VALUES (?, ?, '', '', 'BR', '', '', '', '', 'fixture', 1, '', 'new')`).run(artist + ' Private', artist);
  }
  const musicbrainz = { available: true, async rightsLookup() { return []; } };
  const instance = () => createRightsBackfill({ read, musicbrainz, verification: { chargeBackfillRequests: async () => true }, persistent: true });
  const { data: preview } = await instance()('preview', {});
  assert.deepEqual([preview.processed, preview.done], [2, false]);
  assert.equal((await instance()('apply', { runId: preview.runId, backupConfirmed: true })).status, 409);
  const { data: resumed } = await instance()('preview', { runId: preview.runId });
  assert.deepEqual([resumed.processed, resumed.done], [3, true]);
  assert.equal((await instance()('apply', { runId: preview.runId, backupConfirmed: true })).data.processed, 2);
  assert.equal((await instance()('apply', { runId: preview.runId, backupConfirmed: true })).data.done, true);
});
