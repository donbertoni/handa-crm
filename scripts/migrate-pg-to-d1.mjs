import { createHash } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openPostgres } from '../src/postgres.mjs';
import { readDocumentValue, splitDocument } from '../src/document-chunks.mjs';
import { tables as snapshotTables } from './migrate-sqlite-to-pg.mjs';

const { users, settings, leads, ...dependentTables } = snapshotTables;
const tables = {
  users, settings, leads,
  ...dependentTables,
  bdr_discovery_pending: [...dependentTables.bdr_discovery_pending, 'next_attempt'],
  artist_research_runs: ['lead', 'query_key', 'source', 'status', 'items', 'applied', 'next_attempt'],
  gemini_quota: ['bucket', 'state'],
  gemini_deferred_scores: ['kind', 'target', 'next_attempt'],
  imports: ['name', 'fingerprint'],
};
const autoIds = ['users', 'leads', 'activity', 'recoveries', 'icp_proposals', 'document_versions', 'onboarding_invites', 'onboarding_submissions'];
const documentFields = { document_versions: 'pdf', onboarding_invites: 'gov_pdf', onboarding_submissions: 'pdf' };
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const literal = value => {
  if (value == null) return 'NULL';
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    return value.includes('\0') ? "CAST(X'" + Buffer.from(value).toString('hex') + "' AS TEXT)" : "'" + value.replaceAll("'", "''") + "'";
  }
  throw new TypeError('Tipo não suportado no snapshot PostgreSQL.');
};

function orderedRows(table, rows) {
  if (table !== 'sdr_drafts') return rows;
  const byId = new Map(rows.map(row => [row.id, row]));
  const ordered = new Set();
  const pending = new Set();
  const next = row => {
    if (ordered.has(row)) return;
    if (pending.has(row)) throw new Error('Ciclo encontrado em sdr_drafts.');
    pending.add(row);
    if (row.parent != null && byId.has(row.parent)) next(byId.get(row.parent));
    pending.delete(row);
    ordered.add(row);
  };
  rows.forEach(next);
  return [...ordered];
}

export function generateD1Sql(snapshotData, sequences = {}, { cleanTarget = true } = {}) {
  const sql = [];
  if (cleanTarget) {
    const dirty = [
      "EXISTS (SELECT 1 FROM users WHERE id <> 1 OR active <> 0 OR email IS NOT NULL OR password_hash IS NOT NULL)",
      "EXISTS (SELECT 1 FROM settings WHERE id <> 1 OR rate <> 1000 OR latam_rates IS NOT NULL OR enabled_markets IS NOT NULL OR handa_fee_pct <> 2000 OR handa_supplied_pct <> 800 OR sdr_followup_days <> 4)",
      ...[...Object.keys(dependentTables), 'leads', 'artist_research_runs', 'gemini_quota', 'gemini_deferred_scores',
        'imports', 'sessions', 'document_chunks', 'document_audit', 'rights_backfill_runs'].map(table => `EXISTS (SELECT 1 FROM ${quote(table)})`),
    ].join(' OR ');
    sql.push('CREATE TABLE IF NOT EXISTS d1_import_guard (id INTEGER PRIMARY KEY, clean_target INTEGER NOT NULL CONSTRAINT clean_target_required CHECK (clean_target = 1));');
    sql.push(`INSERT INTO d1_import_guard (id, clean_target) SELECT 1, CASE WHEN ${dirty} THEN 0 ELSE 1 END;`);
    for (const table of ['users', 'settings']) {
      if (!snapshotData[table]?.some(row => row.id === 1)) sql.push(`DELETE FROM ${quote(table)} WHERE id = 1;`);
    }
  }
  const chunks = new Set();
  const staged = new Set();
  const sqlValue = value => {
    const quoted = literal(value);
    if (Buffer.byteLength(quoted) < 900) return quoted;
    const hex = Buffer.from(value).toString('hex');
    const id = 'import:' + createHash('sha256').update(value).digest('hex');
    if (!staged.has(id)) {
      staged.add(id);
      for (let i = 0; i < hex.length; i += 80_000) {
        sql.push(`INSERT INTO document_chunks VALUES (${literal(id)}, ${i / 80_000}, '${hex.slice(i, i + 80_000)}');`);
      }
    }
    return `(SELECT cast(unhex(group_concat(data, '')) AS TEXT) FROM (SELECT data FROM document_chunks WHERE ref_id = ${literal(id)} ORDER BY chunk_index))`;
  };
  for (const [table, columns] of Object.entries(tables)) {
    for (const row of orderedRows(table, snapshotData[table] ?? [])) {
      const columnsToWrite = columns.filter(column => Object.hasOwn(row, column));
      if (!columnsToWrite.length) throw new Error('Linha do snapshot sem colunas: ' + table);
      const values = columnsToWrite.map(column => {
        if (documentFields[table] !== column) return sqlValue(row[column]);
        const { value, chunks: parts } = splitDocument(row[column]);
        if (parts.length && !chunks.has(parts[0][0])) {
          chunks.add(parts[0][0]);
          for (const part of parts) sql.push(`INSERT INTO document_chunks VALUES (${part.map(sqlValue).join(', ')});`);
        }
        return sqlValue(value);
      });
      const updates = columnsToWrite.filter(column => column !== 'id').map(column => `${quote(column)} = excluded.${quote(column)}`);
      const seed = (table === 'users' || table === 'settings') && row.id === 1;
      const conflict = seed ? ' ON CONFLICT("id") DO UPDATE SET ' + (updates.join(', ') || '"id" = excluded."id"') : '';
      sql.push(`INSERT INTO ${quote(table)} (${columnsToWrite.map(quote).join(', ')}) VALUES (${values.join(', ')})${conflict};`);
    }
  }
  for (const table of autoIds) {
    const sequence = sequences[table] ?? 0;
    if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Sequência PostgreSQL inválida: ' + table);
    sql.push(`INSERT INTO sqlite_sequence (name, seq) SELECT '${table}', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '${table}');`);
    sql.push(`UPDATE sqlite_sequence SET seq = MAX(seq, ${sequence}, COALESCE((SELECT MAX(id) FROM ${quote(table)}), 0)) WHERE name = '${table}';`);
  }
  sql.push("UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT MAX(id) FROM document_audit), 0)) WHERE name = 'document_audit';");
  if (staged.size) {
    for (const id of staged) sql.push(`DELETE FROM document_chunks WHERE ref_id = ${literal(id)};`);
  }
  return sql.join('\n') + '\n';
}

function fingerprint(rows) {
  const hashes = rows.map(values => createHash('sha256').update(JSON.stringify(values)).digest('hex')).sort();
  return { rows: hashes.length, sha256: createHash('sha256').update(hashes.join('')).digest('hex') };
}

export function snapshotManifest(data) {
  return Object.fromEntries(Object.entries(tables).map(([table, columns]) => {
    const rows = data[table] ?? [];
    if (rows.some(row => columns.some(column => !Object.hasOwn(row, column)))) {
      throw new Error('Snapshot incompleto: ' + table);
    }
    return [table, fingerprint(rows.map(row => columns.map(column => row[column])))];
  }));
}

export async function reconcileD1(db, manifest) {
  const mismatches = [];
  for (const [table, columns] of Object.entries(tables)) {
    const expected = manifest[table];
    if (!expected || !Number.isSafeInteger(expected.rows) || !/^[0-9a-f]{64}$/.test(expected.sha256)) {
      throw new Error('Manifesto inválido: ' + table);
    }
    const rows = await db.prepare('SELECT ' + columns.map(quote).join(', ') + ' FROM ' + quote(table)).all();
    if (documentFields[table]) for (const row of rows) {
      const field = documentFields[table];
      try { row[field] = await readDocumentValue(db, row[field]); }
      catch { throw new Error('Documento indisponível ou corrompido no destino: ' + table); }
    }
    const actual = fingerprint(rows.map(row => columns.map(column => row[column])));
    if (actual.rows !== expected.rows || actual.sha256 !== expected.sha256) {
      mismatches.push(`${table} (origem: ${expected.rows}, destino: ${actual.rows}; SHA-256 ${actual.sha256 === expected.sha256 ? 'igual' : 'divergente'})`);
    }
  }
  if (mismatches.length) throw new Error('Reconciliação D1 falhou: ' + mismatches.join('; '));
  return Object.keys(tables).length;
}

async function writePrivate(path, content) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(content); }
  catch (error) { await file.close(); await unlink(path); throw error; }
  finally { await file.close(); }
}

async function run() {
  const { values } = parseArgs({ options: { 'database-url': { type: 'string' }, out: { type: 'string' }, 'dry-run': { type: 'boolean' },
    'verify-dump': { type: 'string' }, manifest: { type: 'string' } } });
  if (values['verify-dump'] || values.manifest) {
    if (!values['verify-dump'] || !values.manifest || values.out || values['dry-run'] || values['database-url']) {
      throw new Error('Use --verify-dump e --manifest juntos, sem opções de exportação.');
    }
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false, allowExtension: false });
    try {
      const manifest = JSON.parse(await readFile(values.manifest, 'utf8'));
      try { db.exec(await readFile(values['verify-dump'], 'utf8')); }
      catch { throw new Error('Não foi possível ler o dump D1. Use um export completo do Wrangler.'); }
      console.log('Reconciliação D1 concluída (contagens e SHA-256): ' + await reconcileD1({
        dialect: 'd1', prepare: sql => db.prepare(sql),
      }, manifest) + ' tabelas.');
    } finally { db.close(); }
    return;
  }
  const url = values['database-url'] ?? process.env.DATABASE_URL ?? process.env.SUPABASE_DB_URL;
  if (!url || (!values['dry-run'] && !values.out)) throw new Error('Informe --database-url (ou DATABASE_URL/SUPABASE_DB_URL) e --out ou --dry-run.');
  const store = await openPostgres(url, { readOnly: true });
  try {
    const { data, sequences } = await store.withConnection(async db => {
      const data = {};
      for (const [table, columns] of Object.entries(tables)) {
        data[table] = await db.prepare('SELECT ' + columns.map(quote).join(', ') + ' FROM ' + quote(table)).all();
      }
      const sequences = {};
      for (const table of autoIds) {
        const row = await db.prepare('SELECT pg_sequence_last_value(pg_get_serial_sequence(?, ?)::regclass) AS value').get(table, 'id');
        sequences[table] = row.value ?? 0;
      }
      return { data, sequences };
    });
    if (!values['dry-run']) {
      const sql = generateD1Sql(data, sequences);
      const manifest = JSON.stringify(snapshotManifest(data), null, 2) + '\n';
      await writePrivate(values.out, sql);
      try { await writePrivate(values.out + '.manifest.json', manifest); }
      catch (error) { await unlink(values.out); throw error; }
    }
    console.log(JSON.stringify(Object.fromEntries(Object.entries(data).map(([table, rows]) => [table, rows.length])), null, 2));
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await run(); }
  catch (error) {
    console.error('Falha na exportação PostgreSQL → D1:', error.code ?? (error instanceof TypeError ? error.name : error.message));
    process.exitCode = 1;
  }
}
