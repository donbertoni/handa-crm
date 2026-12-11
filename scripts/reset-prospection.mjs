import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb } from '../src/db.mjs';
import { deleteUnusedTranslation, leadTranslationTexts } from '../src/content-translations.mjs';
import { spreadsheetRankFromNotes } from '../src/domain.mjs';

const sources = ['50 Targets Brasil', '50 Targets Emergentes Brasil'];

export function resetProspection(db, mapping, expectedPerSource = 50) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const leads = db.prepare('SELECT id, source, notes, spreadsheet_rank FROM leads WHERE is_demo = 0').all();
    if (leads.length !== sources.length * expectedPerSource ||
      sources.some(source => leads.filter(lead => lead.source === source).length !== expectedPerSource)) {
      throw new Error('Os leads reais não correspondem aos totais esperados das duas planilhas.');
    }
    if (db.prepare('SELECT 1 FROM recoveries JOIN leads ON leads.id = recoveries.lead WHERE leads.is_demo = 0 LIMIT 1').get()) {
      throw new Error('Há recebimentos reais; a reinicialização não foi aplicada.');
    }
    const tiers = leads.map(lead => {
      const group = lead.spreadsheet_rank?.trim() || spreadsheetRankFromNotes(lead.notes);
      const source = mapping[lead.source];
      const tier = typeof source === 'string' ? source : source?.[group];
      if (tier !== 'A' && tier !== 'B') throw new Error('Falta o mapeamento TIER A/B para ' + lead.source + (group ? ' / ' + group : '') + '.');
      return [tier, group, lead.id];
    });
    const demo = db.prepare(`SELECT id, name,
      email IS NULL AND active = 0 AND must_change = 1 AND password_hash IS NULL
        AND NOT EXISTS (SELECT 1 FROM sessions WHERE user_id = users.id) AS removable
      FROM users WHERE role = 'partner' AND
      ((id = 2 AND name = 'Camila Torres') OR (id = 3 AND name = 'Rafael Costa') OR (id = 4 AND name = 'Valentina Rojas'))`).all();
    const demoTexts = db.prepare('SELECT id, notes, contact_note, signing_reason, icp_reasons FROM leads WHERE is_demo = 1').all()
      .flatMap(lead => leadTranslationTexts(lead, db.prepare('SELECT event, body FROM activity WHERE lead = ?').all(lead.id)));
    db.exec(`
      DELETE FROM recoveries WHERE lead IN (SELECT id FROM leads WHERE is_demo = 1);
      DELETE FROM leads WHERE is_demo = 1;
    `);
    for (const text of new Set(demoTexts)) deleteUnusedTranslation(db, text);
    const update = db.prepare("UPDATE leads SET tier = ?, spreadsheet_rank = ?, stage = 'new', workflow_stage = 'prospecting', commission_rep = NULL WHERE id = ?");
    for (const args of tiers) update.run(...args);
    for (const { id, removable } of demo) {
      if (!removable) continue;
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    }
    const result = {
      leads: db.prepare('SELECT tier, workflow_stage AS stage, COUNT(*) AS total FROM leads GROUP BY tier, workflow_stage ORDER BY tier').all(),
      users: db.prepare('SELECT role, COUNT(*) AS total FROM users GROUP BY role ORDER BY role').all(),
      recoveries: db.prepare('SELECT COUNT(*) AS total FROM recoveries').get().total,
      retainedDemoUsers: demo.filter(user => !user.removable).map(({ name }) => name),
    };
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [path, mappingPath] = process.argv.slice(2);
  if (!path || !mappingPath) throw new Error('Uso: node scripts/reset-prospection.mjs BANCO MAPA_DE_TIERS.json (faça um backup antes).');
  const mapping = JSON.parse(readFileSync(mappingPath, 'utf8'));
  const db = openDb(resolve(path));
  try {
    console.log(JSON.stringify(resetProspection(db, mapping)));
  } finally {
    db.close();
  }
}
