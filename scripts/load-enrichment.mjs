import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb } from '../src/db.mjs';
import { enrichmentFields, normalizeSearch, publicUrl, socialFields } from '../src/domain.mjs';
import { openPostgres } from '../src/postgres.mjs';

const sources = ['50 Targets Brasil', '50 Targets Emergentes Brasil'];
const key = value => normalizeSearch(String(value ?? '')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const verified = (row, field) => publicUrl(row[field + '_source_url']) ? row[field] : null;
function metric(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
const potential = { high: 'high', alto: 'high', medium: 'medium', medio: 'medium', low: 'low', baixo: 'low' };

function enrichment(row) {
  const email = text(verified(row, 'business_email') ?? verified(row, 'public_email'));
  const links = Object.fromEntries(socialFields.map(([field]) => [field,
    publicUrl(verified(row, field) ?? verified(row, field.replace(/_url$/, '')))]));
  const urls = Object.entries(row).filter(([field]) => /^(?:spotify|youtube|us_audience|us_potential|instagram|tiktok|x_|facebook|linkedin|website|booking_phone|business_email|public_email).*_source_url$/.test(field))
    .map(([, value]) => publicUrl(value)).filter(Boolean);
  return {
    ...links,
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null,
    phone: text(verified(row, 'booking_phone')),
    notes: text(row.verification_notes ?? row.booking_context),
    youtube_views: metric(verified(row, 'youtube_total_views')),
    spotify_monthly_listeners: metric(verified(row, 'spotify_monthly_listeners')),
    us_audience: text(verified(row, 'us_audience_signal')),
    us_potential: potential[key(verified(row, 'us_potential'))] ?? null,
    enrichment_sources: [...new Set(urls)].join('\n') || null,
  };
}

export async function loadEnrichment(db, datasets, { apply = false, requireAll = true } = {}) {
  const leads = await db.prepare('SELECT * FROM leads WHERE is_demo = 0 AND source IN (?, ?)').all(...sources);
  const used = new Set();
  const output = { matched: 0, updated: 0, unmatched: 0, unchanged: 0 };
  const updates = [];
  for (const [index, rows] of datasets.entries()) {
    for (const row of rows) {
      const rank = key(String(row.pdf_group_niche ?? '').split('·')[0]);
      const name = key(row.name);
      const matches = leads.filter(lead => lead.source === sources[index] && rank && key(lead.spreadsheet_rank) === rank &&
        name && [key(lead.name), key(lead.artist)].includes(name));
      if (matches.length !== 1 || used.has(matches[0].id)) {
        output.unmatched++;
        continue;
      }
      const [lead] = matches;
      used.add(lead.id);
      output.matched++;
      const values = Object.entries(enrichment(row)).filter(([field, value]) => value !== null &&
        (enrichmentFields.includes(field) || ['email', 'phone', 'notes'].includes(field)) &&
        (lead[field] == null || (typeof lead[field] === 'string' && !lead[field].trim())));
      if (values.length) {
        output.updated++;
        updates.push([lead.id, values]);
      } else output.unchanged++;
    }
  }
  if (apply && requireAll && output.unmatched) throw new Error(`Correspondência incompleta: ${JSON.stringify(output)}`);
  if (apply) for (const [id, values] of updates) {
    await db.prepare(`UPDATE leads SET ${values.map(([field]) => field + ' = ?').join(', ')} WHERE id = ?`)
      .run(...values.map(([, value]) => value), id);
  }
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [tierA, tierB, flag] = process.argv.slice(2);
  if (!tierA || !tierB || (flag && flag !== '--apply') || (!process.env.DATABASE_URL && !process.env.HANDA_DB)) {
    throw new Error('Defina DATABASE_URL ou HANDA_DB e execute: node scripts/load-enrichment.mjs TIER_A.json TIER_B.json [--apply]');
  }
  const datasets = await Promise.all([tierA, tierB].map(async path => JSON.parse(await readFile(path, 'utf8'))));
  if (datasets.some(rows => !Array.isArray(rows) || rows.length !== 50)) throw new Error('São necessárias 50 linhas por planilha.');
  const apply = flag === '--apply';
  const run = db => loadEnrichment(db, datasets, { apply });
  if (process.env.DATABASE_URL) {
    const store = await openPostgres(process.env.DATABASE_URL);
    try { console.log(JSON.stringify(await store.withConnection(run, apply))); } finally { await store.close(); }
  } else {
    const db = openDb(process.env.HANDA_DB);
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await run(db);
      db.exec(apply ? 'COMMIT' : 'ROLLBACK');
      console.log(JSON.stringify(result));
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
}
