import { hasSignedContract, normalizeSearch, spreadsheetRanks, stages } from './domain.mjs';

export const icpFeatures = ['usAudience', 'streaming', 'catalog', 'ownership', 'growth'];
export const initialWeights = { usAudience: 30, streaming: 25, catalog: 20, ownership: 15, growth: 10 };
export const icpReasons = ['usAudience', 'streaming', 'catalog', 'ownership', 'growth', 'insufficient'];
export const icpLeadTypes = {
  catalog_start_year: 'INTEGER', publishing_ownership: 'TEXT', audience_growth: 'TEXT',
  icp_score: 'INTEGER', icp_reasons: 'TEXT', icp_model: 'TEXT', icp_version: 'INTEGER', icp_scored_at: 'TEXT',
  icp_pending_revision: 'TEXT',
};
const exact = (value, ...accepted) => accepted.includes(value) ? value : null;
const textKey = value => normalizeSearch(typeof value === 'string' ? value : '');
const safeNumber = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
const countries = {
  brasil: 'BR', brazil: 'BR', br: 'BR', mexico: 'MX', mx: 'MX', argentina: 'AR', ar: 'AR', colombia: 'CO', co: 'CO',
  chile: 'CL', cl: 'CL', peru: 'PE', pe: 'PE', uruguai: 'UY', uruguay: 'UY', paraguai: 'PY', paraguay: 'PY',
  'estados unidos': 'US', 'united states': 'US', eua: 'US', us: 'US', espanha: 'ES', espana: 'ES', portugal: 'PT',
};
const genres = ['pop', 'mpb', 'rock', 'funk', 'rap', 'hip hop', 'trap', 'samba', 'pagode', 'sertanejo', 'forro',
  'electronic', 'indie', 'reggae', 'gospel', 'jazz', 'reggaeton', 'latin', 'classical', 'r&b', 'phonk'];

export function scoringSignal(lead, year = new Date().getUTCFullYear()) {
  const start = safeNumber(lead.catalog_start_year, year);
  return {
    tier: exact(lead.tier, 'A', 'B'),
    spreadsheetRank: exact(lead.spreadsheet_rank, ...spreadsheetRanks),
    genre: exact(textKey(lead.genre), ...genres),
    country: Object.hasOwn(countries, textKey(lead.country)) ? countries[textKey(lead.country)] : null,
    youtubeViews: safeNumber(lead.youtube_views),
    spotifyMonthlyListeners: safeNumber(lead.spotify_monthly_listeners),
    usListeners: safeNumber(lead.us_listeners),
    usShareBps: safeNumber(lead.us_share_bps, 10000),
    usPotential: exact(lead.us_potential, 'low', 'medium', 'high'),
    catalogTracks: safeNumber(lead.tracks, 1000000),
    catalogAgeYears: start >= 1900 ? year - start : null,
    publishingOwnership: exact(lead.publishing_ownership, 'self', 'independent', 'major'),
    audienceGrowth: exact(lead.audience_growth, 'declining', 'stable', 'growing'),
    stage: exact(lead.workflow_stage ?? lead.stage, ...stages.map(([stage]) => stage)),
  };
}

const minimumSignalGroups = 2;
export const signalGroups = signals => ({
  usAudience: signals.usListeners != null || signals.usShareBps != null || signals.usPotential != null,
  streaming: signals.youtubeViews != null || signals.spotifyMonthlyListeners != null,
  catalog: signals.catalogTracks != null || signals.catalogAgeYears != null,
  ownership: signals.publishingOwnership != null,
  growth: signals.audienceGrowth != null,
});
const strongSignals = signals => [
  ...(signals.youtubeViews >= 10_000_000 || signals.spotifyMonthlyListeners >= 100_000 ? ['streaming'] : []),
  ...(signals.usListeners >= 10_000 || signals.usShareBps >= 1500 ? ['usAudience'] : []),
  ...(signals.catalogTracks >= 100 && signals.catalogAgeYears >= 3 ? ['catalog'] : []),
];
export function enoughEvidence(signals) {
  return Object.values(signalGroups(signals)).filter(Boolean).length >= minimumSignalGroups || strongSignals(signals).length > 0;
}
export function scoringResult(result, signals, weights) {
  if (result.reasons.includes('insufficient')) return { score: null, reasons: ['insufficient'] };
  if (!signals || !weights) return result;
  const strong = strongSignals(signals);
  if (strong.length !== 1 || Object.values(signalGroups(signals)).filter(Boolean).length !== 1) return result;
  const key = strong[0];
  const partial = Math.round(weights[key] / 2);
  return result.score < partial ? { score: partial, reasons: [key] } : result;
}
export function assessment(signals, result) {
  const { score, reasons } = scoringResult(result);
  return { score, reasons, verdict: score == null ? 'insufficient' : score >= 70 ? 'high' : score >= 50 ? 'medium' : 'low',
    verify: Object.entries(signalGroups(signals)).filter(([, measured]) => !measured).map(([key]) => key) };
}

export function learningSummary(leads) {
  const metrics = {
    usAudience: s => s.usPotential === 'high' || s.usShareBps >= 1500 || s.usListeners >= 10000,
    streaming: s => s.youtubeViews >= 1000000 || s.spotifyMonthlyListeners >= 10000,
    catalog: s => s.catalogTracks >= 30 && s.catalogAgeYears >= 3,
    ownership: s => ['self', 'independent'].includes(s.publishingOwnership),
    growth: s => s.audienceGrowth === 'growing',
  };
  const outcomes = leads.flatMap(lead => {
    const signals = scoringSignal(lead);
    if (signals.stage === 'lost') return [{ signals, won: false, recovered: 0 }];
    if (hasSignedContract(signals.stage)) return [{ signals, won: true, recovered: safeNumber(lead.recovered) ?? 0 }];
    return [];
  });
  const summarize = group => ({
    closed: group.length, signed: group.filter(row => row.won).length,
    recovered: group.filter(row => row.recovered > 0).length,
    meanRecoveredUSD: Math.round(group.reduce((total, row) => total + Math.min(row.recovered, 10000000), 0) / group.length / 10000) * 100,
  });
  if (outcomes.length < 6) return null;
  return Object.fromEntries(Object.entries(metrics).flatMap(([feature, meets]) => {
    const high = outcomes.filter(row => meets(row.signals));
    const other = outcomes.filter(row => !meets(row.signals));
    return high.length >= 3 && other.length >= 3 ? [[feature, { high: summarize(high), other: summarize(other) }]] : [];
  }));
}

const scoreSchema = {
  type: 'OBJECT', required: ['score', 'reasons'],
  properties: {
    score: { type: 'INTEGER', minimum: 0, maximum: 100 },
    reasons: { type: 'ARRAY', items: { type: 'STRING', enum: icpReasons }, minItems: 1, maxItems: 3 },
  },
};
const weightsSchema = {
  type: 'OBJECT', required: ['weights', 'rationale'],
  properties: {
    weights: { type: 'OBJECT', required: icpFeatures, properties: Object.fromEntries(icpFeatures.map(key =>
      [key, { type: 'INTEGER', minimum: 0, maximum: 100 }])) },
    rationale: { type: 'STRING' },
  },
};

export function createGemini({ key, model = 'gemini-3.5-flash-lite', request = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!key) return null;
  let next = 0, previous = Promise.resolve();
  const call = (instruction, data, responseSchema) => {
    const run = previous.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (next > Date.now()) await wait(next - Date.now());
        next = Date.now() + 8000;
        const result = await request('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
          method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
          body: JSON.stringify({ systemInstruction: { parts: [{ text: instruction }] },
            contents: [{ parts: [{ text: JSON.stringify(data) }] }],
            generationConfig: { responseMimeType: 'application/json', responseSchema, temperature: 0.2 } }),
        });
        if (result.ok) {
          const response = await result.json();
          return JSON.parse(response.candidates?.[0]?.content?.parts?.find(part => !part.thought && part.text)?.text ?? '');
        }
        if (![429, 500, 502, 503, 504].includes(result.status) || attempt === 2) throw new Error('Gemini HTTP ' + result.status);
        const retryAfter = Number(result.headers.get('retry-after')) || 0;
        next = Math.max(next, Date.now() + 1000 * Math.min(60, Math.max(retryAfter, 10 * 2 ** attempt)));
      }
    });
    previous = run.catch(() => {});
    return run;
  };
  return {
    model,
    async score(signals, weights) {
      const result = await call('Rate 0–100 the fit for mechanical royalty recovery using the supplied weights. Favor US/international streaming, older and larger catalogs, songwriter-owned or independent publishing, and recent growth. Credit evidenced factors independently; never assume unknown factors are negative. A single strong measured signal earns nonzero partial credit on its own (for example, at least 10 million YouTube views indicates strong streaming and earns a share of the streaming weight even if every other factor is unknown). Do not infer US audience or ownership from streaming. Return up to three reason codes for the strongest evidenced factors, or insufficient only when the profile lacks usable evidence.', { signals, weights }, scoreSchema);
      if (safeNumber(result.score, 100) == null || !Array.isArray(result.reasons) || !result.reasons.length ||
        result.reasons.length > 3 || result.reasons.some(reason => !icpReasons.includes(reason))) throw new Error('Invalid Gemini score');
      return { score: result.score, reasons: [...new Set(result.reasons)] };
    },
    async suggest(outcomes, weights) {
      const result = await call('Propose nonnegative integer weights totaling exactly 100 for the five mechanical royalty recovery factors. Use only the aggregated signed/lost and recovery cohorts. Do not treat missing cohorts as zero. Avoid overfitting. Include a short rationale in Portuguese, Spanish, and English separated by line breaks.', { outcomes, weights }, weightsSchema);
      if (!result.weights || Object.keys(result.weights).length !== icpFeatures.length ||
        icpFeatures.some(key => safeNumber(result.weights[key], 100) == null) ||
        Object.values(result.weights).reduce((sum, value) => sum + value, 0) !== 100 ||
        typeof result.rationale !== 'string' || !result.rationale.trim() || result.rationale.length > 1800) throw new Error('Invalid Gemini weights');
      return { weights: result.weights, rationale: result.rationale.trim() };
    },
  };
}
