import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';

async function start(t, options) {
  const db = openDb(':memory:');
  const server = createApp(db, options).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  return { db, base: 'http://127.0.0.1:' + server.address().port };
}

async function chunked(url, chunks) {
  const req = request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const response = once(req, 'response').then(async ([res]) => {
    let text = '';
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode, data: JSON.parse(text) };
  });
  for (const chunk of chunks) {
    req.write(chunk);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  req.end();
  return response;
}

test('preserva caracteres de login divididos entre chunks HTTP', async t => {
  const { db, base } = await start(t);
  const email = 'joão@example.com';
  const password = 'senha exclusiva do teste';
  db.prepare('UPDATE users SET email = ?, password_hash = ?, active = 1 WHERE id = 1').run(email, hashPassword(password));
  const payload = Buffer.from(JSON.stringify({ email, password }));
  const cut = payload.indexOf(Buffer.from('ã')) + 1;
  const { status, data } = await chunked(base + '/api/login', [payload.subarray(0, cut), payload.subarray(cut)]);
  assert.equal(status, 200);
  assert.equal(data.user.email, email);
});

test('rejeita corpos grandes em bytes, inclusive sem Content-Length', async t => {
  const { base } = await start(t, { maxBodyBytes: 32 });
  const payload = JSON.stringify({ note: 'ã'.repeat(15) });
  assert.ok(payload.length < 32 && Buffer.byteLength(payload) > 32);
  const res = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
  });
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /tamanho da solicitação/);
  const streamed = await chunked(base + '/api/login', [Buffer.from(payload.slice(0, 15)), Buffer.from(payload.slice(15))]);
  assert.equal(streamed.status, 413);
});

test('aplica cabeçalhos de segurança e limita API por IP sem confiar no cabeçalho por padrão', async t => {
  const { base } = await start(t, { trustProxy: false });
  const notFound = await fetch(base + '/inexistente');
  assert.equal(notFound.status, 404);
  assert.match(notFound.headers.get('content-security-policy'), /default-src 'self'; frame-ancestors 'none'/);
  assert.equal(notFound.headers.get('x-frame-options'), 'DENY');
  assert.equal(notFound.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(notFound.headers.get('referrer-policy'), 'same-origin');
  await notFound.json();
  for (let i = 0; i < 301; i++) {
    const response = await fetch(base + '/api/session', { headers: { 'X-Forwarded-For': '198.51.100.' + (i % 200 + 1) } });
    assert.equal(response.status, i < 300 ? 401 : 429);
    const { error } = await response.json();
    if (i === 300) assert.match(error, /Muitas solicitações/);
  }
});
