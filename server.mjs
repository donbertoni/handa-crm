import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRecoveries, legacyStageFor, openDb, viewLead } from './src/db.mjs';
import { hasSignedContract, normalizeSearch, stages, statuses } from './src/domain.mjs';

const publicFiles = new Map(Object.entries({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/domain.mjs': ['domain.mjs', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
}));

class HttpError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const bad = message => { throw new HttpError(400, message); };
const forbid = () => { throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.'); };
const missing = () => { throw new HttpError(404, 'Registro não encontrado.'); };
const stageName = id => stages.find(([value]) => value === id)?.[1];
const brazilDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const leadFields = ['name', 'artist', 'email', 'phone', 'country', 'genre', 'distributor',
  'publisher', 'links', 'tracks', 'estimate', 'source', 'rep', 'notes', 'ipi', 'society'];
const savedLeadFields = [...leadFields, 'stage', 'workflow_stage'];
const labels = { name: 'Nome civil', notes: 'Notas', ipi: 'IPI', society: 'Sociedade de gestão coletiva' };

function str(value, label, max = 250) {
  if (typeof value !== 'string' || value.trim().length > max) bad(label + ' inválido.');
  return value.trim();
}

function integer(value, max, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) bad(label + ' inválido.');
  return value;
}

function date(value, label) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) bad(label + ' inválida.');
  const parsed = new Date(value);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) bad(label + ' inválida.');
  return value;
}

async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64000) throw new HttpError(413, 'Dados muito extensos.');
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    bad('Dados inválidos.');
  }
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function api(db, user, method, path, input) {
  const manager = user.role === 'manager';
  const getLead = id => {
    const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
    if (!row || (!manager && row.rep !== user.id)) missing();
    return row;
  };
  const getRep = id => {
    if (!Number.isSafeInteger(id) || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) {
      bad('Responsável inválido.');
    }
    return id;
  };
  const log = (id, body) => db.prepare('INSERT INTO activity (lead, author, body) VALUES (?, ?, ?)').run(id, user.id, body);
  const touch = id => db.prepare('UPDATE leads SET updated = CURRENT_TIMESTAMP WHERE id = ?').run(id);
  const rate = () => db.prepare('SELECT rate FROM settings WHERE id = 1').get().rate;
  const is = (verb, route) => method === verb && path === '/api/' + route;

  if (is('GET', 'bootstrap')) {
    return {
      user,
      reps: db.prepare("SELECT id, name FROM users WHERE role = 'rep' ORDER BY id").all(),
      leads: (manager ? db.prepare('SELECT * FROM leads ORDER BY updated DESC, id DESC').all()
        : db.prepare('SELECT * FROM leads WHERE rep = ? ORDER BY updated DESC, id DESC').all(user.id)).map(viewLead),
      recoveries: getRecoveries(db, user),
      rate: rate(),
    };
  }
  if (is('PATCH', 'settings')) {
    if (!manager) forbid();
    const value = integer(input.rate, 10000, 'Percentual');
    db.prepare('UPDATE settings SET rate = ? WHERE id = 1').run(value);
    return { rate: value };
  }

  const match = path.match(/^\/api\/leads\/([1-9]\d*)(?:\/(activity))?$/);
  if (match && !Number.isSafeInteger(Number(match[1]))) missing();
  const stored = match ? getLead(Number(match[1])) : null;
  const old = stored ? viewLead(stored) : null;
  if (old && method === 'GET') {
    return {
      lead: old,
      activity: db.prepare('SELECT a.*, u.name AS authorName FROM activity a JOIN users u ON u.id = a.author WHERE lead = ? ORDER BY a.id DESC').all(old.id),
      recoveries: getRecoveries(db, user).filter(r => r.lead === old.id),
    };
  }
  if (old && match[2] === 'activity' && method === 'POST') {
    const note = str(input.note, 'Nota', 5000);
    if (!note) bad('Escreva uma nota.');
    return transaction(db, () => {
      log(old.id, note);
      touch(old.id);
      return { id: old.id };
    });
  }
  if (is('POST', 'leads') || (old && !match[2] && method === 'PATCH')) {
    const next = { ...old };
    for (const field of leadFields) {
      if (field in input) next[field] = input[field];
    }
    if (!manager && 'rep' in input && input.rep !== user.id) forbid();
    next.rep = manager ? getRep(next.rep) : user.id;
    next.stage = input.stage ?? old?.stage ?? 'prospecting';
    if (!stageName(next.stage)) bad('Etapa inválida.');
    const values = leadFields.map(field => {
      if (field === 'tracks' || field === 'estimate') {
        return next[field] == null ? null : integer(next[field], field === 'tracks' ? 1000000 : 1000000000000, 'Valor');
      }
      if (field === 'rep') return next.rep;
      return str(next[field] ?? '', labels[field] ?? 'Campo', field === 'notes' ? 5000 : field === 'links' ? 2000 : 250);
    });
    if (!values[0]) bad('Informe o nome civil do artista.');
    const email = values[leadFields.indexOf('email')];
    if (email && !emailPattern.test(email)) bad('Informe um endereço de e-mail válido, como nome@exemplo.com.');
    const stageChanged = next.stage !== old?.stage;
    values.push(stageChanged ? legacyStageFor(next.stage) : stored.stage,
      stageChanged ? next.stage : stored.workflow_stage);
    return transaction(db, () => {
      if (stageChanged && old && !hasSignedContract(next.stage) &&
          db.prepare('SELECT 1 FROM recoveries WHERE lead = ?').get(old.id)) {
        throw new HttpError(409, 'Este artista já tem recebimentos e não pode sair das etapas com contrato assinado.');
      }
      const matchFields = ['name', 'artist', 'email'];
      const incoming = Object.fromEntries(matchFields.map(field => [field, normalizeSearch(values[leadFields.indexOf(field)])]));
      const changedIdentity = !old || matchFields.some(field => incoming[field] !== normalizeSearch(old[field]));
      if (input.force !== true && changedIdentity) {
        const possible = manager ? db.prepare('SELECT id, name, artist, email FROM leads WHERE id != ? ORDER BY id').all(old?.id ?? 0)
          : db.prepare('SELECT id, name, artist, email FROM leads WHERE id != ? AND rep = ? ORDER BY id').all(old?.id ?? 0, user.id);
        const duplicate = possible.find(other =>
          (incoming.email && incoming.email === normalizeSearch(other.email)) ||
          [other.name, other.artist].some(value => value && [incoming.name, incoming.artist].includes(normalizeSearch(value))));
        if (duplicate) {
          throw new HttpError(409, 'Já existe um artista parecido.', { existing: { id: duplicate.id, name: duplicate.artist || duplicate.name } });
        }
      }
      const id = old ? old.id : Number(db.prepare('INSERT INTO leads (' + savedLeadFields.join(',') + ') VALUES (' +
        values.map(() => '?').join(',') + ')').run(...values).lastInsertRowid);
      if (old) {
        db.prepare('UPDATE leads SET ' + savedLeadFields.map(f => f + ' = ?').join(', ') +
          ', updated = CURRENT_TIMESTAMP WHERE id = ?').run(...values, id);
        if (stageChanged) log(id, (old.legacyStage ? stageName(old.stage) + ' (antes: ' + old.legacyStage + ')' : stageName(old.stage)) + ' → ' + stageName(next.stage));
      } else {
        log(id, 'Lead cadastrado · ' + stageName(next.stage));
      }
      const savedNotes = values[leadFields.indexOf('notes')];
      if (savedNotes && savedNotes !== old?.notes) log(id, savedNotes);
      return { id };
    });
  }
  if (old && !match[2] && method === 'DELETE') {
    if (db.prepare('SELECT 1 FROM recoveries WHERE lead = ?').get(old.id)) {
      throw new HttpError(409, 'Este lead tem recebimentos e não pode ser excluído.');
    }
    db.prepare('DELETE FROM leads WHERE id = ?').run(old.id);
    return { id: old.id };
  }

  const recoveryMatch = path.match(/^\/api\/recoveries\/([1-9]\d*)$/);
  if (is('POST', 'recoveries') || (recoveryMatch && method === 'PATCH')) {
    if (!manager) forbid();
    const existing = recoveryMatch ? db.prepare('SELECT * FROM recoveries WHERE id = ?').get(Number(recoveryMatch[1])) : null;
    if (recoveryMatch && !existing) missing();
    const lead = getLead(existing?.lead ?? integer(input.lead, Number.MAX_SAFE_INTEGER, 'Lead', 1));
    if (!existing && !hasSignedContract(viewLead(lead).stage)) bad('O contrato precisa estar assinado.');
    const amount = integer(input.amount, 1000000000000, 'Valor em US$', 1);
    const recovered = date(input.recovered, 'Data de recebimento');
    const due = date(input.due, 'Data de vencimento');
    const paidOn = date(input.paid_on, 'Data do pagamento');
    const reference = str(input.payment_reference ?? '', 'Referência da transação', 250) || null;
    if (!statuses.some(([id]) => id === input.status)) bad('Status inválido.');
    if (input.status !== 'expected' && !recovered) bad('Informe a data de recebimento.');
    const parts = Object.fromEntries(brazilDay.formatToParts(new Date()).map(({ type, value }) => [type, value]));
    const today = [parts.year, parts.month, parts.day].join('-');
    if (recovered && recovered > today) bad('A data em que a Handa recebeu não pode ser futura.');
    if (due && recovered && due < recovered) bad('A previsão de pagamento não pode ser anterior à data do recebimento.');
    if (input.status === 'paid') {
      if (!paidOn) bad('Informe a data do pagamento da comissão.');
      if (paidOn > today) bad('A data do pagamento da comissão não pode ser futura.');
      if (paidOn < recovered) bad('A data do pagamento da comissão não pode ser anterior à data do recebimento.');
    }
    return transaction(db, () => {
      const payment = input.status === 'paid' ? [paidOn, reference] : [null, null];
      const id = existing ? existing.id : Number(db.prepare('INSERT INTO recoveries (lead, rep, amount, recovered, due, status, rate, paid_on, payment_reference) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(lead.id, lead.rep, amount, recovered, due, input.status, rate(), ...payment).lastInsertRowid);
      if (existing) db.prepare('UPDATE recoveries SET amount = ?, recovered = ?, due = ?, status = ?, paid_on = ?, payment_reference = ? WHERE id = ?')
        .run(amount, recovered, due, input.status, ...payment, id);
      log(lead.id, existing ? 'Recebimento atualizado.' : 'Recebimento registrado.');
      touch(lead.id);
      return { id };
    });
  }
  missing();
}

export function createApp(db) {
  const staticRoot = process.env.HANDA_BUILD_DIR
    ? resolve(process.env.HANDA_BUILD_DIR)
    : new URL('./dist/', import.meta.url);
  return createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const { method } = req;
      if (path === '/api/users' && method === 'GET') {
        return send(200, db.prepare('SELECT * FROM users ORDER BY id').all());
      }
      if (path.startsWith('/api/')) {
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(String(req.headers['x-demo-user'] ?? ''));
        if (!user) throw new HttpError(403, 'Selecione um perfil de demonstração.');
        const input = ['POST', 'PATCH'].includes(method) ? await body(req) : {};
        return send(method === 'POST' ? 201 : 200, api(db, user, method, path, input));
      }
      const file = publicFiles.get(path);
      if (!file || (method !== 'GET' && method !== 'HEAD')) missing();
      const bytes = await readFile(typeof staticRoot === 'string' ? resolve(staticRoot, file[0]) : new URL(file[0], staticRoot));
      res.writeHead(200, { 'Content-Type': file[1], 'Content-Length': bytes.length });
      res.end(method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      send(error.status ?? 500, { error: error.status ? error.message : 'Não foi possível concluir a ação.', ...error.details });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 3000);
  const db = openDb(process.env.HANDA_DB ?? resolve(homedir(), 'handa-data/handa.db'));
  createApp(db).listen(port, '0.0.0.0', () => console.log('Handa CRM em http://localhost:' + port));
}
