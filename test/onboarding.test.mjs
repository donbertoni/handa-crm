import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { decodePDFRawStream, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb } from '../src/db.mjs';
import { validCpf } from '../src/onboarding.mjs';

const password = 'synthetic fixture password';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=';
async function pdfFixture(title, pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage().drawText(title, { x: 40, y: 500 });
  return Buffer.from(await doc.save()).toString('base64');
}

test('onboarding gates the signable agreement and scopes review, activation and evidence', async t => {
  const db = openDb(':memory:');
  const hash = hashPassword(password);
  db.prepare("UPDATE users SET email = 'admin@example.test', password_hash = ?, active = 1, must_change = 0 WHERE id = 1").run(hash);
  for (const role of ['gestor', 'partner']) db.prepare('INSERT INTO users (name, role, email, password_hash, active, must_change) VALUES (?, ?, ?, ?, 1, 0)')
    .run(role, role, role + '@example.test', hash);
  const server = createApp(db).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const req = async (path, method = 'GET', cookie, data, status = 200) => {
    const response = await fetch(url + '/api/' + path, { method,
      headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en', ...(cookie ? { Cookie: cookie } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}) });
    const result = await response.json();
    assert.equal(response.status, status, path + ': ' + JSON.stringify(result));
    return { ...result, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  const login = async (email, pass = password) => (await req('login', 'POST', null, { email, password: pass })).cookie;
  const admin = await login('admin@example.test'), gestor = await login('gestor@example.test'), outsider = await login('partner@example.test');
  const upload = async (kind, label) => req('documents/versions', 'POST', gestor, { kind, label, pdf: await pdfFixture(label) });
  const playbook = await upload('playbook', 'Playbook');
  await upload('artist_contract_template', 'Artist reference');
  await req('documents/versions', 'POST', outsider, { kind: 'partner_agreement', label: 'Forbidden', pdf: 'bad' }, 403);
  const invite = async () => (await req('documents/invites', 'POST', gestor, { days: 4 })).code;
  const code = await invite();
  assert.equal(db.prepare('SELECT code_hash FROM onboarding_invites').get().code_hash, createHash('sha256').update(code).digest('hex'));
  const opened = await req('onboarding/open', 'POST', null, { code });
  assert.equal(opened.playbook.id, playbook.id);
  assert.equal(opened.agreement, null);
  await req('onboarding/submit', 'POST', null, { code, method: 'native' }, 409);
  const agreementBody = { kind: 'partner_agreement', label: 'Partner agreement (synthetic)', pdf: await pdfFixture('Partner agreement') };
  const agreement = await req('documents/versions', 'POST', gestor, agreementBody);
  assert.equal((await req('onboarding/open', 'POST', null, { code })).agreement.id, agreement.id);
  const input = { code, agreement: agreement.id, playbook: playbook.id, name: 'Test Partner', cpf: '529.982.247-25',
    email: 'new@example.test', phone: '+55 00 00000-0000', accepted: true, method: 'native', signature: png };
  assert.ok(validCpf('52998224725'));
  assert.ok(!validCpf('11111111111'));
  await req('onboarding/submit', 'POST', null, { ...input, cpf: '000.000.000-00' }, 400);
  const submitted = await req('onboarding/submit', 'POST', null, input);
  assert.match(submitted.receipt, /^[a-f0-9]{64}$/);
  await req('onboarding/open', 'POST', null, { code }, 404);
  const staff = await req('documents', 'GET', gestor);
  assert.equal(staff.submissions.length, 1);
  assert.ok(!JSON.stringify(staff.invites).includes(code));
  const item = 'documents/submissions/' + staff.submissions[0].id;
  await req(item, 'GET', outsider, null, 404);
  const evidence = await req(item, 'GET', gestor);
  assert.equal(evidence.receipt.documentSha256, agreement.sha256);
  assert.equal(evidence.receipt.hash, submitted.receipt);
  assert.equal(evidence.pdfSha256, createHash('sha256').update(Buffer.from(evidence.pdf, 'base64')).digest('hex'));
  assert.equal((await PDFDocument.load(Buffer.from(evidence.pdf, 'base64'))).getPageCount(), 2);
  await req(item, 'PATCH', gestor, { decision: 'approve' });
  await req(item, 'PATCH', gestor, { decision: 'activate' }, 403);
  const { temporaryPassword } = await req(item, 'PATCH', admin, { decision: 'activate' });
  const activated = await login(input.email, temporaryPassword);
  const { cookie } = await req('change-password', 'POST', activated, { password });
  assert.equal((await req('documents', 'GET', cookie)).submissions.length, 1);
  assert.equal((await req(item, 'GET', cookie)).pdfSha256, evidence.pdfSha256);
  assert.equal((await req('documents/versions/' + agreement.id, 'GET', cookie)).sha256, agreement.sha256);

  const gov = { ...input, email: 'gov@example.test', code: await invite(), method: 'gov' };
  await req('onboarding/submit', 'POST', null, { ...gov, pdf: await pdfFixture('external') }, 409);
  const prepared = await req('onboarding/prepare', 'POST', null, gov);
  assert.match(prepared.reference, /^[a-f0-9]{24}$/);
  await req('onboarding/submit', 'POST', null, { ...gov, pdf: prepared.pdf }, 400);
  const differentPdf = Buffer.concat([Buffer.from(await pdfFixture('synthetic uploaded PDF'), 'base64'),
    Buffer.from('\n%' + ' '.repeat(Buffer.from(prepared.pdf, 'base64').length) + '\n')]);
  assert.ok(differentPdf.length > Buffer.from(prepared.pdf, 'base64').length);
  await req('onboarding/submit', 'POST', null, { ...gov, pdf: differentPdf.toString('base64') });
  const pending = (await req('documents', 'GET', gestor)).submissions.find(row => row.method === 'gov');
  assert.equal(pending.contentMatches, false);
  assert.equal(pending.hasTrailingBytes, false);
  assert.equal(pending.hasPrepared, true);
  const pendingPath = 'documents/submissions/' + pending.id;
  assert.equal((await req(pendingPath + '/prepared', 'GET', gestor)).pdf, prepared.pdf);
  const mismatchedReceipt = (await req(pendingPath, 'GET', gestor)).receipt;
  assert.equal(mismatchedReceipt.hasTrailingBytes, false);
  db.prepare('UPDATE onboarding_submissions SET receipt = ? WHERE id = ?')
    .run(JSON.stringify({ ...mismatchedReceipt, hasTrailingBytes: true }), pending.id);
  const historical = (await req('documents', 'GET', gestor)).submissions.find(row => row.id === pending.id);
  assert.equal(historical.hasTrailingBytes, false);
  db.prepare('UPDATE onboarding_submissions SET receipt = ? WHERE id = ?').run(JSON.stringify(mismatchedReceipt), pending.id);
  await req(pendingPath + '/prepared', 'GET', outsider, null, 403);
  await req('documents/submissions/' + pending.id, 'PATCH', gestor, { decision: 'approve' }, 400);
  const unconfirmed = await req(pendingPath, 'PATCH', gestor, { decision: 'approve', verified: true }, 400);
  assert.equal(unconfirmed.code, 'prepared_pdf_comparison_required');
  await req(pendingPath, 'PATCH', gestor, { decision: 'approve', verified: true, confirmContent: true });

  const matching = { ...gov, name: 'Łukasz Nguyễn', email: 'matching@example.test', code: await invite() };
  const matchingPdf = await req('onboarding/prepare', 'POST', null, matching);
  const original = Buffer.from(matchingPdf.pdf, 'base64');
  const unicodePdf = await PDFDocument.load(original);
  const unicodeMaps = unicodePdf.context.enumerateIndirectObjects().flatMap(([, object]) => {
    const stream = object.lookupMaybe?.(PDFName.of('ToUnicode'), PDFRawStream);
    return stream ? [Buffer.from(decodePDFRawStream(stream).decode()).toString('utf8').toUpperCase()] : [];
  });
  assert.ok(unicodeMaps.some(map => map.includes('<0141>') && map.includes('<1EC5>')), 'PDF maps Ł and ễ to their Unicode characters');
  const incremental = Buffer.concat([original, Buffer.from('\n% synthetic incremental update\n')]).toString('base64');
  await req('onboarding/submit', 'POST', null, { ...matching, pdf: incremental });
  const match = (await req('documents', 'GET', gestor)).submissions.find(row => row.email === matching.email);
  assert.equal(match.contentMatches, true);
  assert.equal(match.hasTrailingBytes, true);
  const matchPath = 'documents/submissions/' + match.id;
  const signed = await req(matchPath, 'GET', gestor);
  assert.equal(signed.receipt.preparedSha256, createHash('sha256').update(original).digest('hex'));
  assert.equal(signed.receipt.preparedByteLength, original.length);
  assert.equal(signed.receipt.reference, matchingPdf.reference);
  await req(matchPath, 'PATCH', gestor, { decision: 'approve', verified: true }, 400);
  await req(matchPath, 'PATCH', gestor, { decision: 'approve', verified: true, confirmContent: true });
  const longAgreement = await req('documents/versions', 'POST', gestor,
    { kind: 'partner_agreement', label: '100-page agreement', pdf: await pdfFixture('Long agreement', 100) });
  const long = { ...gov, code: await invite(), email: 'long@example.test', agreement: longAgreement.id };
  const longPdf = await req('onboarding/prepare', 'POST', null, long);
  assert.equal((await PDFDocument.load(Buffer.from(longPdf.pdf, 'base64'))).getPageCount(), 101);
  await req('onboarding/submit', 'POST', null, { ...long, pdf: await pdfFixture('Too many extra pages', 107) }, 400);
  await req('onboarding/submit', 'POST', null, { ...long, pdf: await pdfFixture('Allowed extra pages', 106) });
  const revoked = await invite();
  const current = (await req('documents', 'GET', gestor)).invites[0];
  await req('documents/invites/' + current.id, 'DELETE', gestor);
  await req('onboarding/open', 'POST', null, { code: revoked }, 404);
  const reusable = await invite();
  assert.equal((await req('onboarding/open', 'POST', null, { code: reusable })).agreement.id, longAgreement.id);
  assert.equal((await req('documents/versions', 'POST', gestor, agreementBody)).id, agreement.id);
  assert.equal((await req('onboarding/open', 'POST', null, { code: reusable })).agreement.id, agreement.id);
  const history = (await req('documents', 'GET', gestor)).versions.filter(row => row.kind === 'partner_agreement');
  assert.deepEqual(history.map(row => row.id), [agreement.id, longAgreement.id]);
  db.prepare('UPDATE onboarding_invites SET gov_pdf = NULL WHERE id = (SELECT invite FROM onboarding_submissions WHERE email = ?)').run(long.email);
  db.prepare('UPDATE onboarding_submissions SET receipt = ? WHERE email = ?').run('{}', long.email);
  const legacy = (await req('documents', 'GET', gestor)).submissions.find(row => row.email === long.email);
  assert.equal(legacy.hasPrepared, false);
  const legacyPath = 'documents/submissions/' + legacy.id;
  await req(legacyPath + '/prepared', 'GET', outsider, null, 403);
  const reconstructed = await req(legacyPath + '/prepared', 'GET', gestor);
  assert.equal((await PDFDocument.load(Buffer.from(reconstructed.pdf, 'base64'))).getPageCount(), 101);
  await req(legacyPath, 'PATCH', gestor, { decision: 'approve', verified: true }, 400);
  await req(legacyPath, 'PATCH', gestor, { decision: 'approve', verified: true, confirmContent: true });
});
