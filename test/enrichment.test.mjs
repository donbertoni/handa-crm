import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadEnrichment } from '../scripts/load-enrichment.mjs';
import { openDb } from '../src/db.mjs';

test('enrichment matches source and rank, preserves edits, and is idempotent', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, tier, spreadsheet_rank)
    VALUES ('Água Viva','', 'edited@example.test', '', '', '', '', '', '', '50 Targets Brasil', 1, 'João editou', 'new', 'A', 'Tier 3')`);
  const row = { name: 'Agua-Viva', pdf_group_niche: 'Tier 3 · MPB', business_email: 'source@example.test',
    business_email_source_url: 'https://example.test', booking_phone: '123', booking_phone_source_url: 'https://example.test',
    youtube_total_views: '400', youtube_total_views_source_url: 'https://youtube.com/example',
    youtube_url: 'https://youtube.com/example', youtube_url_source_url: 'https://youtube.com/example',
    spotify_monthly_listeners: 1234, verification_notes: 'Source note' };
  const data = [[row], []];
  assert.deepEqual(await loadEnrichment(db, data), { matched: 1, updated: 1, unmatched: 0, unchanged: 0 });
  assert.equal(db.prepare('SELECT youtube_views FROM leads').get().youtube_views, null);
  assert.deepEqual(await loadEnrichment(db, data, { apply: true }), { matched: 1, updated: 1, unmatched: 0, unchanged: 0 });
  assert.deepEqual({ ...db.prepare('SELECT email, phone, notes, youtube_views, spotify_monthly_listeners FROM leads').get() },
    { email: 'edited@example.test', phone: '123', notes: 'João editou', youtube_views: 400, spotify_monthly_listeners: null });
  assert.deepEqual(await loadEnrichment(db, data, { apply: true }), { matched: 1, updated: 0, unmatched: 0, unchanged: 1 });
  await assert.rejects(loadEnrichment(db, [[{ ...row, pdf_group_niche: 'Tier 1' }], []], { apply: true }), /Correspondência incompleta/);
});
