import { randomUUID } from 'node:crypto';
import { bdrCandidate, bdrExclusion, bdrIdentities, bdrPriority, bdrPriorityPicker, bdrSegment, duplicateBdrArtist, ingestBdr, leadDuplicate, leadIdentity } from './bdr.mjs';
import { HttpError } from './auth.mjs';
import { marketCode, publicUrl } from './domain.mjs';
import { assessment, scoringResult, scoringSignal } from './icp.mjs';
import { latestInstruction } from './meetings.mjs';
import { addVerificationEvidence, evidenceOwners, verificationFields } from './verification.mjs';
import { resolveVerification, youtubeDetailUnits } from './verification-sources.mjs';
import { bdrArtistCredits } from './bdr-artist-credits.mjs';

export const maxDiscoveryCap = 20;
const iso = ms => new Date(ms).toISOString();
const dayMs = 86400000;
const retryBackoffMs = 3600000;
const maxRoundRetries = 1;
const markets = new Intl.DisplayNames(['es'], { type: 'region' });
const brazil = new Intl.DisplayNames(['pt-BR'], { type: 'region' });
const emptyCounts = () => ({ found: 0, duplicate: 0, below_threshold: 0, issues: 0, explanation_pending: 0 });

export function createBdrDiscovery({ read, write, adapters, verification, enabledMarkets, currentWeights, evaluate, now = Date.now }) {
  let running = false;
  const dailyCap = async db => (await db.prepare('SELECT daily_cap FROM bdr_discovery_config WHERE id = 1').get())?.daily_cap ?? maxDiscoveryCap;
  const configure = cap => write(db => db.prepare(`INSERT INTO bdr_discovery_config (id, daily_cap) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET daily_cap = excluded.daily_cap`).run(cap));
  const settings = () => read(async db => ({
    dailyCap: await dailyCap(db), maxCap: maxDiscoveryCap,
    runs: await db.prepare('SELECT * FROM bdr_discovery_runs ORDER BY started DESC, country LIMIT 40').all(),
  }));
  const spend = (source, units) => verification.spendDiscovery(source, units, source === 'youtube' && units > youtubeDetailUnits ? youtubeDetailUnits : 0);
  const clearPending = (db, candidate) => db.prepare('DELETE FROM bdr_discovery_pending WHERE country = ? AND identity = ?')
    .run(candidate.country, leadIdentity(candidate).name);
  const defer = (candidate, evidence, nextAttempt) => write(db => db.prepare(`INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created, next_attempt)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (country, identity) DO UPDATE SET payload = excluded.payload,
    evidence = excluded.evidence, next_attempt = excluded.next_attempt`)
    .run(candidate.country, leadIdentity(candidate).name, JSON.stringify(candidate), JSON.stringify(evidence), iso(now()), nextAttempt ?? null));

  async function publicProfiles(draft, profiles, sources, counts) {
    const channels = profiles.filter(row => row.source === 'youtube');
    const catalogs = profiles.filter(row => row.source === 'musicbrainz');
    let youtube = channels.length === 1 ? channels[0] : null;
    let musicbrainz, catalogProfile, youtubeMetrics;
    if (sources.includes('musicbrainz') && catalogs.length <= 1) {
      const adapter = adapters.musicbrainz;
      try {
        const artist = catalogs[0] ?? (await resolveVerification(adapter, draft, spend)).identity;
        if (artist && (!artist.country || artist.country === draft.country) && publicUrl(artist.url)) {
          catalogProfile = await adapter.artistProfile(artist, spend);
          const links = new Map();
          let bestSubscribers = -1;
          if (sources.includes('youtube')) {
            const youtubeAdapter = adapters.youtube;
            for (const youtube_url of catalogProfile.youtube) {
              try {
                const channel = await youtubeAdapter.linked({ ...draft, youtube_url }, spend);
                if (!channel || links.has(channel.id)) continue;
                links.set(channel.id, channel);
                if (channels.length) continue;
                const metrics = await youtubeAdapter.fetch(channel, spend);
                const country = metrics.find(item => item.field === 'artist_country')?.value;
                if (!metrics.length || (country && country !== draft.country)) continue;
                const subscribers = metrics.find(item => item.field === 'youtube_subscribers')?.value ?? 0;
                if (subscribers > bestSubscribers) {
                  bestSubscribers = subscribers;
                  youtube = channel;
                  youtubeMetrics = metrics;
                }
              } catch (error) {
                counts.issues++;
                if (error.message === 'budget') break;
              }
            }
          }
          if (channels.length > 1) {
            const matched = channels.filter(channel => links.has(channel.id));
            if (matched.length === 1) youtube = matched[0];
          }
          if ((!youtube && catalogs.length) || (youtube && links.has(youtube.id))) musicbrainz = artist;
        }
      } catch { counts.issues++; }
    }
    return { youtube, musicbrainz, catalogProfile, youtubeMetrics };
  }

  async function study(country, profiles, sources, counts) {
    const name = profiles[0].name.trim();
    if (profiles[0].segment === 'b2b') {
      const channel = profiles[0];
      const publishers = profiles.filter(row => row.publisher_profile === 'publisher');
      const publisher = publishers.length === 1 ? publishers[0] : null;
      const draft = { name, country, segment: 'b2b', business_type: publisher?.business_type ?? channel.business_type,
        publisher_profile: publisher?.publisher_profile,
        youtube_url: publishers.length ? undefined : profiles.find(row => row.source === 'youtube')?.url };
      const evidence = [];
      if (sources.includes('musicbrainz')) {
        try {
          const result = publisher ? await adapters.musicbrainz.publisherEvidence?.(publisher, country, spend) :
            channel.source === 'youtube' ? await adapters.musicbrainz.companyEvidence?.(channel, country, adapters.youtube, spend) : [];
          for (const item of result ?? []) {
            evidence.push({ ...item, source: 'musicbrainz', verified_at: iso(now()) });
            draft[item.field + '_source_url'] = item.url;
            if (item.field === 'catalog_release_count' || item.field === 'publisher_work_count') draft[item.field] = item.value;
            if (item.field === 'publisher_youtube') draft.youtube_url = item.url;
          }
        } catch { counts.issues++; }
      }
      return { draft, evidence };
    }
    const draft = { name, artist: name, country };
    const evidence = [];
    const identities = await publicProfiles(draft, profiles, sources, counts);
    for (const source of sources) {
      const adapter = adapters[source];
      try {
        const identity = ['youtube', 'musicbrainz'].includes(source) ? identities[source] :
          (await resolveVerification(adapter, draft, spend, { useMusicBrainz: sources.includes('musicbrainz') })).identity;
        if (!identity || !publicUrl(identity.url)) continue;
        const metrics = (source === 'youtube' ? identities.youtubeMetrics : undefined) ??
          await adapter.fetch(identity, spend, source === 'musicbrainz' ? identities.catalogProfile : undefined);
        const statedCountry = identity.country ?? metrics.find(item => item.field === 'artist_country')?.value;
        if (statedCountry && statedCountry !== country) continue;
        if (identity.country && !metrics.some(item => item.field === 'artist_country')) {
          metrics.push({ field: 'artist_country', value: identity.country, url: identity.url, method: 'measured' });
        }
        if (source === 'youtube' && metrics.length) draft.youtube_url = identity.url;
        if (source === 'spotify' && metrics.length) draft.spotify_url = identity.url;
        if (source === 'musicbrainz' && metrics.length) draft.musicbrainz_artist_source_url = identity.url;
        for (const item of metrics) {
          if (!publicUrl(item.url)) continue;
          evidence.push({ ...item, source, verified_at: iso(now()) });
          draft[item.field + '_source_url'] = item.url;
          if (verificationFields.includes(item.field) && item.value != null && draft[item.field] == null) draft[item.field] = item.value;
        }
      } catch {
        counts.issues++;
      }
    }
    if (!bdrExclusion(draft, evidence)) {
      const result = await bdrArtistCredits(draft, { adapters, sources, spend, at: iso(now()) });
      evidence.push(...result.evidence);
      counts.issues += result.failed.length;
      if (result.failed.some(source => source === 'musicbrainz' || source === 'wikidata')) {
        return { draft, evidence, affiliationLookupFailed: true };
      }
    }
    return { draft, evidence };
  }

  async function promote(run, candidate, evidence, weights, explanation) {
    return write(async db => {
      if (iso(now()).slice(0, 10) !== run.day || !await db.prepare("SELECT 1 FROM bdr_discovery_runs WHERE id = ? AND status = 'running'").get(run.id)) return 'skipped';
      const cap = await dailyCap(db);
      const { total } = await db.prepare('SELECT COALESCE(SUM(queued), 0) AS total FROM bdr_discovery_runs WHERE day = ?').get(run.day);
      if (total >= cap) return 'skipped';
      const enabled = await enabledMarkets(db);
      if (!enabled.includes(candidate.country)) return 'skipped';
      const current = await currentWeights(db);
      if (current.version !== weights.version) return 'explanation_pending';
      if (bdrExclusion(candidate, evidence) ||
          assessment(scoringResult(scoringSignal(candidate, undefined, evidence), current.weights)).verdict !== 'high') return 'below_threshold';
      const { items: [item] } = await ingestBdr(db, { items: [candidate] }, enabled, current, run.id, evidence);
      if (item.status !== 'queued') return item.status === 'duplicate' ? 'duplicate' : 'issues';
      const row = await db.prepare('SELECT evaluation FROM bdr_candidates WHERE id = ?').get(item.id);
      const evaluation = JSON.parse(row.evaluation);
      await addVerificationEvidence(db, 'bdr', item.id, evidence, evaluation.at);
      const payload = { ...candidate, verification_owners: evidenceOwners(evidence, candidate) };
      await db.prepare('UPDATE bdr_candidates SET payload = ?, evaluation = ?, model = ? WHERE id = ?')
        .run(JSON.stringify(payload), JSON.stringify({ ...evaluation, reasons: explanation.reasons }), explanation.model, item.id);
      await clearPending(db, candidate);
      await db.prepare('UPDATE bdr_discovery_runs SET queued = queued + 1 WHERE id = ?').run(run.id);
      return 'queued';
    });
  }

  async function searchMarket(run, sources, leads) {
    const counts = emptyCounts();
    const seeds = [...new Set(leads.filter(row => row.segment !== 'b2b' && marketCode(row.country) === run.country)
      .map(row => scoringSignal(row).genre).filter(Boolean))].slice(0, 5);
    const term = [...seeds, ''][Math.floor(now() / dayMs) % (seeds.length + 1)];
    const market = (run.country === 'BR' ? brazil : markets).of(run.country);
    const profiles = [];
    let searched = 0, attempted = false;
    const searches = sources.flatMap(source => [
      ...(adapters[source].discover ? [[source, 'discover']] : []),
      ...(adapters[source].discoverPublishers ? [[source, 'discoverPublishers']] : []),
    ]).sort(([, a], [, b]) => Number(b === 'discoverPublishers') - Number(a === 'discoverPublishers'));
    for (const [source, method] of searches) {
      try {
        for (const profile of await adapters[source][method]({ country: run.country, term, market, includeBusinesses: true }, spend)) {
          const name = profile.name?.trim();
          if (!name || name.length > 250 || bdrExclusion(profile)) continue;
          const group = profiles.find(group => (group[0].segment ?? 'b2c') === (profile.segment ?? 'b2c') && leadDuplicate(group, { name }));
          if (!group) profiles.push([{ ...profile, source }]);
          else if (!group.some(row => row.source === source && row.id === profile.id)) group.push({ ...profile, source });
        }
        searched++;
        attempted = true;
      } catch (error) {
        if (error.message !== 'budget') attempted = true;
        counts.issues++;
      }
    }
    counts.found = profiles.length;
    return { counts, profiles, attempted, status: searched ? 'completed' : 'error' };
  }

  async function studyMarket(run, sources, { counts, profiles }, retryPending, ranked) {
    const identities = await read(bdrIdentities);
    const weights = await read(currentWeights);
    const pending = await read(db => db.prepare('SELECT identity, payload, evidence, next_attempt FROM bdr_discovery_pending WHERE country = ? ORDER BY created, identity')
      .all(run.country));
    for (const row of retryPending ? pending : []) {
      if (Number(row.next_attempt) > now()) continue;
      const candidate = JSON.parse(row.payload);
      const evidence = JSON.parse(row.evidence);
      if (bdrExclusion(candidate, evidence)) {
        await write(db => clearPending(db, candidate));
      } else if (duplicateBdrArtist(identities, candidate)) {
        counts.duplicate++;
        await write(db => clearPending(db, candidate));
      } else await collect(candidate, evidence);
    }
    const pendingNames = new Set(pending.map(row => row.identity));
    for (const group of profiles) {
      const name = group[0].name.trim();
      if (pendingNames.has(leadIdentity({ name }).name)) continue;
      if (group.some(profile => duplicateBdrArtist(identities, { name: profile.name,
        youtube_url: profile.source === 'youtube' ? profile.url : undefined }))) { counts.duplicate++; continue; }
      const { draft, evidence, affiliationLookupFailed } = await study(run.country, group, sources, counts);
      if (affiliationLookupFailed) continue;
      const countryField = draft.segment === 'b2b' ? 'company_country' : 'artist_country';
      if (!evidence.some(item => item.field === countryField && item.value === run.country) ||
          !evidence.some(item => item.field !== countryField && item.method === 'measured' && item.value != null)) {
        counts.below_threshold++;
        continue;
      }
      let candidate;
      try { candidate = bdrCandidate(draft, [run.country]); }
      catch (error) {
        if (!(error instanceof HttpError)) throw error;
        counts.issues++;
        continue;
      }
      await collect(candidate, evidence);
    }

    async function collect(candidate, evidence) {
      if (bdrExclusion(candidate, evidence)) {
        counts.below_threshold++;
        await write(db => clearPending(db, candidate));
        return;
      }
      const signals = scoringSignal(candidate, undefined, evidence);
      const { score, verdict } = assessment(scoringResult(signals, weights.weights));
      if (verdict !== 'high') {
        counts.below_threshold++;
        await write(db => clearPending(db, candidate));
        return;
      }
      ranked.push({ run, candidate, evidence, weights, counts, signals, score, priority: bdrPriority(candidate, evidence) });
    }
  }

  async function qualify({ run, candidate, evidence, weights, counts, signals }) {
    const cap = await read(async db => {
      const { total } = await db.prepare('SELECT COALESCE(SUM(queued), 0) AS total FROM bdr_discovery_runs WHERE day = ?').get(run.day);
      return total < await dailyCap(db);
    });
    if (!cap) return;
    let explanation, nextAttempt;
    if (evaluate) {
      try {
        const instruction = await read(db => latestInstruction(db, 'icp'));
        explanation = await evaluate(signals, weights.weights, instruction.instruction);
      } catch (error) {
        nextAttempt = error.nextAttempt;
        counts.issues++;
        const status = error?.message?.match(/^(?:Gemini|OpenRouter) HTTP \d{3}$/)?.[0];
        console.warn('Discovery ICP explanation unavailable:', status ?? 'evaluation failed');
      }
    }
    const status = explanation?.model && explanation.reasons?.length
      ? await promote(run, candidate, evidence, weights, explanation) : 'explanation_pending';
    if (status === 'explanation_pending') await defer(candidate, evidence, nextAttempt);
    else if (status === 'duplicate' || status === 'below_threshold') await write(db => clearPending(db, candidate));
    if (Object.hasOwn(counts, status)) counts[status]++;
    return status;
  }

  async function tick() {
    if (running) return false;
    running = true;
    try {
      const start = now();
      const day = iso(start).slice(0, 10);
      const expiry = iso(start - 7200000);
      const retryBefore = iso(start - retryBackoffMs);
      const { enabled, sources, existing, pending, quotaDue, cap, stale } = await read(async db => ({
        enabled: await enabledMarkets(db), sources: await verification.activeSources(db), cap: await dailyCap(db),
        existing: await db.prepare('SELECT country, status, finished, retry_count, queued FROM bdr_discovery_runs WHERE day = ?').all(day),
        pending: await db.prepare('SELECT DISTINCT country FROM bdr_discovery_pending WHERE next_attempt IS NULL OR next_attempt <= ?').all(start),
        quotaDue: await db.prepare('SELECT DISTINCT country FROM bdr_discovery_pending WHERE next_attempt <= ?').all(start),
        stale: await db.prepare("SELECT 1 FROM bdr_discovery_runs WHERE status = 'running' AND started <= ? LIMIT 1").get(expiry),
      }));
      if (stale) {
        await write(db => db.prepare("UPDATE bdr_discovery_runs SET status = 'error', finished = ?, issues = issues + 1 WHERE status = 'running' AND started <= ?")
          .run(iso(start), expiry));
      }
      if (!cap) return false;
      const canSearch = sources.some(source => adapters[source].discover || adapters[source].discoverPublishers);
      const pendingMarkets = new Set(pending.map(row => row.country));
      const quotaMarkets = new Set(quotaDue.map(row => row.country));
      const byCountry = new Map(existing.map(row => [row.country, row]));
      const hasRoom = existing.reduce((total, row) => total + row.queued, 0) < cap;
      const offset = enabled.length ? Math.floor(start / dayMs) % enabled.length : 0;
      const ordered = [...enabled.slice(offset), ...enabled.slice(0, offset)].filter(country => {
        const row = byCountry.get(country);
        if (!canSearch && !pendingMarkets.has(country)) return false;
        if (!row) return true;
        if (hasRoom && quotaMarkets.has(country) && ['completed', 'error', 'deferred'].includes(row.status)) return true;
        if (row.status === 'deferred') return canSearch;
        return hasRoom && row.status === 'error' && row.retry_count < maxRoundRetries && row.finished && row.finished <= retryBefore;
      });
      if (!ordered.length) return false;
      const leads = await read(db => db.prepare(`SELECT country, genre FROM leads WHERE is_demo = 0 AND icp_score IS NOT NULL
        AND genre <> '' ORDER BY icp_score DESC, id`).all());
      const batch = await write(async db => {
        const runs = [];
        for (const country of ordered) {
          const id = randomUUID();
          const quotaRetry = quotaMarkets.has(country) && Boolean(byCountry.get(country));
          const retry = byCountry.get(country)?.status === 'error';
          const claimed = quotaRetry ? await db.prepare(`UPDATE bdr_discovery_runs SET status = 'running', started = ?
            WHERE day = ? AND country = ? AND status IN ('completed', 'error', 'deferred')
              AND (SELECT COALESCE(SUM(queued), 0) FROM bdr_discovery_runs WHERE day = ?) <
                COALESCE((SELECT daily_cap FROM bdr_discovery_config WHERE id = 1), ?) RETURNING *`)
            .get(iso(now()), day, country, day, maxDiscoveryCap) : retry ? await db.prepare(`UPDATE bdr_discovery_runs SET status = 'running', started = ?
            WHERE day = ? AND country = ? AND status = 'error' AND retry_count < ? AND finished <= ?
              AND (SELECT COALESCE(SUM(queued), 0) FROM bdr_discovery_runs WHERE day = ?) <
                COALESCE((SELECT daily_cap FROM bdr_discovery_config WHERE id = 1), ?)
            RETURNING *`).get(iso(now()), day, country, maxRoundRetries, retryBefore, day, maxDiscoveryCap) :
            await db.prepare(`INSERT INTO bdr_discovery_runs (id, day, country, started, status)
            VALUES (?, ?, ?, ?, 'running') ON CONFLICT (day, country) DO UPDATE SET status = 'running', started = excluded.started
            WHERE bdr_discovery_runs.status = 'deferred' RETURNING *`).get(id, day, country, iso(now()));
          if (claimed) runs.push({ ...claimed, resumed: claimed.id !== id, retry: retry && !quotaRetry, quotaRetry });
        }
        return runs;
      });
      const searches = [];
      for (const run of batch) {
        const retryPending = (run.retry || run.quotaRetry) && pendingMarkets.has(run.country);
        const result = iso(now()).slice(0, 10) !== day ? null : retryPending
          ? { counts: { ...emptyCounts(), found: run.found }, profiles: [], attempted: true, status: 'completed' }
          : await searchMarket(run, sources, leads);
        if (result?.attempted || (result && !run.resumed && pendingMarkets.has(run.country))) {
          if (!result.attempted) result.status = 'deferred';
          searches.push({ run, result });
        } else await write(db => db.prepare(run.resumed
          ? "UPDATE bdr_discovery_runs SET status = ? WHERE id = ? AND status = 'running'"
          : "DELETE FROM bdr_discovery_runs WHERE id = ? AND status = 'running'")
          .run(...(run.resumed ? [run.retry ? 'error' : 'deferred', run.id] : [run.id])));
      }
      const ranked = [];
      for (const { run, result } of searches) {
        const { counts } = result;
        if (run.resumed) {
          for (const key of ['duplicate', 'below_threshold', 'explanation_pending', 'issues']) counts[key] += run[key];
        }
        try { await studyMarket(run, sources, result, !run.resumed || run.retry || run.quotaRetry, ranked); }
        catch (error) {
          console.error('Falha interna: discovery market:', error.code ?? error.name);
          counts.issues++;
          result.status = 'error';
        }
      }
      const queued = { b2c: 0, b2b: 0 };
      const promoted = await read(db => db.prepare(`SELECT b.payload FROM bdr_candidates b JOIN bdr_discovery_runs r ON r.id = b.run_id
        WHERE r.day = ?`).all(day));
      for (const row of promoted) queued[bdrSegment(JSON.parse(row.payload))]++;
      const next = bdrPriorityPicker(ranked, row => row.candidate);
      let prospect;
      while (queued.b2c + queued.b2b < cap && (prospect = next(queued))) {
        try {
          const status = await qualify(prospect);
          if (status === 'queued') queued[bdrSegment(prospect.candidate)]++;
          else if (status === 'explanation_pending') searches.find(({ run }) => run === prospect.run).result.status = 'error';
        }
        catch (error) {
          console.error('Falha interna: discovery market:', error.code ?? error.name);
          prospect.counts.issues++;
          searches.find(({ run }) => run === prospect.run).result.status = 'error';
        }
      }
      for (const { run, result: { counts, status, attempted } } of searches) {
        await write(db => db.prepare(`UPDATE bdr_discovery_runs SET found = ?, duplicate = ?, below_threshold = ?,
          issues = ?, explanation_pending = ?, finished = ?, status = ?, retry_count = retry_count + ?
          WHERE id = ? AND status = 'running'`)
          .run(counts.found, counts.duplicate, counts.below_threshold, counts.issues, counts.explanation_pending,
            iso(now()), status, run.retry && attempted ? 1 : 0, run.id));
      }
      return true;
    } finally { running = false; }
  }
  return { tick, settings, configure };
}
