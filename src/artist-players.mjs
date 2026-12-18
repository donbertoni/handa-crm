import { createHash } from 'node:crypto';
import { excludedArtist, isMajor } from './bdr-eligibility.mjs';
import { isProducerLead, publicUrl } from './domain.mjs';
import { addVerificationEvidence, getVerification } from './verification.mjs';
import { linkedMusicBrainz } from './verification-sources.mjs';

export const artistPlayerFields = ['role', 'label', 'distributor', 'publisher', 'agent'];
const playerField = key => 'artist_player_' + key;
const identityOf = lead => lead.segment === 'b2c' && lead.artist?.trim() && {
  artist: lead.artist.trim(), country: lead.country,
};
const queryKey = (identity, source, lead) => {
  const profile = source === 'musicbrainz' ? linkedMusicBrainz(lead, 'artist') :
    source === 'youtube' ? lead.youtube_url : source === 'spotify' ? [lead.spotify_url, linkedMusicBrainz(lead, 'artist'),
      ...(!lead.spotify_url && !linkedMusicBrainz(lead, 'artist') && lead.youtube_url ? [lead.youtube_url] : [])] : null;
  return createHash('sha256').update(JSON.stringify(profile ? { ...identity, profile } : identity)).digest('hex');
};
const publicSource = value => {
  const url = publicUrl(value);
  return url?.startsWith('https://') ? url : null;
};

export function artistPlayers(lead, evidence) {
  const fields = Object.fromEntries([...artistPlayerFields, 'spotify', 'copyright'].map(key => {
    const row = ['manual_artist', 'spotify', 'musicbrainz', 'youtube', 'wikidata', 'gemini_search'].map(source =>
      evidence.find(item => item.field === playerField(key) && item.source === source)).find(item => item?.value);
    return [key, row ? { value: row.value, url: row.url, source: row.source } : null];
  }));
  const rightsHolders = ['label', 'publisher'].filter(key => fields[key]);
  const possibleB2b = rightsHolders.length > 0 && !excludedArtist(lead, evidence) &&
    rightsHolders.every(key => !isMajor(fields[key].value, 'label') && !isMajor(fields[key].value, 'publisher')) &&
    !isMajor(fields.distributor?.value, 'label') &&
    !evidence.some(item => item.field === 'artist_player_release_label' && isMajor(item.value, 'label'));
  return { ...fields, possibleB2b, producer: isProducerLead(lead, evidence) };
}

export async function saveArtistPlayers(db, lead, input, at) {
  const items = [];
  for (const key of artistPlayerFields.filter(key => key !== 'agent')) {
    const raw = input[key];
    if (raw == null) continue;
    if (typeof raw !== 'string' || raw.length > 250) return false;
    const value = raw.trim();
    const url = publicSource(input[key + '_url']);
    if (value && (!url || (key === 'role' && !['artist', 'producer'].includes(value)))) return false;
    if (value) items.push({ field: playerField(key), value, url, source: 'manual_artist', method: 'listed' });
  }
  for (const key of artistPlayerFields.filter(key => key !== 'agent' && Object.hasOwn(input, key))) {
    await db.prepare(`DELETE FROM verification_evidence
      WHERE kind = 'lead' AND target = ? AND source = 'manual_artist' AND field = ?`).run(String(lead.id), playerField(key));
  }
  await addVerificationEvidence(db, 'lead', lead.id, items, at);
  return true;
}

export async function detachArtistPlayerEvidence(db, id, source = null) {
  await db.prepare(`DELETE FROM verification_evidence WHERE kind = 'lead' AND target = ?
    AND source IN ('spotify', 'youtube', 'musicbrainz', 'wikidata', 'gemini_search')
    AND (field LIKE 'artist_player_%' OR field IN ('artist_major_label', 'artist_major_publisher'))
    ${source ? 'AND source = ?' : ''}`).run(String(id), ...(source ? [source] : []));
  await db.prepare(`UPDATE artist_research_runs SET applied = 0 WHERE lead = ? AND applied = 1
    ${source ? 'AND source = ?' : ''}`).run(id, ...(source ? [source] : []));
}

export function groundedArtistPlayers(candidate) {
  const texts = (candidate?.content?.parts ?? []).filter(part => !part.thought && typeof part.text === 'string').map(part => part.text);
  const metadata = candidate?.groundingMetadata;
  const supported = metadata?.groundingSupports ?? [];
  return artistPlayerFields.flatMap(key => {
    const line = texts.flatMap(text => text.split('\n')).find(text => text.startsWith(key + ': '));
    const value = line?.slice(key.length + 2).trim();
    if (!value || value.length > 250 || (key === 'role' && !['artist', 'producer'].includes(value))) return [];
    const urls = supported.filter(row => {
      const segment = row.segment?.text?.trim();
      return segment && (segment.includes(line) || line.includes(segment) && (segment.includes(value) || segment.includes(key + ':')));
    }).flatMap(row => (row.groundingChunkIndices ?? []).map(index => publicSource(metadata.groundingChunks?.[index]?.web?.uri)));
    const url = urls.find(Boolean);
    return url ? [{ field: playerField(key), value, url, method: 'listed' }] : [];
  });
}

export function createArtistPlayerResearch({ read, write, adapters, verifier, lookupArtist, wikidata, now = Date.now }) {
  const spend = (source, units) => verifier.spend(source, units);
  const getLead = (db, id) => db.prepare("SELECT * FROM leads WHERE id = ? AND is_demo = 0 AND segment = 'b2c'").get(id);
  const sources = {
    spotify: adapters.spotify?.available && adapters.spotify.artistLabelCredits &&
      ((lead, identity, useMusicBrainz) => adapters.spotify.artistLabelCredits(lead, spend, { useMusicBrainz })),
    youtube: adapters.youtube?.available && adapters.youtube.topicCredits &&
      ((lead, identity) => adapters.youtube.topicCredits(identity.artist, spend, lead.youtube_url)),
    musicbrainz: adapters.musicbrainz?.available && adapters.musicbrainz.artistLabelCredits &&
      (lead => adapters.musicbrainz.artistLabelCredits(lead, spend)),
    wikidata: wikidata && ((lead, identity) => wikidata(identity.artist, identity.country)),
    gemini_search: lookupArtist && (async (lead, identity) => groundedArtistPlayers(await lookupArtist(identity.artist, identity.country))),
  };
  const enabled = async (db, source) => sources[source] &&
    (!['spotify', 'youtube', 'musicbrainz'].includes(source) || (await verifier.activeSources(db)).includes(source));
  const plan = async (db, lead, source, fallback) => {
    const identity = identityOf(lead);
    if (!identity) return 'no_public_artist';
    const key = queryKey(identity, source, lead);
    const cached = await db.prepare('SELECT status, items, applied, next_attempt FROM artist_research_runs WHERE lead = ? AND query_key = ? AND source = ?')
      .get(lead.id, key, source);
    if (cached?.status === 'found' && !cached.applied) return { key, items: JSON.parse(cached.items) };
    const legacyFailure = source === 'gemini_search' && cached?.status === 'error';
    const spotifyCanUseMusicBrainz = source === 'spotify' && Boolean(linkedMusicBrainz(lead, 'artist') || lead.youtube_url);
    const useMusicBrainz = spotifyCanUseMusicBrainz &&
      (await verifier.activeSources(db)).includes('musicbrainz');
    const retryAmbiguous = useMusicBrainz && cached?.status === 'ambiguous_without_musicbrainz';
    if (cached && !legacyFailure && !retryAmbiguous && !['deferred', 'running'].includes(cached.status)) return 'cached';
    if (!await enabled(db, source)) return 'disabled';
    if (cached && !legacyFailure && !retryAmbiguous && (cached.next_attempt == null || Number(cached.next_attempt) > now()))
      return cached.status === 'running' ? 'cached' : 'deferred';
    if (source === 'gemini_search' && fallback) {
      for (const primary of ['spotify', 'youtube', 'musicbrainz', 'wikidata']) {
        if (await enabled(db, primary) && !await db.prepare(`SELECT 1 FROM artist_research_runs WHERE lead = ? AND query_key = ?
          AND source = ? AND status IN ('found', 'not_found', 'ambiguous', 'ambiguous_without_musicbrainz', 'deferred')`)
          .get(lead.id, queryKey(identity, primary, lead), primary))
          return 'waiting_for_primary';
      }
      const players = artistPlayers(lead, (await getVerification(db, 'lead', lead.id)).evidence);
      if (players.label && (players.role || players.producer)) return 'not_needed';
    }
    return { identity, key, useMusicBrainz };
  };
  const attach = async (db, id, source, key, items) => {
    await addVerificationEvidence(db, 'lead', id, items.map(item => ({ ...item, source })), new Date().toISOString());
    await db.prepare('UPDATE artist_research_runs SET applied = 1 WHERE lead = ? AND query_key = ? AND source = ?').run(id, key, source);
    const affectsScore = items.some(item => /^artist_(?:major_|player_role)/.test(item.field) ||
      source === 'wikidata' && ['label', 'publisher'].some(type => item.field === playerField(type) && isMajor(item.value, type)));
    if (affectsScore) await verifier.rescoreArtistPlayers(db, id);
  };
  return {
    async retryDue() {
      const due = await read(db => db.prepare(`SELECT r.lead, r.source, r.query_key, l.artist, l.country, l.segment,
        l.links, l.enrichment_sources, l.youtube_url, l.spotify_url FROM artist_research_runs r JOIN leads l ON l.id = r.lead
        WHERE l.is_demo = 0 AND r.status IN ('deferred', 'running') AND r.next_attempt <= ? ORDER BY r.next_attempt`).all(now()));
      for (const next of due) {
        const identity = identityOf(next);
        if (!sources[next.source] || !identity || queryKey(identity, next.source, next) !== next.query_key) continue;
        const result = await this.run(next.lead, next.source, { fallback: next.source === 'gemini_search' });
        if (['waiting_for_primary', 'disabled'].includes(result.status)) continue;
        if (result.status === 'not_needed') await write(db => db.prepare(`DELETE FROM artist_research_runs WHERE lead = ? AND source = ?
          AND query_key = ? AND status IN ('deferred', 'running') AND next_attempt <= ?`).run(next.lead, next.source, next.query_key, now()));
        return result;
      }
    },
    async preview(db, lead, source, fallback) {
      const next = await plan(db, lead, source, fallback);
      return typeof next === 'string' ? next : 'ready';
    },
    async run(id, source, { fallback = false } = {}) {
      const claim = await write(async db => {
        const lead = await getLead(db, id);
        if (!lead) return 'not_applicable';
        const next = await plan(db, lead, source, fallback);
        if (typeof next === 'string') return next;
        if (next.items) {
          await attach(db, id, source, next.key, next.items);
          return 'restored';
        }
        const lease = now() + 15 * 60000;
        const inserted = await db.prepare(`INSERT INTO artist_research_runs (lead, query_key, source, status, next_attempt)
          VALUES (?, ?, ?, 'running', ?) ON CONFLICT (lead, query_key, source) DO UPDATE SET status = 'running', next_attempt = excluded.next_attempt
          WHERE (artist_research_runs.status IN ('deferred', 'running') AND artist_research_runs.next_attempt <= ?)
            OR (artist_research_runs.source = 'gemini_search' AND artist_research_runs.status = 'error')
            OR (artist_research_runs.status = 'ambiguous_without_musicbrainz' AND ? = 1) RETURNING lead`)
          .get(id, next.key, source, lease, now(), +next.useMusicBrainz);
        return inserted ? { ...next, lead, lease } : 'cached';
      });
      if (typeof claim === 'string') return { status: claim };
      let items, error, nextAttempt, attempted = true;
      try { items = await sources[source](claim.lead, claim.identity, claim.useMusicBrainz); }
      catch (failure) {
        error = /^(?:budget|(?:Gemini )?HTTP \d{3})$/.test(failure.message) ? failure.message : 'provider';
        nextAttempt = failure.nextAttempt ?? (error === 'budget' ? (Math.floor(now() / 86400000) + 1) * 86400000 : undefined);
        attempted = failure.attempted ?? true;
      }
      const status = await write(async db => {
        if (error && !nextAttempt && source !== 'gemini_search') {
          await db.prepare('DELETE FROM artist_research_runs WHERE lead = ? AND query_key = ? AND source = ? AND next_attempt = ?')
            .run(id, claim.key, source, claim.lease);
          return 'error';
        }
        const outcome = nextAttempt ? 'deferred' : error ? 'failed' : items === null ? 'ambiguous' : items.length ? 'found' : 'not_found';
        const storedOutcome = source === 'spotify' && outcome === 'ambiguous' && !claim.useMusicBrainz &&
          (linkedMusicBrainz(claim.lead, 'artist') || claim.lead.youtube_url)
          ? 'ambiguous_without_musicbrainz' : outcome;
        const saved = await db.prepare(`UPDATE artist_research_runs SET status = ?, items = ?, next_attempt = ?
          WHERE lead = ? AND query_key = ? AND source = ? AND next_attempt = ? RETURNING lead`)
          .get(storedOutcome, items?.length ? JSON.stringify(items) : null, nextAttempt ?? null, id, claim.key, source, claim.lease);
        if (!saved) return 'changed';
        const current = await getLead(db, id);
        const identity = current && identityOf(current);
        if (!identity || queryKey(identity, source, current) !== claim.key) return 'changed';
        if (items?.length) await attach(db, id, source, claim.key, items);
        return outcome === 'failed' ? 'error' : outcome;
      });
      return { status, ...(error && { error }), ...(nextAttempt && { nextAttempt }), ...(source === 'gemini_search' && attempted && { calledGemini: true }) };
    },
  };
}
