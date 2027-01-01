import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb, viewLead } from '../src/db.mjs';
import { commission, formatDateEntry, parseDateEntry, parseUSD, stages } from '../src/domain.mjs';
import { importLeads } from '../src/import-leads.mjs';
import { resetProspection } from '../scripts/reset-prospection.mjs';

test('calcula 10% sobre royalties recuperados e arredonda centavos', () => {
  assert.equal(commission(1_000_000), 100_000);
  assert.equal(commission(1_000_000, 1250), 125_000);
  assert.equal(commission(5), 1);
  assert.equal(commission(4), 0);
});

test('converte valores em dólar com vírgula ou ponto sem aceitar reais', () => {
  for (const value of ['1.234,56', '1234,56', '1234.56', 'US$ 1.234,56', '$1234.56', 'US$ 1,234.56']) assert.equal(parseUSD(value), 123456);
  assert.equal(parseUSD('4250,75'), 425075);
  assert.equal(parseUSD('9.999.999.999,99'), 999999999999);
  assert.equal(parseUSD(''), null);
  for (const value of ['R$ 50', '50 BRL', '50 reais']) assert.throws(() => parseUSD(value), /Informe valores em dólares/);
  assert.throws(() => parseUSD('10.000.000.000,01'), /até US\$/);
  assert.throws(() => parseUSD('1234,567'), /duas casas/);
});

test('mostra datas com dia primeiro e converte para o formato da API', () => {
  assert.equal(formatDateEntry('12072099'), '12/07/2099');
  assert.equal(parseDateEntry('12/07/2099'), '2099-07-12');
  assert.equal(parseDateEntry(''), null);
  assert.throws(() => parseDateEntry('12/07'), /dd\/mm\/aaaa/);
});

test('API: escopo por perfil, ciclo de leads, histórico e comissões', async t => {
  const db = openDb(':memory:', { demo: true });
  const password = 'credencial de teste';
  const accounts = [1, 2, 3].map(id => [id, 'perfil' + id + '@example.com']);
  const configure = db.prepare('UPDATE users SET email = ?, active = 1, must_change = 0, password_hash = ? WHERE id = ?');
  for (const [id, email] of accounts) configure.run(email, hashPassword(password), id);
  const server = createApp(db).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/';
  const cookies = new Map();
  for (const [id, email] of accounts) {
    const response = await fetch(base + 'login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }) });
    assert.equal(response.status, 200);
    cookies.set(id, response.headers.get('set-cookie').split(';')[0]);
  }
  async function req(path, { user = 1, method = 'GET', data, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { Cookie: cookies.get(user) ?? '', 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  }
  await req('bootstrap', { user: 999, status: 401 });
  const unauthorized = await fetch(base + 'bootstrap', { headers: { 'Accept-Language': 'es-MX' } });
  assert.equal(unauthorized.headers.get('content-language'), 'es');
  assert.deepEqual(await unauthorized.json(), { error: 'Inicia sesión para acceder al CRM.', code: 'authentication_required' });
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'it' }, status: 400 });
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'en' } });
  assert.equal((await req('session', { user: 2 })).user.locale, 'en');
  assert.equal((await req('users', { user: 2, status: 403 })).error, 'Only managers can perform this action.');
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'pt-BR' } });
  assert.equal((await req('users')).length, 4);
  const manager = await req('bootstrap');
  assert.equal(manager.rate, 1000);
  assert.deepEqual(stages.map(([, label]) => label), ['Prospecção', 'Verificação feita', 'Splits confirmados',
    'Contrato assinado', 'Registro/claim', 'Valor recuperado', 'Pago ao artista', 'Comissão paga', 'Perdido']);
  const camila = await req('bootstrap', { user: 2 });
  const moneyPath = 'leads/' + camila.leads[0].id;
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'en' } });
  await req(moneyPath, { user: 2, method: 'PATCH', data: { estimate: '1,234' } });
  assert.equal((await req(moneyPath, { user: 2 })).lead.estimate, 123400);
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'es' } });
  const ambiguous = await req(moneyPath, { user: 2, method: 'PATCH', data: { estimate: '1,234' }, status: 400 });
  assert.equal(ambiguous.code, 'ambiguous_dollar_amount');
  assert.match(ambiguous.error, /usa 1\.234 o 1234/);
  await req('locale', { user: 2, method: 'PATCH', data: { locale: 'pt-BR' } });
  assert.ok(camila.leads.length > 0 && camila.leads.length < manager.leads.length);
  assert.ok(camila.leads.every(l => l.rep === 2));
  assert.ok(camila.recoveries.every(r => !Object.hasOwn(r, 'rep') && !Object.hasOwn(r, 'rate')));
  assert.ok(camila.recoveries.some(r => r.amount === undefined && r.commission === 100_000));
  const legacyPaid = camila.recoveries.find(row => row.status === 'paid');
  assert.equal(legacyPaid.paid_on, null);
  await req('recoveries/' + legacyPaid.id, { method: 'PATCH', data: manager.recoveries.find(row => row.id === legacyPaid.id) });
  const { id } = await req('leads', { user: 3, method: 'POST', data: { name: 'Artista fictício', estimate: 50000 }, status: 201 });
  const path = 'leads/' + id;
  const partnerDuplicate = await req('leads', { user: 2, method: 'POST', data: { name: 'Artísta fictício', force: true }, status: 409 });
  assert.equal(partnerDuplicate.code, 'duplicate_lead');
  assert.equal(partnerDuplicate.existing, undefined);
  const adminWarning = await req('leads', { method: 'POST', data: { name: 'Artísta fictício', rep: 2 }, status: 409 });
  assert.equal(adminWarning.existing.id, id);
  await req(path, { user: 2, status: 404 });
  await req(path, { user: 2, method: 'PATCH', data: { next_contact: '2026-03-01' }, status: 404 });
  await req(path, { user: 3, method: 'PATCH', data: { rep: 2 }, status: 403 });
  await req('recoveries', { method: 'POST', data: { lead: id, amount: 1000 }, status: 400 });
  await req(path, { user: 3, method: 'PATCH', data: { stage: 'signed' }, status: 403 });
  await req(path, { method: 'PATCH', data: { stage: 'signed', artist: 'Nome de palco' } });
  await req(path + '/activity', { user: 3, method: 'POST', data: { note: 'Contrato conferido.' }, status: 201 });
  const detail = await req(path);
  assert.equal(detail.lead.artist, 'Nome de palco');
  assert.deepEqual(detail.activity.map(a => a.body).slice(0, 2), ['Contrato conferido.', 'Prospecção → Contrato assinado']);
  await req(path, { user: 3, method: 'PATCH', data: { next_contact: '2026-02-30' }, status: 400 });
  await req(path, { method: 'PATCH', data: { stage: 'claim', ipi: '00123456789', society: 'UBC',
    next_contact: '2026-03-01', contact_note: 'Confirmar os documentos' } });
  const updated = (await req(path)).lead;
  assert.equal(updated.stage, 'claim');
  assert.equal(updated.ipi, '00123456789');
  assert.equal(updated.society, 'UBC');
  assert.equal(updated.next_contact, '2026-03-01');
  assert.equal(updated.contact_note, 'Confirmar os documentos');
  assert.equal(db.prepare('SELECT stage FROM leads WHERE id = ?').get(id).stage, 'signed');
  const payout = { lead: id, amount: 1_000_000, status: 'pending', recovered: '2024-02-01', due: '2024-03-01' };
  await req('recoveries', { method: 'POST', user: 3, data: payout, status: 403 });
  await req('recoveries', { method: 'POST', data: { ...payout, due: '2026-02-30' }, status: 400 });
  await req('recoveries', { method: 'POST', data: { ...payout, recovered: '2099-07-12', due: null, status: 'paid' }, status: 400 });
  await req('recoveries', { method: 'POST', data: { ...payout, due: '2024-01-31' }, status: 400 });
  assert.match((await req('recoveries', { method: 'POST', data: { ...payout, status: 'expected' }, status: 400 })).error,
    /Use Pendente ou Pago/);
  const { id: forecast } = await req('recoveries', { method: 'POST', data: { ...payout, recovered: null, status: 'expected' }, status: 201 });
  assert.equal((await req(path)).lead.stage, 'claim');
  const { id: recovery } = await req('recoveries', { method: 'POST', data: payout, status: 201 });
  assert.equal((await req(path)).lead.stage, 'recovered');
  await req('settings', { method: 'PATCH', data: { partner_sourced_pct: 1250, handa_fee_pct: 2100, handa_supplied_pct: 850 } });
  const { latam_rates } = await req('settings');
  await req('settings', { method: 'PATCH', data: { latam_rates: { ...latam_rates, sourced_partner: 850, crm_partner: 650 } } });
  const paid = { ...payout, status: 'paid' };
  const recoveryPath = 'recoveries/' + recovery;
  await req(recoveryPath, { method: 'PATCH', data: paid, status: 400 });
  await req(recoveryPath, { method: 'PATCH', data: { ...paid, paid_on: '2099-07-12' }, status: 400 });
  await req(recoveryPath, { method: 'PATCH', data: { ...paid, paid_on: '2024-03-01', payment_reference: 'TED-001' } });
  const repeatedPayment = { ...paid, paid_on: '2024-03-01', payment_reference: 'TED-001', force: true };
  assert.match((await req('recoveries', { method: 'POST', data: repeatedPayment, status: 409 })).error, /referência de transação/);
  assert.equal((await req('recoveries', { method: 'POST', data: payout, status: 409 })).duplicateReceipt, true);
  await req(recoveryPath, { method: 'PATCH', data: repeatedPayment });
  const { id: newRecovery } = await req('recoveries', { method: 'POST', data: { ...payout, force: true }, status: 201 });
  assert.equal((await req(path)).lead.stage, 'recovered');
  const rafael = await req('bootstrap', { user: 3 });
  assert.equal(rafael.recoveries.find(r => r.id === recovery).commission, 80_000);
  assert.equal(rafael.recoveries.find(r => r.id === recovery).fee_pct, undefined);
  assert.equal(rafael.recoveries.find(r => r.id === recovery).status, 'paid');
  assert.equal(rafael.recoveries.find(r => r.id === recovery).paid_on, '2024-03-01');
  assert.equal(rafael.recoveries.find(r => r.id === recovery).payment_reference, undefined);
  assert.equal(rafael.recoveries.find(r => r.id === newRecovery).commission, 85_000);
  assert.equal(rafael.recoveries.find(r => r.id === newRecovery).fee_pct, undefined);
  const { id: transferred } = await req('leads', { method: 'POST', data: { name: 'Artista reatribuído', rep: 2 } , status: 201 });
  const transferPath = 'leads/' + transferred;
  assert.equal((await req(transferPath)).lead.origin, 'handa');
  await req(transferPath, { method: 'PATCH', data: { rep: 3 } });
  assert.equal((await req(transferPath)).lead.commission_rep, null);
  await req(transferPath + '/handa-route', { method: 'PATCH', data: { route: 'handoff', partner: 3 } });
  await req(transferPath, { method: 'PATCH', data: { stage: 'signed' } });
  assert.equal((await req(transferPath)).lead.commission_rep, 3);
  const originalReceipt = { ...payout, lead: transferred, amount: 10000, status: 'paid', paid_on: '2024-03-01', payment_reference: 'Contrato 3' };
  await req('recoveries', { method: 'POST', data: originalReceipt, status: 201 });
  assert.equal(db.prepare('SELECT rate FROM recoveries WHERE lead = ?').get(transferred).rate, 650);
  await req(transferPath, { method: 'PATCH', data: { rep: 2 } });
  await req('recoveries', { method: 'POST', data: { ...originalReceipt, amount: 20000, payment_reference: 'Contrato 4' }, status: 201 });
  assert.equal((await req(transferPath)).lead.commission_rep, 3);
  await req(transferPath, { user: 3, status: 404 });
  const followUp = await req(transferPath, { user: 2 });
  assert.equal('commission_rep' in followUp.lead, false);
  assert.deepEqual(followUp.recoveries, []);
  assert.equal(followUp.can_delete, false);
  assert.ok(!(await req('bootstrap', { user: 2 })).recoveries.some(row => row.lead === transferred));
  const signingRep = await req('bootstrap', { user: 3 });
  assert.deepEqual(signingRep.recoveries.filter(row => row.limited).map(({ limited, artist, amount, commission, rate }) =>
    ({ limited, artist, amount, commission, rate })), [
    { limited: true, artist: 'Artista reatribuído', amount: undefined, commission: 650, rate: undefined },
    { limited: true, artist: 'Artista reatribuído', amount: undefined, commission: 1300, rate: undefined },
  ]);
  assert.equal(signingRep.commissionTotals.paid, 81950);
  await req('recoveries/' + newRecovery, { method: 'PATCH', data: { ...paid, paid_on: '2024-03-01' } });
  assert.equal((await req(path)).lead.stage, 'recovered');
  await req('recoveries/' + forecast, { method: 'PATCH', data: { ...paid, amount: 500000, paid_on: '2024-03-01' } });
  const commissionPaid = await req(path);
  assert.equal(commissionPaid.lead.stage, 'commission_paid');
  assert.equal(commissionPaid.lead.commission_rep, 3);
  assert.deepEqual(commissionPaid.activity.filter(row => row.body.startsWith('Etapa atualizada automaticamente:')).map(row => row.body), [
    'Etapa atualizada automaticamente: Valor recuperado → Comissão paga',
    'Etapa atualizada automaticamente: Registro/claim → Valor recuperado',
  ]);
  await req('recoveries/' + forecast, { method: 'PATCH', data: { ...payout, amount: 500000 } });
  assert.equal((await req(path)).lead.stage, 'commission_paid');
  await req('recoveries', { method: 'POST', data: { ...payout, amount: 700000 }, status: 201 });
  const withNewInstallment = await req(path);
  assert.equal(withNewInstallment.lead.stage, 'recovered');
  assert.equal(withNewInstallment.lead.commission_rep, 3);
  assert.equal(withNewInstallment.activity[0].body, 'Etapa atualizada automaticamente: Comissão paga → Valor recuperado');
  const managerReceipts = (await req('bootstrap')).recoveries.filter(row => row.lead === transferred);
  assert.deepEqual(managerReceipts.map(row => row.rep), [null, null]);
  assert.deepEqual(managerReceipts.map(row => row.split.find(slice => slice.role === 'partner').user), [3, 3]);
  const { id: reSigned } = await req('leads', { method: 'POST', data: { name: 'Artista com novo contrato', rep: 2, stage: 'signed' }, status: 201 });
  await req('leads/' + reSigned, { method: 'PATCH', data: { rep: 3, stage: 'prospecting' } });
  assert.equal((await req('leads/' + reSigned)).lead.commission_rep, null);
  await req('leads/' + reSigned, { method: 'PATCH', data: { stage: 'claim' } });
  assert.equal((await req('leads/' + reSigned)).lead.commission_rep, 3);
  await req(path, { method: 'PATCH', data: { stage: 'prospecting' }, status: 409 });
  await req(path, { method: 'PATCH', data: { stage: 'artist_paid' } });
  await req(path, { method: 'DELETE', status: 409 });
  const { id: disposable } = await req('leads', { method: 'POST', data: { name: 'Exemplo descartável', rep: 2 }, status: 201 });
  await req('leads/' + disposable, { user: 2, method: 'DELETE' });
  await req('leads/' + disposable, { status: 404 });
  const leadsPath = 'leads';
  const existing = { name: 'João Teste', email: 'joao@exemplo.com', rep: 2 };
  const { id: duplicateId } = await req(leadsPath, { method: 'POST', data: existing, status: 201 });
  await req(leadsPath, { method: 'POST', data: { name: 'Inválido', email: 'joao', rep: 2 }, status: 400 });
  const duplicate = await req(leadsPath, { method: 'POST', data: { ...existing, name: ' JOAO TESTE ', email: '' }, status: 409 });
  assert.deepEqual(duplicate.existing, { id: duplicateId, name: existing.name });
  const sameEmail = { ...existing, name: 'Outra grafia', email: 'JOAO@exemplo.com' };
  await req(leadsPath, { method: 'POST', data: sameEmail, status: 409 });
  await req(leadsPath, { method: 'POST', data: { ...sameEmail, force: true }, status: 201 });
});

test('migração preserva dados e funciona com gravações do servidor anterior', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handa-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'handoff.db');
  const previous = openDb(path, { demo: true });
  t.after(() => previous.close());
  previous.exec(`
    DROP TRIGGER leads_legacy_stage_changed;
    ALTER TABLE leads DROP COLUMN ipi;
    ALTER TABLE leads DROP COLUMN society;
    ALTER TABLE leads DROP COLUMN workflow_stage;
    ALTER TABLE leads DROP COLUMN is_demo;
    ALTER TABLE leads DROP COLUMN commission_rep;
    ALTER TABLE leads DROP COLUMN commission_role;
    ALTER TABLE recoveries DROP COLUMN paid_on;
    ALTER TABLE recoveries DROP COLUMN payment_reference;
    UPDATE leads SET notes = 'Nota anterior' WHERE id = 8;
    UPDATE leads SET notes = 'Outra nota' || char(10) || 'Grupo / nicho: Tier 3 · Pop', spreadsheet_rank = '' WHERE id = 9;
    UPDATE leads SET notes = 'Grupo / nicho: G2', spreadsheet_rank = 'G1' WHERE id = 10;
    UPDATE settings SET rate = 1250;
  `);
  const before = previous.prepare('SELECT id, name, notes, estimate, rep, stage FROM leads ORDER BY id').all();
  const activity = previous.prepare('SELECT * FROM activity ORDER BY id').all();
  const recoveries = previous.prepare('SELECT * FROM recoveries ORDER BY id').all();
  const db = openDb(path);
  t.after(() => db.close());
  assert.deepEqual(db.prepare('SELECT id, name, notes, estimate, rep, stage FROM leads ORDER BY id').all(), before);
  assert.deepEqual(db.prepare('SELECT * FROM activity ORDER BY id').all(), activity);
  assert.deepEqual(db.prepare('SELECT * FROM recoveries ORDER BY id').all().map(row => ({ ...row })),
    recoveries.map(row => ({ ...row, paid_on: null, payment_reference: null })));
  assert.equal(db.prepare('SELECT rate FROM settings').get().rate, 1250);
  const lead = id => viewLead(db.prepare('SELECT * FROM leads WHERE id = ?').get(id));
  assert.equal(lead(8).legacyStage, 'Proposta enviada');
  assert.equal(lead(8).stage, 'prospecting');
  assert.equal(lead(8).ipi, '');
  assert.equal(lead(8).is_demo, 1);
  assert.equal(lead(9).spreadsheet_rank, 'Tier 3');
  assert.equal(lead(10).spreadsheet_rank, 'G1');
  assert.equal(lead(10).stage, 'signed');
  assert.equal(lead(10).commission_rep, lead(10).rep);
  const roleSnapshot = conn => conn.prepare('SELECT commission_role FROM leads WHERE id = 10').get().commission_role;
  assert.equal(roleSnapshot(db), 'partner');
  db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(lead(10).rep);
  const migratedAgain = openDb(path);
  assert.equal(roleSnapshot(migratedAgain), 'partner');
  migratedAgain.close();
  assert.equal(lead(12).stage, 'lost');
  db.exec("UPDATE leads SET stage = 'signed', workflow_stage = 'claim' WHERE id = 8");
  previous.exec("UPDATE leads SET notes = 'Editado na versão anterior' WHERE id = 8");
  assert.equal(lead(8).stage, 'claim');
  previous.exec("UPDATE leads SET stage = 'lost' WHERE id = 8");
  assert.equal(lead(8).stage, 'lost');
  const reopened = new DatabaseSync(path);
  assert.equal(reopened.prepare('SELECT notes FROM leads WHERE id = 8').get().notes, 'Editado na versão anterior');
  reopened.close();
});

test('importa sem duplicar e atribui artistas ao gerente, sem marcar como demo', t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM users').get().total, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM leads').get().total, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM recoveries').get().total, 0);
  const source = '50 Targets Brasil';
  const row = { name: 'Artista de Exemplo', email: 'booking@example.com', notes: 'Dados da planilha.\nGrupo / nicho: Tier 2 · Produtor', tier: 'A' };
  assert.deepEqual(importLeads(db, source, [row]), { source, imported: 1, duplicates: 0 });
  assert.deepEqual(importLeads(db, source, [{ name: ' ARTÍSTA DE EXEMPLO ' }]), { source, imported: 0, duplicates: 1 });
  const result = viewLead(db.prepare('SELECT * FROM leads WHERE source = ?').get(source));
  assert.equal(result.name, row.name);
  assert.equal(result.email, row.email);
  assert.equal(result.notes, row.notes);
  assert.equal(result.rep, 1);
  assert.equal(result.stage, 'prospecting');
  assert.equal(result.tier, 'A');
  assert.equal(result.spreadsheet_rank, 'Tier 2');
  assert.equal(result.is_demo, 0);
});

test('limpa somente a demonstração após confirmar os tiers de todas as origens', t => {
  const db = openDb(':memory:', { demo: true });
  t.after(() => db.close());
  const brasil = '50 Targets Brasil';
  const emerging = '50 Targets Emergentes Brasil';
  importLeads(db, brasil, [{ name: 'Primeiro artista real', notes: 'Grupo / nicho: Tier 1 · Produtor' }]);
  importLeads(db, emerging, [{ name: 'Segundo artista real' }]);
  db.exec("UPDATE leads SET notes = 'Grupo / nicho: Tier 2' WHERE source = '50 Targets Brasil'");
  db.exec("UPDATE leads SET stage = 'signed', workflow_stage = 'signed' WHERE is_demo = 0");
  db.exec("UPDATE users SET email = 'preservar@example.test', active = 1, must_change = 0, password_hash = 'teste' WHERE id = 2");
  db.exec("INSERT INTO sessions VALUES ('demo-session', 2, 99999)");
  db.exec("UPDATE leads SET contact_note = 'Demo note' WHERE is_demo = 1");
  db.prepare('INSERT INTO content_translations VALUES (?, ?, ?)').run(createHash('sha256').update('Demo note').digest('hex'), 'en', 'Demo note');
  assert.throws(() => resetProspection(db, { [brasil]: 'A' }, 1), /Falta o mapeamento/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads WHERE is_demo = 1').get().n, 12);
  const result = resetProspection(db, { [brasil]: { 'Tier 1': 'A' }, [emerging]: 'B' }, 1);
  assert.deepEqual(result.leads.map(row => ({ ...row })), [
    { tier: 'A', stage: 'prospecting', total: 1 }, { tier: 'B', stage: 'prospecting', total: 1 },
  ]);
  assert.deepEqual(result.users.map(row => ({ ...row })), [{ role: 'admin', total: 1 }, { role: 'partner', total: 1 }]);
  assert.deepEqual(db.prepare('SELECT spreadsheet_rank FROM leads ORDER BY tier').all().map(row => row.spreadsheet_rank), ['Tier 1', null]);
  assert.deepEqual(result.retainedDemoUsers, ['Camila Torres']);
  assert.equal(result.recoveries, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM content_translations').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE body LIKE 'Artista importado de %'").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE event = 'spreadsheet_public_artist'").get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
});
