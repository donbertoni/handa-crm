import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../server.mjs';
import { hashPassword } from '../src/auth.mjs';
import { openDb, viewLead } from '../src/db.mjs';
import { assessment, createGemini, createLlm, icpFormulaVersion, initialWeights, scoringResult, scoringSignal } from '../src/icp.mjs';
import { createGeminiClient, createGeminiQuota, geminiOptions, ProviderDeferred } from '../src/gemini-client.mjs';

test('Gemini SDR always receives the localized Handa knowledge before market guidance', async () => {
  const seen = [];
  const gemini = createGemini({ key: 'test', wait: async () => {}, request: async (_url, options) => {
    const { systemInstruction, contents } = JSON.parse(options.body);
    const payload = JSON.parse(contents[0].parts[0].text);
    seen.push([payload.language, systemInstruction.parts[0].text, payload.marketGuidance]);
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ subject: '', body: payload.openings[0] }) }] } }] });
  } });
  for (const language of ['pt-BR', 'es', 'en']) await gemini.draft({ language, kind: 'first_contact' }, 'Fixture market guidance');
  for (const [[language, prompt, guidance], phrase] of seen.map((entry, i) => [entry, ['direitos mecânicos', 'derechos mecánicos', 'mechanical rights'][i]])) {
    assert.ok(prompt.includes(phrase), language);
    assert.match(prompt, /^Handa official knowledge v2.*https:\/\/handa\.app\/#check/);
    assert.match(prompt, /Distribution, marketing, promotion, release campaigns, playlist pitching/);
    assert.match(prompt, /select one exact string from openings/);
    assert.doesNotMatch(prompt, /Fixture market guidance/);
    assert.equal(guidance, 'Fixture market guidance');
  }
  await gemini.draft({ language: 'pt-BR', kind: 'first_contact' }, '', { retry: true });
  assert.match(seen.at(-1)[1], /previous response failed validation/);
});

test('Gemini sees only allowlisted ICP signals, never identifiable data', async () => {
  const pii = 'private-name@example.test';
  const lead = { name: pii, email: pii, phone: pii, instagram_url: pii, notes: pii, contracts: pii,
    country: pii, genre: pii, stage: pii, us_audience: pii, us_potential: pii,
    tier: 'A', youtube_views: 100000, us_listeners: 1000, spreadsheet_rank: 'Tier 2' };
  const gemini = createGemini({ key: 'test', request: async (_url, options) => {
    assert.ok(!options.body.includes(pii));
    const payload = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    assert.equal(payload.signals.youtubeViews, 100000);
    assert.equal(payload.signals.usListeners, 1000);
    assert.equal(payload.signals.tier, 'A');
    assert.equal(payload.signals.country, null);
    assert.equal(payload.signals.genre, null);
    assert.deepEqual(payload.weights, initialWeights);
    return Response.json({ candidates: [{ content: { parts: [{ text: '{"score":72,"reasons":["streaming"]}' }] } }] });
  } });
  assert.deepEqual(await gemini.score(scoringSignal(lead), initialWeights), { score: 72, reasons: ['streaming'] });
});

test('Gemini ICP uses the fallback during a per-model daily quota cooldown and records the actual model', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const primary = 'gemini-2.5-flash', fallback = 'gemini-2.5-flash-lite';
  const requests = [];
  const llm = createLlm({ gemini: { key: 'fixture', wait: async ms => t.mock.timers.tick(ms), request: async url => {
    const model = url.split('/').at(-1).split(':')[0];
    requests.push(model);
    return [1, 4].includes(requests.length) ? Response.json({ error: { details: [
      { violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
      { retryDelay: '48234s' },
    ] } }, { status: 429 }) : Response.json({ candidates: [{ content: { parts: [{ text: '{"score":72,"reasons":["streaming"]}' }] } }] });
  } } });
  const signals = scoringSignal({ youtube_views: 50000000 });
  const expected = { score: 72, reasons: ['streaming'], model: fallback };
  assert.deepEqual(await llm.score(signals, initialWeights), expected);
  t.mock.timers.tick(120000);
  assert.deepEqual(await llm.score(signals, initialWeights), expected);
  assert.deepEqual(requests, [primary, fallback, fallback]);
  await assert.rejects(llm.audit('redacted meeting', 'playbook'), /Invalid Gemini audit/);
  assert.deepEqual(requests, [primary, fallback, fallback, fallback, 'gemini-2.0-flash']);
  t.mock.timers.tick(48234000);
  assert.deepEqual(await llm.score(signals, initialWeights), { ...expected, model: primary });
  assert.deepEqual(requests, [primary, fallback, fallback, fallback, 'gemini-2.0-flash', primary]);
});

test('Gemini ICP falls back on transient errors without suppressing audits or weight proposals', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const primary = 'gemini-2.5-flash', fallback = 'gemini-2.5-flash-lite';
  const requests = [];
  const localized = { 'pt-BR': 'Resumo', es: 'Resumen', en: 'Summary' };
  const llm = createLlm({ gemini: { key: 'fixture', wait: async ms => t.mock.timers.tick(ms), request: async (url, options) => {
    const model = url.split('/').at(-1).split(':')[0];
    const fields = JSON.parse(options.body).generationConfig.responseSchema.required;
    requests.push([model, fields[0]]);
    if (requests.length === 1) return new Response(null, { status: 503 });
    const output = fields.includes('summary') ? { summary: localized, critiques: localized, suggestions: localized, flags: [] } :
      fields.includes('weights') ? { weights: initialWeights, rationale: 'No change' } : { score: 70, reasons: ['streaming'] };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] });
  } } });
  const signals = scoringSignal({ youtube_views: 50000000 });
  const expected = { score: 70, reasons: ['streaming'], model: fallback };
  assert.deepEqual(await llm.score(signals, initialWeights), expected);
  assert.deepEqual((await llm.audit('redacted meeting', 'playbook')).summary, localized);
  assert.deepEqual(await llm.suggest({}, initialWeights), { weights: initialWeights, rationale: 'No change', model: primary });
  assert.deepEqual(await llm.score(signals, initialWeights), { ...expected, model: primary });
  assert.deepEqual(requests, [[primary, 'score'], [fallback, 'score'], [primary, 'summary'], [primary, 'weights'], [primary, 'score']]);
});

test('Gemini exhausts each model before rotating keys and persists minute/day limits across clients', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let clock = 0;
  const calls = [];
  const options = { ...geminiOptions({ GEMINI_API_KEY: 'a', GEMINI_API_KEYS: ' a, b ', GEMINI_API_KEY_2: 'c',
    GEMINI_MODELS: 'one,two', GEMINI_REQUESTS_PER_MINUTE: '1', GEMINI_REQUESTS_PER_DAY: '2' }),
    quota: createGeminiQuota(work => work(db)), now: () => clock, wait: async ms => { clock += ms; },
    request: async (url, { headers }) => {
      const key = headers['x-goog-api-key'];
      calls.push([key, url.split('/').at(-1).split(':')[0]]);
      return key === 'c' ? Response.json({}) : new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    } };
  const client = createGeminiClient(options);
  assert.equal((await client.generate({})).model, 'one');
  assert.deepEqual(calls, [['a', 'one'], ['a', 'two'], ['b', 'one'], ['b', 'two'], ['c', 'one']]);
  assert.equal((await createGeminiClient(options).generate({})).model, 'two');
  await assert.rejects(createGeminiClient(options).generate({}), error =>
    error instanceof ProviderDeferred && error.nextAttempt === 60000 && !error.attempted);
  clock = 60000;
  const one = { ...options, key: 'c', secondaryKey: undefined, keys: [], models: ['one'] };
  await createGeminiClient(one).generate({});
  clock = 120000;
  await assert.rejects(createGeminiClient(one).generate({}), error => error.nextAttempt === 86400000 && !error.attempted);
});

test('Google Search uses an independent model chain and cleans model resource names from the endpoint', async () => {
  const calls = [];
  const client = createGeminiClient({ key: 'fixture', models: ['gemini-2.0-flash'],
    groundedModels: ['models/unavailable', 'models/gemini-3.5-flash'], wait: async () => {},
    request: async (url, { body }) => {
      calls.push([new URL(url).pathname, JSON.parse(body).tools]);
      return url.includes('/unavailable:') ? new Response(null, { status: 404 }) : Response.json({});
    } });
  const tools = [{ google_search: {} }];
  assert.equal((await client.generate({ tools })).model, 'gemini-3.5-flash');
  assert.equal((await client.generate({})).model, 'gemini-2.0-flash');
  assert.deepEqual(calls, [
    ['/v1beta/models/unavailable:generateContent', tools],
    ['/v1beta/models/gemini-3.5-flash:generateContent', tools],
    ['/v1beta/models/gemini-2.0-flash:generateContent', undefined],
  ]);
});

test('Groq only receives structured ICP after Gemini exhaustion; grounded lookup defers with RetryInfo', async () => {
  let groqCalls = 0;
  const llm = createLlm({
    gemini: { key: 'fixture', models: ['one'], now: () => 1000, wait: async () => {}, request: async () => Response.json({
      error: { details: [{ retryDelay: '125s' }] },
    }, { status: 429, headers: { 'Retry-After': '90' } }) },
    groq: { key: 'fixture', request: async (url, { body }) => {
      groqCalls++;
      assert.match(url, /api.groq.com/);
      assert.doesNotMatch(body, /private guidance/);
      return Response.json({ choices: [{ message: { content: '{"score":72,"reasons":["streaming"]}' } }] });
    } },
  });
  await assert.rejects(llm.lookupArtist('Artist', 'BR'), error => error instanceof ProviderDeferred && error.nextAttempt === 126000);
  assert.equal(groqCalls, 0);
  assert.equal((await llm.score(scoringSignal({ youtube_views: 10000 }), initialWeights, 'private guidance')).model, 'llama-3.3-70b-versatile');
  assert.equal(groqCalls, 1);
});

test('ICP normalizes over measured factors and exposes coverage and missing evidence', () => {
  assert.equal(scoringResult(scoringSignal({ tier: 'A', tracks: 120 })).score, null);
  assert.equal(scoringResult(scoringSignal({ youtube_views: 0 })).score, 0);
  const strong = scoringSignal({ youtube_views: 29482486 });
  const single = scoringResult(strong, initialWeights, ['insufficient', 'ownership']);
  assert.equal(single.score, 61);
  assert.deepEqual(single.reasons, ['streaming']);
  assert.equal(single.evidence.confidence, 'low');
  assert.equal(single.evidence.coverage, 30);
  assert.ok(!single.evidence.missing.includes('youtubeViews'));
  const topLead = { tier: 'A', spreadsheet_rank: 'Tier 1', spotify_monthly_listeners: 5_000_000, us_listeners: 50_000 };
  const top = scoringResult(scoringSignal(topLead));
  assert.ok(top.score >= 75 && top.score <= 95);
  assert.equal(top.evidence.confidence, 'high');
  assert.equal(top.evidence.coverage, 70);
  for (const field of ['catalogTracks', 'publishingOwnership', 'audienceGrowth']) assert.ok(top.evidence.missing.includes(field));
  const weakCatalog = scoringResult(scoringSignal({ ...topLead, tracks: 1 }));
  assert.ok(weakCatalog.score < top.score);
  assert.equal(weakCatalog.evidence.coverage, 85);
});

test('structured ICP falls back after Gemini times out or returns an invalid score', async () => {
  for (const request of [
    async () => { throw new DOMException('Request timed out', 'TimeoutError'); },
    async () => Response.json({ candidates: [{ content: { parts: [{ text: '{"score":101,"reasons":["streaming"]}' }] } }] }),
  ]) {
    let calls = 0;
    const llm = createLlm({ gemini: { key: 'fixture', models: ['one'], wait: async () => {}, request },
      groq: { key: 'fixture', request: async (_url, { body }) => {
        calls++;
        assert.doesNotMatch(body, /private guidance/);
        return Response.json({ choices: [{ message: { content: '{"score":72,"reasons":["streaming"]}' } }] });
      } } });
    assert.equal((await llm.score(scoringSignal({ youtube_views: 10000 }), initialWeights, 'private guidance')).model,
      'llama-3.3-70b-versatile');
    assert.equal(calls, 1);
  }
});

test('assessment keeps legacy insufficient evidence distinct from a measured zero', () => {
  assert.deepEqual(assessment({ score: 0, reasons: ['insufficient'] }), { score: null, reasons: ['insufficient'], verdict: 'insufficient' });
  assert.equal(assessment({ score: 0, reasons: ['streaming'] }).verdict, 'low');
});

test('evidence with zero approved weight does not fall back to the default weights', () => {
  const signals = scoringSignal({ youtube_views: 29482486, tier: 'A' });
  const weights = { usAudience: 20, streaming: 0, catalog: 50, ownership: 20, growth: 10, tier: 0 };
  const result = scoringResult(signals, weights);
  assert.equal(result.score, null);
  assert.deepEqual(result.reasons, ['insufficient']);
  assert.equal(result.evidence.coverage, 0);
});

test('scoring is nonblocking and reviewers alone can propose, reject and approve weights', async t => {
  const db = openDb(':memory:');
  const password = 'local test password';
  const hash = hashPassword(password);
  db.prepare("UPDATE users SET email = 'admin@example.test', password_hash = ?, active = 1, must_change = 0 WHERE id = 1").run(hash);
  const insertUser = db.prepare('INSERT INTO users (name, email, password_hash, role, active, must_change) VALUES (?, ?, ?, ?, 1, 0)');
  insertUser.run('Reviewer', 'gestor@example.test', hash, 'gestor');
  insertUser.run('Partner', 'partner@example.test', hash, 'partner');
  const insertLead = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, us_potential)
    VALUES ('private-name', '', 'private@example.test', '', '', '', '', '', '', '', 3, '', ?, ?) RETURNING id`);
  for (let i = 0; i < 6; i++) {
    const { id } = insertLead.get(i < 3 ? 'signed' : 'lost', i < 3 ? 'high' : null);
    if (i < 3) db.prepare("INSERT INTO recoveries (lead, rep, amount, recovered, status, rate) VALUES (?, 3, 20000, '2026-01-01', 'paid', 800)").run(id);
  }
  const requests = [];
  const changed = { ...initialWeights, usAudience: 35, streaming: 25 };
  const gemini = { model: 'mock-flash', score: signals => new Promise(resolve => requests.push({ signals, resolve })), suggest: async (outcomes, weights) => {
    assert.deepEqual(weights, initialWeights);
    assert.deepEqual(outcomes, { usAudience: { high: { closed: 3, signed: 3, recovered: 3, meanRecoveredUSD: 200 },
      other: { closed: 3, signed: 0, recovered: 0, meanRecoveredUSD: 0 } } });
    return { weights: changed, rationale: 'Aggregated outcomes only.' };
  } };
  const server = createApp(db, { gemini }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { for (const request of requests) request.resolve({ score: 65, reasons: ['catalog'] }); await new Promise(resolve => server.close(resolve)); db.close(); });
  async function req(path, method = 'GET', cookie, body, expected = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + ': ' + JSON.stringify(data));
    return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async role => (await req('login', 'POST', null, { email: role + '@example.test', password })).cookie;
  const admin = await login('admin'), gestor = await login('gestor'), partner = await login('partner');
  await req('icp', 'GET', partner, null, 403);
  await req('icp/score', 'POST', partner, {}, 403);
  const created = (await req('leads', 'POST', partner, { name: 'New artist', tier: 'A', tracks: 10, youtube_views: 1000 }, 201)).data;
  assert.equal((await req('leads/' + created.id, 'GET', partner)).data.lead.icp_score, null);
  const waitForRequest = async index => {
    for (let i = 0; i < 50 && !requests[index]; i++) await setTimeout(10);
    assert.ok(requests[index], 'Gemini received request ' + index);
    return requests[index];
  };
  const finish = (request, score) => request.resolve({ score, reasons: ['catalog'] });
  const waitForQueue = async () => {
    for (let i = 0; i < 50 && (await req('icp', 'GET', admin)).data.queued; i++) await setTimeout(10);
  };
  const path = 'leads/' + created.id;
  const leadState = async () => (await req(path, 'GET', partner)).data.lead;
  finish(await waitForRequest(0), 65);
  await waitForQueue();
  const expected = tracks => scoringResult(scoringSignal({ tier: 'A', youtube_views: 1000, tracks }));
  const firstScore = await leadState();
  assert.equal(firstScore.icp_score, expected(10).score);
  assert.equal(firstScore.icp_formula_version, icpFormulaVersion);
  assert.deepEqual(JSON.parse(firstScore.icp_evidence), expected(10).evidence);
  await req(path, 'PATCH', partner, { notes: 'Unrelated edit' });
  assert.equal((await leadState()).icp_pending_revision, null);
  await req(path, 'PATCH', partner, { tracks: 20 });
  const pendingScore = await waitForRequest(1);
  assert.equal(pendingScore.signals.catalogTracks, 20);
  assert.ok((await leadState()).icp_pending_revision);
  await req(path, 'PATCH', partner, { tracks: 30 });
  finish(pendingScore, 70);
  const newest = await waitForRequest(2);
  assert.equal(newest.signals.catalogTracks, 30);
  assert.equal((await leadState()).icp_score, expected(10).score);
  finish(newest, 75);
  await waitForQueue();
  assert.equal((await leadState()).icp_score, expected(30).score);
  assert.equal((await leadState()).icp_pending_revision, null);
  const first = (await req('icp/proposals', 'POST', gestor, {}, 201)).data.id;
  const pending = (await req('icp', 'GET', admin)).data;
  assert.equal(pending.version, 0);
  assert.deepEqual(pending.weights, initialWeights);
  assert.equal(pending.proposals[0].status, 'pending');
  await req('icp/proposals/' + first, 'PATCH', partner, { decision: 'approve' }, 403);
  await req('icp/proposals/' + first, 'PATCH', admin, { decision: 'reject' });
  assert.equal((await req('icp', 'GET', admin)).data.version, 0);
  const second = (await req('icp/proposals', 'POST', admin, {}, 201)).data.id;
  await req('icp/proposals/' + second, 'PATCH', gestor, { decision: 'approve' });
  const approved = (await req('icp', 'GET', admin)).data;
  assert.equal(approved.version, second);
  assert.deepEqual(approved.weights, changed);
  assert.deepEqual(approved.proposals[0].weights, approved.weights);
  assert.deepEqual(approved.proposals.map(row => row.status), ['approved', 'rejected']);
  const sparse = await req('icp/assess', 'POST', partner, { tier: 'A', name: 'secret@example.test' });
  assert.equal(sparse.data.score, null);
  assert.equal(sparse.data.verdict, 'insufficient');
  const publicArtist = req('icp/assess', 'POST', partner, { youtube_views: 29482486, name: 'secret@example.test',
    email: 'secret@example.test', genre: 'secret@example.test', links: 'secret@example.test', contracts: 'secret@example.test' });
  const prospectRequest = await waitForRequest(3);
  assert.equal(prospectRequest.signals.youtubeViews, 29482486);
  assert.equal(prospectRequest.signals.genre, null);
  assert.ok(!JSON.stringify(prospectRequest.signals).includes('secret@example.test'));
  prospectRequest.resolve({ score: 0, reasons: ['streaming'] });
  assert.equal((await publicArtist).data.score, 61);
  const explanation = (await req('icp/explain/' + created.id, 'GET', partner)).data;
  assert.equal(explanation.score, expected(30).score);
  assert.deepEqual(explanation.evidence, expected(30).evidence);
  db.prepare('UPDATE leads SET icp_formula_version = ?, icp_score = 7 WHERE id = ?').run(icpFormulaVersion - 1, created.id);
  assert.equal((await req('icp/explain/' + created.id, 'GET', partner)).data.stale, true);
  await req('icp/score', 'POST', admin, {}, 202);
  for (let i = 4; i <= 7; i++) finish(await waitForRequest(i), 0);
  await waitForQueue();
  const refreshed = await leadState();
  assert.equal(refreshed.icp_formula_version, icpFormulaVersion);
  assert.notEqual(refreshed.icp_score, 7);
  db.prepare('UPDATE leads SET rep = 1 WHERE id = ?').run(created.id);
  await req('icp/explain/' + created.id, 'GET', partner, null, 404);
  const legacyWeights = { usAudience: 30, streaming: 25, catalog: 20, ownership: 15, growth: 10 };
  const { id: legacyId } = db.prepare(`INSERT INTO icp_proposals (base_version, weights, rationale, model, requested_by, requested_at)
    VALUES (?, ?, 'Legacy', 'mock', 1, '2026-01-01') RETURNING id`).get(second, JSON.stringify(legacyWeights));
  const legacyPreview = (await req('icp', 'GET', admin)).data.proposals.find(proposal => proposal.id === legacyId).weights;
  assert.equal(legacyPreview.tier, 10);
  assert.equal(Object.values(legacyPreview).reduce((sum, weight) => sum + weight, 0), 100);
  await req('icp/proposals/' + legacyId, 'PATCH', gestor, { decision: 'approve' });
  const legacyApproved = (await req('icp', 'GET', admin)).data;
  assert.deepEqual(legacyApproved.weights, legacyPreview);
  assert.deepEqual(legacyApproved.proposals[0].weights, legacyPreview);
});

test('server startup queues both unversioned and previous-version scores while hiding them from current ranking', async t => {
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes,
    stage, youtube_views, icp_score, icp_reasons)
    VALUES ('Old formula', '', '', '', '', '', '', '', '', '', 1, '', 'prospecting', 29482486, 13, '["streaming"]')`).run();
  const [{ id }] = db.prepare("SELECT id FROM leads WHERE name = 'Old formula'").all();
  const { id: previous } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes,
    stage, youtube_views, icp_score, icp_reasons, icp_formula_version)
    VALUES ('Previous formula', '', '', '', '', '', '', '', '', '', 1, '', 'prospecting', 29482486, 13, '["streaming"]', ?) RETURNING id`)
    .get(icpFormulaVersion - 1);
  let resolveScore, start, calls = 0;
  const started = new Promise(resolve => { start = resolve; });
  const server = createApp(db, { gemini: { model: 'fixture', score: () => ++calls > 1 ? { reasons: ['streaming'] } : new Promise(resolve => {
    resolveScore = resolve;
    start();
  }) } }).listen(0, '127.0.0.1');
  t.after(async () => { resolveScore?.({ reasons: ['streaming'] }); await new Promise(resolve => server.close(resolve)); db.close(); });
  await started;
  const current = (leadId = id) => db.prepare('SELECT * FROM leads WHERE id = ?').get(leadId);
  assert.equal(viewLead(current()).icp_pending_revision, 'formula');
  assert.equal(viewLead(current(previous)).icp_pending_revision, 'formula');
  resolveScore({ reasons: ['streaming'] });
  for (let i = 0; i < 50 && current(previous).icp_formula_version !== icpFormulaVersion; i++) await setTimeout(10);
  assert.equal(current().icp_formula_version, icpFormulaVersion);
  assert.equal(current(previous).icp_formula_version, icpFormulaVersion);
  assert.equal(viewLead(current()).icp_pending_revision, null);
  assert.equal(current().icp_score, 61);
});
