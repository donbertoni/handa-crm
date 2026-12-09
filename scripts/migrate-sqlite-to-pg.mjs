import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { openPostgres } from '../src/postgres.mjs';

export const tables = {
  users: ['id', 'name', 'role', 'email', 'password_hash', 'active', 'must_change', 'locale'],
  settings: ['id', 'rate'],
  leads: ['id', 'name', 'artist', 'email', 'phone', 'country', 'genre', 'distributor', 'publisher', 'links', 'tracks',
    'estimate', 'source', 'rep', 'notes', 'stage', 'created', 'updated', 'ipi', 'society', 'workflow_stage', 'is_demo',
    'next_contact', 'contact_note', 'commission_rep', 'tier', 'spreadsheet_rank'],
  activity: ['id', 'lead', 'author', 'body', 'at'],
  recoveries: ['id', 'lead', 'rep', 'amount', 'recovered', 'due', 'status', 'rate', 'paid_on', 'payment_reference'],
};

export async function snapshot(db, { hasLocale = true, hasSpreadsheetRank = true } = {}) {
  const data = {};
  for (const [table, columns] of Object.entries(tables)) {
    const selection = columns.map(column => (column === 'locale' && !hasLocale) ||
      (column === 'spreadsheet_rank' && !hasSpreadsheetRank) ? 'NULL AS ' + column : column);
    data[table] = await db.prepare('SELECT ' + selection.join(', ') + ' FROM ' + table + ' ORDER BY id').all();
  }
  return data;
}

export async function importSnapshot(store, data, { requireClean = true } = {}) {
  if (!data.users.some(user => user.role === 'manager' && user.active && user.password_hash) ||
    (requireClean && data.leads.some(lead => lead.is_demo || !['A', 'B'].includes(lead.tier)))) {
    throw new Error('Use um banco com gerente ativo e leads reais classificados.');
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return store.withConnection(async (db, client) => {
    const imported = await db.prepare("SELECT fingerprint FROM imports WHERE name = 'initial-snapshot'").get();
    if (imported?.fingerprint === fingerprint) return { alreadyImported: true };
    for (const table of Object.keys(tables)) {
      if (await db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) {
        throw new Error('O banco PostgreSQL de destino não está vazio.');
      }
    }
    for (const [table, columns] of Object.entries(tables)) {
      const insert = db.prepare('INSERT INTO ' + table + ' (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')');
      for (const row of data[table]) await insert.run(...columns.map(column =>
        ['locale', 'spreadsheet_rank'].includes(column) ? row[column] ?? null : row[column]));
      if (table !== 'settings') {
        await client.query("SELECT setval(pg_get_serial_sequence($1, 'id'), GREATEST(COALESCE(MAX(id), 1), 1), MAX(id) IS NOT NULL) FROM " + table, [table]);
      }
    }
    await db.prepare("INSERT INTO imports (name, fingerprint) VALUES ('initial-snapshot', ?)").run(fingerprint);
    return Object.fromEntries(Object.keys(tables).map(table => [table, data[table].length]));
  }, true);
}

async function readSqlite(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const hasLocale = db.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'locale');
    const hasSpreadsheetRank = db.prepare('PRAGMA table_info(leads)').all().some(column => column.name === 'spreadsheet_rank');
    return await snapshot(db, { hasLocale, hasSpreadsheetRank });
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [input, restore] = process.argv.slice(2);
  if (!input || !process.env.DATABASE_URL || (restore && restore !== '--restore-json')) {
    throw new Error('Defina DATABASE_URL e execute: node scripts/migrate-sqlite-to-pg.mjs CAMINHO [--restore-json].');
  }
  const data = restore
    ? JSON.parse(readFileSync(resolve(input), 'utf8')).data
    : await readSqlite(resolve(input));
  const store = await openPostgres(process.env.DATABASE_URL);
  try {
    console.log(JSON.stringify(await importSnapshot(store, data, { requireClean: !restore })));
  } finally {
    await store.close();
  }
}
