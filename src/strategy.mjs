import { randomUUID } from 'node:crypto';
import { HttpError } from './auth.mjs';
import { canReview, currentRole, marketCode } from './domain.mjs';

export const strategySchema = `
  CREATE TABLE IF NOT EXISTS strategy_ideas (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, country TEXT NOT NULL, body TEXT NOT NULL,
    submitted_by BIGINT NOT NULL REFERENCES users(id), submitted_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted', 'approved', 'rejected')),
    decided_by BIGINT REFERENCES users(id), decided_at TEXT, decision_note TEXT
  );
`;

export const strategyColumns = { submitted_role: 'TEXT', latam_by: 'BIGINT REFERENCES users(id)',
  latam_at: 'TEXT', latam_note: 'TEXT', decided_role: 'TEXT' };
export const backfillStrategy = `
  UPDATE strategy_ideas SET submitted_role = (SELECT role FROM users WHERE users.id = strategy_ideas.submitted_by)
   WHERE submitted_role IS NULL;
  UPDATE strategy_ideas SET decided_role = (SELECT role FROM users WHERE users.id = strategy_ideas.decided_by)
   WHERE decided_role IS NULL AND decided_by IS NOT NULL;
`;
const pendingRole = idea => ['partner', 'team_lead'].includes(currentRole(idea.submitted_role)) && !idea.latam_at ? 'admin' : 'gestor';

export async function strategyRoute(db, user, method, path, input, markets) {
  const partner = user.role === 'partner';
  const teamLead = user.role === 'team_lead';
  if (!canReview(user.role) && !teamLead && !partner) throw new HttpError(403, 'Acesso negado.');
  if (method === 'GET' && path === '/api/strategy') {
    const rows = await db.prepare(`SELECT s.*, author.name AS submitted_name, author.role AS current_author_role,
      reviewer.name AS decided_name, latam.name AS latam_name
      FROM strategy_ideas s JOIN users author ON author.id = s.submitted_by
      LEFT JOIN users reviewer ON reviewer.id = s.decided_by
      LEFT JOIN users latam ON latam.id = s.latam_by
      ${partner ? 'WHERE s.submitted_by = ?' : teamLead ? 'WHERE s.country = ?' : ''}
      ORDER BY CASE WHEN s.status = 'submitted' THEN 0 ELSE 1 END, s.submitted_at DESC, s.id`)
      .all(...(partner ? [user.id] : teamLead ? [user.market] : []));
    return rows.map(({ current_author_role, ...idea }) => {
      idea.submitted_role ??= currentRole(current_author_role);
      const pending_role = idea.status === 'submitted' ? pendingRole(idea) : null;
      return { ...idea, pending_role, can_decide: pending_role === user.role && idea.submitted_by !== user.id };
    }).filter(idea => user.role !== 'gestor' || idea.pending_role !== 'admin');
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
    await db.prepare('INSERT INTO strategy_ideas (id, title, country, body, submitted_by, submitted_at, submitted_role) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, country, body, user.id, at, user.role);
    return { id };
  }
  const decision = method === 'PATCH' && path.match(/^\/api\/strategy\/([a-f0-9-]{36})$/);
  if (decision) {
    if (!canReview(user.role)) throw new HttpError(403, 'Acesso negado.');
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (!['approved', 'rejected'].includes(input.status) || note.length > 1000) {
      throw new HttpError(400, 'Decisão inválida.');
    }
    const idea = await db.prepare(`SELECT s.*, COALESCE(s.submitted_role, u.role) AS author_role
      FROM strategy_ideas s JOIN users u ON u.id = s.submitted_by WHERE s.id = ?`).get(decision[1]);
    if (!idea || idea.status !== 'submitted') throw new HttpError(409, 'A proposta não está pendente.');
    const role = pendingRole({ ...idea, submitted_role: idea.author_role });
    if (idea.submitted_by === user.id || user.role !== role) throw new HttpError(403, 'Acesso negado.');
    const pending = `WHERE id = ? AND status = 'submitted' AND COALESCE(latam_at, '') = ? RETURNING id`;
    const changed = role === 'admin' && input.status === 'approved'
      ? await db.prepare('UPDATE strategy_ideas SET latam_by = ?, latam_at = ?, latam_note = ? ' + pending)
        .get(user.id, at, note || null, idea.id, idea.latam_at ?? '')
      : await db.prepare('UPDATE strategy_ideas SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, decided_role = ? ' + pending)
        .get(input.status, user.id, at, note || null, user.role, idea.id, idea.latam_at ?? '');
    if (!changed) throw new HttpError(409, 'A proposta não está pendente.');
    return { id: idea.id };
  }
  throw new HttpError(404, 'Rota não encontrada.');
}
