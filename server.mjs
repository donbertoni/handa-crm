import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bootstrapManager, changeInitialPassword, createLogin, HttpError, logout, manageUsers, readSession } from './src/auth.mjs';
import { getRecoveries, legacyStageFor, viewLead, viewRecovery } from './src/db-helpers.mjs';
import { audienceFields, canReview, enrichmentFields, hasSignedContract, latamMarkets, marketCode, parseUSD, publicUrl, saoPauloDay, socialFields, stages, statuses, tiers } from './src/domain.mjs';
import { clientIp, counters } from './src/request.mjs';
import { buildPartnerPerformance, buildPerformance, buildReport } from './src/reports.mjs';
import { duplicateIds, importFields, importPayload, readImport } from './src/import.mjs';
import { importedArtistEvent } from './src/import-provenance.mjs';
import { assessment, businessWeights, createLlm, icpFormulaVersion, initialWeights, learningSummary, legacyIcpScore, normalizeIcpWeights, scoringResult, scoringSignal } from './src/icp.mjs';
import { createGeminiQuota, geminiOptions, ProviderDeferred } from './src/gemini-client.mjs';
import { createWikidataArtist } from './src/wikidata-artist.mjs';
import { activePlaybook, documentRoute, maxDocumentBytes, publicOnboarding } from './src/onboarding.mjs';
import { bdrExclusion, bdrLeadFields, bdrPriority, bdrPriorityPicker, bdrSegment, ingestBdr, leadDuplicate, leadIdentity } from './src/bdr.mjs';
import { leadSegment, receiptTerms, segmentFields, splitFields } from './src/segments.mjs';
import { createSdr } from './src/sdr.mjs';
import { latamDefaults, latamSplit, validLatamRates } from './src/commissions.mjs';
import { strategyRoute } from './src/strategy.mjs';
import { contentTranslations, freeTextReasons, leadTranslationTexts, purgeUnusedTranslations } from './src/content-translations.mjs';
import { createPublicContactCollector } from './src/public-contacts.mjs';
import { artistAgent, createArtistAgentResearch, sourcedArtistAgent } from './src/artist-agent.mjs';
import { artistPlayers, createArtistPlayerResearch, detachArtistPlayerEvidence, saveArtistPlayers } from './src/artist-players.mjs';
import { createBdrDiscovery, maxDiscoveryCap } from './src/bdr-discovery.mjs';
import { createRightsBackfill } from './src/rights-backfill.mjs';
import { createCleanup, createFireflies, externalId, firefliesConfig, firefliesEncryption, latestInstruction, meetingRubric, meetingTranscript, redactTranscript } from './src/meetings.mjs';
import { addVerificationEvidence, agentTokenMatches, createVerification, evidenceOwners, getVerification, getVerifications,
  leadVerificationOwners, saveLeadVerificationOwners, verificationFields } from './src/verification.mjs';
import { createVerificationSources, linkedMusicBrainz, verificationSources } from './src/verification-sources.mjs';
import { chatProfileMatches, createBdrChat, markChatLeadCreated } from './src/bdr-chat.mjs';
import { errorCode, locales, preferredLocale, translate } from './public/i18n.mjs';

const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'; img-src 'self' https://yt3.ggpht.com https://yt3.googleusercontent.com",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};

const publicFiles = new Map(Object.entries({
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/onboarding': ['onboarding.html', 'text/html; charset=utf-8'],
  '/onboarding.mjs': ['onboarding.mjs', 'text/javascript; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/domain.mjs': ['domain.mjs', 'text/javascript; charset=utf-8'],
  '/i18n.mjs': ['i18n.mjs', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
}));

const bad = (message, field) => { throw new HttpError(400, message, {}, field); };
const forbid = () => { throw new HttpError(403, 'Esta ação está disponível apenas para o gerente.'); };
const missing = () => { throw new HttpError(404, 'Registro não encontrado.'); };
const stageName = id => stages.find(([value]) => value === id)?.[1];
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const leadFields = ['name', 'artist', 'email', 'phone', 'country', 'genre', 'distributor',
  'publisher', 'links', 'tracks', 'estimate', 'source', 'rep', 'notes', 'ipi', 'society', 'next_contact', 'contact_note', 'tier', 'origin'];
leadFields.push(...enrichmentFields, 'catalog_start_year', 'publishing_ownership', 'audience_growth', ...Object.keys(segmentFields));
const savedLeadFields = [...leadFields, 'stage', 'workflow_stage', 'commission_rep', 'commission_role'];
const labels = { name: 'Nome civil', notes: 'Notas', ipi: 'IPI', society: 'Sociedade de gestão coletiva', contact_note: 'Nota do próximo contato' };
const timestamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function str(value, label, max = 250) {
  if (typeof value !== 'string' || value.trim().length > max) bad('{field} inválido.', label);
  return value.trim();
}

function integer(value, max, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max) bad('{field} inválido.', label);
  return value;
}

function date(value, label) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) bad('{field} inválida.', label);
  const parsed = new Date(value);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) bad('{field} inválida.', label);
  return value;
}

async function body(req, maxBytes, allowBatch = false, csv = false) {
  const tooLarge = () => new HttpError(413, 'O tamanho da solicitação excede o limite permitido.');
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    const bytes = Buffer.concat(chunks, size);
    if (csv) return { csv: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    const data = JSON.parse(bytes.toString('utf8'));
    if (allowBatch && Array.isArray(data)) return { items: data };
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    bad('Dados inválidos.');
  }
}

async function transaction(db, fn) {
  if (db.inTransaction || db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = await fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function enabledMarkets(db) {
  const row = await db.prepare('SELECT enabled_markets FROM settings WHERE id = 1').get();
  return row?.enabled_markets ? JSON.parse(row.enabled_markets) : latamMarkets;
}

async function dailyAgentGoals(db) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const from = day + 'T00:00:00.000Z';
  const until = new Date(Date.parse(from) + 86400000).toISOString();
  const targets = await db.prepare('SELECT bdr_target, sdr_target FROM agent_daily_goals WHERE id = 1').get();
  const { queued } = await db.prepare('SELECT COALESCE(SUM(queued), 0) AS queued FROM bdr_discovery_runs WHERE day = ?').get(day);
  const contacts = await db.prepare(`SELECT e.event, COUNT(DISTINCT d.lead) AS total
    FROM sdr_events e JOIN sdr_drafts d ON d.id = e.draft JOIN leads l ON l.id = d.lead
    WHERE l.is_demo = 0 AND e.event IN ('approve', 'sent') AND e.at >= ? AND e.at < ? GROUP BY e.event`).all(from, until);
  const count = action => Number(contacts.find(row => row.event === action)?.total ?? 0);
  return { bdrTarget: targets?.bdr_target ?? maxDiscoveryCap, sdrTarget: targets?.sdr_target ?? 10,
    queued: Number(queued), approved: count('approve'), sent: count('sent') };
}

async function seedIcpFromSnapshot(db, id, snapshot, model = null) {
  const result = JSON.parse(snapshot);
  if (result.formulaVersion !== icpFormulaVersion) {
    await db.prepare('UPDATE leads SET icp_snapshot = ? WHERE id = ?').run(snapshot, id);
    return false;
  }
  await db.prepare(`UPDATE leads SET icp_snapshot = ?, icp_score = ?, icp_formula_version = ?, icp_version = ?, icp_model = ?,
    icp_reasons = ?, icp_evidence = ?, icp_scored_at = ? WHERE id = ?`).run(snapshot, result.score,
    result.formulaVersion, result.version, model ?? result.model ?? null, JSON.stringify(result.reasons), JSON.stringify(result.evidence), result.at, id);
  return true;
}

async function api(db, user, method, path, input, locale, { validateOnly = false, scoreIds, bdr = false, discoveryId, verificationAgent } = {}) {
  const dollars = value => {
    if (typeof value !== 'string') return value;
    try { return parseUSD(value, locale); } catch (error) { bad(error.message); }
  };
  const manager = user.role === 'admin';
  const reviewer = canReview(user.role);
  const teamLead = user.role === 'team_lead';
  const hidePartnerCommission = user.role === 'partner';
  const localLead = row => user.market && marketCode(row.country) === user.market;
  const signingAction = path.match(/^\/api\/leads\/([1-9]\d*)\/signing$/);
  const settingsWrite = (method === 'PATCH' || method === 'PUT') && path === '/api/settings';
  const originWrite = method === 'PATCH' && /^\/api\/leads\/[1-9]\d*\/origin$/.test(path);
  const agentWrite = method === 'PATCH' && path.match(/^\/api\/leads\/([1-9]\d*)\/artist-agent$/);
  const playersWrite = method === 'PATCH' && path.match(/^\/api\/leads\/([1-9]\d*)\/artist-players$/);
  const splitWrite = method === 'PATCH' && /^\/api\/leads\/[1-9]\d*\/split$/.test(path);
  const handaRouteWrite = method === 'PATCH' && /^\/api\/leads\/[1-9]\d*\/handa-route$/.test(path);
  const evaluatedLead = method === 'POST' && path === '/api/leads' && typeof input.evaluationId === 'string';
  const bdrDecision = method === 'POST' && path.match(/^\/api\/bdr\/([a-f0-9-]{36})\/(approve|dismiss|restore)$/);
  if (path === '/api/strategy' || path.startsWith('/api/strategy/')) {
    return strategyRoute(db, user, method, path, input, await enabledMarkets(db));
  }
  if (user.role === 'gestor' && method !== 'GET' && !(signingAction && ['POST', 'PATCH'].includes(method)) && !settingsWrite && !originWrite && !agentWrite && !playersWrite && !splitWrite && !handaRouteWrite && !evaluatedLead && !bdrDecision && !bdr) {
    throw new HttpError(403, 'A Handa Global só pode revisar assinaturas ou ajustar a comissão.');
  }
  const getLead = async id => {
    const row = await db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
    if (!row || (teamLead ? !localLead(row) || (method !== 'GET' && row.rep !== user.id) :
      !reviewer && row.rep !== user.id)) missing();
    return row;
  };
  const getRep = async id => {
    if (!Number.isSafeInteger(id) || !await db.prepare("SELECT 1 FROM users WHERE id = ? AND role IN ('admin', 'partner', 'team_lead')").get(id)) {
      bad('Responsável inválido.');
    }
    return id;
  };
  const validateOwnerCountry = (owner, country) => {
    if (owner?.role === 'team_lead' && marketCode(country) !== owner.market) bad('Responsável inválido.');
  };
  const log = (id, body, event = null, from = null, to = null, partner = null, requested = null) =>
    db.prepare('INSERT INTO activity (lead, author, body, event, from_stage, to_stage, partner_id, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, user.id, body, event, from, to, partner, requested);
  const touch = id => db.prepare('UPDATE leads SET updated = ? WHERE id = ?').run(timestamp(), id);
  const invalidateScore = async id => {
    await db.prepare('UPDATE leads SET icp_pending_revision = ? WHERE id = ?').run(randomUUID(), id);
    scoreIds.add(id);
  };
  const rates = async () => {
    const { latam_rates, ...legacy } = await db.prepare('SELECT rate, rate AS partner_sourced_pct, handa_fee_pct, handa_supplied_pct, latam_rates FROM settings WHERE id = 1').get();
    return { ...legacy, latam_rates: latam_rates ? JSON.parse(latam_rates) : latamDefaults };
  };
  const commissionRole = async id => (await db.prepare('SELECT role FROM users WHERE id = ?').get(id))?.role;
  const receiptSplit = async (lead, closer, config) => {
    const staff = await db.prepare("SELECT id, role, market FROM users WHERE active = 1 AND role IN ('admin', 'team_lead') ORDER BY id").all();
    const latamManager = staff.find(row => row.role === 'admin')?.id;
    if (!latamManager) bad('Configure um gerente ativo para o pool LatAm.');
    const market = marketCode(lead.country);
    const signed = hasSignedContract(lead.workflow_stage ?? lead.stage);
    return latamSplit({ role: signed ? lead.commission_role : await commissionRole(lead.rep), origin: lead.origin,
      route: lead.handa_route, closer, manager: latamManager,
      teamLead: market && staff.find(row => row.role === 'team_lead' && row.market === market)?.id }, config.latam_rates);
  };
  const customTerms = lead => lead.segment === 'b2b' && (lead.deal_fee_pct != null || lead.deal_partner_pct != null);
  const validateOrigin = value => ['handa', 'partner'].includes(value) ? value : bad('Origem do lead inválida.');
  const saveOrigin = async (lead, data) => {
    const origin = validateOrigin(data.origin);
    await db.prepare('UPDATE leads SET origin = ?, updated = ? WHERE id = ?').run(origin, timestamp(), lead.id);
    return { ...lead, origin };
  };
  const handaRouteOwner = async (lead, data) => {
    if (lead.origin !== 'handa' || !['direct', 'handoff'].includes(data.route)) bad('Canal Handa inválido.');
    const handoff = data.route === 'handoff';
    const rep = handoff ? await db.prepare("SELECT id, role, market FROM users WHERE id = ? AND active = 1 AND role IN ('partner', 'team_lead')").get(
      integer(data.partner, Number.MAX_SAFE_INTEGER, 'Partner', 1)) : null;
    if (handoff && !rep) bad('Responsável inválido.');
    validateOwnerCountry(rep, lead.country);
    const view = viewLead(lead);
    if (handoff && hasSignedContract(view.stage) && rep.id !== view.commission_rep) {
      bad('A comissão permanece com o responsável na assinatura.');
    }
    if (handoff && lead.signing_status === 'pending' && rep.id !== lead.rep) {
      throw new HttpError(409, 'Resolva a assinatura pendente antes de trocar o responsável.');
    }
    return rep?.id ?? lead.rep;
  };
  const saveHandaRoute = async (lead, data) => {
    const owner = await handaRouteOwner(lead, data);
    await db.prepare('UPDATE leads SET handa_route = ?, rep = ?, updated = ? WHERE id = ?')
      .run(data.route, owner, timestamp(), lead.id);
    await log(lead.id, data.route === 'handoff' ? 'Lead Handa encaminhado ao Partner.' : 'Canal Handa direto selecionado.');
    return { ...lead, handa_route: data.route, rep: owner };
  };
  const validateDealSplit = async (lead, data) => {
    if (lead.segment !== 'b2b') bad('A divisão personalizada exige um lead B2B.');
    const percentage = field => !Object.hasOwn(data, field) ? lead[field] :
      data[field] == null ? null : integer(data[field], 10000, 'Percentual');
    const proposed = { ...lead, deal_fee_pct: percentage('deal_fee_pct'), deal_partner_pct: percentage('deal_partner_pct') };
    const { fee } = receiptTerms(proposed, await rates());
    if (proposed.deal_partner_pct > fee) bad('A comissão não pode ultrapassar a taxa da Handa.');
    return proposed;
  };
  const saveDealSplit = async (lead, data) => {
    const proposed = await validateDealSplit(lead, data);
    await db.prepare('UPDATE leads SET deal_fee_pct = ?, deal_partner_pct = ?, split_approved_by = ?, split_approved_at = ?, updated = ? WHERE id = ?')
      .run(proposed.deal_fee_pct, proposed.deal_partner_pct, user.id, timestamp(), timestamp(), lead.id);
    await log(lead.id, 'Divisão comercial aprovada.');
  };
  const signingTermWriters = { 'handa-route': saveHandaRoute, origin: saveOrigin, split: saveDealSplit };
  const validateSigningTerms = terms => {
    if (!terms || typeof terms !== 'object' || Array.isArray(terms) || Object.entries(terms).some(([key, value]) =>
      !Object.hasOwn(signingTermWriters, key) || !value || typeof value !== 'object' || Array.isArray(value))) bad('Operação inválida.');
  };
  const resolveD1SigningTerms = async (stored, terms) => {
    validateSigningTerms(terms);
    let next = { ...stored };
    const origin = terms.origin ? validateOrigin(terms.origin.origin) : stored.origin;
    if (origin === 'handa') next.origin = origin;
    if (terms['handa-route']) {
      next.rep = await handaRouteOwner(next, terms['handa-route']);
      next.handa_route = terms['handa-route'].route;
    }
    next.origin = origin;
    if (terms.split) next = await validateDealSplit(next, terms.split);
    return next;
  };
  const signingSnapshot = `id = ? AND signing_status IS NOT DISTINCT FROM ? AND workflow_stage IS NOT DISTINCT FROM ?
    AND signing_requested_at IS NOT DISTINCT FROM ? AND updated = ? AND origin IS NOT DISTINCT FROM ?
    AND handa_route IS NOT DISTINCT FROM ? AND rep = ? AND deal_fee_pct IS NOT DISTINCT FROM ? AND deal_partner_pct IS NOT DISTINCT FROM ?
    AND split_approved_by IS NOT DISTINCT FROM ? AND split_approved_at IS NOT DISTINCT FROM ?`;
  const signingSnapshotValues = lead => [lead.id, lead.signing_status, lead.workflow_stage, lead.signing_requested_at, lead.updated,
    lead.origin, lead.handa_route, lead.rep, lead.deal_fee_pct, lead.deal_partner_pct, lead.split_approved_by, lead.split_approved_at];
  const signingTermEvents = (terms, next) => [
    ...(terms['handa-route'] ? [[next.handa_route === 'handoff' ? 'Lead Handa encaminhado ao Partner.' : 'Canal Handa direto selecionado.']] : []),
    ...(terms.split ? [['Divisão comercial aprovada.']] : []),
  ];
  const batchSigning = async (lead, set, params, events) => {
    const activity = db.prepare(`INSERT INTO activity (lead, author, body, event, partner_id, requested_at)
      SELECT ?, ?, column1, column2, column3, column4 FROM (VALUES ${events.map(() => '(?, ?, ?, ?)').join(', ')})
      WHERE changes() = 1`);
    const [result] = await db.batch([
      db.prepare(`UPDATE leads SET ${set}, updated = ? WHERE ${signingSnapshot}`).raw(...params, timestamp(), ...signingSnapshotValues(lead)),
      activity.raw(lead.id, user.id, ...events.flatMap(([body, event = null, partner = null, requested = null]) =>
        [body, event, partner, requested])),
    ]);
    if (result.meta.changes !== 1) throw new HttpError(409, 'Os termos ou o estado da assinatura foram alterados.');
  };
  const approveD1Signing = async (stored, terms = {}) => {
    const at = timestamp();
    const next = await resolveD1SigningTerms(stored, terms);
    const revision = randomUUID();
    const update = db.prepare(`UPDATE leads SET origin = ?, handa_route = ?, rep = ?, deal_fee_pct = ?, deal_partner_pct = ?,
      split_approved_by = ?, split_approved_at = ?, stage = 'signed', workflow_stage = 'signed', signing_status = 'approved',
      signed_at = ?, approved_by = ?, signing_reason = NULL, commission_rep = ?, commission_role = ?, updated = ?, icp_pending_revision = ?
      WHERE ${signingSnapshot}`);
    const activity = db.prepare(`INSERT INTO activity (lead, author, body, event, from_stage, to_stage, partner_id, requested_at)
      SELECT id, ?, ?, ?, ?, ?, ?, ? FROM leads WHERE id = ? AND icp_pending_revision = ?`);
    const audit = (body, event = null, from = null, to = null, partner = null, requested = null) =>
      activity.raw(user.id, body, event, from, to, partner, requested, stored.id, revision);
    const [result] = await db.batch([
      update.raw(next.origin, next.handa_route, next.rep, next.deal_fee_pct, next.deal_partner_pct,
        terms.split ? user.id : next.split_approved_by, terms.split ? at : next.split_approved_at,
        at, user.id, next.rep, await commissionRole(next.rep), at, revision, ...signingSnapshotValues(stored)),
      ...signingTermEvents(terms, next).map(([body]) => audit(body)),
      audit('Assinatura aprovada.', 'signing_approved', 'splits_confirmed', 'signed', next.rep, stored.signing_requested_at),
    ]);
    if (result.meta.changes !== 1) throw new HttpError(409, 'Não há assinatura pendente para este lead.');
    scoreIds.add(stored.id);
  };
  const saveSigningTerms = async (lead, terms) => {
    if (db.dialect === 'd1') {
      const next = await resolveD1SigningTerms(lead, terms);
      const events = signingTermEvents(terms, next);
      if (terms.origin) events.unshift(['Origem do lead atualizada.']);
      if (events.length) await batchSigning(lead, `origin = ?, handa_route = ?, rep = ?, deal_fee_pct = ?, deal_partner_pct = ?,
        split_approved_by = ?, split_approved_at = ?`, [next.origin, next.handa_route, next.rep, next.deal_fee_pct, next.deal_partner_pct,
        terms.split ? user.id : next.split_approved_by, terms.split ? timestamp() : next.split_approved_at], events);
      return next;
    }
    validateSigningTerms(terms);
    if (terms.origin) validateOrigin(terms.origin.origin);
    if (terms.split) await validateDealSplit(lead, terms.split);
    if (terms.origin?.origin === 'handa') lead = await saveOrigin(lead, terms.origin);
    if (terms['handa-route']) lead = await saveHandaRoute(lead, terms['handa-route']);
    if (terms.origin && terms.origin.origin !== 'handa') lead = await saveOrigin(lead, terms.origin);
    if (terms.split) await saveDealSplit(lead, terms.split);
    return lead;
  };
  const is = (verb, route) => method === verb && path === '/api/' + route;

  if (is('GET', 'bdr')) {
    if (!reviewer) forbid();
    const country = input.country ? marketCode(input.country) : null;
    if (input.country && !country) bad('Mercado inválido.');
    const segment = input.segment;
    if (segment && !['b2c', 'b2b'].includes(segment)) bad('Segmento inválido.');
    const status = input.status || 'pending';
    if (!['pending', 'dismissed'].includes(status)) bad('Dados inválidos.');
    const payload = db.dialect === 'postgres'
      ? "CAST(REPLACE(payload, CHR(92) || 'u0000', CHR(92) || 'uFFFD') AS jsonb)" : 'payload';
    const select = db.prepare(`SELECT id, run_id, country, payload, evaluation, model, decision_reason,
      CASE WHEN model IS NULL AND EXISTS (SELECT 1 FROM bdr_discovery_runs WHERE id = bdr_candidates.run_id) THEN 1 ELSE 0 END AS explanation_pending
      FROM bdr_candidates WHERE status = ?` +
      (country ? ' AND country = ?' : '') +
      (segment ? ` AND (CASE WHEN ${payload}->>'segment' = 'b2b' THEN 'b2b' ELSE 'b2c' END) = ?` : '') +
      ' ORDER BY created DESC, id LIMIT 500');
    const rows = await select.all(status, ...[country, segment].filter(Boolean));
    if (status === 'dismissed') return rows.map(({ id, country, payload, decision_reason }) => {
      const candidate = JSON.parse(payload);
      return { id, country, decision_reason, payload: { name: candidate.name, artist: candidate.artist, segment: bdrSegment(candidate) } };
    });
    const candidates = rows.map(row => {
      const payload = JSON.parse(row.payload);
      return { ...row, payload: { ...payload, segment: bdrSegment(payload) }, evaluation: JSON.parse(row.evaluation) };
    }).filter(row => !bdrExclusion(row.payload));
    const activeReferrers = new Set(candidates.some(row => row.payload.referring_partner != null)
      ? (await db.prepare("SELECT id FROM users WHERE role = 'partner' AND active = 1").all()).map(row => row.id)
      : []);
    const verifications = await getVerifications(db, 'bdr', candidates.map(row => row.id));
    const next = bdrPriorityPicker(candidates.map(row => {
      const verification = verifications.get(row.id);
      const priority = bdrPriority(row.payload, verification.evidence);
      const referrer = row.payload.referring_partner;
      return { row: { ...row, verification, priority, ...(referrer != null
        ? { referring_partner_active: activeReferrers.has(referrer) } : {}) }, priority, score: row.evaluation.score };
    }).filter(item => !bdrExclusion(item.row.payload, item.row.verification.evidence)), item => item.row.payload);
    const shown = { b2c: 0, b2b: 0 }, sorted = [];
    for (let item; (item = next(shown));) {
      sorted.push(item.row);
      shown[item.row.payload.segment]++;
    }
    return sorted;
  }
  if (bdrDecision) {
    if (!reviewer) forbid();
    const [, id, decision] = bdrDecision;
    const result = await transaction(db, async () => {
      if (decision === 'restore') {
        const row = await db.prepare("SELECT payload FROM bdr_candidates WHERE id = ? AND status = 'dismissed'").get(id);
        if (!row) missing();
        const exclusion = bdrExclusion(JSON.parse(row.payload), (await getVerification(db, 'bdr', id)).evidence);
        if (exclusion) bad(exclusion);
        await db.prepare("UPDATE bdr_candidates SET status = 'pending', decision_reason = NULL, decided_by = NULL WHERE id = ?").run(id);
        return { id };
      }
      const row = await db.prepare("SELECT * FROM bdr_candidates WHERE id = ? AND status = 'pending'").get(id);
      if (!row) missing();
      if (decision === 'dismiss') {
        const reason = str(input.reason ?? '', 'Motivo', 2000);
        if (!reason) bad('Informe um motivo.');
        await db.prepare("UPDATE bdr_candidates SET status = 'dismissed', decision_reason = ?, decided_by = ? WHERE id = ?").run(reason, user.id, id);
        return { id };
      }
      const candidate = JSON.parse(row.payload);
      const exclusion = bdrExclusion(candidate, (await getVerification(db, 'bdr', id)).evidence);
      if (exclusion) bad(exclusion);
      const discovery = await db.prepare('SELECT 1 FROM bdr_discovery_runs WHERE id = ?').get(row.run_id);
      if (!row.model && discovery) {
        throw new HttpError(409, 'Explicação do ICP pendente.');
      }
      const activePartner = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'partner' AND active = 1");
      let partner = candidate.referring_partner == null ? null : await activePartner.get(candidate.referring_partner);
      if (!partner && input.rep != null) {
        partner = await activePartner.get(integer(input.rep, Number.MAX_SAFE_INTEGER, 'Partner', 1));
      }
      if (!partner && (candidate.referring_partner != null || input.rep != null)) bad('Responsável inválido.');
      const rep = partner?.id ?? (await db.prepare("SELECT id FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1").get())?.id;
      let created;
      try {
        created = await api(db, user, 'POST', '/api/leads', {
          ...bdrLeadFields(candidate), rep, origin: candidate.referring_partner != null ? 'partner' : 'handa',
        }, locale, { scoreIds, bdr: true, discoveryId: discovery ? id : undefined });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409 || !error.details.existing) throw error;
        await db.prepare("UPDATE bdr_candidates SET status = 'duplicate', decision_reason = ?, decided_by = ? WHERE id = ?")
          .run(error.messageKey, user.id, id);
        return { duplicate: error };
      }
      if (!await seedIcpFromSnapshot(db, created.id, row.evaluation, row.model)) scoreIds.add(created.id);
      await addVerificationEvidence(db, 'lead', created.id, (await getVerification(db, 'bdr', id, true)).evidence);
      if (candidate.verification_owners) await saveLeadVerificationOwners(db, created.id, candidate.verification_owners);
      await db.prepare("UPDATE bdr_candidates SET status = 'approved', decided_by = ?, lead = ? WHERE id = ?").run(user.id, created.id, id);
      return created;
    });
    return result;
  }
  if (is('PATCH', 'markets')) {
    if (!manager) forbid();
    if (!Array.isArray(input.markets) || input.markets.some(code => !latamMarkets.includes(code))) bad('Mercado inválido.');
    const markets = [...new Set(input.markets)];
    await db.prepare('UPDATE settings SET enabled_markets = ? WHERE id = 1').run(JSON.stringify(markets));
    return { markets };
  }
  if (is('PATCH', 'agent/goals')) {
    if (!manager) forbid();
    const bdrTarget = integer(input.bdrTarget, maxDiscoveryCap, 'Meta diária do BDR', 1);
    const sdrTarget = integer(input.sdrTarget, 2147483647, 'Meta diária do SDR', 1);
    await db.prepare(`INSERT INTO agent_daily_goals (id, bdr_target, sdr_target) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET bdr_target = excluded.bdr_target, sdr_target = excluded.sdr_target`).run(bdrTarget, sdrTarget);
    return dailyAgentGoals(db);
  }
  if (is('GET', 'agent-instructions') || is('POST', 'agent-instructions')) {
    if (!manager) forbid();
    if (method === 'GET') return db.prepare('SELECT agent, version, instruction, created FROM agent_instructions ORDER BY agent, version DESC').all();
    if (!['icp', 'meeting', ...(await enabledMarkets(db)).map(code => 'sdr:' + code)].includes(input.agent)) bad('Agente inválido.');
    const instruction = str(input.instruction ?? '', 'Instruções', 8000);
    return transaction(db, async () => {
      const version = (await latestInstruction(db, input.agent)).version + 1;
      await db.prepare('INSERT INTO agent_instructions (id, agent, version, instruction, created, author) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), input.agent, version, instruction, timestamp(), user.id);
      return { version };
    });
  }
  if (is('GET', 'alerts')) {
    if (!reviewer) forbid();
    const rows = await db.prepare(`SELECT m.id, m.lead, m.analysis, m.created, m.delete_state,
      (SELECT count(*) FROM meeting_delete_attempts a WHERE a.meeting = m.id) AS attempts,
      (SELECT max(a.at) FROM meeting_delete_attempts a WHERE a.meeting = m.id) AS last_attempt,
      COALESCE(NULLIF(l.artist, ''), l.name) AS artist FROM meetings m JOIN leads l ON l.id = m.lead ORDER BY m.created DESC`).all();
    return rows.flatMap(({ analysis, ...row }) => {
      const { flags } = JSON.parse(analysis);
      const cleanup = manager && row.delete_state === 'failed';
      return flags.length || cleanup ? [{ id: row.id, lead: row.lead, artist: row.artist, created: row.created, flags,
        ...(cleanup ? { cleanup, attempts: row.attempts, lastAttempt: row.last_attempt } : {}) }] : [];
    });
  }
  const meetingList = path.match(/^\/api\/leads\/([1-9]\d*)\/meetings$/);
  if (method === 'GET' && meetingList) {
    const lead = await getLead(Number(meetingList[1]));
    const rows = await db.prepare('SELECT id, transcript, analysis, created, source, playbook, instruction_version FROM meetings WHERE lead = ? ORDER BY created DESC').all(lead.id);
    return rows.map(row => ({ ...row, analysis: JSON.parse(row.analysis) }));
  }
  if (is('GET', 'bootstrap')) {
    const scope = input.scope;
    const navigationLeadFields = {
      dashboard: 'id, name, artist, stage, workflow_stage, estimate, next_contact, contact_note',
      pipeline: 'id, name, artist, email, phone, ipi, society, country, stage, workflow_stage, rep, genre, tier, segment, estimate, updated, next_contact, contact_note, commission_rep, signing_status, icp_score, icp_reasons, icp_pending_revision, icp_formula_version, icp_evidence',
      approvals: 'id, name, artist, stage, workflow_stage, rep, estimate, signing_status, signing_requested_at',
      wallet: 'id, name, artist, stage, workflow_stage',
      sdr: 'id, name, artist, stage, workflow_stage',
    };
    if (scope && !['workspace', 'settings'].includes(scope) && !Object.hasOwn(navigationLeadFields, scope)) bad('Operação inválida.');
    const readLeads = !scope || Object.hasOwn(navigationLeadFields, scope);
    const readWallet = !scope || scope === 'wallet' || scope === 'dashboard';
    const fields = scope && readLeads ? navigationLeadFields[scope].split(', ') : null;
    if (fields && teamLead && !fields.includes('country')) fields.push('country');
    const columns = fields ? fields.map(field => 'l.' + field).join(', ') : 'l.*';
    const pending = scope === 'approvals' ? " AND l.signing_status = 'pending'" : '';
    const leadRows = async () => {
      const alias = !reviewer && !hidePartnerCommission && (!scope || scope === 'pipeline') ? ', u.name AS commission_owner_name' : '';
      const join = alias ? ' LEFT JOIN users u ON u.id = l.commission_rep' : '';
      return (await db.prepare(`SELECT ${columns}${alias} FROM leads l${join}
        WHERE ${reviewer || teamLead ? '1 = 1' : 'l.rep = ?'}${pending} ORDER BY l.updated DESC, l.id DESC`)
        .all(...(reviewer || teamLead ? [] : [user.id]))).filter(row => !teamLead || localLead(row)).map(row => viewLead(row, reviewer));
    };
    const recoveries = readWallet ? await getRecoveries(db, user) : [];
    const commissionTotals = Object.fromEntries(statuses.map(([status]) => [status, 0]));
    for (const row of recoveries) commissionTotals[row.status] += row.ownCommission ?? row.commission;
    return {
      user,
      markets: await enabledMarkets(db),
      reps: reviewer ? await db.prepare("SELECT id, name, active, role FROM users WHERE role IN ('partner', 'team_lead') ORDER BY id").all() :
        teamLead ? await db.prepare("SELECT id, name, active FROM users WHERE role = 'partner' AND market = ? ORDER BY id").all(user.market) : [],
      managers: reviewer ? await db.prepare("SELECT id, name FROM users WHERE role = 'admin' ORDER BY id").all() : [],
      ...(readLeads ? { leads: await leadRows() } : {}),
      ...(!scope || scope === 'wallet' ? { signedContracts: user.role === 'partner' || teamLead ? (await db.prepare(`SELECT COALESCE(NULLIF(artist, ''), name) AS artist, signed_at, country
        FROM leads WHERE commission_rep = ? AND (stage = 'signed' OR signing_status = 'approved')
        ORDER BY signed_at DESC, id DESC`).all(user.id)).filter(row => !teamLead || localLead(row))
          .map(({ artist, signed_at }) => ({ artist, signed_at })) : [] } : {}),
      ...(readWallet ? { recoveries: recoveries.map(row => viewRecovery(row, user)), commissionTotals } : {}),
      ...((reviewer && (!scope || scope === 'dashboard') || manager && scope === 'settings') ? { agentGoals: await dailyAgentGoals(db) } : {}),
      ...(reviewer && await rates()),
    };
  }
  if (is('GET', 'partner/performance')) {
    if (user.role !== 'partner') forbid();
    const leads = await db.prepare('SELECT id, name, artist, stage, workflow_stage, created, rep FROM leads WHERE rep = ? AND is_demo = 0 ORDER BY artist, name, id').all(user.id);
    const activity = await db.prepare(`SELECT a.lead, a.body, a.event, a.from_stage, a.to_stage, a.at, a.partner_id
      FROM activity a JOIN leads l ON l.id = a.lead WHERE l.rep = ? AND l.is_demo = 0
        AND (a.partner_id = l.rep OR (a.partner_id IS NULL AND a.author = l.rep)) AND (a.to_stage IS NOT NULL OR a.event IS NULL)
      ORDER BY a.at, a.id`).all(user.id);
    const contacts = await db.prepare(`SELECT a.lead, a.at FROM activity a JOIN leads l ON l.id = a.lead
      WHERE l.rep = ? AND l.is_demo = 0 AND a.author = l.rep AND a.event = 'contact'
      UNION ALL
      SELECT d.lead, d.sent_at AS at FROM sdr_drafts d JOIN leads l ON l.id = d.lead
      WHERE l.rep = ? AND l.is_demo = 0 AND d.sent_by = l.rep AND d.sent_at IS NOT NULL`).all(user.id, user.id);
    return buildPartnerPerformance(leads, activity, contacts, user.id);
  }
  if (is('GET', 'reports') || is('GET', 'performance')) {
    const performance = is('GET', 'performance');
    if (!reviewer) forbid();
    const from = date(input.from, 'Início do período');
    const to = date(input.to, 'Fim do período');
    if (from && to && from > to) bad('O início do período deve vir antes do fim.');
    if (input.tier && !tiers.some(([key]) => key === input.tier)) bad('Selecione TIER A ou TIER B.');
    if (input.segment && !['b2b', 'b2c'].includes(input.segment)) bad('Segmento inválido.');
    const partners = await db.prepare("SELECT id, name FROM users WHERE role = 'partner' ORDER BY name, id").all();
    const partner = input.partner ? Number(input.partner) : null;
    if (input.partner && !partners.some(row => row.id === partner)) bad('Responsável inválido.');
    let country = input.country ? marketCode(input.country) : null;
    if (input.country && !country) bad('Mercado inválido.');
    if (performance) {
      const markets = await enabledMarkets(db);
      if (!markets.includes(country)) country = user.role === 'gestor' && markets.includes(user.market) ? user.market :
        markets.includes('BR') ? 'BR' : markets[0];
      if (!country) return { country: null, partners: [] };
    }
    const analytics = {
      leads: await db.prepare('SELECT * FROM leads ORDER BY id').all(),
      activity: await db.prepare('SELECT * FROM activity ORDER BY at, id').all(),
      recoveries: (await getRecoveries(db, user))
        .map(row => performance ? row : viewRecovery(row, user)),
      partners,
    };
    return performance ? buildPerformance(analytics, { from, to, country, segment: input.segment }) :
      buildReport(analytics, { from, to, tier: input.tier, partner, country, segment: input.segment });
  }
  if (is('POST', 'leads/import')) {
    if (!manager) forbid();
    const { name, headers, rows, mapping: auto } = input.sheet;
    const mapping = input.mapping ?? auto;
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) ||
        Object.entries(mapping).some(([field, column]) => !Object.hasOwn(importFields, field) ||
          !Number.isInteger(column) || column < 0 || column >= headers.length)) {
      bad('Mapeamento de colunas inválido.');
    }
    const commit = input.commit === true;
    const policy = input.policy ?? 'skip';
    if (!['skip', 'update'].includes(policy)) bad('Escolha como tratar duplicatas.');
    const defaults = { rep: input.rep ?? user.id, tier: input.tier };
    const owners = await db.prepare("SELECT id, name, email FROM users WHERE active = 1 AND role IN ('admin', 'partner')").all();
    return transaction(db, async () => {
      const existing = await db.prepare('SELECT id, artist, name, email FROM leads ORDER BY id').all();
      const results = [];
      const totals = { imported: 0, updated: 0, skipped: 0, failed: 0 };
      for (const row of rows) {
        const mapped = importPayload(row.values, mapping, {}, owners, locale);
        const candidate = { ...mapped, name: mapped.name ?? mapped.artist };
        let status, error, id;
        try {
          const matches = duplicateIds(existing, candidate);
          if (matches.length && policy === 'skip') {
            status = 'skipped';
          } else {
            if (matches.length > 1) bad('Os dados correspondem a mais de um lead.');
            const target = matches[0];
            const fields = target ? mapped : { ...importPayload(row.values, mapping, defaults, owners, locale), name: candidate.name };
            const match = existing.find(lead => lead.id === target);
            const payload = target < 0 ? { ...match, ...fields } : fields;
            ({ id } = await api(db, user, target > 0 ? 'PATCH' : 'POST', target > 0 ? '/api/leads/' + target : '/api/leads',
              { ...payload, ...(!target && { source: name }), force: true }, locale, { validateOnly: !commit, scoreIds, verificationAgent }));
            if (commit && mapped.artist) await log(id, mapped.artist, importedArtistEvent);
            status = target ? 'updated' : 'imported';
            if (match) Object.assign(match, fields);
            else existing.push({ ...fields, id: id ?? -row.line });
          }
        } catch (failure) {
          if (!(failure instanceof HttpError)) throw failure;
          status = 'failed';
          error = translate(locale, failure.messageKey, failure.field ? { field: translate(locale, failure.field) } : {});
        }
        totals[status]++;
        if (commit || results.length < 10) {
          results.push({ line: row.line, artist: candidate.artist || candidate.name || '', status, error,
            ...(commit && id != null && { id }),
            ...(!commit && { values: row.values.map(value => String(value ?? '').slice(0, 250)) }) });
        }
      }
      return { name, headers, mapping, fields: Object.entries(importFields).map(([key, [label]]) => [key, label]),
        totals, results };
    });
  }
  if (signingAction && method === 'GET' && Number.isSafeInteger(Number(signingAction[1]))) {
    const lead = await getLead(Number(signingAction[1]));
    if (!reviewer && lead.rep !== user.id) missing();
    const view = viewLead(lead);
    const closer = view.commission_rep ?? lead.rep;
    const config = await rates();
    const terms = customTerms(lead) ? receiptTerms(lead, config) : null;
    const split = terms ? [{ role: view.commission_role ?? await commissionRole(closer), user: closer, rate: terms.partner }]
      : await receiptSplit(lead, closer, config);
    return {
      artist: lead.artist || lead.name,
      ...(reviewer ? { rep: lead.rep, origin: lead.origin, handa_route: lead.handa_route, segment: lead.segment, deal_fee_pct: lead.deal_fee_pct,
        deal_partner_pct: lead.deal_partner_pct, fee: terms?.fee ?? 2000 } : {}),
      ...(hidePartnerCommission
        ? { hasCommission: split.some(slice => slice.user === user.id && slice.rate > 0), split: [] }
        : { split: reviewer ? split : split.filter(slice => slice.user === user.id).map(({ role, rate }) => ({ role, rate })) }),
    };
  }
  if (signingAction && method === 'PATCH' && Number.isSafeInteger(Number(signingAction[1]))) {
    if (!reviewer) forbid();
    return transaction(db, async () => {
      const lead = await getLead(Number(signingAction[1]));
      await saveSigningTerms(lead, input);
      return { id: lead.id };
    });
  }
  if (signingAction && method === 'POST' && Number.isSafeInteger(Number(signingAction[1]))) {
    return transaction(db, async () => {
      const stored = await getLead(Number(signingAction[1]));
      let lead = viewLead(stored);
      if (Object.hasOwn(input, 'terms') && input.decision !== 'approve') bad('Operação inválida.');
      if (input.decision === 'request') {
        if (user.role !== 'partner' && !teamLead) forbid();
        if (lead.stage !== 'splits_confirmed' || lead.signing_status === 'pending') {
          throw new HttpError(409, 'Confirme os splits antes de enviar para assinatura.');
        }
        if (db.dialect === 'd1') {
          await batchSigning(stored, "signing_status = 'pending', signing_requested_at = ?, signing_reason = NULL", [timestamp()],
            [['Contrato enviado para assinatura.', 'signing_requested', lead.rep]]);
        } else {
          await db.prepare("UPDATE leads SET signing_status = 'pending', signing_requested_at = ?, signing_reason = NULL, updated = ? WHERE id = ?")
            .run(timestamp(), timestamp(), lead.id);
          await log(lead.id, 'Contrato enviado para assinatura.', 'signing_requested', null, null, lead.rep);
        }
      } else {
        if (!reviewer) forbid();
        if (!['approve', 'reject'].includes(input.decision)) bad('Decisão de assinatura inválida.');
        if (lead.signing_status !== 'pending' || lead.stage !== 'splits_confirmed') {
          throw new HttpError(409, 'Não há assinatura pendente para este lead.');
        }
        if (input.decision === 'approve') {
          if (db.dialect === 'd1') {
            await approveD1Signing(stored, input.terms);
            if (lead.signing_reason) await purgeUnusedTranslations(db, [lead.signing_reason]);
            return { id: lead.id };
          }
          if (Object.hasOwn(input, 'terms')) lead = viewLead(await saveSigningTerms(stored, input.terms));
          await db.prepare(`UPDATE leads SET stage = 'signed', workflow_stage = 'signed', signing_status = 'approved',
            signed_at = ?, approved_by = ?, signing_reason = NULL, commission_rep = ?, commission_role = ?, updated = ? WHERE id = ?`)
            .run(timestamp(), user.id, lead.rep, await commissionRole(lead.rep), timestamp(), lead.id);
          await log(lead.id, 'Assinatura aprovada.', 'signing_approved', lead.stage, 'signed', lead.rep, lead.signing_requested_at);
          await invalidateScore(lead.id);
        } else {
          const reason = str(input.reason ?? '', 'Motivo da rejeição', 500);
          if (!reason) bad('Informe o motivo da rejeição.');
          if (db.dialect === 'd1') {
            await batchSigning(stored, "signing_status = 'rejected', signing_reason = ?", [reason],
              [['Assinatura rejeitada: ' + reason, 'signing_rejected', lead.rep, lead.signing_requested_at]]);
          } else {
            await db.prepare("UPDATE leads SET signing_status = 'rejected', signing_reason = ?, updated = ? WHERE id = ?")
              .run(reason, timestamp(), lead.id);
            await log(lead.id, 'Assinatura rejeitada: ' + reason, 'signing_rejected', null, null, lead.rep, lead.signing_requested_at);
          }
        }
      }
      if (lead.signing_reason) await purgeUnusedTranslations(db, [lead.signing_reason]);
      return { id: lead.id };
    });
  }
  if (is('GET', 'settings') || settingsWrite) {
    if (!reviewer) forbid();
    const previous = await rates();
    if (!settingsWrite) return previous;
    const fee = integer(input.handa_fee_pct ?? previous.handa_fee_pct, 10000, 'Percentual');
    const sourced = integer(input.partner_sourced_pct ?? input.rate ?? previous.partner_sourced_pct, 10000, 'Percentual');
    const supplied = integer(input.handa_supplied_pct ?? previous.handa_supplied_pct, 10000, 'Percentual');
    if (sourced > fee || supplied > fee) bad('A comissão não pode ultrapassar a taxa da Handa.');
    const latam = input.latam_rates === undefined ? previous.latam_rates : input.latam_rates;
    if (!validLatamRates(latam)) bad('A divisão da LatAm deve respeitar o pool de 10%.');
    await db.prepare('UPDATE settings SET rate = ?, handa_fee_pct = ?, handa_supplied_pct = ?, latam_rates = ? WHERE id = ?')
      .run(sourced, fee, supplied, JSON.stringify(latam), 1);
    return rates();
  }
  if (originWrite || handaRouteWrite || splitWrite) {
    if (!reviewer) forbid();
    const [, , , id, key] = path.split('/');
    return transaction(db, async () => {
      const lead = await getLead(Number(id));
      await signingTermWriters[key](lead, input);
      return { id: lead.id };
    });
  }

  const match = path.match(/^\/api\/leads\/([1-9]\d*)(?:\/(activity))?$/);
  if (playersWrite) {
    if (!reviewer) forbid();
    const id = integer(Number(playersWrite[1]), Number.MAX_SAFE_INTEGER, 'Lead', 1);
    const lead = await getLead(id);
    if (lead.segment !== 'b2c') missing();
    return transaction(db, async () => {
      if (!await saveArtistPlayers(db, lead, input, new Date().toISOString())) bad('Informe uma fonte pública HTTPS para cada dado.');
      await verificationAgent.rescoreArtistPlayers(db, id);
      return { id };
    });
  }
  if (agentWrite) {
    if (!reviewer) forbid();
    const id = integer(Number(agentWrite[1]), Number.MAX_SAFE_INTEGER, 'Lead', 1);
    if ((await getLead(id)).segment !== 'b2c') missing();
    const contact = sourcedArtistAgent(input);
    if (contact === undefined) bad('Informe um contato profissional válido e a fonte pública (HTTPS).');
    await db.prepare("UPDATE leads SET artist_agent = ? WHERE id = ? AND segment = 'b2c'")
      .run(contact && JSON.stringify(contact), id);
    return { id };
  }
  if (match && !Number.isSafeInteger(Number(match[1]))) missing();
  const stored = match ? await getLead(Number(match[1])) : null;
  const old = stored ? viewLead(stored) : null;
  if (old && method === 'GET') {
    const verification = await getVerification(db, 'lead', old.id, true);
    return {
      artist_agent: artistAgent(stored),
      ...(old.segment === 'b2c' && { artist_players: artistPlayers(stored, verification.evidence) }),
      lead: { ...viewLead(stored, reviewer), ...(!reviewer && !hidePartnerCommission && old.segment === 'b2b' &&
        (old.commission_rep ?? old.rep) === user.id ? { partner_commission_pct: customTerms(stored) ?
          receiptTerms(stored, await rates()).partner :
          (await receiptSplit(stored, user.id, await rates())).find(slice => slice.user === user.id)?.rate ?? 0 } : {}),
        ...(!reviewer && !hidePartnerCommission && old.commission_rep ? {
        commission_owner_name: (await db.prepare('SELECT name FROM users WHERE id = ?').get(old.commission_rep))?.name,
      } : {}) },
      activity: await db.prepare('SELECT a.*, u.name AS "authorName" FROM activity a JOIN users u ON u.id = a.author WHERE lead = ? ORDER BY a.id DESC').all(old.id),
      verification,
      recoveries: (await getRecoveries(db, user)).filter(r => r.lead === old.id).map(row => viewRecovery(row, user)),
      can_delete: user.role !== 'gestor' && (!teamLead || old.rep === user.id) &&
        (manager || (!hasSignedContract(old.stage) && old.signing_status !== 'pending')) &&
        !await db.prepare('SELECT 1 FROM recoveries WHERE lead = ?').get(old.id) &&
        !await db.prepare('SELECT 1 FROM sdr_drafts WHERE lead = ?').get(old.id) &&
        !await db.prepare('SELECT 1 FROM meetings WHERE lead = ?').get(old.id),
    };
  }
  if (old && match[2] === 'activity' && method === 'POST') {
    const note = str(input.note ?? '', 'Nota', 5000);
    const contacted = input.contacted === true;
    if (!note && !contacted) bad('Escreva uma nota.');
    return transaction(db, async () => {
      await log(old.id, note || 'Contato realizado.', contacted ? 'contact' : 'note', null, null, old.rep);
      await touch(old.id);
      return { id: old.id };
    });
  }
  if (is('POST', 'leads') || (old && !match[2] && method === 'PATCH')) {
    if (Object.keys(splitFields).some(field => Object.hasOwn(input, field))) forbid();
    const next = { ...old };
    for (const field of leadFields) {
      if (field in input) next[field] = input[field];
    }
    if (!reviewer && 'rep' in input && input.rep !== user.id) forbid();
    if (!reviewer && 'origin' in input) forbid();
    Object.assign(next, leadSegment(next));
    if (!reviewer && old?.segment !== next.segment && stored?.split_approved_at) forbid();
    next.origin = old ? next.origin : reviewer ? (manager || bdr ? input.origin ?? 'handa' : 'handa') : 'partner';
    next.rep = reviewer ? await getRep(next.rep) : user.id;
    if (!old && teamLead && !('country' in input)) next.country = user.market;
    if (old?.signing_status === 'pending' && next.rep !== old.rep) {
      throw new HttpError(409, 'Resolva a assinatura pendente antes de trocar o responsável.');
    }
    next.stage = input.stage ?? old?.stage ?? 'prospecting';
    if (user.role === 'gestor' && next.stage !== 'prospecting') forbid();
    if ('country' in input && next.country) {
      const code = marketCode(next.country);
      if (!code) bad('Mercado inválido.');
      if (code !== marketCode(old?.country) && !(await enabledMarkets(db)).includes(code)) bad('Mercado desativado.');
      next.country = code;
    }
    if (teamLead && !localLead(next)) forbid();
    if (reviewer) {
      const owner = await db.prepare('SELECT role, market FROM users WHERE id = ?').get(next.rep);
      validateOwnerCountry(owner, next.country);
    }
    if (!stageName(next.stage)) bad('Etapa inválida.');
    if (!manager && next.stage !== old?.stage && (hasSignedContract(next.stage) ||
        hasSignedContract(old?.stage) || old?.signing_status === 'pending')) {
      throw new HttpError(403, 'Somente gestores podem assinar contratos ou alterar uma etapa assinada.');
    }
    const values = leadFields.map(field => {
      if (field === 'tracks' || field === 'estimate') {
        const value = field === 'estimate' ? dollars(next[field]) : next[field];
        return value == null ? null : integer(value, field === 'tracks' ? 1000000 : 1000000000000, 'Valor');
      }
      if (field === 'rep') return next.rep;
      if (field === 'origin') return validateOrigin(next.origin);
      if (Object.hasOwn(segmentFields, field)) return next[field];
      if (audienceFields.some(([key]) => key === field)) return next[field] == null || next[field] === ''
        ? null : integer(next[field], field === 'us_share_bps' ? 10000 : Number.MAX_SAFE_INTEGER, 'Valor');
      if (socialFields.some(([key]) => key === field)) {
        if (!next[field]) return null;
        return publicUrl(next[field]) ?? bad('Informe um link público válido.');
      }
      if (field === 'enrichment_sources') {
        const sources = str(next[field] ?? '', 'Campo', 10000).split(/\s+/).filter(Boolean);
        if (sources.some(url => !publicUrl(url))) bad('Informe um link público válido.');
        return sources.map(publicUrl).join('\n') || null;
      }
      if (field === 'us_potential') return !next[field] ? null :
        ['low', 'medium', 'high'].includes(next[field]) ? next[field] : bad('Sinal de público nos EUA inválido.');
      if (field === 'us_audience') return str(next[field] ?? '', 'Campo', 2000) || null;
      if (field === 'catalog_start_year') return next[field] == null || next[field] === '' ? null :
        integer(next[field], new Date().getUTCFullYear(), 'Valor', 1900);
      if (field === 'publishing_ownership' || field === 'audience_growth') {
        const choices = field === 'publishing_ownership' ? ['self', 'independent', 'major'] : ['declining', 'stable', 'growing'];
        return !next[field] ? null : choices.includes(next[field]) ? next[field] : bad('Sinal de ICP inválido.');
      }
      if (field === 'next_contact') return date(next[field], 'Data do próximo contato');
      if (field === 'tier') {
        if (next.tier == null || next.tier === '') return null;
        if (!tiers.some(([tier]) => tier === next.tier)) bad('Selecione TIER A ou TIER B.');
        return next.tier;
      }
      return str(next[field] ?? '', labels[field] ?? 'Campo', ['notes', 'contact_note'].includes(field) ? 5000 : field === 'links' ? 2000 : 250);
    });
    if (!values[0]) bad('Informe o nome civil do artista.');
    const email = values[leadFields.indexOf('email')];
    if (email && !emailPattern.test(email)) bad('Informe um endereço de e-mail válido, como nome@exemplo.com.');
    const stageChanged = next.stage !== old?.stage;
    if (validateOnly) return { id: old?.id };
    const wasSigned = hasSignedContract(old?.stage);
    const signedOwner = hasSignedContract(next.stage) ? (wasSigned ? old.commission_rep : next.rep) : null;
    values.push(stageChanged ? legacyStageFor(next.stage) : stored.stage,
      stageChanged ? next.stage : stored.workflow_stage,
      signedOwner, signedOwner == null ? null : wasSigned ? old.commission_role : await commissionRole(signedOwner));
    return transaction(db, async () => {
      const evaluation = evaluatedLead && await db.prepare('SELECT snapshot FROM prospect_evaluations WHERE id = ? AND owner = ?')
        .get(input.evaluationId, user.id);
      const snapshot = evaluation ? JSON.parse(evaluation.snapshot) : null;
      if (evaluatedLead && (!snapshot || snapshot.country !== (marketCode(next.country) ?? null))) {
        bad('Avaliação inválida ou de outro mercado.');
      }
      const savedField = field => values[leadFields.indexOf(field)];
      const profileChanged = snapshot?.verification && !chatProfileMatches(snapshot.profile, savedField);
      if (profileChanged) for (const item of snapshot.verification) {
        if (verificationFields.includes(item.field) && savedField(item.field) === item.value) values[leadFields.indexOf(item.field)] = null;
      }
      if (stageChanged && old && !hasSignedContract(next.stage) &&
          await db.prepare('SELECT 1 FROM recoveries WHERE lead = ?').get(old.id)) {
        throw new HttpError(409, 'Este artista já tem recebimentos e não pode sair das etapas com contrato assinado.');
      }
      const matchFields = ['name', 'artist', 'email'];
      const identity = Object.fromEntries(matchFields.map(field => [field, values[leadFields.indexOf(field)]]));
      const incoming = leadIdentity(identity);
      const previous = old && leadIdentity(old);
      const changedIdentity = !old || matchFields.some(field => incoming[field] !== previous[field]);
      if ((!old && !manager) || (input.force !== true && changedIdentity)) {
        const possible = manager || !old ? await db.prepare('SELECT id, name, artist, email FROM leads WHERE id != ? ORDER BY id').all(old?.id ?? 0)
          : await db.prepare('SELECT id, name, artist, email FROM leads WHERE id != ? AND rep = ? ORDER BY id').all(old?.id ?? 0, user.id);
        const duplicate = leadDuplicate(possible, identity);
        if (duplicate) {
          throw new HttpError(409, 'Já existe um artista parecido.', !old && !manager && !bdr ? {} :
            { existing: { id: duplicate.id, name: duplicate.artist || duplicate.name } });
        }
      }
      const id = old ? old.id : (await db.prepare('INSERT INTO leads (' + savedLeadFields.join(',') + ') VALUES (' +
        values.map(() => '?').join(',') + ') RETURNING id').get(...values)).id;
      if (!old && next.origin === 'handa') await db.prepare("UPDATE leads SET handa_route = 'direct' WHERE id = ?").run(id);
      if (old) {
        const owners = leadVerificationOwners(old);
        const savedSignals = { ...old, ...Object.fromEntries(leadFields.map((field, i) => [field, values[i]])), stage: next.stage };
        const labelChanged = linkedMusicBrainz(old, 'label') !== linkedMusicBrainz(savedSignals, 'label');
        const artistProfileChanged = linkedMusicBrainz(old, 'artist') !== linkedMusicBrainz(savedSignals, 'artist');
        if (labelChanged && !Object.hasOwn(input, 'publisher_work_count') && owners.publisher_work_count === 'musicbrainz') {
          values[leadFields.indexOf('publisher_work_count')] = savedSignals.publisher_work_count = null;
          delete owners.publisher_work_count;
        }
        await db.prepare('UPDATE leads SET ' + savedLeadFields.map(f => f + ' = ?').join(', ') +
          ', updated = ? WHERE id = ?').run(...values, timestamp(), id);
        if (old.segment !== next.segment) await db.prepare('UPDATE leads SET deal_fee_pct = NULL, deal_partner_pct = NULL, split_approved_by = NULL, split_approved_at = NULL WHERE id = ?').run(id);
        if (old.verification_owners) {
          for (const field of verificationFields) if (Object.hasOwn(input, field)) delete owners[field];
          await saveLeadVerificationOwners(db, id, owners);
        }
        let artistScoreChanged = false;
        const artistChanged = (old.artist ?? '').trim() !== (savedSignals.artist ?? '').trim() || artistProfileChanged;
        const youtubeChanged = (old.youtube_url || null) !== (savedSignals.youtube_url || null);
        const spotifyChanged = (old.spotify_url || null) !== (savedSignals.spotify_url || null);
        const artistCountryChanged = marketCode(old.country) !== marketCode(savedSignals.country);
        if (artistChanged || youtubeChanged || spotifyChanged || artistCountryChanged) {
          const { evidence } = await getVerification(db, 'lead', id);
          if (artistChanged) await detachArtistPlayerEvidence(db, id);
          else {
            if (youtubeChanged) await detachArtistPlayerEvidence(db, id, 'youtube');
            if (spotifyChanged || artistCountryChanged || youtubeChanged && !old.spotify_url && !linkedMusicBrainz(old, 'artist'))
              await detachArtistPlayerEvidence(db, id, 'spotify');
            if (artistCountryChanged) await detachArtistPlayerEvidence(db, id, 'wikidata');
          }
          const remaining = (await getVerification(db, 'lead', id)).evidence;
          artistScoreChanged = JSON.stringify(scoringSignal(savedSignals, undefined, evidence)) !==
            JSON.stringify(scoringSignal(savedSignals, undefined, remaining));
        }
        if (stageChanged) await log(id, (old.legacyStage ? stageName(old.stage) + ' (antes: ' + old.legacyStage + ')' : stageName(old.stage)) + ' → ' + stageName(next.stage),
          'stage', old.stage, next.stage, next.rep);
        if (old.artist !== savedSignals.artist || old.segment !== savedSignals.segment ||
            (old.segment === 'b2b' && old.name !== savedSignals.name) ||
            old.business_type !== savedSignals.business_type || labelChanged ||
            artistProfileChanged) {
          await db.prepare(`DELETE FROM verification_evidence
            WHERE kind = 'lead' AND target = ? AND source = 'musicbrainz' AND field = 'musicbrainz_rights'`).run(String(id));
          if (labelChanged) await db.prepare(`DELETE FROM verification_evidence
            WHERE kind = 'lead' AND target = ? AND source = 'musicbrainz' AND field = 'publisher_work_count'`).run(String(id));
          await db.prepare(`UPDATE verification_jobs SET status = 'queued', next_at = ?, claim = NULL, error = NULL, last_run = NULL
            WHERE kind = 'lead' AND target = ? AND source = 'musicbrainz'`).run(new Date().toISOString(), String(id));
        }
        if (artistScoreChanged) await verificationAgent.rescoreArtistPlayers(db, id);
        else if (JSON.stringify(scoringSignal(old)) !== JSON.stringify(scoringSignal(savedSignals))) await invalidateScore(id);
      } else {
        let seeded = false;
        if (evaluation) {
          const { signals, verification } = snapshot;
          const saved = scoringSignal({ ...Object.fromEntries(leadFields.map((field, i) => [field, values[i]])), stage: next.stage },
            undefined, profileChanged ? [] : verification);
          if (!profileChanged && next.segment !== 'b2b') {
            const result = saved.excludedArtist && !signals?.excludedArtist
              ? JSON.stringify({ ...snapshot, ...assessment(scoringResult(saved)), signals: saved, model: null })
              : evaluation.snapshot;
            seeded = await seedIcpFromSnapshot(db, id, result);
          }
          await db.prepare('DELETE FROM prospect_evaluations WHERE id = ?').run(input.evaluationId);
          if (verification) {
            if (profileChanged) await verificationAgent.enqueueLead(db, id);
            else {
              await addVerificationEvidence(db, 'lead', id, verification);
              await saveLeadVerificationOwners(db, id, evidenceOwners(verification, next));
            }
            await markChatLeadCreated(db, user.id, input.evaluationId);
          }
          if (seeded) {
            if (!saved.excludedArtist && (signals ? JSON.stringify(saved) !== JSON.stringify({ ...signals, stage: signals.stage ?? 'prospecting' })
              : saved.stage !== 'prospecting')) await invalidateScore(id);
          }
        }
        await log(id, 'Lead cadastrado · ' + stageName(next.stage),
          discoveryId ? 'bdr_discovery_approved:' + discoveryId : 'stage', null, next.stage, next.rep);
        if (!bdr && !seeded) scoreIds.add(id);
      }
      if (hasSignedContract(next.stage) && !hasSignedContract(old?.stage)) {
        await db.prepare("UPDATE leads SET signing_status = 'approved', signed_at = ?, approved_by = ?, signing_reason = NULL WHERE id = ?")
          .run(timestamp(), user.id, id);
        if (old?.signing_status === 'pending') await log(id, 'Assinatura aprovada.', 'signing_approved', null, null, next.rep, old.signing_requested_at);
      } else if (stageChanged && !hasSignedContract(next.stage) && (hasSignedContract(old?.stage) || old?.signing_status)) {
        await db.prepare('UPDATE leads SET signing_status = NULL, signing_requested_at = NULL, signed_at = NULL, approved_by = NULL, signing_reason = NULL WHERE id = ?').run(id);
      }
      const savedNotes = values[leadFields.indexOf('notes')];
      if (savedNotes && savedNotes !== old?.notes) await log(id, savedNotes, 'note');
      const nextContact = values[leadFields.indexOf('next_contact')];
      if (nextContact !== (old?.next_contact ?? null)) {
        await log(id, nextContact ? 'Próximo contato agendado para ' + nextContact.split('-').reverse().join('/') + '.' : 'Próximo contato removido.');
      }
      if (old) await purgeUnusedTranslations(db, [
        savedNotes !== old.notes ? old.notes : null,
        values[leadFields.indexOf('contact_note')] !== old.contact_note ? old.contact_note : null,
        stageChanged ? old.signing_reason : null,
      ]);
      return { id };
    });
  }
  if (old && !match[2] && method === 'DELETE') {
    if (!manager && (hasSignedContract(old.stage) || old.signing_status === 'pending')) forbid();
    if (await db.prepare('SELECT 1 FROM recoveries WHERE lead = ?').get(old.id)) {
      throw new HttpError(409, 'Este lead tem recebimentos e não pode ser excluído.');
    }
    if (await db.prepare('SELECT 1 FROM meetings WHERE lead = ?').get(old.id)) {
      throw new HttpError(409, 'Este lead tem reuniões e não pode ser excluído.');
    }
    if (await db.prepare('SELECT 1 FROM sdr_drafts WHERE lead = ?').get(old.id)) {
      throw new HttpError(409, 'Este lead tem histórico SDR e não pode ser excluído.');
    }
    return transaction(db, async () => {
      const activity = await db.prepare('SELECT body, event FROM activity WHERE lead = ?').all(old.id);
      await db.prepare("DELETE FROM verification_jobs WHERE kind = 'lead' AND target = ?").run(String(old.id));
      await db.prepare("DELETE FROM verification_evidence WHERE kind = 'lead' AND target = ?").run(String(old.id));
      await db.prepare('DELETE FROM leads WHERE id = ?').run(old.id);
      await purgeUnusedTranslations(db, leadTranslationTexts(old, activity));
      return { id: old.id };
    });
  }

  const recoveryMatch = path.match(/^\/api\/recoveries\/([1-9]\d*)$/);
  if (is('POST', 'recoveries') || (recoveryMatch && method === 'PATCH')) {
    if (!manager) forbid();
    const existing = recoveryMatch ? await db.prepare('SELECT * FROM recoveries WHERE id = ?').get(Number(recoveryMatch[1])) : null;
    if (recoveryMatch && !existing) missing();
    const lead = await getLead(existing?.lead ?? integer(input.lead, Number.MAX_SAFE_INTEGER, 'Lead', 1));
    const { stage, commission_rep } = viewLead(lead);
    if (!existing && !hasSignedContract(stage)) bad('O contrato precisa estar assinado.');
    const amount = integer(dollars(input.amount), 1000000000000, 'Valor em US$', 1);
    const recovered = date(input.recovered, 'Data de recebimento');
    const due = date(input.due, 'Data de vencimento');
    const paidOn = date(input.paid_on, 'Data do pagamento') ?? (existing?.status === 'paid' ? existing.paid_on : null);
    const reference = str(input.payment_reference ?? '', 'Referência da transação', 250) || null;
    if (!statuses.some(([id]) => id === input.status)) bad('Status inválido.');
    if (input.status !== 'expected' && !recovered) bad('Informe a data de recebimento.');
    const today = saoPauloDay();
    if (recovered && recovered > today) bad('A data em que a Handa recebeu não pode ser futura.');
    if (recovered && input.status === 'expected') bad('Use Pendente ou Pago quando a Handa já recebeu o valor.');
    if (due && recovered && due < recovered) bad('A previsão de pagamento não pode ser anterior à data do recebimento.');
    if (input.status === 'paid') {
      if (!paidOn && existing?.status !== 'paid') bad('Informe a data do pagamento da comissão.');
      if (paidOn && paidOn > today) bad('A data do pagamento da comissão não pode ser futura.');
      if (paidOn && paidOn < recovered) bad('A data do pagamento da comissão não pode ser anterior à data do recebimento.');
    }
    return transaction(db, async () => {
      const payment = input.status === 'paid' ? [paidOn, reference] : [null, null];
      const other = existing?.id ?? 0;
      if (payment[1] && await db.prepare('SELECT 1 FROM recoveries WHERE payment_reference = ? AND id != ?').get(payment[1], other)) {
        throw new HttpError(409, 'Esta referência de transação já pertence a outro recebimento.');
      }
      if (input.force !== true && (!existing || amount !== existing.amount || recovered !== existing.recovered) &&
        await db.prepare('SELECT 1 FROM recoveries WHERE lead = ? AND amount = ? AND recovered IS NOT DISTINCT FROM ? AND id != ?').get(lead.id, amount, recovered, other)) {
        throw new HttpError(409, 'Já existe um recebimento com o mesmo artista, valor e data.', { duplicateReceipt: true });
      }
      let terms, split;
      if (!existing) {
        const config = await rates();
        if (customTerms(lead)) {
          terms = receiptTerms(lead, config);
        } else {
          split = await receiptSplit(lead, commission_rep, config);
          terms = { fee: 2000, partner: split.find(row => row.user === commission_rep)?.rate ?? 0 };
        }
      }
      let id = existing?.id;
      try {
        if (existing) await db.prepare('UPDATE recoveries SET amount = ?, recovered = ?, due = ?, status = ?, paid_on = ?, payment_reference = ? WHERE id = ?')
          .run(amount, recovered, due, input.status, ...payment, id);
        else ({ id } = await db.prepare('INSERT INTO recoveries (lead, rep, amount, recovered, due, status, rate, fee_pct, paid_on, payment_reference, created, latam_split) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
          .get(lead.id, commission_rep, amount, recovered, due, input.status,
            terms.partner, terms.fee, ...payment, timestamp(), split ? JSON.stringify(split) : null));
      } catch (error) {
        if (payment[1] && /UNIQUE constraint failed: recoveries\.payment_reference/i.test(error.message)) {
          throw new HttpError(409, 'Esta referência de transação já pertence a outro recebimento.');
        }
        throw error;
      }
      await log(lead.id, existing ? 'Recebimento atualizado.' : 'Recebimento registrado.');
      const rank = value => stages.findIndex(([key]) => key === value);
      let next = stage;
      if (!existing && stage === 'commission_paid' && input.status === 'pending') {
        next = 'recovered';
      } else if (hasSignedContract(stage) && recovered && rank(stage) < rank('commission_paid')) {
        if (input.status === 'paid' &&
            !await db.prepare("SELECT 1 FROM recoveries WHERE lead = ? AND status <> 'paid'").get(lead.id)) {
          next = 'commission_paid';
        } else if (rank(stage) < rank('recovered')) {
          next = 'recovered';
        }
      }
      if (next !== stage) {
        await db.prepare('UPDATE leads SET stage = ?, workflow_stage = ?, updated = ? WHERE id = ?')
          .run(legacyStageFor(next), next, timestamp(), lead.id);
        await log(lead.id, 'Etapa atualizada automaticamente: ' + stageName(stage) + ' → ' + stageName(next),
          'stage', stage, next, lead.rep);
        await invalidateScore(lead.id);
      } else {
        await touch(lead.id);
      }
      return { id };
    });
  }
  missing();
}

function createApplication(store, {
  env = process.env,
  trustProxy = env.TRUST_PROXY === '1',
  maxBodyBytes = Number(env.MAX_BODY_BYTES ?? 102400),
  gemini,
  fireflies = createFireflies(),
  firefliesKey = env.HANDA_FIREFLIES_ENCRYPTION_KEY ?? env.FIREFLIES_ENCRYPTION_KEY,
  verificationAdapters = { ...createVerificationSources({ env }), wikidataArtist: createWikidataArtist() },
  agentToken = env.HANDA_AGENT_TOKEN,
  verificationInterval = 15000,
  discoveryInterval = 300000,
  sdrInterval = 300000,
  collectPublicContacts = createPublicContactCollector(),
  serveAsset,
  loadFont,
  defer = () => {},
  bounded = false,
  requestLimits,
} = {}) {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) throw new Error('MAX_BODY_BYTES deve ser um inteiro positivo.');
  const login = requestLimits?.login ?? createLogin(trustProxy);
  const apiRequests = requestLimits?.api ?? counters(5 * 60 * 1000);
  const inviteRequests = requestLimits?.invite ?? counters(5 * 60 * 1000);
  let sqliteQueue = Promise.resolve();
  function withDatabase(work, write) {
    if (store.withConnection) return store.withConnection(work, write);
    if (store.dialect === 'd1') return work(store);
    const result = sqliteQueue.then(() => work(store));
    sqliteQueue = result.catch(() => {});
    return result;
  }
  const encryption = firefliesEncryption(firefliesKey);
  const write = fn => withDatabase(db => transaction(db, () => fn(db)), true);
  if (gemini === undefined) gemini = createLlm({
    gemini: { ...geminiOptions(env), quota: createGeminiQuota(write) },
    groq: { key: env.GROQ_API_KEY, model: env.GROQ_MODEL },
    openRouter: { key: env.OPENROUTER_API_KEY, model: env.OPENROUTER_MODEL },
  });
  const translations = contentTranslations(withDatabase, write, gemini?.translate,
    store.dialect === 'd1' ? task => defer(task()) : undefined);
  const cleanup = createCleanup({ write, fireflies, encryption });
  const runCleanup = () => defer(cleanup().catch(error => console.error('Falha interna: Fireflies cleanup:', error.code ?? error.name)));
  async function saveMeeting(user, id, input) {
    if (input.consent !== true) bad('Confirme que informou o artista sobre a gravação.');
    const importing = input.source === 'fireflies';
    if (importing && !canReview(user.role)) forbid();
    const reference = importing ? externalId(input.externalId) : null;
    if (importing && !reference) bad('ID do Fireflies inválido.');
    const check = async db => {
      const lead = await db.prepare('SELECT id, rep, country FROM leads WHERE id = ?').get(id);
      if (!lead || (!canReview(user.role) && lead.rep !== user.id) ||
          (user.role === 'team_lead' && marketCode(lead.country) !== user.market)) missing();
      if (reference && await db.prepare('SELECT 1 FROM meetings WHERE external_id = ?').get(reference)) {
        throw new HttpError(409, 'Esta reunião já foi importada.');
      }
    };
    const { document, instruction, config } = await withDatabase(async db => {
      await check(db);
      return { document: await activePlaybook(db), instruction: await latestInstruction(db, 'meeting'),
        config: importing ? await firefliesConfig(db) : null };
    });
    if (!document) throw new HttpError(503, 'Envie um Playbook ativo para analisar reuniões.');
    if (!gemini?.audit) throw new HttpError(503, 'A análise de reuniões não está disponível.');
    if (importing && (!encryption || !config.ciphertext)) throw new HttpError(503, 'Fireflies não configurado.');
    let value = input.transcript;
    if (importing) {
      try { value = await fireflies.pull(encryption.decrypt(config.ciphertext), reference); }
      catch { throw new HttpError(502, 'Não foi possível importar do Fireflies.'); }
    }
    const transcript = meetingTranscript(value);
    let analysis;
    try {
      analysis = await gemini.audit(redactTranscript(transcript), meetingRubric, instruction.instruction);
    } catch { throw new HttpError(503, 'Não foi possível analisar a reunião. A origem foi preservada.'); }
    const meeting = randomUUID(), now = new Date().toISOString();
    await write(async db => {
      await check(db);
      const deletion = importing && (await firefliesConfig(db)).delete_after;
      await db.prepare(`INSERT INTO meetings (id, lead, author, transcript, analysis, playbook, instruction_version,
        created, source, external_id, delete_state, next_attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(meeting, id, user.id, transcript, JSON.stringify(analysis), document.id, instruction.version, now,
          importing ? 'fireflies' : 'manual', reference, deletion ? 'queued' : null, deletion ? now : null);
    });
    if (importing) runCleanup();
    return { id: meeting };
  }
  const currentWeights = async db => {
    const row = await db.prepare("SELECT id, weights FROM icp_proposals WHERE status = 'approved' ORDER BY id DESC LIMIT 1").get();
    return row ? { version: row.id, weights: normalizeIcpWeights(JSON.parse(row.weights)) } : { version: 0, weights: initialWeights };
  };
  const verification = createVerification({ read: withDatabase, write, adapters: verificationAdapters, currentWeights,
    withModel: Boolean(gemini), afterChange: job => job.kind === 'lead' ? queueScores(new Set([Number(job.target)])) : queueBdr() });
  const artistResearch = createArtistPlayerResearch({ read: withDatabase, write, adapters: verificationAdapters,
    verifier: verification, lookupArtist: gemini?.lookupArtist, wikidata: verificationAdapters.wikidataArtist ?? createWikidataArtist() });
  const rightsBackfill = createRightsBackfill({ read: withDatabase, musicbrainz: verificationAdapters.musicbrainz,
    verification, persistent: store.dialect === 'd1' });
  const sdr = createSdr({ read: withDatabase, write, generate: gemini?.draft, spendPersonal: verification.spendPersonal,
    collect: links => collectPublicContacts(links, () => verification.spend('public_contacts', 1)) });
  const researchArtistAgents = createArtistAgentResearch({ read: withDatabase, write, collect: collectPublicContacts,
    spend: day => verification.spend('public_contacts', 1, undefined, 0, false, day),
    youtubeBio: verificationAdapters.youtube?.available && verificationAdapters.youtube.artistAgentBio
      ? (lead, day) => verificationAdapters.youtube.artistAgentBio(lead,
        (source, units) => verification.spend(source, units, undefined, 0, false, day)) : undefined });
  const runSdr = () => defer(sdr.tick(bounded ? 1 : undefined).catch(error => console.error('Falha interna: SDR:', error.code ?? error.name)));
  let verifying = false;
  const runVerification = () => {
    if (verifying) return;
    verifying = true;
    defer(researchArtistAgents().catch(error => console.error('Falha interna: artist agent:', error.code ?? error.name))
      .then(() => verification.tick()).catch(error => console.error('Falha interna: verification:', error.code ?? error.name))
      .finally(() => { verifying = false; }));
  };
  let retryingArtistResearch = false;
  const retryArtistResearch = () => {
    if (retryingArtistResearch) return;
    retryingArtistResearch = true;
    defer(artistResearch.retryDue().catch(error => console.error('Falha interna: artist research:', error.code ?? error.name))
      .finally(() => { retryingArtistResearch = false; }));
  };
  const pendingScores = new Set();
  let scoring = false, activeScore = null, failedScores = 0, proposing = false, assessing = false;
  const queuedScores = () => pendingScores.size + Number(activeScore != null && !pendingScores.has(activeScore));
  const evaluate = async (signals, weights, instructions) => {
    const result = scoringResult(signals, weights);
    if (result.score == null || result.reasons.includes('out_of_icp')) return result;
    const model = await gemini.score(signals, weights, instructions);
    if (signals.segment === 'b2b' && !model.reasons?.some(reason => result.reasons.includes(reason) ||
        (Object.hasOwn(businessWeights, reason) && !result.evidence.missing.includes(reason)))) {
      throw new Error('Invalid B2B ICP explanation');
    }
    return { ...scoringResult(signals, weights, model.reasons), model: model.model ?? gemini.model };
  };
  const bdrChat = createBdrChat({ read: withDatabase, write, adapters: verificationAdapters, verification,
    currentWeights, enabledMarkets, evaluate, model: gemini?.model, queueBdr });
  const discovery = createBdrDiscovery({ read: withDatabase, write, adapters: verificationAdapters, verification,
    currentWeights, enabledMarkets, evaluate: gemini ? evaluate : null });
  const runDiscovery = () => defer(discovery.tick(bounded ? 1 : undefined).catch(error => console.error('Falha interna: discovery:', error.code ?? error.name)));
  const deferScore = (kind, id, error) => write(db => db.prepare(`INSERT INTO gemini_deferred_scores (kind, target, next_attempt)
    VALUES (?, ?, ?) ON CONFLICT (kind, target) DO UPDATE SET next_attempt = excluded.next_attempt`)
    .run(kind, String(id), error.nextAttempt));
  const clearScoreDefer = (db, kind, id) => db.prepare('DELETE FROM gemini_deferred_scores WHERE kind = ? AND target = ?').run(kind, String(id));
  let bdrScoring = false, bdrRequested = false;
  function queueBdr() {
    if (!gemini) return;
    bdrRequested = true;
    if (bdrScoring) return;
    bdrScoring = true;
    defer((async () => {
      while (bdrRequested) {
        bdrRequested = false;
        const rows = await withDatabase(db => db.prepare(`SELECT id, payload, evaluation FROM bdr_candidates
          WHERE model IS NULL AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM gemini_deferred_scores d
          WHERE d.kind = 'bdr' AND d.target = bdr_candidates.id AND d.next_attempt > ?) ORDER BY created, id${bounded ? ' LIMIT 1' : ''}`).all(Date.now()));
        for (const row of rows) {
          try {
            const old = JSON.parse(row.evaluation);
            const payload = JSON.parse(row.payload);
            const { evidence, instruction } = await withDatabase(async db => ({
              evidence: (await getVerification(db, 'bdr', row.id)).evidence, instruction: await latestInstruction(db, 'icp'),
            }));
            if (bdrExclusion(payload, evidence)) continue;
            const result = await evaluate(scoringSignal(payload, undefined, evidence), old.weights, instruction.instruction);
            const evaluation = JSON.stringify({ ...old, ...assessment(result) });
            await write(async db => {
              await db.prepare("UPDATE bdr_candidates SET evaluation = ?, model = ? WHERE id = ? AND status = 'pending' AND evaluation = ?")
                .run(evaluation, result.model ?? gemini.model, row.id, row.evaluation);
              await clearScoreDefer(db, 'bdr', row.id);
            });
          } catch (error) {
            if (error instanceof ProviderDeferred) await deferScore('bdr', row.id, error);
            else console.error('Falha interna: BDR ICP:', error.code ?? error.name);
          }
        }
      }
    })().catch(error => console.error('Falha interna: BDR queue:', error.code ?? error.name))
      .finally(() => { bdrScoring = false; if (bdrRequested) queueBdr(); }));
  }
  function queueScores(ids) {
    if (!gemini || !ids.size) return;
    for (const id of ids) pendingScores.add(id);
    if (scoring) return;
    scoring = true;
    failedScores = 0;
    defer((async () => {
      while (pendingScores.size) {
        const id = pendingScores.values().next().value;
        pendingScores.delete(id);
        activeScore = id;
        try {
          const data = await withDatabase(async db => {
            if (await db.prepare("SELECT 1 FROM gemini_deferred_scores WHERE kind = 'lead' AND target = ? AND next_attempt > ?")
              .get(String(id), Date.now())) return null;
            const lead = await db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
            return lead ? { signals: scoringSignal(viewLead(lead), undefined, (await getVerification(db, 'lead', id)).evidence),
              revision: lead.icp_pending_revision,
              ...await currentWeights(db), instruction: await latestInstruction(db, 'icp') } : null;
          });
          if (!data) continue;
          const result = await evaluate(data.signals, data.weights, data.instruction.instruction);
          await write(async db => {
            const previous = await db.prepare('SELECT icp_reasons FROM leads WHERE id = ?').get(id);
            const updated = await db.prepare(`UPDATE leads SET icp_score = ?, icp_reasons = ?, icp_model = ?, icp_version = ?,
            icp_scored_at = ?, icp_evidence = ?, icp_formula_version = ?, icp_pending_revision = NULL
            WHERE id = ? AND icp_pending_revision IS NOT DISTINCT FROM ? RETURNING id`)
            .get(result.score, JSON.stringify(result.reasons), result.model ?? (data.signals.excludedArtist ? null : gemini.model), data.version, timestamp(),
                JSON.stringify(result.evidence), icpFormulaVersion, id, data.revision);
            if (updated) {
              await clearScoreDefer(db, 'lead', id);
              await purgeUnusedTranslations(db, freeTextReasons(previous?.icp_reasons));
            }
          });
        } catch (error) {
          if (error instanceof ProviderDeferred) await deferScore('lead', id, error);
          failedScores++;
        } finally { activeScore = null; }
      }
    })().finally(() => { scoring = false; if (pendingScores.size) queueScores(pendingScores); }));
  }
  async function icpRoute(user, method, path, input) {
    const explanation = path.match(/^\/api\/icp\/explain\/([1-9]\d*)$/);
    if (method === 'GET' && explanation) {
      const id = integer(Number(explanation[1]), Number.MAX_SAFE_INTEGER, 'Lead', 1);
      const lead = await withDatabase(db => db.prepare('SELECT * FROM leads WHERE id = ?').get(id));
      if (!lead || (!canReview(user.role) && lead.rep !== user.id)) missing();
      if (!lead.icp_reasons) return [200, { unscored: true }];
      return [200, { ...assessment({ score: lead.icp_score, reasons: JSON.parse(lead.icp_reasons), evidence: JSON.parse(lead.icp_evidence ?? 'null') }),
        version: lead.icp_version, stale: Boolean(lead.icp_pending_revision) || legacyIcpScore(lead) }];
    }
    if (method === 'POST' && path === '/api/icp/assess') {
      if (!gemini) throw new HttpError(503, 'A pontuação ICP não está disponível.');
      if (assessing) throw new HttpError(429, 'Muitas solicitações. Aguarde alguns minutos e tente novamente.');
      assessing = true;
      try {
        const country = input.country ? marketCode(input.country) : null;
        const { weights, version, markets, instruction } = await withDatabase(async db => ({ ...await currentWeights(db),
          markets: await enabledMarkets(db), instruction: await latestInstruction(db, 'icp') }));
        if (input.country && !country) bad('Mercado inválido.');
        if (country && !markets.includes(country)) bad('Mercado desativado.');
        const signals = scoringSignal(Object.fromEntries([
          'name', 'artist', 'label_distributor', 'publishing_situation', 'youtube_subscribers',
          'tier', 'spreadsheet_rank', 'genre', 'country', 'youtube_views', 'spotify_monthly_listeners', 'us_listeners', 'us_share_bps', 'us_potential',
          'tracks', 'catalog_start_year', 'publishing_ownership', 'audience_growth',
        ].map(field => [field, input[field]])));
        const result = await evaluate(signals, weights, instruction.instruction).catch(() => { throw new HttpError(503, 'A pontuação ICP não está disponível.'); });
        const evaluationId = randomUUID();
        const snapshot = { ...assessment(result), version, formulaVersion: icpFormulaVersion, at: timestamp(), country,
          instructionVersion: instruction.version, model: result.model ?? null, signals };
        await withDatabase(db => db.prepare('INSERT INTO prospect_evaluations (id, owner, snapshot) VALUES (?, ?, ?)')
          .run(evaluationId, user.id, JSON.stringify(snapshot)), true);
        return [200, { ...snapshot, evaluationId }];
      } finally { assessing = false; }
    }
    if (!canReview(user.role)) forbid();
    if (method === 'GET' && path === '/api/icp') {
      return [200, await withDatabase(async db => ({
        ...await currentWeights(db), available: Boolean(gemini), queued: queuedScores(), failed: failedScores,
        proposals: (await db.prepare('SELECT * FROM icp_proposals ORDER BY id DESC').all())
          .map(row => ({ ...row, weights: normalizeIcpWeights(JSON.parse(row.weights)) })),
      }))];
    }
    if (method === 'POST' && path === '/api/icp/score') {
      if (!gemini) throw new HttpError(503, 'A pontuação ICP não está disponível.');
      const selected = input.id == null ? null : integer(input.id, Number.MAX_SAFE_INTEGER, 'Lead', 1);
      const rows = await withDatabase(db => selected == null
        ? db.prepare('SELECT id FROM leads WHERE is_demo = 0 ORDER BY id').all()
        : db.prepare('SELECT id FROM leads WHERE id = ?').all(selected));
      if (selected != null && !rows.length) missing();
      queueScores(new Set(rows.map(row => row.id)));
      return [202, { queued: queuedScores() }];
    }
    if (method === 'POST' && path === '/api/icp/proposals') {
      if (!gemini) throw new HttpError(503, 'A pontuação ICP não está disponível.');
      if (proposing) throw new HttpError(409, 'Já existe uma proposta de ICP pendente.');
      proposing = true;
      try {
        const data = await withDatabase(async db => {
          if (await db.prepare("SELECT 1 FROM icp_proposals WHERE status = 'pending'").get()) {
            throw new HttpError(409, 'Já existe uma proposta de ICP pendente.');
          }
          const outcomes = learningSummary(await db.prepare(`SELECT l.*, COALESCE(r.recovered, 0) AS recovered
            FROM leads l LEFT JOIN (SELECT lead, CAST(SUM(amount) AS BIGINT) AS recovered FROM recoveries
              WHERE recovered IS NOT NULL AND status != 'expected' GROUP BY lead) r ON r.lead = l.id WHERE l.is_demo = 0`).all());
          if (!outcomes || !Object.keys(outcomes).length) bad('Ainda não há resultados suficientes para sugerir novos pesos.');
          return { outcomes, ...await currentWeights(db) };
        });
        let proposal;
        try { proposal = await gemini.suggest(data.outcomes, data.weights); }
        catch { throw new HttpError(503, 'A pontuação ICP não está disponível.'); }
        const { id } = await withDatabase(async db => {
          if (data.version !== (await currentWeights(db)).version ||
              await db.prepare("SELECT 1 FROM icp_proposals WHERE status = 'pending'").get()) {
            throw new HttpError(409, 'Já existe uma proposta de ICP pendente.');
          }
          return db.prepare(`INSERT INTO icp_proposals
            (base_version, weights, rationale, model, requested_by, requested_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`)
            .get(data.version, JSON.stringify(normalizeIcpWeights(proposal.weights)), proposal.rationale, proposal.model ?? gemini.model, user.id, timestamp());
        }, true);
        return [201, { id }];
      } finally { proposing = false; }
    }
    const match = path.match(/^\/api\/icp\/proposals\/([1-9]\d*)$/);
    if (method === 'PATCH' && match) {
      const status = { approve: 'approved', reject: 'rejected' }[input.decision];
      if (!['approved', 'rejected'].includes(status)) bad('Decisão de ICP inválida.');
      return [200, await withDatabase(db => transaction(db, async () => {
        const id = integer(Number(match[1]), Number.MAX_SAFE_INTEGER, 'Valor', 1);
        const row = await db.prepare('SELECT * FROM icp_proposals WHERE id = ?').get(id);
        if (!row) missing();
        if (row.status !== 'pending' || (status === 'approved' && row.base_version !== (await currentWeights(db)).version)) {
          throw new HttpError(409, 'Esta proposta de ICP não está mais pendente.');
        }
        await db.prepare('UPDATE icp_proposals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, user.id, timestamp(), id);
        return { id, status };
      }), true)];
    }
    missing();
  }
  const staticRoot = serveAsset ? null : env.HANDA_BUILD_DIR
    ? resolve(env.HANDA_BUILD_DIR)
    : new URL('./dist/', import.meta.url);
  const staticFile = name => typeof staticRoot === 'string' ? resolve(staticRoot, name) : new URL(name, staticRoot);
  let assetVersion;
  const handle = async (req, res) => {
    let locale = preferredLocale(req.headers['accept-language']);
    let operation;
    for (const [header, value] of Object.entries(securityHeaders)) res.setHeader(header, value);
    const send = (status, data, cookie) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Language': locale, 'Cache-Control': 'no-store',
        ...([413, 429].includes(status) ? { Connection: 'close' } : {}),
        ...(cookie ? { 'Set-Cookie': cookie } : {}) });
      res.end(JSON.stringify(data));
    };
    try {
      const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
      const { method } = req;
      if (path === '/healthz' && method === 'GET') {
        try {
          if (store.ping) await store.ping();
          else await withDatabase(db => db.prepare('SELECT 1').get());
          return send(200, { ok: true });
        } catch {
          return send(503, { ok: false });
        }
      }
      if (path.startsWith('/api/')) {
        const ip = clientIp(req, trustProxy);
        if (apiRequests.count(ip, Date.now()) >= 300) {
          throw new HttpError(429, 'Muitas solicitações. Aguarde alguns minutos e tente novamente.');
        }
        const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
        if (['/api/agent/tick', '/api/agent/discovery'].includes(path) && method === 'POST') {
          if (!agentTokenMatches(agentToken, bearer)) {
            res.setHeader('WWW-Authenticate', 'Bearer');
            throw new HttpError(401, 'Token do agente ausente ou inválido.');
          }
          if (path === '/api/agent/discovery') runDiscovery();
          else { runVerification(); retryArtistResearch(); runSdr(); }
          return send(202, { queued: true });
        }
        const hasBody = ['POST', 'PATCH', 'PUT'].includes(method);
        const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
        const artistLookup = method === 'POST' && path.match(/^\/api\/leads\/([1-9]\d*)\/artist-research$/);
        if (artistLookup) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (!canReview(session.user.role)) forbid();
          if (contentType !== 'application/json') throw new HttpError(415, 'Envie os dados em formato JSON.');
          await body(req, 1024);
          const id = integer(Number(artistLookup[1]), Number.MAX_SAFE_INTEGER, 'Lead', 1);
          const primary = [];
          for (const source of ['spotify', 'youtube', 'musicbrainz', 'wikidata']) {
            const result = await artistResearch.run(id, source);
            if (result.status === 'no_public_artist') return send(200, result);
            primary.push(result);
          }
          const grounded = await artistResearch.run(id, 'gemini_search', { fallback: true });
          return send(200, primary.find(row => ['found', 'restored'].includes(row.status)) ?? grounded);
        }
        const backfill = method === 'POST' && path.match(/^\/api\/agent\/rights-backfill\/(preview|apply)$/);
        if (backfill) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (session.user.role !== 'admin') forbid();
          if (contentType !== 'application/json') throw new HttpError(415, 'Envie os dados em formato JSON.');
          const input = await body(req, Math.min(1024, maxBodyBytes));
          const { status, data } = await rightsBackfill(backfill[1], input);
          return send(status, data);
        }
        const bdrIngest = path === '/api/bdr/ingest' && method === 'POST';
        const csv = bdrIngest && contentType === 'text/csv';
        if (hasBody && contentType !== 'application/json' && !csv) {
          throw new HttpError(415, 'Envie os dados em formato JSON.');
        }
        const importing = path === '/api/leads/import' && method === 'POST';
        const onboarding = path.match(/^\/api\/onboarding\/(open|prepare|submit)$/);
        if (onboarding && method === 'POST') {
          if (inviteRequests.count(ip, Date.now()) >= 25) throw new HttpError(429, 'Muitas solicitações. Aguarde alguns minutos e tente novamente.');
          const input = await body(req, onboarding[1] === 'submit' ? Math.ceil(maxDocumentBytes / 3) * 4 + 4096 : maxBodyBytes);
          const fontData = onboarding[1] === 'open' || (onboarding[1] === 'submit' && input.method === 'gov') ? undefined : await loadFont?.();
          const work = db => publicOnboarding(db, onboarding[1], input, { ip, fontData, agent: String(req.headers['user-agent'] ?? '').slice(0, 250) });
          return send(200, await withDatabase(db => onboarding[1] === 'open' ? work(db) : transaction(db, () => work(db)), onboarding[1] !== 'open'));
        }
        if (path === '/api/documents' || path.startsWith('/api/documents/')) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (method !== 'GET' && !canReview(session.user.role)) forbid();
          const input = hasBody ? await body(req, path === '/api/documents/versions' ? Math.ceil(maxDocumentBytes / 3) * 4 + 4096 : maxBodyBytes) : {};
          return send(200, await withDatabase(async db => {
            const session = await readSession(db, req);
            if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
            locale = session.user.locale ?? locale;
            if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
            return method === 'GET' ? documentRoute(db, session.user, method, path, input,
              path.endsWith('/prepared') ? await loadFont?.() : undefined)
              : transaction(db, () => documentRoute(db, session.user, method, path, input));
          }, method !== 'GET'));
        }
        if (importing || bdrIngest) {
          await withDatabase(async db => {
            const session = await readSession(db, req);
            if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
            locale = session.user.locale ?? locale;
            if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
            if (session.user.role !== 'admin') forbid();
          });
        }
        if (bdrIngest) {
          const input = await body(req, 1024 * 1024, true, csv);
          const result = await withDatabase(db => transaction(db, async () => ingestBdr(db, input, await enabledMarkets(db), await currentWeights(db))), true);
          queueBdr();
          return send(201, result);
        }
        if (path === '/api/bdr/chat' && ['GET', 'POST'].includes(method)) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) forbid();
          return send(200, await bdrChat(session.user, method, hasBody ? await body(req, maxBodyBytes) : {}));
        }
        if (path === '/api/agent/settings' && ['GET', 'PATCH'].includes(method)) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change || session.user.role !== 'admin') forbid();
          if (method === 'PATCH') {
            const input = await body(req, maxBodyBytes);
            if (Object.hasOwn(input, 'dailyCap')) {
              if (!Number.isInteger(input.dailyCap) || input.dailyCap < 0 || input.dailyCap > maxDiscoveryCap) bad('Dados inválidos.');
              await discovery.configure(input.dailyCap);
            } else {
              if (!Object.hasOwn(verificationSources, input.source) || typeof input.enabled !== 'boolean') bad('Dados inválidos.');
              const budget = integer(input.budget, verificationSources[input.source], 'Orçamento diário de unidades');
              await verification.configure(input.source, input.enabled, budget);
            }
          }
          return send(200, { ...await verification.settings(), discovery: await discovery.settings() });
        }
        const meetingImport = method === 'POST' && path.match(/^\/api\/leads\/([1-9]\d*)\/meetings$/);
        if (meetingImport || path === '/api/fireflies/settings') {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (meetingImport) {
            const id = integer(Number(meetingImport[1]), Number.MAX_SAFE_INTEGER, 'Lead', 1);
            return send(201, await saveMeeting(session.user, id, await body(req, 700000)));
          }
          if (session.user.role !== 'admin') forbid();
          const view = config => ({ configured: Boolean(config.ciphertext && encryption), deleteAfter: Boolean(config.delete_after),
            encryptionReady: Boolean(encryption) });
          if (method === 'GET') return send(200, view(await withDatabase(firefliesConfig)));
          if (method !== 'PATCH') missing();
          const input = await body(req, maxBodyBytes);
          const result = await write(async db => {
            const old = await firefliesConfig(db);
            const value = str(input.key ?? '', 'Chave Fireflies', 500);
            if (value && !encryption) bad('Configure a criptografia do Fireflies no servidor.');
            const ciphertext = input.clear === true ? null : value ? encryption.encrypt(value) : old.ciphertext;
            const deleteAfter = typeof input.deleteAfter === 'boolean' ? Number(input.deleteAfter) : old.delete_after;
            await db.prepare(`INSERT INTO fireflies_config (id, ciphertext, delete_after) VALUES (1, ?, ?)
              ON CONFLICT (id) DO UPDATE SET ciphertext = excluded.ciphertext, delete_after = excluded.delete_after`).run(ciphertext, deleteAfter);
            return view({ ciphertext, delete_after: deleteAfter });
          });
          runCleanup();
          return send(200, result);
        }
        const input = hasBody ? await body(req, importing ? Math.ceil(5 * 1024 * 1024 / 3) * 4 + 4096 : maxBodyBytes)
          : ['/api/bootstrap', '/api/reports', '/api/bdr', '/api/performance'].includes(path) ? Object.fromEntries(searchParams) : {};
        if (importing) input.sheet = await readImport(input);
        if (path === '/api/login' && method === 'POST') {
          const result = await login(withDatabase, req, input, ip);
          locale = result.user.locale ?? locale;
          return send(200, { user: result.user }, result.cookie);
        }
        if (path === '/api/icp' || path.startsWith('/api/icp/')) {
          if (method === 'GET' && path === '/api/icp') operation = 'GET /api/icp: session';
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (operation) operation = 'GET /api/icp: status';
          const result = await icpRoute(session.user, method, path, input);
          if (method === 'GET') await translations.localize(path, result[1], locale).catch(() => {});
          return send(...result);
        }
        if (path.startsWith('/api/sdr/')) {
          const session = await withDatabase(db => readSession(db, req));
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          locale = session.user.locale ?? locale;
          if (session.user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          return send(method === 'POST' ? 201 : 200, await sdr.route(session.user, method, path, input));
        }
        const scoreIds = new Set();
        const result = await withDatabase(async db => {
          const session = await readSession(db, req);
          if (path === '/api/logout' && method === 'POST') {
            return [200, {}, await logout(db, req, session, trustProxy)];
          }
          if (!session) throw new HttpError(401, 'Entre para acessar o CRM.');
          const { user } = session;
          locale = user.locale ?? locale;
          if (path === '/api/session' && method === 'GET') return [200, { user }];
          if (path === '/api/locale' && method === 'PATCH') {
            if (!locales.includes(input.locale)) bad('Idioma inválido.');
            await db.prepare('UPDATE users SET locale = ? WHERE id = ?').run(input.locale, user.id);
            locale = input.locale;
            return [200, { locale }];
          }
          if (path === '/api/change-password' && method === 'POST') {
            const result = await changeInitialPassword(db, req, user, input, trustProxy);
            return [200, { user: result.user }, result.cookie];
          }
          if (user.must_change) throw new HttpError(403, 'Defina uma nova senha para continuar.');
          if (path === '/api/users' || path.startsWith('/api/users/')) {
            const manage = async () => manageUsers(db, user, method, path, input, await enabledMarkets(db));
            return [path === '/api/users' && method === 'POST' ? 201 : 200, method === 'GET' ? await manage() : await transaction(db, manage)];
          }
          const data = await api(db, user, method, path, input, locale, { scoreIds, verificationAgent: verification });
          return [method === 'POST' ? 201 : 200, data];
        }, ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method));
        if (result[1]?.duplicate instanceof HttpError) throw result[1].duplicate;
        if (method === 'GET') await translations.localize(path, result[1], locale).catch(() => {});
        queueScores(scoreIds);
        return send(...result);
      }
      const file = publicFiles.get(path);
      if (!file || (method !== 'GET' && method !== 'HEAD')) missing();
      if (path === '/onboarding') res.setHeader('Content-Security-Policy', securityHeaders['Content-Security-Policy'] + '; frame-src blob:');
      if (serveAsset) {
        const asset = await serveAsset(req, file[0]);
        res.writeHead(asset.status, Object.fromEntries(asset.headers));
        return res.end(method === 'HEAD' ? undefined : asset.body);
      }
      const bytes = await readFile(staticFile(file[0]));
      const etag = '"' + createHash('sha256').update(bytes).digest('base64url') + '"';
      let immutable = false;
      const versions = searchParams.getAll('v');
      if (versions.length === 1 && /^[a-f0-9]{16}$/.test(versions[0]) && /\.(?:mjs|css)$/.test(file[0])) {
        assetVersion ??= readFile(staticFile('asset-version.txt'), 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        immutable = versions[0] === await assetVersion;
      }
      const validators = { 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: etag };
      if (req.headers['if-none-match']?.split(',').some(tag => {
        const candidate = tag.trim().replace(/^W\//, '');
        return candidate === '*' || candidate === etag;
      })) {
        res.writeHead(304, validators);
        return res.end();
      }
      res.writeHead(200, { ...validators, 'Content-Type': file[1], 'Content-Length': bytes.length });
      res.end(method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Falha interna:', ...(operation ? [operation] : []), error.code ?? error.name);
      const key = error.messageKey ?? 'Não foi possível concluir a ação.';
      const values = error.field ? { field: translate(locale, error.field) } : {};
      send(error.status ?? 500, { error: translate(locale, key, values), code: errorCode(key), ...error.details });
    }
  };
  const initialize = () => {
    queueBdr();
    withDatabase(db => db.prepare(`SELECT id FROM leads WHERE is_demo = 0 AND icp_reasons IS NOT NULL
      AND icp_formula_version IS DISTINCT FROM ? ORDER BY id`).all(icpFormulaVersion))
      .then(rows => queueScores(new Set(rows.map(row => row.id))))
      .catch(error => console.error('Falha interna: ICP formula upgrade:', error.code ?? error.name));
  };
  const retryScores = async () => {
      const due = await withDatabase(db => db.prepare(`SELECT d.kind, d.target FROM gemini_deferred_scores d WHERE d.next_attempt <= ?
        AND ((d.kind = 'lead' AND EXISTS (SELECT 1 FROM leads l WHERE CAST(l.id AS TEXT) = d.target))
          OR (d.kind = 'bdr' AND EXISTS (SELECT 1 FROM bdr_candidates b WHERE b.id = d.target AND b.status = 'pending' AND b.model IS NULL)))
        ${bounded ? 'ORDER BY d.next_attempt LIMIT 1' : ''}`)
        .all(Date.now()));
      if (due.some(row => row.kind === 'bdr') || bounded && await withDatabase(db => db.prepare(`SELECT 1 FROM bdr_candidates b
        WHERE b.status = 'pending' AND b.model IS NULL AND NOT EXISTS (SELECT 1 FROM gemini_deferred_scores d
        WHERE d.kind = 'bdr' AND d.target = b.id AND d.next_attempt > ?) LIMIT 1`).get(Date.now()))) queueBdr();
      queueScores(new Set(due.filter(row => row.kind === 'lead').map(row => Number(row.target))));
  };
  const retry = () => defer(retryScores().catch(error => console.error('Falha interna: ICP retry:', error.code ?? error.name)));
  const runHourly = () => {
    runVerification();
    retryArtistResearch();
    runSdr();
    if (gemini) retry();
    if (encryption) runCleanup();
  };
  return { handle, runHourly, runDiscovery, installTimers(server) {
  if (gemini) server.once('listening', initialize);
  if (gemini && verificationInterval > 0) {
    let timer;
    server.once('listening', () => { timer = setInterval(retry, verificationInterval); timer.unref(); retry(); });
    server.once('close', () => clearInterval(timer));
  }
  if (encryption) {
    let timer;
    server.once('listening', () => { timer = setInterval(runCleanup, 7000); timer.unref(); runCleanup(); });
    server.once('close', () => clearInterval(timer));
  }
  if (sdrInterval > 0) {
    let timer;
    server.once('listening', () => { timer = setInterval(runSdr, sdrInterval); timer.unref(); runSdr(); });
    server.once('close', () => clearInterval(timer));
  }
  if (verificationInterval > 0) {
    let timer;
    server.once('listening', () => {
      timer = setInterval(() => { runVerification(); retryArtistResearch(); }, verificationInterval);
      timer.unref();
      runVerification();
      retryArtistResearch();
    });
    server.once('close', () => clearInterval(timer));
  }
  if (discoveryInterval > 0 && Object.values(verificationAdapters).some(adapter => adapter.available && adapter.discover)) {
    let timer;
    server.once('listening', () => { timer = setInterval(runDiscovery, discoveryInterval); timer.unref(); runDiscovery(); });
    server.once('close', () => clearInterval(timer));
  }
  } };
}

export function createApp(store, options) {
  const app = createApplication(store, options);
  const server = createServer(app.handle);
  app.installTimers(server);
  return server;
}

export function createWorkerApp(store, options) {
  const app = createApplication(store, options);
  return {
    runHourly: app.runHourly,
    runDiscovery: app.runDiscovery,
    async fetch(request) {
      const url = new URL(request.url);
      const req = {
        url: request.url, method: request.method, headers: Object.fromEntries(request.headers),
        socket: { encrypted: url.protocol === 'https:', remoteAddress: request.headers.get('cf-connecting-ip') },
        async *iterator() {
          if (request.body) for await (const chunk of request.body) yield Buffer.from(chunk);
        },
      };
      const headers = new Headers();
      let status, value;
      await app.handle(req, {
        setHeader: (name, header) => headers.set(name, header),
        writeHead(code, extra) {
          status = code;
          for (const [name, header] of Object.entries(extra)) if (name.toLowerCase() !== 'connection') headers.set(name, header);
        },
        end(body) { value = body; },
      });
      return new Response(request.method === 'HEAD' || [204, 205, 304].includes(status) ? null : value, { status, headers });
    },
  };
}

if (process.argv?.[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  let store;
  if (process.env.DATABASE_URL) {
    const { bootstrapPostgres, openPostgres } = await import('./src/postgres.mjs');
    store = await openPostgres(process.env.DATABASE_URL);
    try {
      await bootstrapPostgres(store, process.env.INITIAL_MANAGER_EMAIL, process.env.INITIAL_MANAGER_PASSWORD);
    } catch (error) {
      await store.close();
      throw error;
    }
  } else {
    const sqliteModule = './src/db.mjs';
    const { openDb } = await import(sqliteModule);
    const dbPath = resolve(process.env.HANDA_DB ?? resolve(homedir(), 'handa-data/handa.db'));
    store = openDb(dbPath);
    const credentials = bootstrapManager(store, process.env.HANDA_INITIAL_CREDENTIALS ?? dbPath + '.initial-credentials.txt', process.env.HANDA_MANAGER_EMAIL);
    if (credentials) console.log('Arquivo privado de credenciais iniciais: ' + credentials);
  }
  createApp(store).listen(port, host, () => console.log('Handa CRM em http://' + host + ':' + port));
}
