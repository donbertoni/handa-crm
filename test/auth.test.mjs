import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { bootstrapManager } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';

test('credenciais iniciais privadas, sessões reais e administração somente pelo gerente', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'handa-auth-'));
  const file = join(dir, 'initial-credentials.txt');
  const db = openDb(':memory:', { demo: true });
  bootstrapManager(db, file);
  bootstrapManager(db, file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const account = readFileSync(file, 'utf8').split('\n');
  const email = account[0].slice('E-mail: '.length);
  const temporary = account[1].slice('Senha temporária: '.length);
  assert.equal(db.prepare("SELECT count(*) AS total FROM users WHERE role = 'partner' AND active = 0").get().total, 3);
  assert.ok(!db.prepare('SELECT password_hash FROM users WHERE id = 1').get().password_hash.includes(temporary));
  const server = createApp(db, { trustProxy: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function req(path, { cookie, method = 'GET', data, status = 200, extra } = {}) {
    const result = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json', ...extra },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(result.status, status, path);
    const setCookie = result.headers.get('set-cookie');
    return { data: await result.json(), cookie: setCookie?.split(';')[0], setCookie };
  }
  const login = (email, password, status = 200) => req('login', { method: 'POST', data: { email, password }, status });
  const change = (cookie, password) => req('change-password', { cookie, method: 'POST', data: { password } });
  await req('bootstrap', { status: 401, extra: { 'X-Demo-User': '1' } });
  await req('users', { status: 401 });
  const initial = await req('login', { method: 'POST', data: { email, password: temporary }, extra: { 'X-Forwarded-Proto': 'https' } });
  assert.match(initial.setCookie, /HttpOnly/);
  assert.match(initial.setCookie, /SameSite=Lax/);
  assert.match(initial.setCookie, /Secure/);
  assert.ok(!JSON.stringify(initial.data).includes('password_hash'));
  assert.equal(initial.data.user.must_change, 1);
  await req('bootstrap', { cookie: initial.cookie, status: 403 });
  await req('users', { cookie: initial.cookie, status: 403 });
  const manager = await change(initial.cookie, 'senha pessoal do gerente');
  await req('session', { cookie: initial.cookie, status: 401 });
  assert.equal((await req('bootstrap', { cookie: manager.cookie })).data.user.role, 'admin');
  assert.equal((await req('users', { cookie: manager.cookie })).data.length, 4);

  const created = await req('users', { cookie: manager.cookie, method: 'POST', status: 201,
    data: { name: 'Representante de teste', email: 'nova@example.com', role: 'partner' } });
  const repEmail = created.data.user.email;
  const repId = created.data.user.id;
  const repInitial = await login(repEmail, created.data.temporaryPassword);
  await req('bootstrap', { cookie: repInitial.cookie, status: 403 });
  const rep = await change(repInitial.cookie, 'senha pessoal representante');
  const repData = (await req('bootstrap', { cookie: rep.cookie, extra: { 'X-Demo-User': '1' } })).data;
  assert.equal(repData.user.id, repId);
  assert.deepEqual([repData.reps, repData.leads, repData.recoveries], [[], [], []]);
  await req('leads/10', { cookie: rep.cookie, status: 404 });
  await req('leads/10', { cookie: rep.cookie, method: 'DELETE', status: 404 });
  await req('users', { cookie: rep.cookie, status: 403 });
  await req('users', { cookie: rep.cookie, method: 'POST', data: {}, status: 403 });
  await req('settings', { cookie: rep.cookie, method: 'PATCH', data: { rate: 0 }, status: 403 });
  await req('settings', { cookie: rep.cookie, method: 'PUT', data: { rate: 0 }, status: 403 });
  await req('settings', { cookie: rep.cookie, status: 403 });
  await req('recoveries/1', { cookie: rep.cookie, method: 'PATCH', data: {}, status: 403 });
  const gestorAccount = await req('users', { cookie: manager.cookie, method: 'POST', status: 201,
    data: { name: 'Gestor externo', email: 'gestor@example.test', role: 'gestor' } });
  const gestorInitial = await login(gestorAccount.data.user.email, gestorAccount.data.temporaryPassword);
  const gestor = await change(gestorInitial.cookie, 'senha pessoal do gestor');
  assert.equal((await req('bootstrap', { cookie: gestor.cookie })).data.leads.length, 12);
  assert.equal((await req('bootstrap', { cookie: gestor.cookie })).data.recoveries.length, 4);
  await req('users', { cookie: gestor.cookie });
  await req('users', { cookie: gestor.cookie, method: 'POST', data: {}, status: 403 });
  assert.equal((await req('settings', { cookie: gestor.cookie })).data.rate, 1000);
  await req('settings', { cookie: gestor.cookie, method: 'PUT', data: { rate: 1200 } });
  assert.equal((await req('settings', { cookie: manager.cookie })).data.rate, 1200);
  assert.equal((await req('bootstrap', { cookie: rep.cookie })).data.rate, 1200);
  await req('reports', { cookie: rep.cookie, status: 403 });
  assert.equal((await req('reports', { cookie: gestor.cookie })).data.conversion.length, 9);
  const csvFile = Buffer.from('\uFEFFNome artístico;E-mail;Tier\nÁgua Viva;water@example.test;B\nAgua Viva;water@example.test;A\nInválido;invalid;A').toString('base64');
  const upload = (cookie, data, status = 201) => req('leads/import', { cookie, method: 'POST', status,
    data: { filename: 'leads.csv', file: csvFile, ...data } });
  await upload(rep.cookie, {}, 403);
  await upload(gestor.cookie, {}, 403);
  await upload(undefined, {}, 401);
  const preview = await upload(manager.cookie, {});
  assert.deepEqual(preview.data.totals, { imported: 1, updated: 0, skipped: 1, failed: 1 });
  const updatePreview = await upload(manager.cookie, { policy: 'update' });
  assert.deepEqual(updatePreview.data.totals, { imported: 1, updated: 1, skipped: 0, failed: 1 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM leads WHERE email = 'water@example.test'").get().n, 0);
  const imported = await upload(manager.cookie, { commit: true, policy: 'update' });
  assert.deepEqual(imported.data.totals, { imported: 1, updated: 1, skipped: 0, failed: 1 });
  const saved = db.prepare("SELECT tier, workflow_stage, rep, source FROM leads WHERE email = 'water@example.test'").get();
  assert.deepEqual({ ...saved }, { tier: 'A', workflow_stage: 'prospecting', rep: manager.data.user.id, source: 'leads.csv' });
  db.prepare("UPDATE leads SET rep = ?, phone = '123456' WHERE email = 'water@example.test'").run(repId);
  const updateFile = Buffer.from('E-mail;Notas;Telefone;Tier;Partner\nwater@example.test;Nova nota;;;').toString('base64');
  const updatedImport = await upload(manager.cookie, { filename: 'update.csv', file: updateFile, commit: true, policy: 'update', rep: manager.data.user.id, tier: 'B' });
  assert.equal(updatedImport.data.totals.updated, 1);
  assert.deepEqual({ ...db.prepare("SELECT tier, rep, phone, notes, source FROM leads WHERE email = 'water@example.test'").get() },
    { tier: 'A', rep: repId, phone: '123456', notes: 'Nova nota', source: 'leads.csv' });
  for (const [path, method] of [['leads', 'POST'], ['leads/10', 'PATCH'], ['leads/10', 'DELETE'],
    ['leads/10/activity', 'POST'], ['recoveries', 'POST']]) {
    await req(path, { cookie: gestor.cookie, method, data: {}, status: 403 });
  }
  const newLead = await req('leads', { cookie: rep.cookie, method: 'POST', status: 201,
    data: { name: 'Novo contrato', stage: 'splits_confirmed' } });
  const signing = 'leads/' + newLead.data.id + '/signing';
  const decide = (cookie, decision, status, reason) => req(signing, { cookie, method: 'POST', status, data: { decision, reason } });
  await decide(rep.cookie, 'approve', 403);
  await decide(rep.cookie, 'request', 201);
  const changeAssignedRole = () => req('users/' + repId, { cookie: manager.cookie, method: 'PATCH', status: 409,
    data: { name: created.data.user.name, email: repEmail, role: 'gestor' } });
  assert.equal((await changeAssignedRole()).data.code, 'partner_has_assigned_leads');
  await req('leads/' + newLead.data.id, { cookie: manager.cookie, method: 'PATCH', data: { rep: 1 }, status: 409 });
  await decide(gestor.cookie, 'reject', 400);
  await decide(gestor.cookie, 'reject', 201, 'Rever divisão');
  const rejected = (await req('leads/' + newLead.data.id, { cookie: rep.cookie })).data.lead;
  assert.equal(rejected.stage, 'splits_confirmed');
  assert.equal(rejected.signing_reason, 'Rever divisão');
  await decide(rep.cookie, 'request', 201);
  await decide(gestor.cookie, 'approve', 201);
  await decide(gestor.cookie, 'approve', 409);
  const signed = (await req('leads/' + newLead.data.id, { cookie: manager.cookie })).data.lead;
  assert.equal(signed.stage, 'signed');
  assert.equal(signed.commission_rep, repId);
  assert.equal(signed.approved_by, gestorAccount.data.user.id);
  assert.ok(signed.signed_at);
  assert.equal((await req('leads/' + signed.id, { cookie: rep.cookie })).data.lead.commission_owner_name, created.data.user.name);
  await req('leads/' + signed.id, { cookie: manager.cookie, method: 'PATCH', data: { rep: 1 } });
  assert.equal((await req('bootstrap', { cookie: rep.cookie })).data.signedContracts[0].artist, 'Novo contrato');
  await req('leads/' + signed.id, { cookie: rep.cookie, status: 404 });
  assert.equal((await changeAssignedRole()).data.code, 'partner_has_assigned_leads');

  const userPath = 'users/' + repId;
  const profile = { name: 'Partner renomeado', email: repEmail, role: 'partner' };
  await req(userPath, { cookie: rep.cookie, method: 'PATCH', data: profile, status: 403 });
  await req(userPath, { cookie: gestor.cookie, method: 'PATCH', data: profile });
  assert.equal((await req('session', { cookie: rep.cookie })).data.user.name, profile.name);
  const adminPath = 'users/' + manager.data.user.id;
  const ownProfile = { name: 'Bertoni', email, role: 'admin' };
  const reviewerEdit = (path, data, status = 403) => req(path, { cookie: gestor.cookie, method: 'PATCH', data, status });
  await reviewerEdit(userPath, { ...profile, role: 'admin' });
  await reviewerEdit('users/' + gestorAccount.data.user.id, { name: 'Gestor externo', email: gestorAccount.data.user.email, role: 'partner' });
  await reviewerEdit(adminPath, { ...ownProfile, role: 'partner' });
  await reviewerEdit(adminPath, { ...ownProfile, email: 'different-admin@example.test' });
  await reviewerEdit(adminPath, ownProfile, 200);
  await req(adminPath, { cookie: manager.cookie, method: 'PATCH', data: { ...ownProfile, role: 'partner' }, status: 409 });
  await req(adminPath, { cookie: manager.cookie, method: 'PATCH', data: ownProfile });
  assert.equal((await req('session', { cookie: manager.cookie })).data.user.name, 'Bertoni');
  const changedEmail = 'partner-updated@example.test';
  await req(userPath, { cookie: gestor.cookie, method: 'PATCH', data: { ...profile, email: changedEmail } });
  await req('session', { cookie: rep.cookie, status: 401 });
  const reset = await req(userPath + '/reset-password', { cookie: manager.cookie, method: 'POST', data: {} });
  await req('session', { cookie: rep.cookie, status: 401 });
  const resetInitial = await login(changedEmail, reset.data.temporaryPassword);
  await req(userPath, { cookie: manager.cookie, method: 'PATCH', data: { active: false } });
  await req('session', { cookie: resetInitial.cookie, status: 401 });
  await login(changedEmail, reset.data.temporaryPassword, 401);

  const promotionProfile = { name: 'Partner promovido', email: 'promotion@example.test', role: 'partner' };
  const promotionAccount = await req('users', { cookie: manager.cookie, method: 'POST', status: 201, data: promotionProfile });
  const promotionId = promotionAccount.data.user.id;
  const promotionLead = await req('leads', { cookie: manager.cookie, method: 'POST', status: 201,
    data: { name: 'Lead do Partner promovido', rep: promotionId } });
  const promoted = await req('users/' + promotionId, { cookie: manager.cookie, method: 'PATCH',
    data: { ...promotionProfile, role: 'admin' } });
  assert.equal(promoted.data.user.role, 'admin');
  assert.equal((await req('leads/' + promotionLead.data.id, { cookie: manager.cookie })).data.lead.rep, promotionId);

  for (let i = 0; i < 5; i++) await login('ninguém@example.com', 'incorreta', 401);
  await login('ninguém@example.com', 'incorreta', 429);
  const path = { method: 'POST', data: { email: 'ninguém@example.com', password: 'incorreta' } };
  await req('login', { ...path, status: 401, extra: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.1' } });
  for (let i = 0; i < 4; i++) {
    await req('login', { ...path, status: 401, extra: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.1' } });
  }
  await req('login', { ...path, status: 429, extra: { 'X-Forwarded-For': '198.51.100.3, 203.0.113.1' } });
  await req('login', { ...path, status: 401, extra: { 'X-Forwarded-For': '203.0.113.1, 203.0.113.2' } });
  const expiredSession = await login(email, 'senha pessoal do gerente');
  db.prepare('UPDATE sessions SET expires_at = 0 WHERE token_hash IN (SELECT token_hash FROM sessions ORDER BY expires_at DESC LIMIT 1)').run();
  await req('session', { cookie: expiredSession.cookie, status: 401 });
  const loggedOut = await req('logout', { cookie: manager.cookie, method: 'POST', data: {} });
  assert.match(loggedOut.setCookie, /Max-Age=0/);
  await req('session', { cookie: manager.cookie, status: 401 });
});

test('bootstrap de um segundo banco não sobrescreve credenciais já existentes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handa-auth-'));
  const file = join(dir, 'initial-credentials.txt');
  const first = openDb(':memory:');
  const second = openDb(':memory:');
  t.after(() => {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(bootstrapManager(first, file, 'first@example.com'), file);
  const alternate = bootstrapManager(second, file, 'second@example.com');
  assert.ok(alternate.startsWith(file + '.'));
  assert.match(readFileSync(file, 'utf8'), /^E-mail: first@example\.com\n/);
  assert.match(readFileSync(alternate, 'utf8'), /^E-mail: second@example\.com\n/);
  assert.equal(statSync(alternate).mode & 0o777, 0o600);
});
