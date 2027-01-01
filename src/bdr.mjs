import { randomUUID } from 'node:crypto';
import { artistExclusionMessage, excludedArtist, majorPublishers } from './bdr-eligibility.mjs';
import { HttpError } from './auth.mjs';
import { marketCode, normalizeSearch, publicUrl } from './domain.mjs';
import { parseCsv } from './import.mjs';
import { assessment, icpFormulaVersion, scoringResult, scoringSignal } from './icp.mjs';
import { leadSegment } from './segments.mjs';
import { youtubeChannel } from './verification-sources.mjs';

export const bdrSchema = `CREATE TABLE IF NOT EXISTS bdr_candidates (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, country TEXT NOT NULL, payload TEXT NOT NULL, evaluation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', decision_reason TEXT, decided_by BIGINT REFERENCES users(id),
  lead BIGINT, model TEXT, created TEXT NOT NULL
);`;

const invalid = message => { throw new HttpError(400, message); };
const numeric = ['spotify_monthly_listeners', 'youtube_views', 'youtube_subscribers', 'us_listeners', 'us_share_bps', 'tracks', 'catalog_start_year'];
const choices = {
  us_potential: ['low', 'medium', 'high'],
  publishing_ownership: ['self', 'independent', 'major'],
  audience_growth: ['declining', 'stable', 'growing'],
};
const textFields = ['name', 'artist', 'genre', 'label_distributor', 'publishing_situation', 'city', 'state',
  'booking_phone', 'public_email', 'business_email', 'us_audience_signal', 'international_audience_signal',
  'audience_growth_detail', 'verification_notes'];
const urls = ['spotify_url', 'youtube_url', 'instagram_url', 'website_url'];

export function bdrRecords(input) {
  let records = input.items;
  if (typeof input.csv === 'string') {
    try {
      const [header, ...rows] = parseCsv(Buffer.from(input.csv));
      if (!header?.includes('name') || new Set(header).size !== header.length) throw new Error();
      records = rows.filter(row => row.some(Boolean)).map(row => Object.fromEntries(header.map((key, i) => [key, row[i] || null])));
    } catch { invalid('CSV BDR inválido.'); }
  }
  if (!Array.isArray(records) || !records.length || records.length > 100) invalid('Envie de 1 a 100 sugestões.');
  return records;
}

export function bdrCandidate(raw, markets) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('Sugestão BDR inválida.');
  const country = marketCode(raw.country);
  if (!country || !markets.includes(country)) invalid('Mercado inválido ou desativado.');
  const result = { country, ...leadSegment(raw) };
  for (const key of textFields) {
    if (raw[key] == null || raw[key] === '') continue;
    const max = ['genre', 'booking_phone', 'name', 'artist', 'label_distributor', 'publishing_situation'].includes(key) ? 250 : 5000;
    if (typeof raw[key] !== 'string' || raw[key].length > max) invalid('Sugestão BDR inválida.');
    result[key] = raw[key].trim();
  }
  if (!result.name) invalid('Sugestão BDR inválida.');
  for (const key of ['public_email', 'business_email']) {
    if (result[key] && (result[key].length > 250 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result[key]))) invalid('Sugestão BDR inválida.');
  }
  for (const key of numeric) {
    const rawValue = raw[key] ?? (key === 'youtube_views' ? raw.youtube_total_views : null);
    if (rawValue == null || rawValue === '') continue;
    const value = /^\d+$/.test(String(rawValue)) ? Number(rawValue) : NaN;
    const max = { us_share_bps: 10000, tracks: 1000000, catalog_start_year: new Date().getUTCFullYear() }[key] ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(value) || value > max || value < (key === 'catalog_start_year' ? 1900 : 0)) invalid('Sugestão BDR inválida.');
    result[key] = value;
  }
  for (const [key, accepted] of Object.entries(choices)) {
    if (raw[key] == null || raw[key] === '') continue;
    if (!accepted.includes(raw[key])) invalid('Sugestão BDR inválida.');
    result[key] = raw[key];
  }
  for (const [key, value] of Object.entries(raw)) {
    if ((!urls.includes(key) && !/^[a-z_]+_source_url$/.test(key)) || !value) continue;
    if (typeof value !== 'string' || value.length > 2000 || !publicUrl(value)) invalid('URL de fonte inválida.');
    result[key] = value;
  }
  return result;
}

const bdrIdentity = candidate => ({ id: candidate.id, name: candidate.name, artist: candidate.artist ?? candidate.name,
  email: candidate.business_email ?? candidate.public_email ?? '', youtube_url: candidate.youtube_url });
const leadName = (value = '') => normalizeSearch(value ?? '').replace(/[\p{P}\s]+/gu, ' ').trim()
  || (value ?? '').trim().toLowerCase();
export const leadIdentity = ({ name, artist, email }) => ({
  name: leadName(name), artist: leadName(artist), email: normalizeSearch(email ?? ''),
});

export function excludedPublisher(candidate, extra = process.env.BDR_PUBLISHER_EXCLUSIONS ?? '') {
  if (candidate.segment !== 'b2b') return false;
  const name = leadName(candidate.name);
  return [...majorPublishers, ...extra.split(/[,\n]/)].map(leadName).filter(Boolean)
    .some(alias => name === alias || name.startsWith(alias + ' '));
}

export function bdrExclusion(candidate, evidence) {
  return excludedPublisher(candidate) ? 'Editora excluída da prospecção BDR.' :
    excludedArtist(candidate, evidence) ? artistExclusionMessage : null;
}

export function bdrPriority(candidate, evidence = []) {
  const catalogue = candidate.segment === 'b2b' && candidate.business_type === 'catalog_owner';
  const publisher = !catalogue || candidate.global_subpublishing === 'active' ? 0 :
    candidate.global_subpublishing === 'none' ? 3 : candidate.publisher_profile === 'independent_publisher' ? 2 :
      candidate.publisher_profile === 'publisher' ? 1 : 0;
  const rights = evidence.find(item => item.field === 'musicbrainz_rights' && item.source === 'musicbrainz')?.value;
  const recovery = !rights?.ipis?.length ? 0 : rights.worksWithoutIswc > 0 ? 2 : rights.workLinks === 0 ? 1 : 0;
  return { publisher, recovery };
}
export const compareBdrPriority = (a, b) => b.priority.publisher - a.priority.publisher || b.priority.recovery - a.priority.recovery ||
  (b.score ?? -1) - (a.score ?? -1);

export const bdrSegment = target => target.segment === 'b2b' ? 'b2b' : 'b2c';

export function bdrPriorityPicker(rows, target) {
  const queues = { b2c: [], b2b: [] };
  for (const row of rows) queues[bdrSegment(target(row))].push(row);
  for (const queue of Object.values(queues)) queue.sort(compareBdrPriority);
  return counts => counts.b2c <= counts.b2b
    ? queues.b2c.shift() ?? queues.b2b.shift()
    : queues.b2b.shift() ?? queues.b2c.shift();
}

export function leadDuplicate(list, candidate) {
  const incoming = leadIdentity(candidate);
  return list.find(other => {
    const identity = leadIdentity(other);
    return (incoming.email && incoming.email === identity.email) ||
      [identity.name, identity.artist].some(value => value && [incoming.name, incoming.artist].includes(value));
  });
}

export function duplicateBdrArtist(list, candidate) {
  const channel = youtubeChannel(candidate.youtube_url);
  if (!channel) return leadDuplicate(list, candidate);
  return list.find(other => youtubeChannel(other.youtube_url)?.href === channel.href)
    || leadDuplicate(channel.id ? list.filter(other => !youtubeChannel(other.youtube_url)?.id) : list, candidate);
}

export async function bdrIdentities(db) {
  const identities = await db.prepare('SELECT id, name, artist, email, youtube_url FROM leads').all();
  for (const row of await db.prepare('SELECT id, payload FROM bdr_candidates').all()) {
    identities.push(bdrIdentity({ ...JSON.parse(row.payload), id: row.id }));
  }
  return identities;
}

export async function ingestBdr(db, input, markets, { version, weights }, runId = randomUUID(), evidence = []) {
  const records = bdrRecords(input);
  const identities = await bdrIdentities(db);
  const items = [];
  const writes = [];
  const insert = db.prepare('INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [index, raw] of records.entries()) {
    let candidate;
    try { candidate = bdrCandidate(raw, markets); }
    catch (error) {
      if (!(error instanceof HttpError)) throw error;
      items.push({ row: index + 1, status: 'invalid', reason: error.message });
      continue;
    }
    const exclusion = bdrExclusion(candidate, evidence);
    if (exclusion) {
      items.push({ row: index + 1, status: 'invalid', reason: exclusion });
      continue;
    }
    if (duplicateBdrArtist(identities, bdrIdentity(candidate))) {
      items.push({ row: index + 1, status: 'duplicate' });
      continue;
    }
    const id = randomUUID(), at = new Date().toISOString();
    const evaluation = { ...assessment(scoringResult(scoringSignal(candidate, undefined, evidence), weights)),
      version, formulaVersion: icpFormulaVersion, weights, at };
    const params = [id, runId, candidate.country, JSON.stringify(candidate), JSON.stringify(evaluation), at];
    if (db.dialect === 'd1') writes.push(insert.raw(...params));
    else await insert.run(...params);
    identities.push(bdrIdentity({ ...candidate, id }));
    items.push({ row: index + 1, status: 'queued', id });
  }
  if (writes.length) await db.batch(writes);
  return { runId, items, ...Object.fromEntries(['queued', 'duplicate', 'invalid'].map(status => [status, items.filter(item => item.status === status).length])) };
}

export const bdrLeadFields = candidate => ({
  ...leadSegment(candidate),
  ...Object.fromEntries(numeric.map(key => [key, candidate[key]])),
  ...Object.fromEntries(Object.keys(choices).map(key => [key, candidate[key]])),
  ...Object.fromEntries(urls.map(key => [key, candidate[key]])),
  name: candidate.name, artist: candidate.artist ?? candidate.name, country: candidate.country, genre: candidate.genre,
  distributor: candidate.label_distributor, publisher: candidate.publishing_situation, phone: candidate.booking_phone,
  email: candidate.business_email ?? candidate.public_email, source: 'BDR',
  notes: candidate.verification_notes?.slice(0, 5000),
  enrichment_sources: [...new Set(Object.entries(candidate).flatMap(([key, value]) => key.endsWith('_url') ? [value] : []))].join('\n'),
});
