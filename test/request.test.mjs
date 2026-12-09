import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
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
