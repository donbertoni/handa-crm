import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { audienceFields, canReview, commission, enrichmentFields, hasSignedContract, spreadsheetRankFromNotes } from './domain.mjs';
import { assessmentSchema, icpLeadTypes, legacyIcpScore } from './icp.mjs';
import { onboardingSchema } from './onboarding.mjs';
import { bdrSchema } from './bdr.mjs';
import { meetingSchema } from './meetings.mjs';
import { verificationQuotaColumns, verificationSchema } from './verification.mjs';
import { segmentFields, splitFields } from './segments.mjs';
import { sdrSchema } from './sdr.mjs';
import { backfillStrategy, strategyColumns, strategySchema } from './strategy.mjs';
import { contentTranslationSchema } from './content-translations.mjs';
import { backfillCommissionRoles } from './commissions.mjs';

const legacyLabels = {
  contacted: 'Contato feito', qualified: 'Qualificado', diagnosis: 'Diagnóstico / levantamento',
  proposal: 'Proposta enviada', negotiation: 'Negociação',
};

export function viewLead({ stage, workflow_stage, commission_rep, commission_role, deal_fee_pct, deal_partner_pct,
  split_approved_by, split_approved_at, artist_agent: _artistAgent, ...lead }, manager = true) {
  const workflow = workflow_stage ?? (stage === 'signed' || stage === 'lost' ? stage : 'prospecting');
  return {
    ...lead,
    ...(legacyIcpScore(lead) && !lead.icp_pending_revision ? { icp_pending_revision: 'formula' } : {}),
    ...(manager ? { commission_rep: hasSignedContract(workflow) ? commission_rep ?? lead.rep : null,
      commission_role: hasSignedContract(workflow) ? commission_role : null,
      deal_fee_pct, deal_partner_pct, split_approved_by, split_approved_at } : {}),
    stage: workflow,
    legacyStage: !workflow_stage ? legacyLabels[stage] ?? null : null,
  };
}

export function legacyStageFor(stage) {
  if (hasSignedContract(stage)) return 'signed';
  if (stage === 'lost') return 'lost';
  return { verified: 'diagnosis', splits_confirmed: 'proposal' }[stage] ?? 'new';
}

export function openDb(file, { demo = process.env.HANDA_SEED_DEMO === '1' } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK(id = 1), rate INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, artist TEXT NOT NULL,
      email TEXT NOT NULL, phone TEXT NOT NULL, country TEXT NOT NULL, genre TEXT NOT NULL,
      distributor TEXT NOT NULL, publisher TEXT NOT NULL, links TEXT NOT NULL,
      tracks INTEGER, estimate INTEGER, source TEXT NOT NULL, rep INTEGER NOT NULL REFERENCES users(id),
      notes TEXT NOT NULL, stage TEXT NOT NULL,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY, lead INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      author INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS recoveries (
      id INTEGER PRIMARY KEY, lead INTEGER NOT NULL REFERENCES leads(id) ON DELETE RESTRICT,
      rep INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
      recovered TEXT, due TEXT, status TEXT NOT NULL, rate INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS icp_proposals (
      id INTEGER PRIMARY KEY, base_version INTEGER NOT NULL, weights TEXT NOT NULL, rationale TEXT NOT NULL,
      model TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', requested_by INTEGER NOT NULL REFERENCES users(id),
      requested_at TEXT NOT NULL, decided_by INTEGER REFERENCES users(id), decided_at TEXT
    );
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(onboardingSchema('INTEGER'));
    db.exec(assessmentSchema);
    db.exec(bdrSchema);
    db.exec(verificationSchema);
    db.exec(sdrSchema);
    for (const [table, column, type] of verificationQuotaColumns) {
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
    db.exec(meetingSchema);
    db.exec(strategySchema);
    db.exec(contentTranslationSchema);
    if (!db.prepare('PRAGMA table_info(document_versions)').all().some(column => column.name === 'activated_at')) {
      db.exec('ALTER TABLE document_versions ADD COLUMN activated_at TEXT');
    }
    if (!db.prepare('PRAGMA table_info(onboarding_invites)').all().some(column => column.name === 'gov_pdf')) {
      db.exec('ALTER TABLE onboarding_invites ADD COLUMN gov_pdf TEXT');
    }
    migrateUsers(db);
    const existingStrategy = new Set(db.prepare('PRAGMA table_info(strategy_ideas)').all().map(row => row.name));
    for (const [name, type] of Object.entries(strategyColumns)) {
      if (!existingStrategy.has(name)) db.exec(`ALTER TABLE strategy_ideas ADD COLUMN ${name} ${type}`);
    }
    db.exec(backfillStrategy);
    migrateLeads(db);
    const settingsColumns = new Set(db.prepare('PRAGMA table_info(settings)').all().map(column => column.name));
    if (!settingsColumns.has('handa_fee_pct')) db.exec('ALTER TABLE settings ADD COLUMN handa_fee_pct INTEGER NOT NULL DEFAULT 2000');
    if (!settingsColumns.has('handa_supplied_pct')) db.exec('ALTER TABLE settings ADD COLUMN handa_supplied_pct INTEGER NOT NULL DEFAULT 800');
    if (!settingsColumns.has('enabled_markets')) db.exec('ALTER TABLE settings ADD COLUMN enabled_markets TEXT');
    if (!settingsColumns.has('sdr_followup_days')) db.exec('ALTER TABLE settings ADD COLUMN sdr_followup_days INTEGER NOT NULL DEFAULT 4');
    if (!settingsColumns.has('latam_rates')) db.exec('ALTER TABLE settings ADD COLUMN latam_rates TEXT');
    const activityColumns = new Set(db.prepare('PRAGMA table_info(activity)').all().map(column => column.name));
    for (const [name, type] of Object.entries({ event: 'TEXT', from_stage: 'TEXT', to_stage: 'TEXT', partner_id: 'INTEGER', requested_at: 'TEXT' })) {
      if (!activityColumns.has(name)) db.exec(`ALTER TABLE activity ADD COLUMN ${name} ${type}`);
    }
    if (!db.prepare('SELECT 1 FROM settings').get()) {
      db.exec("INSERT INTO settings (id, rate) VALUES (1, 1000); INSERT INTO users (id, name, role) VALUES (1, 'João Bertoni', 'admin');");
      if (demo) seed(db);
    }
    migrateRecoveries(db);
    db.exec(backfillCommissionRoles);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  return db;
}

function migrateUsers(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(users)').all().map(column => column.name));
  const columns = { email: 'TEXT', password_hash: 'TEXT', active: 'INTEGER NOT NULL DEFAULT 0', must_change: 'INTEGER NOT NULL DEFAULT 1',
    locale: "TEXT CHECK(locale IN ('pt-BR', 'es', 'en'))", market: 'TEXT' };
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec('ALTER TABLE users ADD COLUMN ' + name + ' ' + definition);
  }
  db.exec(`
    UPDATE users SET role = CASE role WHEN 'manager' THEN 'admin' ELSE 'partner' END WHERE role IN ('manager', 'rep');
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users(email);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
  `);
}

function migrateRecoveries(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(recoveries)').all().map(column => column.name));
  if (!existing.has('paid_on')) db.exec('ALTER TABLE recoveries ADD COLUMN paid_on TEXT');
  if (!existing.has('payment_reference')) db.exec('ALTER TABLE recoveries ADD COLUMN payment_reference TEXT');
  if (!existing.has('created')) db.exec('ALTER TABLE recoveries ADD COLUMN created TEXT');
  if (!existing.has('fee_pct')) db.exec('ALTER TABLE recoveries ADD COLUMN fee_pct INTEGER');
  if (!existing.has('latam_split')) db.exec('ALTER TABLE recoveries ADD COLUMN latam_split TEXT');
}

function migrateLeads(db) {
  db.exec("UPDATE leads SET country = 'BR' WHERE LOWER(TRIM(country)) IN ('brasil', 'brazil')");
  const existing = new Set(db.prepare('PRAGMA table_info(leads)').all().map(column => column.name));
  const columns = { ipi: "TEXT NOT NULL DEFAULT ''", society: "TEXT NOT NULL DEFAULT ''", workflow_stage: 'TEXT',
    is_demo: 'INTEGER NOT NULL DEFAULT 0', next_contact: 'TEXT', contact_note: "TEXT NOT NULL DEFAULT ''",
    commission_rep: 'INTEGER REFERENCES users(id)', commission_role: 'TEXT', tier: "TEXT CHECK (tier IN ('A', 'B'))", spreadsheet_rank: 'TEXT',
    signing_status: 'TEXT', signing_requested_at: 'TEXT', signed_at: 'TEXT', approved_by: 'INTEGER REFERENCES users(id)',
    signing_reason: 'TEXT', origin: "TEXT NOT NULL DEFAULT 'handa' CHECK(origin IN ('handa', 'partner'))",
    ...segmentFields, ...splitFields, handa_route: "TEXT CHECK(handa_route IN ('direct', 'handoff'))" };
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${definition}`);
  }
  for (const name of enrichmentFields) if (!existing.has(name)) {
    db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${audienceFields.some(([key]) => key === name) ? 'INTEGER' : 'TEXT'}`);
  }
  for (const [name, type] of Object.entries(icpLeadTypes)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  }
  const setRank = db.prepare('UPDATE leads SET spreadsheet_rank = ? WHERE id = ?');
  for (const row of db.prepare("SELECT id, notes FROM leads WHERE COALESCE(TRIM(spreadsheet_rank), '') = '' AND notes LIKE '%Grupo / nicho:%'").all()) {
    const rank = spreadsheetRankFromNotes(row.notes);
    if (rank) setRank.run(rank, row.id);
  }
  if (!existing.has('is_demo')) {
    db.exec("UPDATE leads SET is_demo = 1 WHERE id IN (SELECT lead FROM activity WHERE body = 'Lead cadastrado na demonstração.')");
  }
  if (!existing.has('commission_rep')) db.exec("UPDATE leads SET commission_rep = rep WHERE stage = 'signed'");
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS leads_legacy_stage_changed
    AFTER UPDATE OF stage ON leads
    WHEN NEW.stage IS NOT OLD.stage AND NEW.workflow_stage IS OLD.workflow_stage
    BEGIN
      UPDATE leads SET workflow_stage = NULL WHERE id = NEW.id;
    END;
  `);
}

function seed(db) {
  db.exec(`
    INSERT INTO users (id, name, role) VALUES
      (2, 'Camila Torres', 'partner'),
      (3, 'Rafael Costa', 'partner'), (4, 'Valentina Rojas', 'partner');
  `);
  const leads = [
    ['Mariana Alves', 'Maré Alta', 'Brasil', 'MPB / Indie', 'Tratore', 42, 14800, 2, 'new'],
    ['Diego Moreno', 'Diego Moreno', 'México', 'Pop latino', 'ONErpm', 24, 8200, 3, 'new'],
    ['Laura Gómez', 'Luna de Sal', 'Colômbia', 'Folk latino', 'CD Baby', 36, 12350, 4, 'contacted'],
    ['Gabriel Nascimento', 'Gabriel Nascimento', 'Brasil', 'Samba', 'Believe', 29, 9400, 2, 'contacted'],
    ['Júlia Martins', 'Júlia M.', 'Brasil', 'Pop', 'Symphonic', 52, 18000, 2, 'qualified'],
    ['Camilo Ortiz', 'Cami Ortiz', 'Colômbia', 'Urbano', 'DistroKid', 31, 7200, 4, 'qualified'],
    ['Tomás Herrera', 'Tomás & Los Días', 'Argentina', 'Rock alternativo', 'CD Baby', 64, 23500, 3, 'diagnosis'],
    ['Isabel Ramírez', 'Isa Ramírez', 'México', 'Cantautora', 'ONErpm', 38, 15600, 4, 'proposal'],
    ['Pedro Oliveira', 'Pedro O.', 'Brasil', 'Hip-hop', 'Tratore', 47, 19600, 3, 'negotiation'],
    ['Bruna Campos', 'Bruna Campos', 'Brasil', 'MPB', 'Believe', 51, 22000, 2, 'signed'],
    ['Matías Silva', 'Matías Silva', 'Chile', 'Indie pop', 'DistroKid', 33, 14700, 4, 'signed'],
    ['Andrés Vega', 'Andrés Vega', 'Peru', 'Eletrônica', 'TuneCore', 18, 5800, 3, 'lost'],
  ];
  const insert = db.prepare(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, tracks, estimate, source, rep, notes, stage,
    created, updated, is_demo, commission_rep) VALUES (?, ?, ?, '', ?, ?, ?, '', '', ?, ?, ?, ?, '', ?, datetime('now', ?), datetime('now', ?), 1, ?)`);
  const log = db.prepare('INSERT INTO activity (lead, author, body, at) VALUES (?, ?, ?, datetime(\'now\', ?))');
  leads.forEach(([name, artist, country, genre, distributor, tracks, estimate, rep, stage], i) => {
    const days = `-${i + 2} days`;
    const { lastInsertRowid } = insert.run(name, artist, `artista${i + 1}@example.com`, country, genre,
      distributor, tracks, estimate * 100, ['Indicação', 'Pesquisa própria', 'Evento'][i % 3], rep, stage, days, days, stage === 'signed' ? rep : null);
    log.run(lastInsertRowid, rep, 'Lead cadastrado na demonstração.', days);
  });
  const recover = db.prepare(`INSERT INTO recoveries (lead, rep, amount, recovered, due, status, rate)
    VALUES (?, ?, ?, date('now', ?), date('now', ?), ?, 1000)`);
  recover.run(10, 2, 1000000, '-8 days', '+12 days', 'pending');
  recover.run(10, 2, 650000, '-40 days', '-15 days', 'paid');
  recover.run(10, 2, 500000, null, '+35 days', 'expected');
  recover.run(11, 4, 420000, '-3 days', '+18 days', 'pending');
}

export async function getRecoveries(db, user) {
  const staff = canReview(user.role);
  const rows = await db.prepare(`SELECT r.id, r.lead, r.amount, r.recovered, r.due, r.status, r.rate, r.fee_pct, r.paid_on, r.payment_reference, r.created,
    r.latam_split, CASE WHEN r.latam_split IS NULL THEN COALESCE(l.commission_rep, l.rep) END AS rep,
    l.rep AS follow_up_rep, l.name, l.artist, l.segment
    FROM recoveries r JOIN leads l ON l.id = r.lead
    ${staff ? '' : 'WHERE COALESCE(l.commission_rep, l.rep) = ? OR r.latam_split IS NOT NULL'} ORDER BY r.due IS NULL, r.due, r.id`)
    .all(...(staff ? [] : [user.id]));
  return rows.flatMap(({ latam_split, ...row }) => {
    if (!latam_split) return [{ ...row, commission: commission(row.amount, row.rate) }];
    const split = JSON.parse(latam_split);
    const own = split.filter(slice => slice.user === user.id);
    if (!staff && !own.length) return [];
    const shares = (staff ? split : own).map(slice => ({ ...slice, commission: commission(row.amount, slice.rate) }));
    return [{ ...row, rep: staff ? null : user.id, rate: shares.reduce((total, slice) => total + slice.rate, 0),
      commission: shares.reduce((total, slice) => total + slice.commission, 0), split: shares }];
  });
}

export function viewRecovery({ follow_up_rep, segment, fee_pct, ...row }, user) {
  if (canReview(user.role) || follow_up_rep === user.id) {
    return !canReview(user.role) && segment === 'b2b' ? row : { ...row, fee_pct };
  }
  return { limited: true, artist: row.artist || row.name, amount: row.amount, commission: row.commission, rate: row.rate,
    ...(row.split && { split: row.split, recovered: row.recovered, due: row.due, status: row.status, paid_on: row.paid_on }) };
}
