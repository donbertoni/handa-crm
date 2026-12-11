import { randomUUID } from 'node:crypto';
import { HttpError } from './auth.mjs';
import { canReview, marketCode } from './domain.mjs';

export const strategySchema = `
  CREATE TABLE IF NOT EXISTS strategy_ideas (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, country TEXT NOT NULL, body TEXT NOT NULL,
    submitted_by BIGINT NOT NULL REFERENCES users(id), submitted_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted', 'approved', 'rejected')),
    decided_by BIGINT REFERENCES users(id), decided_at TEXT, decision_note TEXT
  );
`;

export async function strategyRoute(db, user, method, path, input, markets) {
  const admin = user.role === 'admin';
  const teamLead = user.role === 'team_lead';
  if (!canReview(user.role) && !teamLead) throw new HttpError(403, 'Acesso negado.');
  if (method === 'GET' && path === '/api/strategy') {
    return db.prepare(`SELECT s.*, author.name AS submitted_name, reviewer.name AS decided_name
      FROM strategy_ideas s JOIN users author ON author.id = s.submitted_by
      LEFT JOIN users reviewer ON reviewer.id = s.decided_by
      ${teamLead ? 'WHERE s.country = ?' : ''}
      ORDER BY CASE WHEN s.status = 'submitted' THEN 0 ELSE 1 END, s.submitted_at DESC, s.id`)
      .all(...(teamLead ? [user.market] : []));
  }
  const at = new Date().toISOString();
  if (method === 'POST' && path === '/api/strategy') {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    const country = marketCode(input.country);
    if (!country || !markets.includes(country)) throw new HttpError(400, 'Mercado inválido ou desativado.');
    if (teamLead && country !== user.market) throw new HttpError(403, 'Acesso negado.');
    if (!title || title.length > 150 || !body || body.length > 5000) {
      throw new HttpError(400, 'Informe um título de até 150 caracteres e um texto de até 5.000 caracteres.');
    }
    const id = randomUUID();
    await db.prepare('INSERT INTO strategy_ideas (id, title, country, body, submitted_by, submitted_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, title, country, body, user.id, at);
    return { id };
  }
  const decision = method === 'PATCH' && path.match(/^\/api\/strategy\/([a-f0-9-]{36})$/);
  if (decision) {
    if (!admin) throw new HttpError(403, 'Acesso negado.');
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (!['approved', 'rejected'].includes(input.status) || note.length > 1000) {
      throw new HttpError(400, 'Decisão inválida.');
    }
    const row = await db.prepare(`UPDATE strategy_ideas SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?
      WHERE id = ? AND status = 'submitted' RETURNING id`).get(input.status, user.id, at, note || null, decision[1]);
    if (!row) throw new HttpError(409, 'A proposta não está pendente.');
    return row;
  }
  throw new HttpError(404, 'Rota não encontrada.');
}
