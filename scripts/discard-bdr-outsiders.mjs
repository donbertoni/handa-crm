import pg from 'pg';
import { bdrExclusion, excludedPublisher } from '../src/bdr.mjs';
import { excludedArtist } from '../src/bdr-eligibility.mjs';

const args = process.argv.slice(2);
if (!process.env.DATABASE_URL || (args.length && (args.length !== 1 || args[0] !== '--apply'))) {
  throw new Error('Use DATABASE_URL with no arguments for a dry run, or pass --apply after backing up.');
}
const apply = args[0] === '--apply';
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
try {
  await client.connect();
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout = '10s'");
  const { rows } = await client.query(`SELECT id, country, payload FROM handa.bdr_candidates
    WHERE status = 'pending' AND lead IS NULL ORDER BY created, id` + (apply ? ' FOR UPDATE' : ''));
  const { rows: evidence } = await client.query(`SELECT DISTINCT ON (target, source, field) target, source, field, value, method
    FROM handa.verification_evidence WHERE kind = 'bdr' AND target = ANY($1::text[])
    ORDER BY target, source, field, verified_at DESC, id DESC`, [rows.map(row => row.id)]);
  const byId = Map.groupBy(evidence, row => row.target);
  const candidates = [];
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    const signals = (byId.get(row.id) ?? []).map(item => ({ ...item, value: JSON.parse(item.value) }));
    const reason = excludedPublisher(payload) ? 'excluded_publisher' : excludedArtist(payload, signals);
    if (!reason) continue;
    if (apply) {
      await client.query(`UPDATE handa.bdr_candidates SET status = 'dismissed', decision_reason = $2
        WHERE id = $1 AND status = 'pending' AND lead IS NULL`, [row.id, bdrExclusion(payload, signals)]);
    }
    candidates.push({ id: row.id, name: payload.artist || payload.name, country: row.country, reason });
  }
  const { rows: leads } = await client.query(`SELECT id, name, artist, country, segment, distributor, publisher, publishing_ownership
    FROM handa.leads WHERE is_demo = 0 ORDER BY id`);
  const { rows: leadEvidence } = await client.query(`SELECT DISTINCT ON (target, source, field) target, source, field, value, method
    FROM handa.verification_evidence WHERE kind = 'lead' AND target = ANY($1::text[])
      AND field IN ('artist_player_label', 'artist_player_publisher', 'artist_major_label', 'artist_major_publisher')
    ORDER BY target, source, field, verified_at DESC, id DESC`, [leads.map(lead => String(lead.id))]);
  const byLead = Map.groupBy(leadEvidence, row => row.target);
  const flaggedLeads = leads.flatMap(lead => {
    const signals = (byLead.get(String(lead.id)) ?? []).map(item => ({ ...item, value: JSON.parse(item.value) }));
    const reason = excludedPublisher(lead) ? 'excluded_publisher' : excludedArtist(lead, signals);
    return reason ? [{ id: lead.id, name: lead.artist || lead.name, country: lead.country, reason }] : [];
  });
  await client.query('COMMIT');
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', scanned: rows.length, candidates,
    leadsScanned: leads.length, flaggedLeads }, null, 2));
} catch (error) {
  console.error('BDR discard failed:', error.code ?? error.name);
  process.exitCode = 1;
} finally {
  await client.end();
}
