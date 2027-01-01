import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { assessment, icpFormulaVersion, scoringResult, scoringSignal } from './icp.mjs';
import { freeTextReasons, purgeUnusedTranslations } from './content-translations.mjs';
import { linkedMusicBrainz, musicBrainzRightsTarget, resolveVerification, verificationSources } from './verification-sources.mjs';
import { importedArtistEvent } from './import-provenance.mjs';
import { isProducerLead } from './domain.mjs';

const hasMusicBrainzRights = `EXISTS (SELECT 1 FROM verification_evidence
  WHERE kind = 'lead' AND target = CAST(leads.id AS TEXT) AND source = 'musicbrainz' AND field = 'musicbrainz_rights')`;
const discoveryPayloadForBackfill = `(SELECT b.payload FROM bdr_candidates b JOIN bdr_discovery_runs d ON d.id = b.run_id
  JOIN activity a ON a.lead = b.lead AND a.event = 'bdr_discovery_approved:' || b.id
  WHERE b.lead = leads.id AND b.status = 'approved' AND a.at >= leads.created
  ORDER BY a.at DESC, a.id DESC LIMIT 1) AS discovery_payload`;
const importedArtistForBackfill = `(SELECT a.body FROM activity a
  WHERE a.lead = leads.id AND a.event = '${importedArtistEvent}' AND a.at >= leads.created
  ORDER BY a.at DESC, a.id DESC LIMIT 1) AS imported_public_artist`;
export const readBackfillLeads = db => db.prepare(`SELECT id, name, artist, segment, business_type, country, links, enrichment_sources,
  ipi, created, CASE WHEN ${hasMusicBrainzRights} THEN 1 ELSE 0 END AS has_rights, ${discoveryPayloadForBackfill}, ${importedArtistForBackfill}
  FROM leads WHERE is_demo = 0 ORDER BY id`).all();
const readUnverifiedLead = (db, id) => db.prepare(`SELECT leads.*, ${discoveryPayloadForBackfill}, ${importedArtistForBackfill}
  FROM leads WHERE id = ? AND is_demo = 0 AND NOT ${hasMusicBrainzRights}`).get(id);
export const backfillRightsOptions = { publicOnly: true };

export const verificationSchema = `
CREATE TABLE IF NOT EXISTS gemini_quota (
  bucket TEXT PRIMARY KEY, state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gemini_deferred_scores (
  kind TEXT NOT NULL, target TEXT NOT NULL, next_attempt BIGINT NOT NULL,
  PRIMARY KEY (kind, target)
);
CREATE TABLE IF NOT EXISTS agent_sources (
  source TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, budget INTEGER NOT NULL,
  day TEXT, used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS verification_jobs (
  kind TEXT NOT NULL, target TEXT NOT NULL, source TEXT NOT NULL, next_at TEXT NOT NULL,
  status TEXT NOT NULL, error TEXT, last_run TEXT, claim TEXT,
  PRIMARY KEY (kind, target, source)
);
CREATE INDEX IF NOT EXISTS verification_due ON verification_jobs (source, next_at);
CREATE TABLE IF NOT EXISTS verification_evidence (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, source TEXT NOT NULL,
  field TEXT NOT NULL, value TEXT NOT NULL, url TEXT NOT NULL, verified_at TEXT NOT NULL, method TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artist_research_runs (
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  query_key TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, items TEXT,
  applied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (lead, query_key, source)
);
CREATE INDEX IF NOT EXISTS verification_target ON verification_evidence (kind, target, verified_at);
CREATE INDEX IF NOT EXISTS verification_musicbrainz_rights ON verification_evidence (kind, target)
  WHERE source = 'musicbrainz' AND field = 'musicbrainz_rights';
CREATE TABLE IF NOT EXISTS bdr_chats (
  owner BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  transcript TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bdr_discovery_config (
  id INTEGER PRIMARY KEY CHECK (id = 1), daily_cap INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_daily_goals (
  id INTEGER PRIMARY KEY CHECK (id = 1), bdr_target INTEGER NOT NULL, sdr_target INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bdr_discovery_runs (
  id TEXT PRIMARY KEY, day TEXT NOT NULL, country TEXT NOT NULL, started TEXT NOT NULL,
  finished TEXT, status TEXT NOT NULL, found INTEGER NOT NULL DEFAULT 0, duplicate INTEGER NOT NULL DEFAULT 0,
  below_threshold INTEGER NOT NULL DEFAULT 0, queued INTEGER NOT NULL DEFAULT 0, issues INTEGER NOT NULL DEFAULT 0,
  UNIQUE (day, country)
);
CREATE TABLE IF NOT EXISTS bdr_discovery_pending (
  country TEXT NOT NULL, identity TEXT NOT NULL, payload TEXT NOT NULL, evidence TEXT NOT NULL, created TEXT NOT NULL,
  PRIMARY KEY (country, identity)
);`;
export const verificationQuotaColumns = [
  ['leads', 'artist_agent', 'TEXT'],
  ['sdr_drafts', 'artist_agent_recipient', 'TEXT'],
  ['agent_sources', 'chat_used', 'INTEGER NOT NULL DEFAULT 0'],
  ['agent_sources', 'discovery_used', 'INTEGER NOT NULL DEFAULT 0'],
  ['bdr_chats', 'quota_day', 'TEXT'],
  ['bdr_chats', 'quota_used', 'INTEGER NOT NULL DEFAULT 0'],
  ['bdr_discovery_runs', 'explanation_pending', 'INTEGER NOT NULL DEFAULT 0'],
  ['bdr_discovery_runs', 'retry_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['artist_research_runs', 'next_attempt', 'BIGINT'],
  ['bdr_discovery_pending', 'next_attempt', 'BIGINT'],
];

const iso = ms => new Date(ms).toISOString();
const hour = 3600000;
const youtubeUnavailableRetry = 24;
const chatQuota = { partner: 300, staff: 1000 };
const majorAffiliationFields = ['artist_major_label', 'artist_major_publisher'];
export const verificationFields = ['youtube_views', 'catalog_start_year', 'us_potential', 'catalog_release_count', 'publisher_work_count'];
export const leadVerificationOwners = lead => JSON.parse(lead?.verification_owners ?? '{}');
export const evidenceOwners = (items, subject) => Object.fromEntries(items.filter(item =>
  verificationFields.includes(item.field) && item.value != null && item.value === subject[item.field])
  .map(item => [item.field, item.source]));
export const saveLeadVerificationOwners = (db, id, owners) => db.prepare('UPDATE leads SET verification_owners = ? WHERE id = ?')
  .run(Object.keys(owners).length ? JSON.stringify(owners) : null, id);
const defaultSource = source => ({ source, enabled: 1, budget: verificationSources[source], used: 0, chat_used: 0 });
const limitedError = error => /^(budget|provider|token|HTTP \d{3})$/.test(error.message) ? error.message : 'provider';
const digest = value => createHash('sha256').update(value).digest();
export const agentTokenMatches = (expected, supplied) => Boolean(expected && typeof supplied === 'string' &&
  timingSafeEqual(digest(expected), digest(supplied)));

export async function getVerification(db, kind, target, history = false) {
  return (await getVerifications(db, kind, [target], history)).get(String(target));
}

export async function getVerifications(db, kind, targets, history = false) {
  const result = new Map(targets.map(target => [String(target), { jobs: [], evidence: [] }]));
  if (!result.size) return result;
  if (db.dialect === 'd1' && result.size > 99) {
    const keys = [...result.keys()];
    for (let i = 0; i < keys.length; i += 99) {
      for (const [target, value] of await getVerifications(db, kind, keys.slice(i, i + 99), history)) {
        result.set(target, value);
      }
    }
    return result;
  }
  const where = `WHERE kind = ? AND target IN (${[...result.keys()].map(() => '?').join(',')})`;
  const params = [kind, ...result.keys()];
  const jobs = await db.prepare(`SELECT target, source, status, error, last_run FROM verification_jobs ${where} ORDER BY target, source`).all(...params);
  const evidence = await db.prepare(`SELECT target, source, field, value, url, verified_at, method FROM verification_evidence
    ${where} ORDER BY target, verified_at DESC, id DESC`).all(...params);
  for (const { target, ...job } of jobs) result.get(target).jobs.push(job);
  let previous, seen = new Set();
  for (const { target, ...row } of evidence) {
    if (target !== previous) { previous = target; seen = new Set(); }
    const key = row.source + ':' + row.field;
    if (!history && seen.has(key)) continue;
    seen.add(key);
    result.get(target).evidence.push({ ...row, value: JSON.parse(row.value) });
  }
  return result;
}

export async function addVerificationEvidence(db, kind, target, items, at) {
  for (const item of items) {
    await db.prepare(`INSERT INTO verification_evidence
      (id, kind, target, source, field, value, url, verified_at, method) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), kind, String(target), item.source, item.field, JSON.stringify(item.value), item.url, item.verified_at ?? at, item.method);
  }
}

export function createVerification({ read, write, adapters, currentWeights, withModel, afterChange, now = Date.now }) {
  let running = false;
  async function config(db, source) {
    return await db.prepare('SELECT * FROM agent_sources WHERE source = ?').get(source) ?? defaultSource(source);
  }
  async function personalUsage(db, user, day) {
    const usage = await db.prepare('SELECT quota_day, quota_used FROM bdr_chats WHERE owner = ?').get(user.id);
    return usage?.quota_day === day ? usage.quota_used : 0;
  }
  const personalLimit = user => chatQuota[user.role === 'partner' ? 'partner' : 'staff'];
  const savePersonalUsage = (db, user, day, used) => db.prepare(`INSERT INTO bdr_chats (owner, transcript, quota_day, quota_used) VALUES (?, ?, ?, ?)
    ON CONFLICT (owner) DO UPDATE SET quota_day = excluded.quota_day, quota_used = excluded.quota_used`)
    .run(user.id, '{"turns":[],"candidates":[],"result":null}', day, used);
  async function spendPersonal(db, user) {
    const day = iso(now()).slice(0, 10);
    const used = await personalUsage(db, user, day);
    if (used >= personalLimit(user)) return false;
    await savePersonalUsage(db, user, day, used + 1);
    return true;
  }
  async function spend(source, units, user, detailUnits = 0, discovery = false, expectedDay) {
    return write(async db => {
      const row = await config(db, source);
      const day = iso(now()).slice(0, 10);
      if (expectedDay && day !== expectedDay) return false;
      const used = row.day === day ? row.used : 0;
      const chatUsed = row.day === day ? row.chat_used : 0;
      const discoveryUsed = row.day === day ? row.discovery_used ?? 0 : 0;
      const required = units + detailUnits;
      if (!row.enabled || used + required > row.budget) return false;
      if ((user || discovery) && chatUsed + discoveryUsed + required > Math.floor(row.budget / 2)) return false;
      if (discovery && discoveryUsed + required > Math.floor(row.budget / 4)) return false;
      let personal = 0;
      if (user) {
        personal = await personalUsage(db, user, day);
        if (personal + required > personalLimit(user)) return false;
      }
      await db.prepare(`INSERT INTO agent_sources (source, enabled, budget, day, used, chat_used, discovery_used) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (source) DO UPDATE SET day = excluded.day, used = excluded.used, chat_used = excluded.chat_used,
        discovery_used = excluded.discovery_used`)
        .run(source, row.enabled, row.budget, day, used + units, chatUsed + (user ? units : 0), discoveryUsed + (discovery ? units : 0));
      if (user) await savePersonalUsage(db, user, day, personal + units);
      return true;
    });
  }
  async function settings() {
    return read(async db => {
      const sources = await Promise.all(Object.keys(verificationSources).map(async source => {
        const row = await config(db, source);
        return { source, configured: source === 'public_contacts' || Boolean(adapters[source]?.available), enabled: Boolean(row.enabled), budget: row.budget, maxBudget: verificationSources[source],
          used: row.day === iso(now()).slice(0, 10) ? row.used : 0 };
      }));
      const queue = await db.prepare('SELECT status, COUNT(*) AS count, MAX(last_run) AS last_run FROM verification_jobs GROUP BY status').all();
      const errors = await db.prepare("SELECT kind, target, source, error, last_run FROM verification_jobs WHERE error IS NOT NULL ORDER BY last_run DESC LIMIT 15").all();
      return { sources, queue, errors, running };
    });
  }
  async function configure(source, enabled, budget) {
    await write(async db => {
      await db.prepare(`INSERT INTO agent_sources (source, enabled, budget) VALUES (?, ?, ?)
        ON CONFLICT (source) DO UPDATE SET enabled = excluded.enabled, budget = excluded.budget`).run(source, +enabled, budget);
    });
  }
  async function activeSources(db) {
    const rows = await db.prepare('SELECT source, enabled FROM agent_sources').all();
    const disabled = new Set(rows.filter(row => !row.enabled).map(row => row.source));
    return Object.keys(verificationSources).filter(source => adapters[source]?.available && !disabled.has(source));
  }
  async function enqueueLead(db, id) {
    for (const source of await activeSources(db)) {
      await db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status) VALUES ('lead', ?, ?, ?, 'queued')
        ON CONFLICT (kind, target, source) DO NOTHING`).run(String(id), source, iso(now()));
    }
  }
  async function findTarget(db, job) {
    if (job.kind === 'lead') return db.prepare('SELECT * FROM leads WHERE id = ? AND is_demo = 0').get(Number(job.target));
    const row = await db.prepare("SELECT payload, evaluation FROM bdr_candidates WHERE id = ? AND status = 'pending'").get(job.target);
    return row ? { ...JSON.parse(row.payload), evaluation: JSON.parse(row.evaluation) } : null;
  }
  async function discoveryPayload(db, job) {
    if (!['youtube', 'musicbrainz'].includes(job.source)) return null;
    const target = job.kind === 'lead' ? 'lead' : 'id';
    const value = job.kind === 'lead' ? Number(job.target) : job.target;
    const row = await db.prepare(`SELECT b.payload FROM bdr_candidates b JOIN bdr_discovery_runs d ON d.id = b.run_id
      WHERE b.` + target + ' = ? LIMIT 1').get(value);
    return row ? JSON.parse(row.payload) : null;
  }
  async function sameYouTubeChannel(subject, profile) {
    if ((subject.youtube_url || null) === (profile.youtube_url || null)) return true;
    if (!subject.youtube_url || !profile.youtube_url || !adapters.youtube?.available) return false;
    const expected = await adapters.youtube.linked(profile, spend);
    const actual = await adapters.youtube.linked(subject, spend);
    return Boolean(expected && actual?.id === expected.id);
  }
  async function persist(db, job, metrics, at, artistProfileUrl, producer = false) {
    const subject = await findTarget(db, job);
    if (!subject) return false;
    const previous = await db.prepare(`SELECT id, source, field, value, url, method FROM verification_evidence
      WHERE kind = ? AND target = ? ORDER BY verified_at DESC, id DESC`).all(job.kind, job.target);
    const owners = job.kind === 'lead' ? leadVerificationOwners(subject) : subject.verification_owners ?? {};
    if (artistProfileUrl) {
      metrics = [...metrics, ...majorAffiliationFields.flatMap(field => {
        const prior = previous.find(row => row.source === 'musicbrainz' && row.field === field);
        const listed = previous.find(row => row.source === 'musicbrainz' && row.field === field.replace('major_', 'player_'));
        return (prior ? prior.value !== 'null' : listed && listed.value !== 'null') && !metrics.some(item => item.field === field)
          ? [{ field, value: null, url: artistProfileUrl, method: 'measured' }] : [];
      })];
    }
    const changed = {};
    for (const item of metrics) {
      const prior = previous.find(row => row.field === item.field && row.source === job.source);
      const current = subject[item.field];
      const owned = owners[item.field] === job.source;
      if (verificationFields.includes(item.field) && (owned || (item.value != null && (current == null || current === ''))) &&
          current !== item.value) {
        changed[item.field] = item.value;
        if (item.value == null) delete owners[item.field];
        else owners[item.field] = job.source;
      }
      if (prior?.value !== JSON.stringify(item.value) || prior?.url !== item.url || prior?.method !== item.method) {
        await addVerificationEvidence(db, job.kind, job.target, [{ ...item, source: job.source }], at);
      } else await db.prepare('UPDATE verification_evidence SET verified_at = ? WHERE id = ?').run(at, prior.id);
    }
    const fields = Object.keys(changed);
    if (!producer && !fields.length && !metrics.some(item => majorAffiliationFields.includes(item.field)) && job.kind === 'lead') return false;
    const { evidence } = await getVerification(db, job.kind, job.target);
    const signals = scoringSignal({ ...subject, ...changed }, undefined, evidence);
    const wasExcluded = (subject.evaluation?.reasons ?? JSON.parse(subject.icp_reasons ?? '[]')).includes('out_of_icp');
    if (!producer && !fields.length && Boolean(signals.excludedArtist) === wasExcluded) return false;
    const { version, weights } = await currentWeights(db);
    const result = assessment(scoringResult(signals, weights));
    if (job.kind === 'lead') {
      if (producer && subject.icp_score === result.score && subject.icp_evidence === JSON.stringify(result.evidence)) return false;
      await saveLeadVerificationOwners(db, Number(job.target), owners);
      const assignments = fields.map(field => field + ' = ?, ').join('');
      await db.prepare(`UPDATE leads SET ${assignments}icp_pending_revision = ?,
        icp_score = ?, icp_reasons = ?, icp_evidence = ?, icp_version = ?, icp_formula_version = ?, icp_scored_at = ?,
        icp_model = NULL WHERE id = ?`)
        .run(...Object.values(changed), withModel && !producer ? randomUUID() : null, result.score, JSON.stringify(result.reasons),
          JSON.stringify(result.evidence), version, icpFormulaVersion, at, Number(job.target));
      await purgeUnusedTranslations(db, freeTextReasons(subject.icp_reasons));
    } else {
      const { evaluation: _old, ...payload } = subject;
      Object.assign(payload, changed, { verification_owners: owners });
      const evaluation = { ...result, version, weights, formulaVersion: icpFormulaVersion, at };
      await db.prepare('UPDATE bdr_candidates SET payload = ?, evaluation = ?, model = NULL WHERE id = ?')
        .run(JSON.stringify(payload), JSON.stringify(evaluation), job.target);
    }
    return true;
  }
  async function tick(refresh) {
    if (running || !Object.values(adapters).some(adapter => adapter.available)) return false;
    running = true;
    try {
      const targetExists = `((kind = 'lead' AND EXISTS (SELECT 1 FROM leads WHERE CAST(id AS TEXT) = target AND is_demo = 0))
        OR (kind = 'bdr' AND EXISTS (SELECT 1 FROM bdr_candidates WHERE id = target AND status = 'pending')))`;
      const due = `(next_at <= ? OR (source = 'youtube' AND status = 'unavailable' AND last_run <= ?))`;
      const dueAt = ms => [iso(ms), iso(ms - youtubeUnavailableRetry * hour)];
      const available = refresh || await read(async db => {
        const sources = await activeSources(db);
        if (!sources.length) return false;
        const placeholders = sources.map(() => '(?)').join(',');
        return db.prepare(`WITH enabled_sources(source) AS (VALUES ${placeholders})
          SELECT 1 WHERE EXISTS (SELECT 1 FROM verification_jobs WHERE source IN (SELECT source FROM enabled_sources)
            AND ${due} AND ${targetExists})
          OR EXISTS (SELECT 1 FROM leads l CROSS JOIN enabled_sources s WHERE l.is_demo = 0 AND NOT EXISTS
            (SELECT 1 FROM verification_jobs j WHERE j.kind = 'lead' AND j.target = CAST(l.id AS TEXT) AND j.source = s.source))
          OR EXISTS (SELECT 1 FROM bdr_candidates b CROSS JOIN enabled_sources s WHERE b.status = 'pending' AND NOT EXISTS
            (SELECT 1 FROM verification_jobs j WHERE j.kind = 'bdr' AND j.target = b.id AND j.source = s.source))`)
          .get(...sources, ...dueAt(now()));
      });
      if (!available) return false;
      const claimed = await write(async db => {
        const sources = await activeSources(db);
        const time = now(), nowISO = iso(time);
        if (refresh) {
          const { kind, id, source, since } = refresh;
          if (!sources.includes(source)) return { skipped: 'disabled' };
          const job = { kind, target: String(id), source, claim: randomUUID() };
          const subject = await findTarget(db, job);
          if (!subject) return { skipped: 'missing' };
          const saved = await db.prepare(`SELECT status, last_run, next_at FROM verification_jobs
            WHERE kind = ? AND target = ? AND source = ?`).get(kind, job.target, source);
          if (saved?.status === 'running' && saved.next_at > nowISO) return { skipped: 'running' };
          if (saved?.last_run >= since && ['verified', 'unavailable', 'ambiguous', 'not_applicable'].includes(saved.status)) return { status: saved.status };
          const claim = await db.prepare(`INSERT INTO verification_jobs (kind, target, source, status, next_at, claim)
            VALUES (?, ?, ?, 'running', ?, ?) ON CONFLICT (kind, target, source)
            DO UPDATE SET status = excluded.status, next_at = excluded.next_at, claim = excluded.claim
            WHERE verification_jobs.status <> 'running' OR verification_jobs.next_at <= ?`)
            .run(kind, job.target, source, iso(time + hour), job.claim, nowISO);
          if (claim.changes !== 1) return { skipped: 'running' };
          return { job, subject, profile: await discoveryPayload(db, job), useMusicBrainz: sources.includes('musicbrainz') };
        }
        for (const source of sources) {
          await db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status)
            SELECT 'lead', CAST(id AS TEXT), ?, ?, 'queued' FROM leads WHERE is_demo = 0
            ON CONFLICT (kind, target, source) DO NOTHING`).run(source, nowISO);
          await db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status)
            SELECT 'bdr', id, ?, ?, 'queued' FROM bdr_candidates WHERE status = 'pending'
            ON CONFLICT (kind, target, source) DO NOTHING`).run(source, nowISO);
        }
        if (!sources.length) return null;
        const job = await db.prepare(`SELECT * FROM verification_jobs WHERE source IN (${sources.map(() => '?').join(',')})
          AND ${due} AND ${targetExists}
          ORDER BY next_at, kind, target, source LIMIT 1`).get(...sources, ...dueAt(time));
        if (!job) return null;
        const claim = randomUUID();
        const updated = await db.prepare(`UPDATE verification_jobs SET status = 'running', next_at = ?, claim = ?
          WHERE kind = ? AND target = ? AND source = ? AND ${due} AND ${targetExists}`)
          .run(iso(now() + hour), claim, job.kind, job.target, job.source, ...dueAt(time));
        if (updated.changes !== 1) return null;
        return { job: { ...job, claim }, subject: await findTarget(db, job), profile: await discoveryPayload(db, job),
          useMusicBrainz: sources.includes('musicbrainz') };
      });
      if (!claimed) return false;
      if (!claimed.job) return claimed;
      const { job, subject, profile, useMusicBrainz } = claimed;
      const producer = job.kind === 'lead' && job.source === 'youtube' && isProducerLead(subject,
        (await read(db => getVerification(db, job.kind, job.target))).evidence);
      let status = producer ? 'not_applicable' : 'unavailable', error = null, metrics = [], artistProfileUrl;
      try {
        const adapter = adapters[job.source];
        const labelId = subject?.segment === 'b2b' && job.source === 'musicbrainz' ? linkedMusicBrainz(subject, 'label') : null;
        if (labelId && subject?.business_type === 'catalog_owner' && subject.publisher_profile && adapter.publisherEvidence) {
          metrics = await adapter.publisherEvidence({ id: labelId, name: subject.name }, subject.country, spend);
          status = metrics.length ? 'verified' : 'unavailable';
        } else if (subject?.segment === 'b2b' && job.source === 'musicbrainz' && profile?.segment === 'b2b' &&
            adapter.companyEvidence && adapters.youtube?.available && await sameYouTubeChannel(subject, profile)) {
          const channel = await adapters.youtube.linked(profile, spend);
          if (channel) metrics = await adapter.companyEvidence(channel, subject.country, adapters.youtube, spend, labelId);
          status = metrics.length ? 'verified' : 'unavailable';
        }
        const resolved = !subject || producer || subject.segment === 'b2b' ? null : profile ? { status: 'unavailable', identity: await adapter.linked?.({ ...subject,
          musicbrainz_artist_source_url: job.source === 'musicbrainz' && profile.musicbrainz_artist_source_url &&
            await sameYouTubeChannel(subject, profile) ? profile.musicbrainz_artist_source_url : null,
        }, spend) } : await resolveVerification(adapter, job.kind === 'lead' ? { ...subject, name: '' } : subject, spend, { useMusicBrainz });
        if (resolved?.identity) {
          metrics = resolved.metrics ?? await adapter.fetch(resolved.identity, spend);
          status = metrics.length ? 'verified' : 'unavailable';
          if (job.source === 'musicbrainz' && metrics.length) artistProfileUrl = resolved.identity.url;
        } else if (resolved) status = resolved.status;
        if (subject && !metrics.length && (!profile || labelId) && job.source === 'musicbrainz' && adapter.rightsLookup &&
            (subject.segment === 'b2b' || job.kind === 'lead' && !subject.artist && !resolved?.identity)) {
          metrics = await adapter.rightsLookup(subject, spend);
          if (metrics.length) status = 'verified';
        }
        if (subject && profile && job.kind === 'lead' && job.source === 'musicbrainz' &&
            !(subject.segment === 'b2b' ? labelId : linkedMusicBrainz(subject, 'artist'))) {
          metrics = metrics.filter(item => item.field !== 'musicbrainz_rights');
        }
      } catch (failure) {
        error = limitedError(failure);
        status = error === 'budget' ? 'deferred' :
          refresh && job.source === 'musicbrainz' && error === 'HTTP 404' ? 'unavailable' : 'error';
      }
      const at = iso(now());
      const outcome = await write(async db => {
        const key = [job.kind, job.target, job.source, job.claim];
        if (!await db.prepare('SELECT 1 FROM verification_jobs WHERE kind = ? AND target = ? AND source = ? AND claim = ?').get(...key)) return null;
        if (refresh) {
          const current = await findTarget(db, job);
          if (!current || (job.kind === 'lead' ? current.updated !== subject.updated :
              JSON.stringify(current) !== JSON.stringify(subject))) {
            await db.prepare(`UPDATE verification_jobs SET status = 'queued', next_at = ?, claim = NULL
              WHERE kind = ? AND target = ? AND source = ? AND claim = ?`).run(at, ...key);
            return null;
          }
        }
        const updated = await persist(db, job, metrics, at, artistProfileUrl, producer);
        const retry = status === 'deferred' ? 4 : status === 'error' ? 12 :
          status === 'unavailable' && job.source === 'youtube' ? youtubeUnavailableRetry : 168;
        await db.prepare(`UPDATE verification_jobs SET status = ?, error = ?, last_run = ?, next_at = ?, claim = NULL
          WHERE kind = ? AND target = ? AND source = ? AND claim = ?`).run(status, error, at, iso(now() + retry * hour), ...key);
        return { updated };
      });
      if (refresh) return outcome ? { status, error, updated: outcome.updated } : { skipped: 'changed' };
      if (outcome?.updated && !producer) afterChange(job);
      return true;
    } finally { running = false; }
  }
  async function saveBackfillLeadRights(lead, evidence, at) {
    const rights = evidence.filter(item => item.field === 'musicbrainz_rights').map(item => ({ ...item, source: 'musicbrainz' }));
    if (!rights.length) return false;
    return write(async db => {
      const current = await readUnverifiedLead(db, lead.id);
      if (!current || ['created', 'name', 'artist', 'country', 'segment', 'business_type', 'links', 'enrichment_sources',
        'discovery_payload', 'imported_public_artist', 'ipi'].some(field => lead[field] !== current[field])) return false;
      await addVerificationEvidence(db, 'lead', lead.id, rights, at);
      return true;
    });
  }
  async function backfillLeadRights(id) {
    const adapter = adapters.musicbrainz;
    if (!adapter?.available || !adapter.rightsLookup) throw new Error('MusicBrainz não configurado.');
    const lead = await read(db => readUnverifiedLead(db, id));
    if (!lead || !musicBrainzRightsTarget(lead, backfillRightsOptions)) return false;
    const evidence = await adapter.rightsLookup(lead, spend, backfillRightsOptions);
    return saveBackfillLeadRights(lead, evidence, iso(now()));
  }
  return { spend, spendPersonal, spendDiscovery: (source, units, detailUnits) => spend(source, units, null, detailUnits, true),
    settings, configure, activeSources, enqueueLead, tick: () => tick(), backfillLeadRights, saveBackfillLeadRights,
    refreshLeadSource: (id, source, since) => tick({ kind: 'lead', id, source, since }),
    refreshBdrSource: (id, source, since) => tick({ kind: 'bdr', id, source, since }),
    rescoreArtistPlayers: (db, id) => persist(db, { kind: 'lead', target: String(id) }, [], iso(now()), undefined, true),
    chargeBackfillRequests: (units, day) => spend('musicbrainz', units, null, 0, false, day) };
}
