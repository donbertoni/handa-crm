import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument } from 'pdf-lib';
import { hashPassword, HttpError, manageUsers, normalizeEmail } from './auth.mjs';
import { canReview } from './domain.mjs';
import { documentWrites, readDocumentValue } from './document-chunks.mjs';

export const documentTypes = ['partner_agreement', 'playbook', 'artist_contract_template'];
export const maxDocumentBytes = 5 * 1024 * 1024;
export const onboardingSchema = id => `
  CREATE TABLE IF NOT EXISTS document_versions (
    id ${id} PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('partner_agreement','playbook','artist_contract_template')),
    label TEXT NOT NULL, pdf TEXT NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL, activated_at TEXT,
    created_by BIGINT REFERENCES users(id), UNIQUE(kind, sha256)
  );
  CREATE TABLE IF NOT EXISTS onboarding_invites (
    id ${id} PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
    created_by BIGINT NOT NULL REFERENCES users(id), revoked_at TEXT, used_at TEXT,
    gov_hash TEXT, gov_agreement BIGINT REFERENCES document_versions(id), gov_details_hash TEXT, gov_pdf TEXT
  );
  CREATE TABLE IF NOT EXISTS onboarding_submissions (
    id ${id} PRIMARY KEY, invite BIGINT NOT NULL UNIQUE REFERENCES onboarding_invites(id),
    agreement BIGINT NOT NULL REFERENCES document_versions(id), playbook BIGINT NOT NULL REFERENCES document_versions(id),
    name TEXT NOT NULL, cpf TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, method TEXT NOT NULL,
    pdf TEXT NOT NULL, pdf_hash TEXT NOT NULL, receipt TEXT NOT NULL, signature TEXT,
    submitted_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT,
    reviewed_at TEXT, reviewed_by BIGINT REFERENCES users(id), account BIGINT REFERENCES users(id)
  );
`;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let notoSans;
const now = () => new Date().toISOString();
const invalid = () => { throw new HttpError(400, 'Dados inválidos.'); };
const missing = () => { throw new HttpError(404, 'Registro não encontrado.'); };
const denied = () => { throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.'); };
const text = (value, max) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value.trim();
};
const parseId = value => {
  if (!Number.isSafeInteger(value) || value <= 0) invalid();
  return value;
};
const base64 = (value, max) => {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) invalid();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > max || bytes.toString('base64') !== value) invalid();
  return bytes;
};
const type = kind => documentTypes.includes(kind) ? kind : invalid();
const columns = 'id, kind, label, sha256, created_at, activated_at';
const newest = 'ORDER BY COALESCE(activated_at, created_at) DESC, id DESC';
async function hydratePdf(db, row) {
  return row?.pdf ? { ...row, pdf: await readDocumentValue(db, row.pdf) } : row;
}
const latest = async (db, kind, withPdf = false) => hydratePdf(db, await db.prepare(`SELECT ${columns}${withPdf ? ', pdf' : ''} FROM document_versions WHERE kind = ? ${newest} LIMIT 1`).get(kind));
export const activePlaybook = db => latest(db, 'playbook');
const document = async (db, id) => hydratePdf(db, await db.prepare(`SELECT ${columns}, pdf FROM document_versions WHERE id = ?`).get(id));
const submissionFields = 'id, agreement, playbook, name, email, method, submitted_at, status, reason, reviewed_at, account';
const auditDocument = async (db, subject, id, event, actor, invite = null) => {
  if (db.dialect === 'd1') await db.prepare('INSERT INTO document_audit (subject, subject_id, event, actor, actor_invite) VALUES (?, ?, ?, ?, ?)')
    .run(subject, id, event, actor, invite);
};

const maxTemplatePages = 100;
const govExtraPages = 5;
async function readPdf(bytes, maxPages = maxTemplatePages) {
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) invalid();
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    if (doc.getPageCount() < 1 || doc.getPageCount() > maxPages) invalid();
    return doc;
  } catch { invalid(); }
}

export async function saveDocument(db, { kind, label, pdf }, actor = null) {
  kind = type(kind);
  label = text(label, 160);
  const bytes = base64(pdf, maxDocumentBytes);
  await readPdf(bytes);
  const hash = sha(bytes);
  const current = actor == null ? null : await latest(db, kind);
  const activated = current ? new Date(Math.max(Date.now(), Date.parse(current.activated_at ?? current.created_at) + 1)).toISOString() : now();
  const { value, writes } = await documentWrites(db, pdf);
  const stmt = db.prepare(`INSERT INTO document_versions (kind,label,pdf,sha256,created_at,created_by,activated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kind, sha256) ${actor == null ? 'DO NOTHING' : 'DO UPDATE SET activated_at = excluded.activated_at'} RETURNING ${columns}`);
  const params = [kind, label, value, hash, now(), actor, activated];
  let saved;
  if (db.dialect === 'd1' && (writes.length || actor != null)) {
    const audit = actor == null ? [] : [db.prepare(`INSERT INTO document_audit (subject, subject_id, event, actor)
      SELECT 'version', id, 'activated', ? FROM document_versions WHERE kind = ? AND sha256 = ?`).raw(actor, kind, hash)];
    const results = await db.batch([...writes, stmt.raw(...params), ...audit]);
    saved = results[writes.length].results[0];
  } else {
    saved = await stmt.get(...params);
  }
  return saved ?? db.prepare(`SELECT ${columns} FROM document_versions WHERE kind = ? AND sha256 = ?`).get(kind, hash);
}

export function validCpf(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  return [9, 10].every(i => {
    const sum = [...cpf.slice(0, i)].reduce((total, n, pos) => total + Number(n) * (i + 1 - pos), 0);
    return (sum * 10 % 11) % 10 === Number(cpf[i]);
  });
}
function details(input) {
  const cpf = text(input.cpf, 14).replace(/[.\-]/g, '');
  if (!validCpf(cpf)) throw new HttpError(400, 'CPF inválido.');
  return { name: text(input.name, 120), cpf, email: normalizeEmail(input.email), phone: text(input.phone, 35) };
}

const signatureBytes = value => {
  const png = base64(value, 200_000);
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.toString('ascii', 12, 16) !== 'IHDR' || !png.readUInt32BE(16) || !png.readUInt32BE(20) ||
      png.readUInt32BE(16) > 1200 || png.readUInt32BE(20) > 600) invalid();
  return png;
};

async function filledPdf(agreement, person, reference, receipt, signature, fontData) {
  const pdf = await readPdf(Buffer.from(agreement.pdf, 'base64'));
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fontData ?? await (notoSans ??= readFile(new URL('./NotoSans.ttf', import.meta.url))), { subset: true });
  const [width, height] = [595, 842];
  const page = pdf.addPage([width, height]);
  const size = 11;
  let y = height - 45;
  function line(label, value) {
    const draw = part => {
      page.drawText(part, { x: 45, y, size, font });
      y -= 17;
    };
    const valueText = (label + ': ' + value).normalize('NFC').replace(/[\x00-\x1f\x7f]/g, ' ');
    let part = '';
    for (const character of valueText) {
      if (font.widthOfTextAtSize(part + character, size) > width - 90) {
        draw(part);
        part = '';
      }
      part += character;
    }
    if (part) draw(part);
    y -= 7;
  }
  line('Handa', receipt ? 'Certificado de assinatura eletrônica' : 'Identificação do Partner');
  line('Referência da submissão', reference);
  line('Nome', person.name); line('CPF', person.cpf); line('E-mail', person.email); line('Telefone', person.phone);
  line('SHA-256 do contrato original', agreement.sha256);
  if (receipt) {
    line('Aceite', 'Li e aceito o contrato do Partner');
    line('Data/hora UTC', receipt.at); line('IP', receipt.ip); line('Navegador', receipt.agent);
    line('SHA-256 do recibo', receipt.hash);
    try {
      const image = await pdf.embedPng(signature);
      const { width, height } = image.scaleToFit(260, 105);
      page.drawImage(image, { x: 45, y: y - height, width, height });
    } catch { invalid(); }
  }
  return Buffer.from(await pdf.save());
}

export async function publicOnboarding(db, action, input, context) {
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const invite = /^[A-Za-z0-9_-]{32}$/.test(code) && await db.prepare(`SELECT * FROM onboarding_invites
    WHERE code_hash = ? AND expires_at > ? AND revoked_at IS NULL AND used_at IS NULL`).get(sha(code), now());
  if (!invite) throw new HttpError(404, 'Convite inválido ou indisponível.');
  const playbook = await latest(db, 'playbook', true);
  const agreement = await latest(db, 'partner_agreement', true);
  if (action === 'open') {
    await auditDocument(db, 'invite', invite.id, 'opened', null, invite.id);
    return { playbook: playbook ?? null, agreement: agreement ?? null };
  }
  if (!agreement || !playbook || input.agreement !== agreement.id || input.playbook !== playbook.id) {
    throw new HttpError(409, 'Abra o convite novamente para ver os documentos atuais.');
  }
  const person = details(input);
  const personHash = sha(JSON.stringify(person));
  const reference = sha('submission:' + code).slice(0, 24);
  if (action === 'prepare') {
    const bytes = await filledPdf(agreement, person, reference, undefined, undefined, context.fontData);
    const pdf = bytes.toString('base64');
    const { value, writes } = await documentWrites(db, pdf);
    const update = db.prepare(`UPDATE onboarding_invites SET gov_hash = ?, gov_agreement = ?, gov_details_hash = ?, gov_pdf = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? RETURNING id`);
    const params = [sha(bytes), agreement.id, personHash, value, invite.id, now()];
    const prepared = writes.length ? (await db.batch([...writes, update.raw(...params)])).at(-1).results[0] : await update.get(...params);
    if (!prepared) throw new HttpError(404, 'Convite inválido ou indisponível.');
    return { pdf, reference };
  }
  if (action !== 'submit' || !['native', 'gov'].includes(input.method) || input.accepted !== true) invalid();
  const at = now();
  const receipt = { ...person, reference, at, ip: context.ip, agent: context.agent, accepted: true,
    method: input.method, documentSha256: agreement.sha256, playbookSha256: playbook.sha256 };
  let bytes, signature = null;
  if (input.method === 'native') {
    signature = signatureBytes(input.signature);
    receipt.signatureSha256 = sha(signature);
    receipt.hash = sha(JSON.stringify(receipt));
    bytes = await filledPdf(agreement, person, reference, receipt, signature, context.fontData);
  } else {
    if (invite.gov_agreement !== agreement.id || invite.gov_details_hash !== personHash || !invite.gov_pdf) {
      throw new HttpError(409, 'Baixe novamente o contrato preenchido.');
    }
    bytes = base64(input.pdf, maxDocumentBytes);
    const preparedBytes = Buffer.from(await readDocumentValue(db, invite.gov_pdf), 'base64');
    const preparedPdf = await readPdf(preparedBytes, maxTemplatePages + 1);
    await readPdf(bytes, preparedPdf.getPageCount() + govExtraPages);
    if (sha(bytes) === invite.gov_hash) throw new HttpError(400, 'Envie o PDF assinado.');
    receipt.preparedSha256 = invite.gov_hash;
    receipt.preparedByteLength = preparedBytes.length;
    const longerThanPrepared = bytes.length > receipt.preparedByteLength;
    receipt.contentMatches = longerThanPrepared &&
      sha(bytes.subarray(0, receipt.preparedByteLength)) === receipt.preparedSha256;
    receipt.hasTrailingBytes = receipt.contentMatches;
    receipt.hash = sha(JSON.stringify(receipt));
  }
  const pdfHash = sha(bytes);
  const eligible = 'id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?' +
    (input.method === 'gov' ? ' AND gov_hash = ? AND gov_details_hash = ? AND gov_agreement = ?' : '');
  const inviteParams = [invite.id, at, ...(input.method === 'gov' ? [invite.gov_hash, personHash, agreement.id] : [])];
  const consume = db.prepare(`UPDATE onboarding_invites SET used_at = ? WHERE ${eligible} RETURNING id`);
  const fields = 'invite, agreement, playbook, name, cpf, email, phone, method, pdf, pdf_hash, receipt, signature, submitted_at';
  const { value, writes } = await documentWrites(db, bytes.toString('base64'));
  const values = [invite.id, agreement.id, playbook.id, person.name, person.cpf, person.email, person.phone, input.method,
    value, pdfHash, JSON.stringify(receipt), signature?.toString('base64') ?? null, at];
  const placeholders = values.map(() => '?').join(', ');
  if (db.dialect === 'd1') {
    const insert = db.prepare(`INSERT INTO onboarding_submissions (${fields})
      SELECT ${placeholders} FROM onboarding_invites WHERE ${eligible} RETURNING id`);
    const [saved] = await db.batch([insert.raw(...values, ...inviteParams), consume.raw(at, ...inviteParams), ...writes]);
    if (!saved.results.length) throw new HttpError(404, 'Convite inválido ou indisponível.');
  } else {
    const used = await consume.get(at, ...inviteParams);
    if (!used) throw new HttpError(404, 'Convite inválido ou indisponível.');
    await db.prepare(`INSERT INTO onboarding_submissions (${fields}) VALUES (${placeholders})`).run(...values);
  }
  return { receipt: receipt.hash, pdfSha256: pdfHash, reference };
}

export async function documentRoute(db, user, method, path, input, fontData) {
  const review = canReview(user.role);
  if (method === 'GET' && path === '/api/documents/audit') {
    if (!review) denied();
    if (db.dialect !== 'd1') missing();
    return db.prepare('SELECT id, subject, subject_id, event, actor, actor_invite, at FROM document_audit ORDER BY id DESC LIMIT 500').all();
  }
  if (method === 'GET' && path === '/api/documents') {
    const own = await db.prepare(`SELECT ${submissionFields} FROM onboarding_submissions WHERE account = ? ORDER BY id DESC`).all(user.id);
    const versions = review ? await db.prepare(`SELECT ${columns} FROM document_versions ${newest}`).all() :
      (await Promise.all(['playbook', 'artist_contract_template'].map(kind => latest(db, kind)))).filter(Boolean);
    const submissions = review ? (await db.prepare(`SELECT ${submissionFields}, receipt FROM onboarding_submissions ORDER BY id DESC`).all())
      .map(({ receipt, ...row }) => {
        if (row.method !== 'gov') return row;
        const { contentMatches, preparedByteLength, hasTrailingBytes } = JSON.parse(receipt);
        return { ...row, contentMatches: contentMatches === true, hasPrepared: preparedByteLength > 0,
          hasTrailingBytes: contentMatches === true && (hasTrailingBytes ?? true) };
      }) : own;
    return { versions, submissions,
      invites: review ? await db.prepare('SELECT id, created_at, expires_at, used_at, revoked_at FROM onboarding_invites ORDER BY id DESC').all() : [] };
  }
  let match = path.match(/^\/api\/documents\/submissions\/(\d+)\/prepared$/);
  if (match && method === 'GET') {
    if (!review) denied();
    const row = await db.prepare(`SELECT i.gov_pdf AS pdf, s.agreement, s.name, s.cpf, s.email, s.phone, s.receipt
      FROM onboarding_submissions s JOIN onboarding_invites i ON i.id = s.invite
      WHERE s.id = ? AND s.method = 'gov'`).get(parseId(Number(match[1])));
    if (!row) missing();
    await auditDocument(db, 'submission', Number(match[1]), 'prepared_downloaded', user.id);
    if (row.pdf) return { pdf: await readDocumentValue(db, row.pdf) };
    const agreement = await document(db, row.agreement);
    const reference = JSON.parse(row.receipt).reference ?? String(Number(match[1]));
    return { pdf: (await filledPdf(agreement, row, reference, undefined, undefined, fontData)).toString('base64') };
  }
  match = path.match(/^\/api\/documents\/(versions|submissions)\/(\d+)$/);
  if (match && method === 'GET') {
    const id = parseId(Number(match[2]));
    if (match[1] === 'versions') {
      const item = await db.prepare(`SELECT ${columns}, pdf FROM document_versions WHERE id = ?`).get(id);
      if (!item || (!review && item.kind === 'partner_agreement' &&
          !await db.prepare('SELECT 1 FROM onboarding_submissions WHERE account = ? AND agreement = ?').get(user.id, id))) missing();
      await auditDocument(db, 'version', id, 'downloaded', user.id);
      return hydratePdf(db, item);
    }
    const row = await db.prepare('SELECT account, pdf, pdf_hash, receipt FROM onboarding_submissions WHERE id = ?').get(id);
    if (!row || (!review && row.account !== user.id)) missing();
    await auditDocument(db, 'submission', id, 'downloaded', user.id);
    return { pdf: await readDocumentValue(db, row.pdf), pdfSha256: row.pdf_hash, receipt: JSON.parse(row.receipt) };
  }
  if (!review) denied();
  if (method === 'POST' && path === '/api/documents/versions') return saveDocument(db, input, user.id);
  if (method === 'POST' && path === '/api/documents/invites') {
    const days = parseId(input.days);
    if (days > 30) invalid();
    const code = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
    await db.prepare('INSERT INTO onboarding_invites (code_hash,expires_at,created_at,created_by) VALUES (?, ?, ?, ?)')
      .run(sha(code), expiresAt, now(), user.id);
    return { code, expiresAt };
  }
  match = path.match(/^\/api\/documents\/invites\/(\d+)$/);
  if (method === 'DELETE' && match) {
    const id = parseId(Number(match[1]));
    const record = db.dialect === 'd1'
      ? await db.prepare('UPDATE onboarding_invites SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL RETURNING id')
        .get(now(), user.id, id)
      : await db.prepare('UPDATE onboarding_invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL RETURNING id')
        .get(now(), id);
    if (!record) missing();
    return {};
  }
  match = path.match(/^\/api\/documents\/submissions\/(\d+)$/);
  if (method === 'PATCH' && match) {
    const id = parseId(Number(match[1]));
    const row = await db.prepare(`SELECT ${submissionFields} FROM onboarding_submissions WHERE id = ?`).get(id);
    if (!row) missing();
    if (input.decision === 'activate' && row.status === 'approved' && !row.account) {
      if (user.role !== 'admin') denied();
      const existing = await db.prepare('SELECT id, role, active FROM users WHERE email = ?').get(row.email);
      if (db.dialect === 'd1') {
        const password = randomBytes(18).toString('base64url');
        const hash = hashPassword(password);
        const [updated] = await db.batch([
          db.prepare(`INSERT INTO users (name, email, role, active, password_hash, must_change)
            SELECT name, email, 'partner', 1, ?, 1 FROM onboarding_submissions WHERE id = ? AND status = 'approved' AND account IS NULL
            ON CONFLICT (email) DO UPDATE SET active = 1, name = excluded.name, password_hash = excluded.password_hash, must_change = 1
            WHERE users.role = 'partner' AND users.active = 0`).raw(hash, id),
          db.prepare('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = ? AND password_hash = ?)').raw(row.email, hash),
          db.prepare(`UPDATE onboarding_submissions SET account = (SELECT id FROM users WHERE email = ? AND password_hash = ?), activated_by = ?
            WHERE id = ? AND account IS NULL AND EXISTS (SELECT 1 FROM users WHERE email = ? AND password_hash = ?)`)
            .raw(row.email, hash, user.id, id, row.email, hash),
        ]);
        if (updated.meta.changes !== 1) throw new HttpError(409, 'Já existe um usuário com esse e-mail.');
        return { temporaryPassword: password };
      }
      let account;
      if (existing) {
        if (existing.role !== 'partner' || existing.active) throw new HttpError(409, 'Já existe um usuário com esse e-mail.');
        account = await manageUsers(db, user, 'POST', '/api/users/' + existing.id + '/reset-password', {});
        await db.prepare('UPDATE users SET active = 1, name = ? WHERE id = ?').run(row.name, existing.id);
        account.user = { id: existing.id };
      } else account = await manageUsers(db, user, 'POST', '/api/users', { name: row.name, email: row.email, role: 'partner' });
      await db.prepare('UPDATE onboarding_submissions SET account = ? WHERE id = ?').run(account.user.id, id);
      return { temporaryPassword: account.temporaryPassword };
    }
    if (row.status !== 'pending' || !['approve', 'reject'].includes(input.decision)) invalid();
    if (row.method === 'gov' && input.decision === 'approve') {
      if (input.verified !== true) throw new HttpError(400, 'Confirme a validação da assinatura do Gov.br.');
      if (input.confirmContent !== true) {
        throw new HttpError(400, 'Confirme a comparação com o PDF preparado.');
      }
    }
    await db.prepare('UPDATE onboarding_submissions SET status = ?, reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?')
      .run(input.decision === 'approve' ? 'approved' : 'rejected', input.decision === 'reject' ? text(input.reason, 500) : null, user.id, now(), id);
    return {};
  }
  missing();
}
