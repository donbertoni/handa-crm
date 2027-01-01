import { hashPassword, normalizeEmail } from './auth.mjs';

export function openD1(d1, documents) {
  return {
    dialect: 'd1',
    documents,
    inTransaction: true,
    batch: statements => d1.batch(statements),
    prepare(sql) {
      const raw = (...values) => d1.prepare(sql).bind(...values);
      return {
        raw,
        async run(...values) {
          const result = await raw(...values).run();
          return { ...result, lastInsertRowid: result.meta.last_row_id, changes: result.meta.changes };
        },
        async get(...values) { return (await raw(...values).first()) ?? undefined; },
        async all(...values) { return (await raw(...values).all()).results; },
      };
    },
  };
}

export async function bootstrapD1(store, email, password) {
  if (await store.prepare("SELECT 1 FROM users WHERE role = 'admin' AND password_hash IS NOT NULL LIMIT 1").get()) return;
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new Error('Em um D1 vazio, configure INITIAL_MANAGER_EMAIL e INITIAL_MANAGER_PASSWORD (12–128 caracteres), ou importe o PostgreSQL primeiro.');
  }
  await store.prepare(`UPDATE users SET email = ?, password_hash = ?, active = 1, must_change = 1
    WHERE id = 1 AND role = 'admin' AND password_hash IS NULL AND active = 0
    AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND password_hash IS NOT NULL)`)
    .run(normalizeEmail(email), hashPassword(password));
}
