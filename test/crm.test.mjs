import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { openDb } from '../src/db.mjs';
import { commission } from '../src/domain.mjs';

test('calcula 10% sobre royalties recuperados e arredonda centavos', () => {
  assert.equal(commission(1_000_000), 100_000);
  assert.equal(commission(1_000_000, 1250), 125_000);
  assert.equal(commission(5), 1);
  assert.equal(commission(4), 0);
});

test('API: escopo por perfil, ciclo de leads, histórico e comissões', async t => {
  const db = openDb(':memory:');
  const server = createApp(db).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  async function req(path, { user = 1, method = 'GET', data, status = 200 } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method,
      headers: { 'X-Demo-User': user, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const json = await response.json();
    assert.equal(response.status, status, JSON.stringify(json));
    return json;
  }
  await req('bootstrap', { user: 999, status: 403 });
  assert.equal((await req('users')).length, 4);
  const manager = await req('bootstrap');
  assert.equal(manager.rate, 1000);
  const camila = await req('bootstrap', { user: 2 });
  assert.ok(camila.leads.length > 0 && camila.leads.length < manager.leads.length);
  assert.ok(camila.leads.every(l => l.rep === 2));
  assert.ok(camila.recoveries.every(r => r.rep === 2));
  assert.ok(camila.recoveries.some(r => r.amount === 1_000_000 && r.commission === 100_000));
  const { id } = await req('leads', { user: 3, method: 'POST', data: { name: 'Artista fictício', estimate: 50000 }, status: 201 });
  const path = 'leads/' + id;
  await req(path, { user: 2, status: 404 });
  await req(path, { user: 3, method: 'PATCH', data: { rep: 2 }, status: 403 });
  await req('recoveries', { method: 'POST', data: { lead: id, amount: 1000 }, status: 400 });
  await req(path, { user: 3, method: 'PATCH', data: { stage: 'signed', artist: 'Nome de palco' } });
  await req(path + '/activity', { user: 3, method: 'POST', data: { note: 'Contrato conferido.' }, status: 201 });
  const detail = await req(path);
  assert.equal(detail.lead.artist, 'Nome de palco');
  assert.deepEqual(detail.activity.map(a => a.body).slice(0, 2), ['Contrato conferido.', 'Novo lead → Contrato assinado']);
  const payout = { lead: id, amount: 1_000_000, status: 'pending', recovered: '2026-02-01', due: '2026-03-01' };
  await req('recoveries', { method: 'POST', user: 3, data: payout, status: 403 });
  await req('recoveries', { method: 'POST', data: { ...payout, due: '2026-02-30' }, status: 400 });
  const { id: recovery } = await req('recoveries', { method: 'POST', data: payout, status: 201 });
  await req('settings', { method: 'PATCH', data: { rate: 1250 } });
  await req('recoveries/' + recovery, { method: 'PATCH', data: { ...payout, status: 'paid' } });
  const { id: newRecovery } = await req('recoveries', { method: 'POST', data: payout, status: 201 });
  const rafael = await req('bootstrap', { user: 3 });
  assert.equal(rafael.recoveries.find(r => r.id === recovery).commission, 100_000);
  assert.equal(rafael.recoveries.find(r => r.id === recovery).status, 'paid');
  assert.equal(rafael.recoveries.find(r => r.id === newRecovery).commission, 125_000);
  await req(path, { method: 'DELETE', status: 409 });
  const { id: disposable } = await req('leads', { method: 'POST', data: { name: 'Exemplo descartável', rep: 2 }, status: 201 });
  await req('leads/' + disposable, { user: 2, method: 'DELETE' });
  await req('leads/' + disposable, { status: 404 });
});
