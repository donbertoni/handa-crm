import { randomUUID } from 'node:crypto';
import { HttpError } from './auth.mjs';
import { bdrCandidate, bdrExclusion, duplicateBdrArtist, ingestBdr } from './bdr.mjs';
import { bdrArtistCredits } from './bdr-artist-credits.mjs';
import { canReview, marketCode, publicUrl } from './domain.mjs';
import { assessment, icpFormulaVersion, scoringResult, scoringSignal } from './icp.mjs';
import { latestInstruction } from './meetings.mjs';
import { addVerificationEvidence, evidenceOwners, verificationFields } from './verification.mjs';
import { youtubeDetailUnits } from './verification-sources.mjs';

const bad = key => { throw new HttpError(400, key); };
const profileLinkFields = ['youtube_url', 'spotify_url'];
const chatArtistName = ({ artist, youtube_url }) => youtube_url ? artist.replace(/\s+-\s+topic$/i, '') : artist;
export function chatProfileMatches(profile, field) {
  if (!profile || profileLinkFields.some(key => field(key) !== publicUrl(profile[key]))) return false;
  const savedSources = new Set((field('enrichment_sources') ?? '').split('\n'));
  if ((profile.sourceUrls ?? []).some(url => !savedSources.has(url))) return false;
  return profile.youtube_url || profile.spotify_url || field('artist') === profile.artist;
}
const readChat = async (db, owner) => {
  const row = await db.prepare('SELECT transcript FROM bdr_chats WHERE owner = ?').get(owner);
  return row ? JSON.parse(row.transcript) : { turns: [], candidates: [], result: null };
};
const saveChat = (db, owner, chat) => db.prepare(`INSERT INTO bdr_chats (owner, transcript) VALUES (?, ?)
  ON CONFLICT (owner) DO UPDATE SET transcript = excluded.transcript`).run(owner, JSON.stringify(chat));

export async function markChatLeadCreated(db, owner, evaluationId) {
  const state = await readChat(db, owner);
  if (state.result?.evaluationId === evaluationId) {
    await saveChat(db, owner, { ...state, result: { ...state.result, created: true } });
  }
}

export function createBdrChat({ read, write, adapters, verification, currentWeights, enabledMarkets, evaluate, model, queueBdr }) {
  const busy = new Set();
  return async function chatRoute(user, method, input) {
    const owner = user.id;
    const spend = (source, units) => verification.spend(source, units, user);
    if (method === 'GET') return read(db => readChat(db, owner));
    if (busy.has(owner)) throw new HttpError(429, 'Muitas solicitações. Aguarde alguns minutos e tente novamente.');
    busy.add(owner);
    try {
      if (input.action === 'dismiss' || input.action === 'clear') return await write(async db => {
        const state = await readChat(db, owner);
        if (state.result) await db.prepare('DELETE FROM prospect_evaluations WHERE id = ? AND owner = ?').run(state.result.evaluationId, owner);
        const next = { turns: [], candidates: [], result: null };
        await saveChat(db, owner, next);
        return input.action === 'dismiss' ? { ...next, dismissed: true } : next;
      });
      if (input.action === 'exclude') {
        if (!canReview(user.role)) throw new HttpError(403, 'Acesso negado.');
        return write(async db => {
          const state = await readChat(db, owner);
          const result = state.result;
          if (!result || result.created || result.evaluationId !== input.evaluationId) bad('Selecione um perfil do artista.');
          const { draft: evaluated, evidence, evaluation } = result;
          const artist = chatArtistName(evaluated);
          const draft = { ...evaluated, name: artist, artist };
          const rows = await db.prepare("SELECT id, payload, status FROM bdr_candidates WHERE status IN ('pending', 'dismissed')").all();
          const existing = duplicateBdrArtist(rows.map(row => ({ ...JSON.parse(row.payload), id: row.id, status: row.status })), draft);
          const reason = 'Incompatível com o ICP';
          if (existing?.status === 'pending') {
            await addVerificationEvidence(db, 'bdr', existing.id, evidence, evaluation.at);
            await db.prepare("UPDATE bdr_candidates SET status = 'dismissed', decision_reason = ?, decided_by = ? WHERE id = ?")
              .run(reason, owner, existing.id);
          } else if (!existing) {
            const candidate = bdrCandidate(draft, await enabledMarkets(db));
            const id = randomUUID();
            await db.prepare(`INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, model, status, decision_reason, decided_by, created)
              VALUES (?, ?, ?, ?, ?, ?, 'dismissed', ?, ?, ?)`).run(id, id, candidate.country, JSON.stringify({ ...candidate,
              verification_owners: evidenceOwners(evidence, draft) }), JSON.stringify({ ...assessment(evaluation), at: evaluation.at,
              weights: (await currentWeights(db)).weights, version: evaluation.version, formulaVersion: evaluation.formulaVersion }),
              evaluation.model, reason, owner, evaluation.at);
            await addVerificationEvidence(db, 'bdr', id, evidence, evaluation.at);
          }
          await db.prepare('DELETE FROM prospect_evaluations WHERE id = ? AND owner = ?').run(result.evaluationId, owner);
          const next = { turns: [], candidates: [], result: null };
          await saveChat(db, owner, next);
          return next;
        });
      }
      if (input.action === 'suggest') {
        const chat = await write(async db => {
          const state = await readChat(db, owner);
          if (!state.result || state.result.suggested) bad('Selecione um perfil do artista.');
          const { draft, evidence } = state.result;
          const payload = { ...draft, ...Object.fromEntries(evidence.map(item => [item.field + '_source_url', item.url])) };
          const imported = await ingestBdr(db, { items: [payload] }, await enabledMarkets(db), await currentWeights(db), undefined, evidence);
          const [item] = imported.items;
          if (item.status === 'invalid') bad(item.reason);
          if (item.status === 'duplicate') throw new HttpError(409, 'Já existe um artista parecido.');
          await addVerificationEvidence(db, 'bdr', item.id, evidence, state.result.evaluation.at);
          const { payload: stored } = await db.prepare('SELECT payload FROM bdr_candidates WHERE id = ?').get(item.id);
          await db.prepare('UPDATE bdr_candidates SET payload = ? WHERE id = ?')
            .run(JSON.stringify({ ...JSON.parse(stored), verification_owners: evidenceOwners(evidence, draft),
              ...(user.role === 'partner' ? { referring_partner: owner } : {}) }), item.id);
          const next = { ...state, result: { ...state.result, suggested: true } };
          await saveChat(db, owner, next);
          return next;
        });
        queueBdr();
        return chat;
      }
      const { state, sources, markets, scoring, instruction } = await read(async db => ({
        markets: await enabledMarkets(db), scoring: await currentWeights(db), instruction: await latestInstruction(db, 'icp'),
        sources: await verification.activeSources(db), state: await readChat(db, owner),
      }));
      if (input.action === 'search') {
        const name = typeof input.name === 'string' ? input.name.trim().replace(/\s+/gu, ' ') : '';
        const country = marketCode(input.country);
        if (name.length > 100 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'’&!+\-–()]*$/u.test(name) || /\d{7,}/u.test(name)) bad('Informe apenas o nome artístico público.');
        if (!country || !markets.includes(country)) bad('Mercado inválido ou desativado.');
        const spendSearch = (source, units) => verification.spend(source, units, user, source === 'youtube' ? youtubeDetailUnits : 0);
        const results = await Promise.allSettled(sources.map(source => adapters[source].search(name, spendSearch, { preview: true })));
        const candidates = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
        const quotaSources = sources.filter((_, i) => results[i].status === 'rejected' && results[i].reason?.message === 'budget');
        if (!candidates.length && quotaSources.length) throw new HttpError(429, 'Cota diária esgotada.');
        const failedSources = sources.filter((source, i) => results[i].status === 'rejected' && !quotaSources.includes(source));
        const next = { turns: [...(input.fresh === true ? [] : state.turns.slice(-11)), { name, country, count: candidates.length }],
          candidates, failedSources, quotaSources, result: null };
        await write(async db => {
          if (state.result) await db.prepare('DELETE FROM prospect_evaluations WHERE id = ? AND owner = ?').run(state.result.evaluationId, owner);
          await saveChat(db, owner, next);
        });
        return next;
      }
      if (input.action !== 'select' || !Array.isArray(input.indices) || !input.indices.length ||
          input.indices.length > sources.length || !input.indices.every(Number.isSafeInteger)) bad('Selecione um perfil do artista.');
      const profiles = input.indices.map(index => state.candidates[index]);
      const query = state.turns.at(-1);
      if (!query || !markets.includes(query.country) || profiles.some(profile => !profile || !sources.includes(profile.source)) ||
          new Set(profiles.map(profile => profile.source)).size !== profiles.length) bad('Selecione um perfil do artista.');
      const at = new Date().toISOString();
      const fetched = await Promise.allSettled(profiles.map(profile => adapters[profile.source].fetch(profile, spend)));
      if (fetched.every(result => result.status === 'rejected')) throw new HttpError(503, 'Fonte de verificação indisponível.');
      const evidence = fetched.flatMap((result, i) => result.status === 'fulfilled' ?
        result.value.map(item => ({ ...item, source: profiles[i].source, verified_at: at })) : []);
      const draft = { name: profiles[0].name, artist: profiles[0].name, country: query.country,
        ...Object.fromEntries(evidence.filter(item => verificationFields.includes(item.field)).map(item => [item.field, item.value])) };
      for (const profile of profiles) if (['youtube', 'spotify'].includes(profile.source)) draft[profile.source + '_url'] = profile.url;
      const catalog = profiles.find(profile => profile.source === 'musicbrainz');
      if (catalog) draft.musicbrainz_artist_source_url = catalog.url;
      const sourceUrls = [...new Set(profiles.filter(profile => !profileLinkFields.includes(profile.source + '_url'))
        .map(profile => publicUrl(profile.url)).filter(Boolean))];
      if (sourceUrls.length) draft.enrichment_sources = sourceUrls.join('\n');
      const credits = bdrExclusion(draft, evidence) ? { evidence: [], failed: [] } :
        await bdrArtistCredits({ ...draft, artist: chatArtistName(draft) }, { adapters, sources, spend, at, checkMusicBrainz: !catalog });
      evidence.push(...credits.evidence);
      const signals = scoringSignal(draft, undefined, evidence);
      const fallback = scoringResult(signals, scoring.weights);
      const review = fallback.score == null || signals.excludedArtist || !model
        ? null : await evaluate(signals, scoring.weights, instruction.instruction).catch(() => null);
      const evaluationId = randomUUID();
      const evaluation = { ...assessment(review ?? fallback), version: scoring.version, formulaVersion: icpFormulaVersion,
        at, country: query.country, instructionVersion: instruction.version, model: review?.model ?? (review ? model : null), signals,
        verification: evidence, profile: { artist: draft.artist, youtube_url: draft.youtube_url ?? null, spotify_url: draft.spotify_url ?? null, sourceUrls } };
      const failedSources = [...new Set([...state.failedSources ?? [], ...profiles.filter((_, i) => fetched[i].status === 'rejected').map(profile => profile.source),
        ...credits.failed])];
      const next = { ...state, failedSources, result: { evaluationId, draft, evidence, evaluation } };
      await write(async db => {
        if (state.result) await db.prepare('DELETE FROM prospect_evaluations WHERE id = ? AND owner = ?').run(state.result.evaluationId, owner);
        await db.prepare('INSERT INTO prospect_evaluations (id, owner, snapshot) VALUES (?, ?, ?)')
          .run(evaluationId, owner, JSON.stringify(evaluation));
        await saveChat(db, owner, next);
      });
      return next;
    } finally { busy.delete(owner); }
  };
}
