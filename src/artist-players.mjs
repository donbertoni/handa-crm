import { createHash } from 'node:crypto';
import { isMajor } from './bdr-eligibility.mjs';
import { isProducerLead, publicUrl } from './domain.mjs';
import { addVerificationEvidence, getVerification } from './verification.mjs';
import { linkedMusicBrainz } from './verification-sources.mjs';

export const artistPlayerFields = ['role', 'label', 'distributor', 'publisher', 'agent'];
const playerField = key => 'artist_player_' + key;
const identityOf = lead => lead.segment === 'b2c' && lead.artist?.trim() && {
  artist: lead.artist.trim(), country: lead.country,
};
const queryKey = (identity, source, lead) => {
  const profile = source === 'musicbrainz' ? linkedMusicBrainz(lead, 'artist') : source === 'youtube' ? lead.youtube_url : null;
  return createHash('sha256').update(JSON.stringify(profile ? { ...identity, profile } : identity)).digest('hex');
};
const publicSource = value => {
  const url = publicUrl(value);
  return url?.startsWith('https://') ? url : null;
};

export function artistPlayers(lead, evidence) {
  const fields = Object.fromEntries(artistPlayerFields.map(key => {
    const row = ['manual_artist', 'musicbrainz', 'youtube', 'gemini_search'].map(source =>
      evidence.find(item => item.field === playerField(key) && item.source === source)).find(item => item?.value);
    return [key, row ? { value: row.value, url: row.url, source: row.source } : null];
  }));
  const rightsHolders = ['label', 'publisher'].filter(key => fields[key]);
  const possibleB2b = rightsHolders.length > 0 && rightsHolders.every(key => !isMajor(fields[key].value, key));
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
    AND source IN ('youtube', 'musicbrainz', 'gemini_search')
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

export function createArtistPlayerResearch({ read, write, adapters, verifier, lookupArtist }) {
  const spend = (source, units) => verifier.spend(source, units);
  const getLead = (db, id) => db.prepare("SELECT * FROM leads WHERE id = ? AND is_demo = 0 AND segment = 'b2c'").get(id);
  const sources = {
    youtube: adapters.youtube?.available && adapters.youtube.topicCredits &&
      ((lead, identity) => adapters.youtube.topicCredits(identity.artist, spend, lead.youtube_url)),
    musicbrainz: adapters.musicbrainz?.available && adapters.musicbrainz.artistLabelCredits &&
      (lead => adapters.musicbrainz.artistLabelCredits(lead, spend)),
    gemini_search: lookupArtist && (async (lead, identity) => groundedArtistPlayers(await lookupArtist(identity.artist, identity.country))),
  };
  const plan = async (db, lead, source, fallback) => {
    const identity = identityOf(lead);
    if (!identity) return 'no_public_artist';
    const key = queryKey(identity, source, lead);
    const cached = await db.prepare('SELECT status, items, applied FROM artist_research_runs WHERE lead = ? AND query_key = ? AND source = ?')
      .get(lead.id, key, source);
    if (cached) return cached.status === 'found' && !cached.applied ? { key, items: JSON.parse(cached.items) } : 'cached';
    if (!sources[source]) return 'disabled';
    if (source === 'gemini_search' && fallback) {
      if (sources.youtube && !await db.prepare(`SELECT 1 FROM artist_research_runs WHERE lead = ? AND query_key = ?
        AND source = 'youtube' AND status IN ('found', 'not_found')`).get(lead.id, queryKey(identity, 'youtube', lead))) return 'waiting_for_primary';
      const players = artistPlayers(lead, (await getVerification(db, 'lead', lead.id)).evidence);
      if (players.label && (players.role || players.producer)) return 'not_needed';
    }
    return { identity, key };
  };
  const attach = async (db, id, source, key, items) => {
    await addVerificationEvidence(db, 'lead', id, items.map(item => ({ ...item, source })), new Date().toISOString());
    await db.prepare('UPDATE artist_research_runs SET applied = 1 WHERE lead = ? AND query_key = ? AND source = ?').run(id, key, source);
    if (items.some(item => /^artist_(?:major_|player_role)/.test(item.field))) await verifier.rescoreArtistPlayers(db, id);
  };
  return {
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
        const inserted = await db.prepare(`INSERT INTO artist_research_runs (lead, query_key, source, status)
          VALUES (?, ?, ?, 'running') ON CONFLICT DO NOTHING RETURNING lead`).get(id, next.key, source);
        return inserted ? { ...next, lead } : 'cached';
      });
      if (typeof claim === 'string') return { status: claim };
      let items, error;
      try { items = await sources[source](claim.lead, claim.identity); }
      catch (failure) {
        error = /^(?:budget|(?:Gemini )?HTTP \d{3})$/.test(failure.message) ? failure.message : 'provider';
      }
      const status = await write(async db => {
        if (error && source !== 'gemini_search') {
          await db.prepare('DELETE FROM artist_research_runs WHERE lead = ? AND query_key = ? AND source = ?').run(id, claim.key, source);
          return 'error';
        }
        const outcome = error ? 'error' : items.length ? 'found' : 'not_found';
        await db.prepare('UPDATE artist_research_runs SET status = ?, items = ? WHERE lead = ? AND query_key = ? AND source = ?')
          .run(outcome, items?.length ? JSON.stringify(items) : null, id, claim.key, source);
        const current = await getLead(db, id);
        const identity = current && identityOf(current);
        if (!identity || queryKey(identity, source, current) !== claim.key) return 'changed';
        if (items?.length) await attach(db, id, source, claim.key, items);
        return outcome;
      });
      return { status, ...(error && { error }), ...(source === 'gemini_search' && { calledGemini: true }) };
    },
  };
}
