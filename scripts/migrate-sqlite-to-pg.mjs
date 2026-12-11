import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { openPostgres } from '../src/postgres.mjs';
import { currentRole, enrichmentFields, spreadsheetRankFromNotes } from '../src/domain.mjs';
import { icpLeadTypes } from '../src/icp.mjs';
import { segmentFields, splitFields } from '../src/segments.mjs';
import { sdrTables } from '../src/sdr.mjs';
import { backfillStrategy, strategyColumns } from '../src/strategy.mjs';
import { backfillCommissionRoles } from '../src/commissions.mjs';

export const tables = {
  users: ['id', 'name', 'role', 'email', 'password_hash', 'active', 'must_change', 'locale', 'market'],
  settings: ['id', 'rate', 'handa_fee_pct', 'handa_supplied_pct', 'enabled_markets', 'sdr_followup_days', 'latam_rates'],
  leads: ['id', 'name', 'artist', 'email', 'phone', 'country', 'genre', 'distributor', 'publisher', 'links', 'tracks',
    'estimate', 'source', 'rep', 'notes', 'stage', 'created', 'updated', 'ipi', 'society', 'workflow_stage', 'is_demo',
    'next_contact', 'contact_note', 'commission_rep', 'tier', 'spreadsheet_rank', 'signing_status', 'signing_requested_at', 'signed_at', 'approved_by', 'signing_reason', 'origin',
    ...enrichmentFields, ...Object.keys(icpLeadTypes), ...Object.keys(segmentFields), ...Object.keys(splitFields), 'handa_route', 'artist_agent', 'commission_role'],
  activity: ['id', 'lead', 'author', 'body', 'at', 'event', 'from_stage', 'to_stage', 'partner_id', 'requested_at'],
  strategy_ideas: ['id', 'title', 'country', 'body', 'submitted_by', 'submitted_at', 'status', 'decided_by', 'decided_at', 'decision_note', ...Object.keys(strategyColumns)],
  content_translations: ['content_hash', 'locale', 'translated'],
  recoveries: ['id', 'lead', 'rep', 'amount', 'recovered', 'due', 'status', 'rate', 'paid_on', 'payment_reference', 'created', 'fee_pct', 'latam_split'],
  icp_proposals: ['id', 'base_version', 'weights', 'rationale', 'model', 'status', 'requested_by', 'requested_at', 'decided_by', 'decided_at'],
  document_versions: ['id', 'kind', 'label', 'pdf', 'sha256', 'created_at', 'created_by', 'activated_at'],
  onboarding_invites: ['id', 'code_hash', 'expires_at', 'created_at', 'created_by', 'revoked_at', 'used_at', 'gov_hash', 'gov_agreement', 'gov_details_hash', 'gov_pdf'],
  onboarding_submissions: ['id', 'invite', 'agreement', 'playbook', 'name', 'cpf', 'email', 'phone', 'method', 'pdf', 'pdf_hash', 'receipt',
    'signature', 'submitted_at', 'status', 'reason', 'reviewed_at', 'reviewed_by', 'account'],
  prospect_evaluations: ['id', 'owner', 'snapshot'],
  bdr_candidates: ['id', 'run_id', 'country', 'payload', 'evaluation', 'status', 'decision_reason', 'decided_by', 'lead', 'model', 'created'],
  agent_instructions: ['id', 'agent', 'version', 'instruction', 'created', 'author'],
  fireflies_config: ['id', 'ciphertext', 'delete_after'],
  meetings: ['id', 'lead', 'author', 'transcript', 'analysis', 'playbook', 'instruction_version', 'created', 'source', 'external_id', 'delete_state', 'next_attempt'],
  meeting_delete_attempts: ['id', 'meeting', 'at', 'state'],
  agent_sources: ['source', 'enabled', 'budget', 'day', 'used', 'chat_used', 'discovery_used'],
  verification_jobs: ['kind', 'target', 'source', 'next_at', 'status', 'error', 'last_run', 'claim'],
  verification_evidence: ['id', 'kind', 'target', 'source', 'field', 'value', 'url', 'verified_at', 'method'],
  bdr_chats: ['owner', 'transcript', 'quota_day', 'quota_used'],
  ...sdrTables,
  bdr_discovery_config: ['id', 'daily_cap'],
  agent_daily_goals: ['id', 'bdr_target', 'sdr_target'],
  bdr_discovery_runs: ['id', 'day', 'country', 'started', 'finished', 'status', 'found', 'duplicate', 'below_threshold', 'queued', 'issues', 'explanation_pending', 'retry_count'],
  bdr_discovery_pending: ['country', 'identity', 'payload', 'evidence', 'created'],
};

const nonSerialTables = [...Object.keys(sdrTables), 'strategy_ideas', 'content_translations', 'prospect_evaluations', 'bdr_candidates', 'agent_instructions', 'fireflies_config', 'meetings', 'meeting_delete_attempts',
  'agent_sources', 'verification_jobs', 'verification_evidence', 'bdr_chats', 'bdr_discovery_config', 'agent_daily_goals', 'bdr_discovery_runs', 'bdr_discovery_pending'];
const snapshotOrder = { agent_sources: 'source', verification_jobs: 'kind, target, source', bdr_chats: 'owner',
  content_translations: 'content_hash, locale',
  bdr_discovery_pending: 'country, identity', sdr_drafts: 'parent IS NOT NULL, created_at, id', sdr_contact_checks: 'lead, day' };
const optionalTables = new Set(['icp_proposals', 'document_versions', 'onboarding_invites', 'onboarding_submissions', ...nonSerialTables]);
const addedFields = new Set(['locale', 'market', 'spreadsheet_rank', ...tables.leads.slice(26), ...tables.activity.slice(5)]);
const optionalFields = new Map([
  ...Object.keys(strategyColumns).map(field => ['strategy_ideas.' + field, null]),
  ['agent_sources.chat_used', 0], ['agent_sources.discovery_used', 0], ['bdr_chats.quota_day', null], ['bdr_chats.quota_used', 0],
  ['bdr_discovery_runs.explanation_pending', 0], ['bdr_discovery_runs.retry_count', 0],
  ['settings.enabled_markets', null],
  ['document_versions.activated_at', null],
  ['onboarding_invites.gov_pdf', null],
  ['recoveries.created', null], ['recoveries.fee_pct', null], ['leads.origin', 'handa'],
  ...Object.keys({ ...segmentFields, ...splitFields }).map(field => ['leads.' + field, field === 'segment' ? 'b2c' : null]),
  ['settings.handa_fee_pct', 2000], ['settings.handa_supplied_pct', 800],
  ['settings.sdr_followup_days', 4],
  ['leads.artist_agent', null], ['sdr_drafts.artist_agent_recipient', null],
  ['settings.latam_rates', null], ['leads.commission_role', null], ['recoveries.latam_split', null],
  ...[...enrichmentFields, ...Object.keys(icpLeadTypes)].map(field => ['leads.' + field, null]),
]);

export async function snapshot(db, { columnsByTable = {} } = {}) {
  const data = {};
  for (const [table, columns] of Object.entries(tables)) {
    if (optionalTables.has(table) && columnsByTable[table]?.size === 0) {
      data[table] = [];
      continue;
    }
    const selection = columns.filter(column => !(columnsByTable[table] && !columnsByTable[table].has(column) &&
      (optionalFields.has(table + '.' + column) || addedFields.has(column))));
    const rows = await db.prepare('SELECT ' + selection.join(', ') + ' FROM ' + table + ' ORDER BY ' + (snapshotOrder[table] ?? 'id')).all();
    data[table] = rows.map(row => Object.fromEntries(columns.map(column => [
      column, row[column] ?? optionalFields.get(table + '.' + column) ?? null,
    ])));
  }
  return data;
}

function snapshotValue(row, column, table) {
  if (column === 'spreadsheet_rank') return row[column]?.trim() || spreadsheetRankFromNotes(row.notes);
  if (column === 'role') return currentRole(row[column]);
  if (optionalFields.has(table + '.' + column)) return row[column] ?? optionalFields.get(table + '.' + column);
  if (addedFields.has(column)) return row[column] ?? null;
  return row[column];
}

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const snapshotFingerprint = data => 'v3:' + hash(Object.entries(tables)
  .filter(([table]) => !optionalTables.has(table) || data[table]?.length)
  .map(([table, columns]) => {
    const fields = columns.filter(column => !optionalFields.has(table + '.' + column) ||
      data[table].some(row => snapshotValue(row, column, table) !== optionalFields.get(table + '.' + column)));
    return data[table].map(row => fields.map(column => snapshotValue(row, column, table)));
  }));

export async function importSnapshot(store, data, { requireClean = true } = {}) {
  if (!data.users.some(user => currentRole(user.role) === 'admin' && user.active && user.password_hash) ||
    (requireClean && data.leads.some(lead => lead.is_demo || !['A', 'B'].includes(lead.tier)))) {
    throw new Error('Use um banco com gerente ativo e leads reais classificados.');
  }
  const fingerprint = snapshotFingerprint(data);
  const rowsFor = table => optionalTables.has(table) ? data[table] ?? [] : data[table];
  return store.withConnection(async (db, client) => {
    const imported = await db.prepare("SELECT fingerprint FROM imports WHERE name = 'initial-snapshot'").get();
    if (imported?.fingerprint === fingerprint) return { alreadyImported: true };
    if (imported && !imported.fingerprint.startsWith('v3:') &&
        (imported.fingerprint === hash(data) || snapshotFingerprint(await snapshot(db)) === fingerprint)) {
      await db.prepare("UPDATE imports SET fingerprint = ? WHERE name = 'initial-snapshot'").run(fingerprint);
      return { alreadyImported: true };
    }
    for (const table of Object.keys(tables)) {
      if (await db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) {
        throw new Error('O banco PostgreSQL de destino não está vazio.');
      }
    }
    for (const [table, columns] of Object.entries(tables)) {
      const insert = db.prepare('INSERT INTO ' + table + ' (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')');
      for (const row of rowsFor(table)) await insert.run(...columns.map(column => snapshotValue(row, column, table)));
      if (table !== 'settings' && !nonSerialTables.includes(table)) {
        await client.query("SELECT setval(pg_get_serial_sequence($1, 'id'), GREATEST(COALESCE(MAX(id), 1), 1), MAX(id) IS NOT NULL) FROM " + table, [table]);
      }
    }
    await client.query(backfillCommissionRoles);
    await client.query(backfillStrategy);
    await db.prepare("INSERT INTO imports (name, fingerprint) VALUES ('initial-snapshot', ?)").run(fingerprint);
    return Object.fromEntries(Object.keys(tables)
      .filter(table => !nonSerialTables.includes(table) || rowsFor(table).length)
      .map(table => [table, rowsFor(table).length]));
  }, true);
}

async function readSqlite(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const columnsByTable = Object.fromEntries(Object.keys(tables).map(table => [table,
      new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name))]));
    return await snapshot(db, { columnsByTable });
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
