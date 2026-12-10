import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSearch } from '../src/domain.mjs';
import { importedArtistEvent } from '../src/import-provenance.mjs';
import { openPostgres } from '../src/postgres.mjs';
import { musicBrainzRightsTarget } from '../src/verification-sources.mjs';
import { backfillRightsOptions, readBackfillLeads } from '../src/verification.mjs';

export function originalImportedArtists(backup) {
  return backup.prepare(`SELECT l.id, l.created, l.source, l.artist, a.id AS activity_id, a.author
    FROM leads l JOIN activity a ON a.lead = l.id AND a.at = l.created
    WHERE l.source IN ('50 Targets Brasil', '50 Targets Emergentes Brasil')
      AND a.body = 'Artista importado de ' || l.source || '.'
      AND NOT EXISTS (SELECT 1 FROM activity other WHERE other.lead = l.id AND other.id <> a.id)
      AND TRIM(l.artist) <> '' AND l.artist = l.name
    ORDER BY l.id`).all();
}

const spelling = value => normalizeSearch(value ?? '').replace(/\s+/g, ' ');
const eligible = lead => !lead.has_rights && Boolean(musicBrainzRightsTarget(lead, backfillRightsOptions));

export async function restoreImportedArtists(db, originals, approvedPlan) {
  const leads = await readBackfillLeads(db);
  const live = new Map(leads.map(lead => [lead.id, lead]));
  const matches = [];
  let alreadyRecorded = 0, skipped = 0;
  const importActivity = db.prepare(`SELECT 1 FROM activity a JOIN leads l ON a.lead = l.id
    WHERE a.id = ? AND a.lead = ? AND a.author = ? AND a.at = l.created AND a.event IS NULL
      AND l.source = ? AND a.body = 'Artista importado de ' || l.source || '.'`);
  for (const original of originals) {
    const current = live.get(original.id);
    if (!current || current.created !== original.created || spelling(current.artist) !== spelling(original.artist) ||
        !await importActivity.get(original.activity_id, original.id, original.author, original.source)) {
      skipped++;
      continue;
    }
    if (current.imported_public_artist != null) {
      alreadyRecorded++;
      continue;
    }
    matches.push({ ...original, wasEligible: eligible(current), becomesEligible: eligible({ ...current, imported_public_artist: original.artist }) });
  }
  const plan = createHash('sha256').update(JSON.stringify(matches)).digest('hex');
  const before = leads.filter(eligible).length;
  const newlyEligible = matches.filter(row => !row.wasEligible && row.becomesEligible).length;
  const noLongerEligible = matches.filter(row => row.wasEligible && !row.becomesEligible).length;
  if (approvedPlan != null) {
    if (approvedPlan !== plan) throw new Error('A prévia mudou. Revise uma nova prévia antes de aplicar.');
    const insert = db.prepare('INSERT INTO activity (lead, author, body, at, event) VALUES (?, ?, ?, ?, ?)');
    for (const row of matches) await insert.run(row.id, row.author, row.artist, row.created, importedArtistEvent);
  }
  return { plan, originalRows: originals.length, matched: matches.length, alreadyRecorded, skipped,
    eligibleBefore: before, eligibleAfter: before + newlyEligible - noLongerEligible, newlyEligible,
    written: approvedPlan == null ? 0 : matches.length };
}

async function main() {
  const [source, mode, plan, ...extra] = process.argv.slice(2);
  const apply = mode === '--apply';
  if (!process.env.DATABASE_URL || !source || extra.length || (mode && mode !== '--preview' && !apply) ||
      (apply ? !/^[a-f0-9]{64}$/.test(plan ?? '') : plan != null)) {
    throw new Error('Informe DATABASE_URL e o backup SQLite original. Use --preview ou --apply <plano> após um backup novo.');
  }
  const backup = new DatabaseSync(source, { readOnly: true });
  let originals;
  try { originals = originalImportedArtists(backup); } finally { backup.close(); }
  const store = await openPostgres(process.env.DATABASE_URL, { readOnly: !apply, migrate: false });
  try {
    const result = await store.withConnection(db => restoreImportedArtists(db, originals, apply ? plan : undefined), apply);
    console.log(JSON.stringify(result));
  } finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => {
    console.error('Restauração de nomes interrompida:', error.message.split('\n')[0].replace(/postgres(?:ql)?:\/\/\S+/gi, '[database URL]'));
    process.exitCode = 1;
  });
}
