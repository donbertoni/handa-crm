import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { counters } from './request.mjs';

const derive = promisify(scrypt);
const hour = 60 * 60 * 1000;
const lifetime = 12 * hour;
const cookieName = 'handa_session';
const publicFields = 'id, name, email, role, active, must_change, locale, market';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const temporary = () => randomBytes(18).toString('base64url');

export class HttpError extends Error {
  constructor(status, message, details = {}, field) {
    super(field ? message.replace('{field}', field) : message);
    this.status = status;
    this.details = details;
    this.messageKey = message;
    this.field = field;
  }
}

export function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!emailPattern.test(email) || email.length > 254) throw new HttpError(400, 'Informe um endereço de e-mail válido.');
  return email;
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(password, salt, 64).toString('hex');
}

let fallbackSalt;
async function verifyPassword(password, stored) {
  const [salt, hash] = stored ? stored.split(':') : [fallbackSalt ??= randomBytes(16).toString('hex'), '00'.repeat(64)];
  const key = await derive(password, salt, 64);
  return timingSafeEqual(key, Buffer.from(hash, 'hex')) && Boolean(stored);
}

function sessionCookie(req, value, age, trustProxy) {
  const https = req.socket.encrypted || (trustProxy && req.headers['x-forwarded-proto']?.split(',').at(-1).trim() === 'https');
  return cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age + (https ? '; Secure' : '');
}

function cookieToken(req) {
  return req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

const readUser = (db, id) => db.prepare('SELECT ' + publicFields + ' FROM users WHERE id = ?').get(id);
const revoke = (db, id) => db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);

async function issueSession(db, req, userId, trustProxy) {
  const token = randomBytes(32).toString('base64url');
  await db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(digest(token), userId, Date.now() + lifetime);
  return sessionCookie(req, token, lifetime / 1000, trustProxy);
}

export async function readSession(db, req) {
  const token = cookieToken(req);
  if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return null;
  const tokenHash = digest(token);
  const user = await db.prepare(`SELECT u.id, u.name, u.email, u.role, u.active, u.must_change, u.locale, u.market
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(tokenHash, Date.now());
  return user ? { user, tokenHash } : null;
}

export function createLogin(trustProxy) {
  const windowMs = 15 * 60 * 1000;
  const sources = counters(windowMs);
  const accounts = counters(windowMs);
  return async (withDatabase, req, data, ip) => {
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase().slice(0, 254) : '';
    const password = typeof data.password === 'string' && data.password.length <= 128 ? data.password : '';
    const now = Date.now();
    const accountKey = ip + ':' + email;
    if (sources.count(ip, now) >= 120 || accounts.count(accountKey, now) >= 5) {
      throw new HttpError(429, 'Muitas tentativas de login. Aguarde 15 minutos e tente novamente.');
    }
    const before = await withDatabase(db => db.prepare('SELECT id, password_hash FROM users WHERE email = ? AND active = 1').get(email));
    const ok = await verifyPassword(password, before?.password_hash);
    if (!ok) throw new HttpError(401, 'E-mail ou senha inválidos.');
    return withDatabase(async db => {
      if (db.dialect === 'd1') {
        const token = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + lifetime;
        const [, result, profile] = await db.batch([
          db.prepare('DELETE FROM sessions WHERE expires_at <= ?').raw(Date.now()),
          db.prepare(`INSERT INTO sessions (token_hash, user_id, expires_at)
            SELECT ?, id, ? FROM users WHERE id = ? AND active = 1 AND password_hash = ? RETURNING user_id`)
            .raw(digest(token), expiresAt, before.id, before.password_hash),
          db.prepare('SELECT ' + publicFields + ' FROM users WHERE id = ?').raw(before.id),
        ]);
        if (!result.results.length) throw new HttpError(401, 'E-mail ou senha inválidos.');
        accounts.clear(accountKey);
        sources.undo(ip);
        return { user: profile.results[0], cookie: sessionCookie(req, token, lifetime / 1000, trustProxy) };
      }
      const after = await db.prepare('SELECT id FROM users WHERE id = ? AND active = 1 AND password_hash = ?').get(before.id, before.password_hash);
      if (!after) throw new HttpError(401, 'E-mail ou senha inválidos.');
      await db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
      const result = { user: await readUser(db, after.id), cookie: await issueSession(db, req, after.id, trustProxy) };
      accounts.clear(accountKey);
      sources.undo(ip);
      return result;
    }, true);
  };
}

export async function logout(db, req, session, trustProxy) {
  if (session) await db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash);
  return sessionCookie(req, '', 0, trustProxy);
}

export async function changeInitialPassword(db, req, user, { password }, trustProxy) {
  if (!user.must_change) throw new HttpError(409, 'A troca inicial de senha já foi concluída.');
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new HttpError(400, 'Escolha uma senha com 12 a 128 caracteres.');
  }
  const stale = () => new HttpError(409, 'A troca inicial de senha já foi concluída.');
  const old = (await db.prepare(`SELECT u.password_hash FROM users u JOIN sessions s ON s.user_id = u.id
    WHERE u.id = ? AND u.must_change = 1 AND s.token_hash = ? AND s.expires_at > ?`)
    .get(user.id, digest(cookieToken(req)), Date.now()))?.password_hash;
  if (!old) throw stale();
  const [salt, previousHash] = old.split(':');
  if (timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(previousHash, 'hex'))) {
    throw new HttpError(400, 'A nova senha deve ser diferente da senha temporária.');
  }
  const hash = hashPassword(password);
  const update = db.prepare('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ? AND must_change = 1 AND password_hash = ?');
  if (db.dialect === 'd1') {
    const token = randomBytes(32).toString('base64url');
    const [changed, , , profile] = await db.batch([
      update.raw(hash, user.id, old),
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)').raw(user.id, user.id, hash),
      db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) SELECT ?, id, ? FROM users WHERE id = ? AND password_hash = ?')
        .raw(digest(token), Date.now() + lifetime, user.id, hash),
      db.prepare('SELECT ' + publicFields + ' FROM users WHERE id = ?').raw(user.id),
    ]);
    if (changed.meta.changes !== 1) throw stale();
    return { user: profile.results[0], cookie: sessionCookie(req, token, lifetime / 1000, trustProxy) };
  }
  if ((await update.run(hash, user.id, old)).changes !== 1) throw stale();
  await revoke(db, user.id);
  return { user: await readUser(db, user.id), cookie: await issueSession(db, req, user.id, trustProxy) };
}

export async function manageUsers(db, manager, method, path, input, markets = []) {
  const admin = manager.role === 'admin';
  const marketFor = (role, current = null) => {
    if (role === 'admin') return null;
    const market = input.market === undefined ? current : input.market || null;
    if (role === 'team_lead' && !market) throw new HttpError(400, 'Informe o país do Team Lead.');
    if (market !== null && market !== current && !markets.includes(market)) throw new HttpError(400, 'Mercado inválido.');
    return market;
  };
  const ensureAvailableCountry = async (role, market, except = 0) => {
    if (role === 'team_lead' && await db.prepare(
      "SELECT 1 FROM users WHERE role = 'team_lead' AND active = 1 AND market = ? AND id != ? LIMIT 1"
    ).get(market, except)) throw new HttpError(409, 'Já existe um Team Lead ativo neste país.');
  };
  const profileEdit = method === 'PATCH' && input.active !== false;
  if (manager.role === 'team_lead' && method === 'GET' && path === '/api/users') {
    return db.prepare("SELECT id, name, role, active, market FROM users WHERE role = 'partner' AND market = ? ORDER BY name, id").all(manager.market);
  }
  if (!admin && !(manager.role === 'gestor' && (method === 'GET' || profileEdit))) {
    throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.');
  }
  if (path === '/api/users' && method === 'GET') {
    return db.prepare('SELECT ' + publicFields + ' FROM users ORDER BY name').all();
  }
  if (path === '/api/users' && method === 'POST') {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 250) throw new HttpError(400, 'Informe o nome do usuário.');
    const email = normalizeEmail(input.email);
    if (!['partner', 'team_lead', 'gestor', 'admin'].includes(input.role)) throw new HttpError(400, 'Perfil inválido.');
    if (await db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'Já existe um usuário com esse e-mail.');
    const market = marketFor(input.role);
    await ensureAvailableCountry(input.role, market);
    const password = temporary();
    const { id } = await db.prepare(`INSERT INTO users (name, email, role, active, password_hash, must_change, market)
      VALUES (?, ?, ?, 1, ?, 1, ?) RETURNING id`).get(name, email, input.role, hashPassword(password), market);
    return { user: await readUser(db, id), temporaryPassword: password };
  }
  const match = path.match(/^\/api\/users\/([1-9]\d*)(?:\/(reset-password))?$/);
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new HttpError(404, 'Usuário não encontrado.');
  const target = await readUser(db, Number(match[1]));
  if (!target) throw new HttpError(404, 'Usuário não encontrado.');
  const keepAdmin = async () => {
    if (target.role === 'admin' && target.active && !await db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND active = 1 AND id != ?").get(target.id)) {
      throw new HttpError(409, 'Mantenha pelo menos um administrador ativo.');
    }
  };
  if (!match[2] && profileEdit) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 250) throw new HttpError(400, 'Informe o nome do usuário.');
    const email = normalizeEmail(input.email);
    const { role } = input;
    if (!['partner', 'team_lead', 'gestor', 'admin'].includes(role)) throw new HttpError(400, 'Perfil inválido.');
    if (!admin && (role === 'team_lead' || target.role === 'team_lead')) {
      throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.');
    }
    if (!admin && ((role !== target.role && (role === 'admin' || target.role === 'admin' || target.id === manager.id)) ||
        (target.role === 'admin' && email !== target.email))) {
      throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.');
    }
    if (await db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, target.id)) throw new HttpError(409, 'Já existe um usuário com esse e-mail.');
    if (role !== 'admin') await keepAdmin();
    if (['partner', 'team_lead'].includes(target.role) && role === 'gestor' &&
        await db.prepare('SELECT 1 FROM leads WHERE rep = ? LIMIT 1').get(target.id)) {
      throw new HttpError(409, 'Reatribua os leads deste Partner antes de alterar o perfil.');
    }
    const market = marketFor(role, target.market);
    if (target.active) await ensureAvailableCountry(role, market, target.id);
    const sessionRevoked = email !== target.email || role !== target.role || (role === 'team_lead' && market !== target.market);
    await db.prepare('UPDATE users SET name = ?, email = ?, role = ?, market = ? WHERE id = ?')
      .run(name, email, role, market, target.id);
    if (sessionRevoked) await revoke(db, target.id);
    return { user: await readUser(db, target.id), sessionRevoked };
  }
  if (target.id === manager.id) throw new HttpError(400, 'Não é possível alterar sua própria conta por aqui.');
  if (!match[2] && method === 'PATCH' && input.active === false) {
    await keepAdmin();
    await db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(target.id);
    await revoke(db, target.id);
    return { user: await readUser(db, target.id) };
  }
  if (match[2] && method === 'POST') {
    const email = normalizeEmail(input.email ?? target.email);
    if (await db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, target.id)) throw new HttpError(409, 'Já existe um usuário com esse e-mail.');
    await ensureAvailableCountry(target.role, target.market, target.id);
    const password = temporary();
    await db.prepare('UPDATE users SET email = ?, active = 1, password_hash = ?, must_change = 1 WHERE id = ?')
      .run(email, hashPassword(password), target.id);
    await revoke(db, target.id);
    return { user: await readUser(db, target.id), temporaryPassword: password };
  }
  throw new HttpError(404, 'Ação de usuário não encontrada.');
}

export function bootstrapManager(db, path, requestedEmail = 'joao@handa.local') {
  db.exec('BEGIN IMMEDIATE');
  let written;
  try {
    const manager = db.prepare("SELECT id, password_hash FROM users WHERE role = 'admin' ORDER BY active DESC, id LIMIT 1").get();
    if (!manager) throw new Error('Conta inicial do gerente não encontrada.');
    if (!manager.password_hash) {
      const email = normalizeEmail(requestedEmail);
      const password = temporary();
      db.prepare('UPDATE users SET email = ?, active = 1, password_hash = ?, must_change = 1 WHERE id = ?')
        .run(email, hashPassword(password), manager.id);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const contents = 'E-mail: ' + email + '\nSenha temporária: ' + password + '\n';
      const options = { mode: 0o600, flag: 'wx' };
      try {
        writeFileSync(path, contents, options);
        written = path;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const alternate = path + '.' + randomBytes(8).toString('hex');
        writeFileSync(alternate, contents, options);
        written = alternate;
      }
      chmodSync(written, 0o600);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    if (written) unlinkSync(written);
    throw error;
  }
  return written;
}
