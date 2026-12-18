import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import pkg from '../package.json' with { type: 'json' };
import { previewRights } from '../scripts/backfill-musicbrainz-rights.mjs';
import { originalImportedArtists, restoreImportedArtists } from '../scripts/backfill-imported-artists.mjs';
import { reverifyLeads } from '../scripts/reverify-leads.mjs';
import { researchPlayers } from '../scripts/research-artist-players.mjs';
import { createWikidataArtist } from '../src/wikidata-artist.mjs';
import { ProviderDeferred } from '../src/gemini-client.mjs';
import { createApp } from '../server.mjs';
import { artistPlayers, createArtistPlayerResearch, detachArtistPlayerEvidence, saveArtistPlayers } from '../src/artist-players.mjs';
import { hashPassword } from '../src/auth.mjs';
import { bdrIdentities, duplicateBdrArtist, leadDuplicate } from '../src/bdr.mjs';
import { openDb } from '../src/db.mjs';
import { createGemini, createLlm, initialWeights, scoringResult, scoringSignal } from '../src/icp.mjs';
import { createVerificationSources, musicBrainzRightsTarget, resolveVerification } from '../src/verification-sources.mjs';
import { addVerificationEvidence, createVerification, getVerification, getVerifications, readBackfillLeads,
  verificationQuotaColumns } from '../src/verification.mjs';

test('rights backfill preview uses public terms and saved MBIDs without changing evidence, quota, manual IPIs or ICP', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const artist = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const label = '46f0f4cd-8aab-4b33-b698-f459faf64190';
  const insert = db.prepare(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage,
      segment, business_type, ipi, icp_score)
    VALUES (?, ?, '', '', 'BR', '', '', '', ?, '', 1, '', 'new', ?, ?, ?, 85)`);
  insert.run('Private Artist One', 'Public Stage', 'https://musicbrainz.org/artist/' + artist, 'b2c', null, '00000000123');
  insert.run('Private Artist Two', '', '', 'b2c', null, '');
  insert.run('Public Record Label', '', '', 'b2b', 'label', '');
  insert.run('Private Artist Three', '  PRIVATE   ARTIST THREE  ', '', 'b2c', null, '');
  insert.run('Private Artist Four', 'Already Verified Stage', '', 'b2c', null, '');
  const day = '2026-01-01';
  db.prepare(`INSERT INTO verification_evidence (id, kind, target, source, field, value, url, verified_at, method)
    VALUES ('saved', 'lead', '5', 'musicbrainz', 'musicbrainz_rights', '{}', '', ?, 'listed')`).run(day);
  db.prepare("INSERT INTO agent_sources (source, enabled, budget, day, used) VALUES ('musicbrainz', 1, 100, ?, 10)").run(day);
  const state = () => ['leads', 'agent_sources', 'verification_evidence'].map(table => db.prepare('SELECT * FROM ' + table).all());
  const before = state(), requests = [];
  let clock = Date.parse(day), status = 200;
  const now = () => clock;
  const { musicbrainz } = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, now,
    wait: async ms => { clock += ms; }, request: async raw => {
      const url = new URL(raw);
      requests.push([url.pathname, url.searchParams.get('query'), now()]);
      if (status !== 200) return new Response(null, { status });
      if (url.pathname.endsWith(artist)) return Response.json({ ipis: ['00000000001'], isnis: ['0000000107280584'],
        relations: [{ work: { id: 'work-1', iswcs: [] } }] });
      if (url.pathname.endsWith('/label')) return Response.json({ labels: [{ country: 'BR', name: 'Public Record Label', id: label }] });
      return Response.json({ ipis: [] });
    },
  });
  const run = () => previewRights(fn => fn(db), musicbrainz, now);
  const result = await run();
  assert.deepEqual(requests.map(([path, query]) => [path, query]), [
    ['/ws/2/artist/' + artist, null], ['/ws/2/label', 'label:"Public Record Label" AND country:BR'],
    ['/ws/2/label/' + label, null],
  ]);
  assert.ok(requests.every((row, index) => !index || row[2] - requests[index - 1][2] >= 1100));
  assert.deepEqual(result, { mode: 'preview', day, leads: 5, skippedAlreadyVerified: 1, skippedNoPublicTerm: 2,
    requests: 3, ipiFound: 1, isniFound: 1,
    ipiNotFound: 1, leadsWithWorksMissingIswc: 1, worksMissingIswc: 1, noRightsEvidence: 0, top10: [
      { id: 1, name: 'Public Stage', signals: 2, ipiMissing: false, ipiUnlinked: true, worksWithoutIswc: 1 },
      { id: 3, name: 'Public Record Label', signals: 1, ipiMissing: true, ipiUnlinked: false, worksWithoutIswc: 0 },
    ] });
  assert.deepEqual(state(), before);
  status = 503;
  await assert.rejects(run(), /HTTP 503/);
  assert.equal(requests.length, 4);
  assert.deepEqual(state(), before);
  const agent = createVerification({ adapters: { musicbrainz }, read: fn => fn(db), write: fn => fn(db), now });
  for (const id of [2, 4, 5]) assert.equal(await agent.backfillLeadRights(id), false);
  assert.equal(requests.length, 4);
  assert.deepEqual(state(), before);
  status = 200;
  assert.equal(await agent.backfillLeadRights(1), true);
  assert.deepEqual(requests[4].slice(0, 2), ['/ws/2/artist/' + artist, null]);
  assert.deepEqual(state()[0], before[0]);
});

test('rights backfill accepts a same-name stage name only from the approved discovery snapshot', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, segment)
    VALUES (?, ?, '', '', 'BR', '', '', '', '', ?, 1, '', 'new', 'b2c')`);
  insert.run('public Stage', '  PUBLIC   STAGE  ', 'BDR');
  insert.run('Deleted Profile', 'Deleted Profile', 'BDR');
  insert.run('Old Public Stage!', 'Old Public Stage', 'BDR');
  insert.run('Private Imported', 'Private Imported', 'Import');
  const day = '2026-01-01';
  const now = () => Date.parse(day);
  db.prepare(`INSERT INTO bdr_discovery_runs (id, day, country, started, status)
    VALUES ('discovery', ?, 'BR', ?, 'completed')`).run(day, day);
  const approve = db.prepare(`INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, status, lead, created)
    VALUES (?, ?, 'BR', ?, '{}', 'approved', ?, ?)`);
  approve.run('public', 'discovery', JSON.stringify({ name: 'Public Stagé', artist: 'Public Stagé' }), 1, day);
  approve.run('a-stale', 'discovery', JSON.stringify({ name: 'Stale Public Name' }), 1, day);
  approve.run('deleted', 'discovery', JSON.stringify({ name: 'Deleted Profile' }), 2, day);
  approve.run('edited', 'discovery', JSON.stringify({ name: 'Old Public Stage', artist: 'Old Public Stage' }), 3, day);
  approve.run('uploaded', 'manual-upload', JSON.stringify({ name: 'Private Imported', artist: 'Private Imported' }), 4, day);
  const mark = db.prepare(`INSERT INTO activity (lead, author, body, event, at)
    VALUES (?, 1, 'Fixture approval', 'bdr_discovery_approved:' || ?, ?)`);
  mark.run(1, 'a-stale', '2000-01-01 00:00:00');
  mark.run(1, 'public', '2099-01-01 00:00:00');
  mark.run(2, 'deleted', '2099-01-01 00:00:00');
  mark.run(3, 'edited', '2099-01-01 00:00:00');
  db.exec(`DELETE FROM leads WHERE id = 2;
    INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
    VALUES (2, 'Deleted Profile', 'Deleted Profile', '', '', 'BR', '', '', '', '', 'BDR', 1, '', 'new')`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activity WHERE lead = 2').get().n, 0);
  const queries = [];
  const id = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, now,
    wait: async () => {}, request: async raw => {
      const query = new URL(raw).searchParams.get('query');
      if (!query) return Response.json({ ipis: [] });
      queries.push(query);
      return Response.json({ artists: [{ country: 'BR', name: 'Public Stagé', id }] });
    },
  });
  const read = fn => fn(db);
  const summary = await previewRights(read, adapters.musicbrainz, now);
  assert.equal(summary.skippedNoPublicTerm, 3);
  assert.equal(summary.ipiNotFound, 1);
  const agent = createVerification({ adapters, read, write: read, now });
  assert.equal(await agent.backfillLeadRights(1), true);
  for (const id of [2, 3, 4]) assert.equal(await agent.backfillLeadRights(id), false);
  assert.deepEqual(queries, Array(2).fill('artist:"Public Stagé" AND country:BR'));
});

test('legacy import activity without an original spelling cannot attest to edited names', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'handa-import-provenance-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'fixture.sqlite');
  let db = openDb(filename, { demo: false });
  db.exec(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
    VALUES ('Palco Público', 'Palco Público', '', '', 'BR', '', '', '', '', '50 Targets Brasil', 1, '', 'new'),
    ('Same Name Manual', 'Same Name Manual', '', '', 'BR', '', '', '', '', '50 Targets Brasil', 1, '', 'new');
    INSERT INTO activity (lead, author, body, at)
    SELECT id, 1, 'Artista importado de 50 Targets Brasil.', created FROM leads WHERE id = 1;
    UPDATE leads SET name = 'Private Edit', artist = 'Private Edit' WHERE id = 1;`);
  db.close();
  db = openDb(filename, { demo: false });
  t.after(() => db.close());
  assert.deepEqual((await readBackfillLeads(db)).map(row => row.imported_public_artist), [null, null]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity WHERE event = 'spreadsheet_public_artist'").get().n, 0);
});

test('an imported label with a cleared artist field uses its attested public label spelling', () => {
  const label = { name: 'public   label', artist: '', imported_public_artist: 'Public Lábel',
    segment: 'b2b', business_type: 'label', country: 'BR' };
  const options = { publicOnly: true };
  assert.deepEqual(musicBrainzRightsTarget(label, options), { kind: 'label', id: null, name: 'Public Lábel', country: 'BR' });
  assert.equal(musicBrainzRightsTarget({ ...label, name: 'Unattested Label Edit' }, options), null);
  assert.equal(musicBrainzRightsTarget({ ...label, segment: 'b2c' }, options), null);
});

test('legacy artistic spelling is restored from the original backup only after a matching preview', async t => {
  const backup = openDb(':memory:', { demo: false });
  const live = openDb(':memory:', { demo: false });
  t.after(() => { backup.close(); live.close(); });
  for (const db of [backup, live]) db.exec(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, created)
    VALUES ('Palco Público', 'Palco Público', '', '', 'BR', '', '', '', '', '50 Targets Brasil', 1, '', 'new', '2026-01-01'),
    ('Old Stage', 'Old Stage', '', '', 'BR', '', '', '', '', '50 Targets Brasil', 1, '', 'new', '2026-01-01');
    INSERT INTO activity (lead, author, body, at)
    SELECT id, 1, 'Artista importado de 50 Targets Brasil.', created FROM leads;`);
  live.exec(`UPDATE leads SET artist = 'palco  publico', name = 'palco  publico' WHERE id = 1;
    UPDATE leads SET artist = 'Private Edit', name = 'Private Edit' WHERE id = 2;`);
  const originals = originalImportedArtists(backup);
  const preview = await restoreImportedArtists(live, originals);
  assert.deepEqual([preview.originalRows, preview.matched, preview.skipped, preview.eligibleAfter, preview.written], [2, 1, 1, 1, 0]);
  await assert.rejects(restoreImportedArtists(live, originals, 'wrong-plan'), /prévia mudou/);
  assert.deepEqual((await readBackfillLeads(live)).map(row => row.imported_public_artist), [null, null]);
  assert.equal((await restoreImportedArtists(live, originals, preview.plan)).written, 1);
  assert.deepEqual((await readBackfillLeads(live)).map(row => row.imported_public_artist), ['Palco Público', null]);
  const rerun = await restoreImportedArtists(live, originals);
  assert.deepEqual([rerun.matched, rerun.alreadyRecorded, rerun.eligibleAfter], [0, 1, 1]);
});

test('rights backfill preview reserves one request for saved MBIDs and two for searches', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const id = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const insert = db.prepare(`INSERT INTO leads
    (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, segment)
    VALUES ('Fixture Private', ?, '', '', 'BR', '', '', '', ?, '', 1, '', 'new', 'b2c')`);
  insert.run('', 'https://musicbrainz.org/artist/' + id);
  insert.run('Fixture Stage', '');
  const day = '2026-01-01';
  const now = () => Date.parse(day);
  db.prepare("INSERT INTO agent_sources (source, enabled, budget, day, used) VALUES ('musicbrainz', 1, 16, ?, 10)").run(day);
  const paths = [];
  const { musicbrainz } = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, now,
    wait: async () => {}, request: async raw => {
      const { pathname } = new URL(raw);
      paths.push(pathname);
      return pathname.endsWith('/artist') ? Response.json({ artists: [{ country: 'BR', name: 'Fixture Stage', id }] })
        : Response.json({ ipis: [] });
    },
  });
  const run = () => previewRights(fn => fn(db), musicbrainz, now);
  assert.equal((await run()).requests, 3);
  assert.deepEqual(paths, ['/ws/2/artist/' + id, '/ws/2/artist', '/ws/2/artist/' + id]);
  db.prepare("UPDATE agent_sources SET budget = 15 WHERE source = 'musicbrainz'").run();
  paths.length = 0;
  await assert.rejects(run(), /Cota do MusicBrainz insuficiente/);
  assert.deepEqual(paths, ['/ws/2/artist/' + id, '/ws/2/artist']);
});

test('SQLite upgrades existing verification tables and preserves previous usage and transcript', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handa-agent-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const old = openDb(path);
  for (const [table, column] of verificationQuotaColumns) old.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  old.exec(`INSERT INTO agent_sources (source, budget, day, used) VALUES ('youtube', 500, '2026-01-01', 110);
    INSERT INTO bdr_chats (owner, transcript) VALUES (1, '{}')`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = openDb(path);
    assert.deepEqual({ ...db.prepare('SELECT used, chat_used FROM agent_sources').get() }, { used: 110, chat_used: 0 });
    assert.equal(db.prepare('SELECT discovery_used FROM agent_sources').get().discovery_used, 0);
    assert.deepEqual({ ...db.prepare('SELECT transcript, quota_day, quota_used FROM bdr_chats').get() }, { transcript: '{}', quota_day: null, quota_used: 0 });
    db.close();
  }
});

test('batch verification uses two reads and keeps evidence, history and jobs isolated by target', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  for (const [target, day, value] of [['a', '2026-01-01', 10], ['a', '2026-01-02', 20], ['b', '2026-01-01', 30]]) {
    await addVerificationEvidence(db, 'bdr', target,
      [{ source: 'youtube', field: 'youtube_views', value, url: 'https://example.test', method: 'measured' }], day);
  }
  db.exec("INSERT INTO verification_jobs (kind, target, source, next_at, status) VALUES ('bdr', 'b', 'youtube', '2026-01-01', 'queued')");
  let queries = 0;
  const tracing = { prepare: sql => { queries++; return db.prepare(sql); } };
  const results = await getVerifications(tracing, 'bdr', ['a', 'b', 'missing']);
  assert.equal(queries, 2);
  assert.deepEqual([...results.values()].map(row => row.evidence.map(item => item.value)), [[20], [30], []]);
  assert.deepEqual([...results.values()].map(row => row.jobs.map(item => item.source)), [[], ['youtube'], []]);
  assert.deepEqual((await getVerification(db, 'bdr', 'a', true)).evidence.map(item => item.value), [20, 10]);
});

test('an idle verifier avoids write transactions and picks up new and due jobs on the next tick', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  let writes = 0, now = Date.UTC(2026, 0, 1);
  const agent = createVerification({ read: fn => fn(db), write: fn => { writes++; return fn(db); },
    now: () => now, adapters: { youtube: { available: true, search: async () => [] } } });
  assert.equal(await agent.tick(), false);
  assert.equal(writes, 0);
  db.exec(`INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created)
    VALUES ('new', 'batch', 'BR', '{"name":"Fixture"}', '{}', '2026-01-01')`);
  assert.ok(await agent.tick());
  assert.ok(writes > 0);
  const previous = writes;
  assert.equal(await agent.tick(), false);
  assert.equal(writes, previous);
  now += 8 * 86400000;
  assert.ok(await agent.tick());
  assert.ok(writes > previous);
});

test('stale unavailable YouTube jobs retry one at a time, ranking matching non-fan artist channels before Topics', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const now = () => Date.UTC(2026, 11, 15);
  const calls = [];
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture' }, request: async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/search')) {
      const name = url.searchParams.get('q');
      calls.push(name);
      const entries = name === 'MC G15' ? [['topic', name + ' - Topic'], ['noise', name], ['fans', name + ' Fã Clube'],
        ['official', name + ' OFICIAL'], ['tied', name]] : [[name === 'Other Market Artist' ? 'other-market' : 'channel0', name + ' - Topic']];
      return Response.json({ items: entries.map(([channelId, title]) => ({
        id: { channelId }, snippet: { title },
      })) });
    }
    const id = url.searchParams.get('id');
    calls.push(id);
    return Response.json({ items: id.split(',').reverse().map(id => ({ id,
      ...(id === 'noise' && { topicDetails: { topicCategories: ['https://en.wikipedia.org/wiki/Gaming'] } }),
      statistics: { viewCount: id === 'official' ? '133469754' : '98765', subscriberCount: ['topic', 'noise'].includes(id) ? '900000' : '140000' },
      snippet: { country: id === 'other-market' ? 'US' : 'BR' } })) });
  } });
  const agent = createVerification({ adapters, read: fn => fn(db), write: fn => fn(db), now,
    currentWeights: async () => ({ version: 0, weights: initialWeights }), afterChange() {} });
  for (const [id, name, lastRun] of [['a', 'Topic Artist', '2026-12-09'], ['b', 'MC G15', '2026-12-09'],
    ['c', 'Fresh Artist', '2026-12-14T23:00:00Z'], ['d', 'Other Market Artist', '2026-12-09']]) {
    db.prepare('INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'batch', 'BR', JSON.stringify({ name, country: 'BR' }), '{}', lastRun);
    db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status, last_run)
      VALUES ('bdr', ?, 'youtube', '2026-12-16', 'unavailable', ?)`).run(id, lastRun);
  }
  assert.ok(await agent.tick());
  assert.deepEqual(calls, ['Topic Artist', 'channel0']);
  const verified = await getVerification(db, 'bdr', 'a');
  assert.equal(verified.jobs[0].status, 'verified');
  assert.equal(verified.evidence.find(row => row.field === 'youtube_views').value, 98765);
  assert.ok(await agent.tick());
  assert.deepEqual(calls, ['Topic Artist', 'channel0', 'MC G15', 'topic,noise,official,tied']);
  const mc = await getVerification(db, 'bdr', 'b');
  assert.equal(mc.jobs[0].status, 'verified');
  assert.ok(mc.evidence.every(row => row.url === 'https://www.youtube.com/channel/official'));
  assert.equal(mc.evidence.find(row => row.field === 'youtube_views').value, 133469754);
  assert.ok(await agent.tick());
  assert.deepEqual(calls.slice(-2), ['Other Market Artist', 'other-market']);
  const mismatched = await getVerification(db, 'bdr', 'd');
  assert.equal(mismatched.jobs[0].status, 'ambiguous');
  assert.deepEqual(mismatched.evidence, []);
  const unchanged = db.prepare("SELECT payload, evaluation FROM bdr_candidates WHERE id = 'd'").get();
  assert.equal(JSON.parse(unchanged.payload).youtube_views, undefined);
  assert.deepEqual(JSON.parse(unchanged.evaluation), {});
  assert.equal(await agent.tick(), false);
  assert.equal((await agent.settings()).sources.find(row => row.source === 'youtube').used, 303);
});

test('lead re-verification previews without writes and resumes using shared quota without model callbacks', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, is_demo)
    VALUES (501, 'Private Name', 'Public Artist', '', '', 'BR', '', '', '', '', '', 1, 'Keep note', 'new', 0),
           (502, 'Demo', 'Demo', '', '', 'BR', '', '', '', '', '', 1, '', 'new', 1)`);
  const now = () => Date.UTC(2026, 11, 15);
  const since = new Date(now()).toISOString();
  const calls = [];
  const read = fn => fn(db);
  const makeAdapter = (source, field, value) => ({
    available: true,
    async search(name, spend) {
      assert.equal(name, 'Public Artist');
      calls.push(source);
      if (!await spend(source, source === 'youtube' ? 100 : 1)) throw new Error('budget');
      return [{ name, id: 'artist', url: 'https://example.test/artist' }];
    },
    async fetch(identity, spend) {
      if (!await spend(source, 1)) throw new Error('budget');
      return [{ field, value, method: 'measured', url: identity.url }];
    },
  });
  const agent = createVerification({ read, write: read, now, currentWeights: async () => ({ version: 0, weights: initialWeights }),
    afterChange() { assert.fail('re-verification must not schedule a model callback'); },
    adapters: { youtube: makeAdapter('youtube', 'youtube_views', 500000),
      musicbrainz: makeAdapter('musicbrainz', 'catalog_start_year', 2000) } });
  const options = { read, agent, since, wait: async () => {} };
  const preview = await reverifyLeads(options);
  assert.equal(preview.leads, 1);
  assert.equal(preview.providers.youtube.ready, 1);
  assert.equal(preview.providers.musicbrainz.ready, 1);
  assert.deepEqual(calls, []);
  assert.equal((await getVerification(db, 'lead', 501)).jobs.length, 0);
  const apply = await reverifyLeads({ ...options, apply: true });
  assert.deepEqual(apply.providers.youtube.outcomes, { verified: 1 });
  assert.deepEqual(apply.providers.musicbrainz.outcomes, { verified: 1 });
  const fields = db.prepare('SELECT notes, youtube_views, catalog_start_year, icp_model, icp_score FROM leads WHERE id = 501').get();
  assert.deepEqual({ ...fields }, { notes: 'Keep note', youtube_views: 500000, catalog_start_year: 2000, icp_model: null, icp_score: fields.icp_score });
  assert.ok(fields.icp_score > 0);
  const repeat = await reverifyLeads({ ...options, apply: true });
  assert.equal(repeat.providers.youtube.alreadyChecked, 1);
  assert.deepEqual(calls, ['youtube', 'musicbrainz']);
});

test('YouTube subscriber ranking excludes a larger foreign namesake while allowing unlisted countries', async () => {
  const channels = [
    ['foreign', 'US', '900000'], ['local', 'BR', '40000'], ['unlisted', undefined, '10000'],
  ];
  const { youtube } = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture' }, request: async input =>
    Response.json({ items: new URL(input).pathname.endsWith('/search') ? channels.map(([channelId]) =>
      ({ id: { channelId }, snippet: { title: 'Shared Name' } })) : channels.map(([id, country, subscriberCount]) =>
      ({ id, snippet: { country }, statistics: { subscriberCount } })) }) });
  const resolve = country => resolveVerification(youtube, { artist: 'Shared Name', country }, async () => true);
  assert.equal((await resolve('BR')).identity.id, 'local');
  assert.equal((await resolve('MX')).identity.id, 'unlisted');
});

test('Ajaxx-style Topic credits and grounded producer research are sourced, cached, and overridden by staff', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage, us_listeners) VALUES ('Private Name', 'Ajaxx', '', '', 'BR', 'Rap', '', '', '', '', 1, '', 'prospecting', 10000) RETURNING id`).get();
  const channel = 'UC' + 'a'.repeat(22);
  const ytCalls = [];
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture' }, request: async input => {
    const url = new URL(input);
    ytCalls.push(url.pathname);
    if (url.pathname.endsWith('/search')) return Response.json({ items: [{ id: { channelId: channel }, snippet: { title: 'Ajaxx - Topic' } }] });
    assert.equal(url.searchParams.get('playlistId'), 'UU' + channel.slice(2));
    return Response.json({ items: [{ snippet: { resourceId: { videoId: 'abcdefghijk' },
      description: 'Provided to YouTube by ONErpm\n\nTrack · Ajaxx\n℗ 2025 Mainstreet Records\nAuto-generated by YouTube.' } }] });
  } });
  let geminiCalls = 0;
  const lookupArtist = createGemini({ key: 'fixture', request: async (url, options) => {
    geminiCalls++;
    const payload = JSON.parse(options.body);
    assert.deepEqual(payload.tools, [{ google_search: {} }]);
    assert.match(payload.contents[0].parts[0].text, /Ajaxx/);
    assert.doesNotMatch(payload.contents[0].parts[0].text, /Private Name/);
    return Response.json({ candidates: [{ content: { parts: [{ text: 'role: producer\nagent: Source Management\npublisher: Unsupported Guess' }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/artist' } }],
        groundingSupports: ['role: producer', 'agent: Source Management'].map(text => ({ segment: { text }, groundingChunkIndices: [0] })) },
    }] });
  } }).lookupArtist;
  const read = fn => fn(db), write = fn => fn(db);
  const verifier = createVerification({ read, write, adapters, currentWeights: async () => ({ version: 0, weights: initialWeights }) });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, lookupArtist });
  assert.equal((await research.run(id, 'youtube')).status, 'found');
  assert.equal((await research.run(id, 'youtube')).status, 'cached');
  assert.equal((await research.run(id, 'gemini_search', { fallback: true })).status, 'found');
  assert.equal((await research.run(id, 'gemini_search')).status, 'cached');
  assert.equal(geminiCalls, 1);
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  const players = async () => artistPlayers(lead, (await getVerification(db, 'lead', id)).evidence);
  let selected = await players();
  assert.equal(selected.label.value, 'Mainstreet Records');
  assert.equal(selected.distributor.value, 'ONErpm');
  assert.equal(selected.label.url, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(selected.publisher, null);
  assert.equal(selected.agent.value, 'Source Management');
  assert.equal(selected.possibleB2b, true);
  assert.equal(selected.producer, true);
  assert.ok(!JSON.parse(lead.icp_evidence).missing.includes('youtubeViews'));
  const rechecked = await verifier.refreshLeadSource(id, 'youtube', '2026-01-01');
  assert.equal(rechecked.status, 'not_applicable');
  assert.deepEqual(ytCalls, ['/youtube/v3/search', '/youtube/v3/playlistItems']);
  assert.deepEqual(await adapters.youtube.topicCredits('Ajaxx', async () => true,
    'https://www.youtube.com/channel/UC' + 'b'.repeat(22)), []);
  assert.equal(ytCalls.at(-1), '/youtube/v3/search');
  assert.equal(await saveArtistPlayers(db, lead, { label: 'Sony Music', label_url: 'https://example.com/current-label' }, new Date().toISOString()), true);
  await verifier.rescoreArtistPlayers(db, id);
  selected = await players();
  assert.equal(selected.label.value, 'Sony Music');
  assert.equal(selected.possibleB2b, false);
  assert.equal(db.prepare('SELECT icp_score FROM leads WHERE id = ?').get(id).icp_score, 0);
});

test('YouTube gaps mode checks only unresolved artist leads and the requested BDR suggestion', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  for (const [id, status] of [[1, 'ambiguous'], [2, 'verified'], [3, 'unavailable']]) {
    db.prepare(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, segment)
      VALUES (?, 'Artist', 'Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting', ?)`).run(id, id === 3 ? 'b2b' : 'b2c');
    db.prepare(`INSERT INTO verification_jobs (kind, target, source, status, next_at, last_run)
      VALUES ('lead', ?, 'youtube', ?, '2026-12-16', '2026-12-09')`).run(String(id), status);
  }
  const calls = [];
  const result = await reverifyLeads({ read: fn => fn(db), since: '2026-12-15T13:00:00Z', apply: true, youtubeGaps: true,
    bdrId: 'mc-g15', wait: async () => {}, agent: {
      activeSources: async () => ['youtube', 'musicbrainz'],
      refreshLeadSource: async (id, source) => { calls.push([id, source]); return { status: 'verified' }; },
      refreshBdrSource: async (id, source) => { calls.push([id, source]); return { status: 'verified' }; },
    } });
  assert.deepEqual(calls, [[1, 'youtube'], ['mc-g15', 'youtube']]);
  assert.deepEqual(Object.keys(result.providers), ['youtube']);
});

test('lead profile edits preserve staff corrections and only artist identity changes detach automatic evidence', async t => {
  const db = openDb(':memory:', { demo: false });
  const password = 'local test password';
  db.prepare("UPDATE users SET email = 'admin@example.test', password_hash = ?, active = 1, must_change = 0 WHERE id = 1")
    .run(hashPassword(password));
  const profile = 'https://musicbrainz.org/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage, us_listeners) VALUES ('Private Name', 'Original Artist', '', '', 'BR', '', '', '', ?, '', 1, '', 'prospecting', 10000)
    RETURNING id`).get(profile);
  const server = createApp(db, { gemini: null, verificationAdapters: {}, verificationInterval: 0 }).listen(0, '127.0.0.1');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  await once(server, 'listening');
  let cookie;
  const request = async (path, method, body) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    return response;
  };
  cookie = (await request('login', 'POST', { email: 'admin@example.test', password })).headers.get('set-cookie').split(';')[0];
  await request(`leads/${id}/artist-players`, 'PATCH', { label: 'Sony Music', label_url: 'https://example.com/current-deal',
    distributor: 'ONErpm', distributor_url: 'https://example.com/distributor' });
  const score = () => db.prepare('SELECT icp_score, icp_reasons FROM leads WHERE id = ?').get(id);
  assert.equal(score().icp_score, 0);
  await addVerificationEvidence(db, 'lead', id, [{ field: 'artist_major_label', value: 'Sony Music',
    source: 'musicbrainz', url: profile, method: 'measured' }, { field: 'artist_player_label', value: 'Namesake Records',
    source: 'youtube', url: 'https://www.youtube.com/watch?v=abcdefghijk', method: 'listed' },
    { field: 'artist_player_role', value: 'producer', source: 'wikidata', url: 'https://www.wikidata.org/wiki/Q1', method: 'listed' }],
    new Date().toISOString());
  assert.equal((await getVerification(db, 'lead', id)).evidence.some(row => row.source === 'wikidata'), true);
  for (const edit of [{ country: 'MX' }, { youtube_url: 'https://www.youtube.com/@artist' },
    { links: 'https://musicbrainz.org/artist/46f0f4cd-8aab-4b33-b698-f459faf64190' }, { artist: 'Renamed Artist' }]) {
    await request(`leads/${id}`, 'PATCH', edit);
    const { evidence } = await getVerification(db, 'lead', id);
    assert.equal(evidence.some(row => row.source === 'wikidata'), false);
    assert.equal(evidence.some(row => row.field === 'artist_major_label'), !edit.links && !edit.artist);
    assert.equal(evidence.some(row => row.field === 'artist_player_label' && row.source === 'youtube'), Boolean(edit.country));
    assert.equal(evidence.find(row => row.field === 'artist_player_label' && row.source === 'manual_artist')?.value, 'Sony Music');
  }
  assert.ok(JSON.parse(score().icp_reasons).includes('out_of_icp'));
  await request(`leads/${id}/artist-players`, 'PATCH', { label: '' });
  await addVerificationEvidence(db, 'lead', id, [{ field: 'artist_major_label', value: 'Sony Music',
    source: 'musicbrainz', url: profile, method: 'measured' }], new Date().toISOString());
  await request(`leads/${id}/artist-players`, 'PATCH', { distributor: 'ONErpm', distributor_url: 'https://example.com/distributor' });
  assert.equal(score().icp_score, 0);
  await request(`leads/${id}`, 'PATCH', { artist: 'Another Artist' });
  assert.ok(score().icp_score > 0);
  assert.ok(!JSON.parse(score().icp_reasons).includes('out_of_icp'));
  assert.ok(!(await getVerification(db, 'lead', id)).evidence.some(row => row.field === 'artist_player_label'));
});

test('artist player research records a MusicBrainz profile 404 and continues without retrying it on resume', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const profiles = ['5b11f4ce-a62d-471e-81fc-a69a8278c7da', '46f0f4cd-8aab-4b33-b698-f459faf64190'];
  const insert = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES (?, ?, '', '', 'BR', '', '', '', ?, '', 1, '', 'prospecting')`);
  profiles.forEach((id, i) => insert.run('Artist ' + i, 'Artist ' + i, 'https://musicbrainz.org/artist/' + id));
  const calls = [];
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, wait: async () => {},
    request: async input => {
      const id = new URL(input).pathname.split('/').at(-1);
      calls.push(id);
      return id === profiles[0] ? new Response(null, { status: 404 }) :
        Response.json({ relations: [{ type: 'recording contract', label: { name: 'Mainstreet Records' } }] });
    } });
  const read = fn => fn(db), write = fn => fn(db);
  const verifier = createVerification({ read, write, adapters });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier });
  const options = { read, research, sources: ['musicbrainz'], apply: true, wait: async () => {} };
  assert.deepEqual((await researchPlayers(options)).results.musicbrainz.outcomes, { not_found: 1, found: 1 });
  assert.equal((await researchPlayers(options)).results.musicbrainz.plan.cached, 2);
  assert.deepEqual(calls, profiles);
  const { id } = db.prepare("SELECT id FROM leads WHERE artist = 'Artist 0'").get();
  db.prepare('UPDATE leads SET links = ? WHERE id = ?').run('https://musicbrainz.org/artist/' + profiles[1], id);
  assert.deepEqual((await researchPlayers(options)).results.musicbrainz.outcomes, { found: 1 });
  assert.deepEqual(calls, [...profiles, profiles[1]]);
  assert.equal((await getVerification(db, 'lead', id)).evidence.find(row => row.field === 'artist_player_label')?.value, 'Mainstreet Records');
});

test('player batch records a missing Topic playlist and resumes only the MusicBrainz lead deferred by 503', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  let clock = Date.UTC(2026, 1, 1);
  const first = '5b11f4ce-a62d-471e-81fc-a69a8278c7da', second = '46f0f4cd-8aab-4b33-b698-f459faf64190';
  const insert = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES (?, ?, '', '', 'BR', '', '', '', ?, '', 1, '', 'prospecting')`);
  for (const [i, id] of [first, second].entries()) insert.run('Artist ' + i, 'Artist ' + i, 'https://musicbrainz.org/artist/' + id);
  const calls = [];
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture', YOUTUBE_API_KEY: 'fixture' },
    now: () => clock, wait: async () => {}, request: async input => {
      const url = new URL(input);
      if (url.pathname.endsWith('/search')) return Response.json({ items: [{ id: { channelId: 'UC' + 'a'.repeat(22) },
        snippet: { title: url.searchParams.get('q') + ' - Topic' } }] });
      if (url.pathname.endsWith('/playlistItems')) {
        calls.push('topic');
        return calls.filter(call => call === 'topic').length === 1 ? new Response(null, { status: 404 }) : Response.json({ items: [{
          snippet: { resourceId: { videoId: 'abcdefghijk' }, description: '℗ 2026 Independent Records' },
        }] });
      }
      const id = url.pathname.split('/').at(-1);
      calls.push(id);
      if (id === first && calls.filter(call => call === first).length === 1)
        return new Response(null, { status: 503, headers: { 'Retry-After': '600' } });
      return Response.json({ relations: [{ type: 'recording contract', label: { name: 'Mainstreet Records' } }] });
    } });
  const read = fn => fn(db), write = fn => fn(db);
  const verifier = createVerification({ read, write, adapters });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, now: () => clock });
  const options = { read, research, sources: ['youtube', 'musicbrainz'], apply: true, wait: async () => {} };
  const batch = await researchPlayers(options);
  assert.deepEqual(batch.results.youtube.outcomes, { not_found: 1, found: 1 });
  assert.deepEqual(batch.results.musicbrainz.outcomes, { deferred: 1, found: 1 });
  assert.deepEqual((await researchPlayers(options)).results.musicbrainz.plan, { deferred: 1, cached: 1 });
  assert.equal(await research.retryDue(), undefined);
  clock += 600000;
  assert.equal((await research.retryDue()).status, 'found');
  assert.deepEqual(calls, ['topic', 'topic', first, second, first]);
});

test('Spotify market-matched release credits defer on Retry-After, cache the token and preserve manual labels', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES (?, ?, '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`);
  const { id } = insert.get('Ajaxx', 'Ajaxx');
  const { id: ambiguous } = insert.get('Namesake', 'Namesake');
  const { id: unconfirmed } = insert.get('Unconfirmed', 'Unconfirmed');
  const artist = 'a'.repeat(22), album = 'b'.repeat(22), foreign = 'f'.repeat(22);
  const mbid = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  db.prepare('UPDATE leads SET links = ? WHERE id = ?').run('https://musicbrainz.org/artist/' + mbid, id);
  let clock = 60000, blocked = true, requests = 0, tokens = 0;
  const adapters = createVerificationSources({ env: { SPOTIFY_CLIENT_ID: 'fixture', SPOTIFY_CLIENT_SECRET: 'fixture',
    MUSICBRAINZ_USER_AGENT: 'fixture' },
    now: () => clock, wait: async () => {}, request: async input => {
      requests++;
      const url = new URL(input);
      if (url.pathname === '/api/token') { tokens++; return Response.json({ access_token: 'fixture', expires_in: 3600 }); }
      if (url.hostname === 'musicbrainz.org') {
        assert.equal(url.pathname, '/ws/2/artist/' + mbid);
        assert.equal(url.searchParams.get('inc'), 'url-rels');
        return Response.json({ id: mbid, name: 'Ajaxx', relations: [{ url: { resource: 'https://open.spotify.com/artist/' + artist } }] });
      }
      assert.equal(url.searchParams.get('market'), 'BR');
      if (url.pathname === '/v1/search') {
        if (blocked) { blocked = false; return new Response(null, { status: 429, headers: { 'Retry-After': '120' } }); }
        const q = url.searchParams.get('q');
        return Response.json({ artists: { items: q === 'Namesake' || q === 'Ajaxx' && clock > 180000
          ? [{ id: foreign, name: q }, { id: artist, name: q }]
          : [{ id: foreign, name: q + ' Tribute' }, { id: artist, name: q === 'Ajaxx' ? 'Ájaxx' : q,
            followers: null, popularity: null, genres: null }] } });
      }
      const artists = [{ id: artist }];
      if (url.pathname === '/v1/artists/' + artist + '/albums') return Response.json({ items: [
        { id: foreign, artists, available_markets: ['US'] }, { id: album, artists, available_markets: ['BR'] },
      ] });
      assert.equal(url.pathname, '/v1/albums/' + album);
      return Response.json({ id: album, artists, label: 'MNT Records',
        copyrights: [{ type: 'P', text: '℗ 2026 MNT Records. Distributed by Believe Music' }, { type: 'C', text: '2026 MNT Records' }] });
    } });
  const read = fn => fn(db), write = fn => fn(db);
  const verifier = createVerification({ read, write, adapters, now: () => clock });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, now: () => clock });
  assert.deepEqual(await research.run(id, 'spotify'), { status: 'deferred', error: 'HTTP 429', nextAttempt: 180000 });
  assert.equal((await research.run(id, 'spotify')).status, 'deferred');
  assert.equal(await research.retryDue(), undefined);
  assert.equal(requests, 2);
  clock = 180000;
  assert.equal((await research.retryDue()).status, 'found');
  const players = async () => artistPlayers({}, (await getVerification(db, 'lead', id)).evidence);
  assert.equal((await players()).label.value, 'MNT Records');
  assert.equal((await players()).distributor.value, 'Believe Music');
  assert.match((await players()).copyright.value, /℗ 2026.*© 2026/);
  assert.equal((await players()).spotify.url, 'https://open.spotify.com/artist/' + artist);
  assert.equal((await players()).possibleB2b, true);
  await saveArtistPlayers(db, { id }, { label: 'Manual Records', label_url: 'https://example.com/label' }, new Date(clock).toISOString());
  assert.equal((await players()).label.value, 'Manual Records');
  assert.equal((await research.run(id, 'spotify')).status, 'cached');
  assert.equal((await research.run(ambiguous, 'spotify')).status, 'ambiguous');
  assert.equal((await research.run(ambiguous, 'spotify')).status, 'cached');
  assert.equal(requests, 7);
  assert.equal(tokens, 1);
  await addVerificationEvidence(db, 'lead', unconfirmed, [{ source: 'musicbrainz', field: 'artist_player_label',
    value: 'Verified Label', url: 'https://musicbrainz.org/artist/example', method: 'listed' }], new Date(clock).toISOString());
  assert.equal((await research.run(unconfirmed, 'spotify')).status, 'ambiguous');
  assert.equal(artistPlayers({}, (await getVerification(db, 'lead', unconfirmed)).evidence).label.value, 'Verified Label');
  db.prepare('UPDATE leads SET spotify_url = ? WHERE id = ?').run('https://open.spotify.com/artist/' + artist, unconfirmed);
  assert.equal((await research.run(unconfirmed, 'spotify')).status, 'found');
  const { id: afterEnable } = insert.get('Ajaxx (second lead)', 'Ajaxx');
  db.prepare('UPDATE leads SET links = ? WHERE id = ?').run('https://musicbrainz.org/artist/' + mbid, afterEnable);
  await verifier.configure('musicbrainz', false, 100);
  assert.equal((await research.run(afterEnable, 'spotify')).status, 'ambiguous');
  assert.equal((await research.run(afterEnable, 'spotify')).status, 'cached');
  await verifier.configure('musicbrainz', true, 100);
  assert.equal((await research.run(afterEnable, 'spotify')).status, 'found');
  clock++;
  const { id: corroboratedNamesake } = insert.get('Ajaxx (third lead)', 'Ajaxx');
  db.prepare('UPDATE leads SET links = ? WHERE id = ?').run('https://musicbrainz.org/artist/' + mbid, corroboratedNamesake);
  assert.equal((await research.run(corroboratedNamesake, 'spotify')).status, 'found');
  const matched = artistPlayers({}, (await getVerification(db, 'lead', corroboratedNamesake)).evidence);
  assert.equal(matched.spotify.url, 'https://open.spotify.com/artist/' + artist);
});

test('Spotify resolves exact namesakes through a market-matched YouTube and MusicBrainz link, never reach alone', async () => {
  const id = 'a'.repeat(22), other = 'b'.repeat(22), third = 'c'.repeat(22);
  const mbid = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const youtube = 'https://www.youtube.com/channel/UC' + 'a'.repeat(22);
  const subject = { artist: 'Same Name', country: 'BR', youtube_url: youtube };
  let profileCountry = 'BR', link = true, followers = 500, multipleLinks = false;
  const { spotify } = createVerificationSources({ env: { SPOTIFY_CLIENT_ID: 'fixture', SPOTIFY_CLIENT_SECRET: 'fixture',
    MUSICBRAINZ_USER_AGENT: 'fixture' }, wait: async () => {}, request: async raw => {
    const url = new URL(raw);
    if (url.pathname === '/api/token') return Response.json({ access_token: 'fixture', expires_in: 3600 });
    if (url.pathname === '/v1/search') {
      assert.equal(url.searchParams.get('market'), 'BR');
      return Response.json({ artists: { items: [[id, followers], [other, 50], [third, 2_000_000]]
        .map(([id, total]) => ({ id, name: subject.artist, followers: total === null ? null : { total } })) } });
    }
    if (url.pathname === '/ws/2/artist') {
      assert.match(url.searchParams.get('query'), /country:BR$/);
      return Response.json({ artists: [{ id: mbid, name: subject.artist, country: 'BR' }] });
    }
    assert.equal(url.pathname, '/ws/2/artist/' + mbid);
    const urls = ['https://open.spotify.com/artist/' + id];
    if (multipleLinks) urls.push('https://open.spotify.com/artist/' + other);
    if (link) urls.push(youtube);
    return Response.json({ id: mbid, name: subject.artist, country: profileCountry, relations: urls.map(resource => ({ url: { resource } })) });
  } });
  const resolve = () => resolveVerification(spotify, subject, async () => true, { useMusicBrainz: true });
  assert.equal((await resolve()).identity.id, id);
  multipleLinks = true;
  assert.equal((await resolve()).identity.id, id);
  followers = null;
  assert.deepEqual(await resolve(), { status: 'ambiguous' });
  multipleLinks = false;
  profileCountry = 'MX';
  assert.deepEqual(await resolve(), { status: 'ambiguous' });
  profileCountry = 'BR';
  link = false;
  assert.deepEqual(await resolve(), { status: 'ambiguous' });
  assert.deepEqual(await resolveVerification(spotify, subject, async () => true), { status: 'ambiguous' });
});

test('BDR independent-label flag rejects regional majors without treating a Spotify release as a current deal', () => {
  const lead = { id: 1, artist: 'Fixture Artist' };
  const label = { field: 'artist_player_label', source: 'spotify', method: 'listed' };
  for (const value of ['Universal Music Ltda.', 'Universal Music Ltda. (S&D)', 'WM Brazil Ltda.',
    'Warner Music Brasil', 'Sony Music Entertainment Brasil', 'Som Livre', 'BMG Rights Management (Brazil) Ltda.']) {
    const item = { ...label, value };
    assert.equal(artistPlayers(lead, [item]).possibleB2b, false, value);
    assert.equal(scoringSignal(lead, undefined, [item]).excludedArtist, undefined, value);
  }
  assert.equal(artistPlayers(lead, [{ ...label, value: 'Independent Music' }]).possibleB2b, true);
});

test('Topic daily budget failures persist and resume only at the next UTC window', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES ('Topic Artist', 'Topic Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`).get();
  let clock = 86399000, calls = 0;
  const read = fn => fn(db), write = fn => fn(db);
  const adapters = { youtube: { available: true, topicCredits: async () => {
    calls++;
    if (clock < 86400000) throw new Error('budget');
    return [];
  } } };
  const verifier = createVerification({ read, write, adapters, now: () => clock });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, now: () => clock });
  assert.deepEqual(await research.run(id, 'youtube'), { status: 'deferred', error: 'budget', nextAttempt: 86400000 });
  assert.equal(await research.retryDue(), undefined);
  clock = 86400000;
  assert.equal((await research.retryDue()).status, 'not_found');
  assert.equal(calls, 2);
});

test('Wikidata uses exact market-matched artist identity and caches cited role, label and publisher', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES ('Private Name', 'Example Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`).get();
  const claim = id => [{ mainsnak: { datavalue: { value: { id } } } }];
  const datedClaim = (id, dates) => ({ ...claim(id)[0], qualifiers: Object.fromEntries(Object.entries(dates)
    .map(([field, day]) => [field, [{ datavalue: { value: { time: '+' + day + 'T00:00:00Z' } } }]])) });
  let calls = 0;
  const wikidata = createWikidataArtist({ now: () => Date.UTC(2026, 5, 1), request: async input => {
    calls++;
    const params = new URL(input).searchParams;
    if (params.get('action') === 'wbsearchentities') {
      if (params.get('search') === 'Example Alias') return Response.json({ search: [] });
      assert.equal(params.get('search'), 'Example Artist');
      return Response.json({ search: ['Q1', 'Q2'].map(id => ({ id, label: 'Example Artist' })) });
    }
    if (params.get('action') === 'query') {
      assert.equal(new URL(input).hostname, 'pt.wikipedia.org');
      assert.equal(params.get('titles'), 'Example Alias');
      return Response.json({ query: { pages: { 1: { pageprops: { wikibase_item: 'Q1' } } } } });
    }
    if (params.get('props') === 'claims') return Response.json({ entities: {
      Q1: { id: 'Q1', claims: { P27: claim('Q155'), P106: claim('Q183945'),
        P264: [datedClaim('Q3', { P580: '2026-06-01', P582: '2026-06-02' }), datedClaim('Q5', { P580: '2026-06-02' })],
        P123: [...claim('Q4'), datedClaim('Q6', { P582: '2026-06-01' }), datedClaim('Q7', { P582: '2026-05-31' })] } },
      Q2: { id: 'Q2', claims: { P27: claim('Q96'), P106: claim('Q183945'), P264: claim('Q5') } },
    } });
    assert.equal(params.get('ids'), 'Q3|Q4');
    return Response.json({ entities: {
      Q3: { labels: { pt: { value: 'Mainstreet Records' } } }, Q4: { labels: { en: { value: 'Fixture Publishing' } } },
    } });
  } });
  const read = fn => fn(db), write = fn => fn(db), adapters = {};
  const verifier = createVerification({ read, write, adapters, currentWeights: async () => ({ version: 0, weights: initialWeights }) });
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, wikidata,
    lookupArtist: () => assert.fail('complete public evidence must not call Gemini') });
  assert.equal((await research.run(id, 'wikidata')).status, 'found');
  assert.equal((await research.run(id, 'wikidata')).status, 'cached');
  assert.equal((await research.run(id, 'gemini_search', { fallback: true })).status, 'not_needed');
  const selected = artistPlayers(db.prepare('SELECT * FROM leads WHERE id = ?').get(id), (await getVerification(db, 'lead', id)).evidence);
  assert.equal(selected.role.value, 'producer');
  assert.equal(selected.label.value, 'Mainstreet Records');
  assert.equal(selected.publisher.value, 'Fixture Publishing');
  assert.equal(selected.label.url, 'https://www.wikidata.org/wiki/Q1');
  assert.equal(calls, 3);
  assert.equal((await wikidata('Example Alias', 'BR')).find(item => item.field === 'artist_player_label').value, 'Mainstreet Records');
  assert.equal(calls, 7);
});

test('concurrent Wikidata holders are retained and a major still excludes after evidence is saved', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const claims = (...ids) => ids.map(id => ({ mainsnak: { datavalue: { value: { id } } } }));
  const wikidata = createWikidataArtist({ request: async input => {
    const params = new URL(input).searchParams;
    if (params.get('action') === 'wbsearchentities') return Response.json({ search: [{ id: 'Q1', label: 'Fixture' }] });
    if (params.get('props') === 'claims') return Response.json({ entities: { Q1: { id: 'Q1', claims: {
      P27: claims('Q155'), P106: claims('Q639669'), P264: claims('Q2', 'Q3'), P123: claims('Q4', 'Q5'),
    } } } });
    return Response.json({ entities: Object.fromEntries(Object.entries({
      Q2: 'WM Brazil', Q3: 'Indie Records', Q4: 'First Publishing', Q5: 'Second Publishing',
    }).map(([id, value]) => [id, { labels: { en: { value } } }])) });
  } });
  const candidate = { artist: 'Fixture', country: 'BR' };
  const evidence = await wikidata(candidate.artist, candidate.country);
  await addVerificationEvidence(db, 'bdr', 'fixture', evidence.map(item => ({ ...item, source: 'wikidata' })), '2026-01-01');
  const history = (await getVerification(db, 'bdr', 'fixture', true)).evidence;
  assert.deepEqual(history.filter(row => row.field === 'artist_player_label').map(row => row.value).sort(), ['Indie Records', 'WM Brazil']);
  assert.deepEqual(history.filter(row => row.field === 'artist_player_publisher').map(row => row.value).sort(), ['First Publishing', 'Second Publishing']);
  const latest = (await getVerification(db, 'bdr', 'fixture')).evidence;
  assert.equal(latest.find(row => row.field === 'artist_major_label')?.value, 'WM Brazil');
  assert.equal(scoringSignal(candidate, undefined, latest).excludedArtist, true);
});

test('artist research skips administratively disabled sources before checking Gemini eligibility', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
    VALUES ('Artist', 'Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`).get();
  const unexpected = () => assert.fail('disabled source was called');
  const adapters = { youtube: { available: true, topicCredits: unexpected },
    musicbrainz: { available: true, artistLabelCredits: unexpected } };
  const read = work => work(db), write = read;
  const verifier = createVerification({ read, write, adapters });
  for (const source of Object.keys(adapters)) await verifier.configure(source, false, 100);
  const seen = [];
  const research = createArtistPlayerResearch({ read, write, adapters, verifier,
    wikidata: async () => { seen.push('wikidata'); return []; }, lookupArtist: async () => { seen.push('gemini'); } });
  assert.equal((await research.run(id, 'youtube')).status, 'disabled');
  assert.equal((await research.run(id, 'musicbrainz')).status, 'disabled');
  assert.equal((await research.run(id, 'wikidata')).status, 'not_found');
  assert.equal((await research.run(id, 'gemini_search', { fallback: true })).status, 'not_found');
  assert.deepEqual(seen, ['wikidata', 'gemini']);
});

test('Gemini retry skips a deferred lead waiting for the newly linked YouTube channel', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  let clock = 1000;
  const insert = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
    VALUES (?, ?, '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`);
  const first = insert.get('First Artist', 'First Artist').id;
  const second = insert.get('Second Artist', 'Second Artist').id;
  const adapters = { youtube: { available: true, topicCredits: async () => [] } };
  const read = work => work(db), write = read;
  const verifier = createVerification({ read, write, adapters });
  const calls = [];
  const research = createArtistPlayerResearch({ read, write, adapters, verifier, now: () => clock, lookupArtist: async artist => {
    calls.push(artist);
    if (clock < 3000) throw new ProviderDeferred('Gemini HTTP 429', clock + 1000);
  } });
  for (const id of [first, second]) {
    assert.equal((await research.run(id, 'youtube')).status, 'not_found');
    assert.equal((await research.run(id, 'gemini_search', { fallback: true })).status, 'deferred');
    clock++;
  }
  db.prepare("UPDATE leads SET youtube_url = 'https://www.youtube.com/@new' WHERE id = ?").run(first);
  clock = 3000;
  assert.equal((await research.retryDue()).status, 'not_found');
  assert.deepEqual(calls, ['First Artist', 'Second Artist', 'Second Artist']);
  assert.equal((await research.run(first, 'youtube')).status, 'not_found');
  assert.equal((await research.retryDue()).status, 'not_found');
  assert.equal(calls.at(-1), 'First Artist');
});

test('reverting an artist rename restores researched player evidence without another model call', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const { id } = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source,
    rep, notes, stage) VALUES ('Private Name', 'Original Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'prospecting') RETURNING id`).get();
  let calls = 0;
  const lookupArtist = async () => {
    calls++;
    const text = 'label: Mainstreet Records';
    return { content: { parts: [{ text }] }, groundingMetadata: {
      groundingChunks: [{ web: { uri: 'https://example.com/artist' } }],
      groundingSupports: [{ segment: { text }, groundingChunkIndices: [0] }],
    } };
  };
  const read = fn => fn(db), write = fn => fn(db);
  const research = createArtistPlayerResearch({ read, write, adapters: {}, lookupArtist });
  assert.equal((await research.run(id, 'gemini_search')).status, 'found');
  for (const name of ['New Artist', 'Original Artist']) {
    db.prepare('UPDATE leads SET artist = ? WHERE id = ?').run(name, id);
    await detachArtistPlayerEvidence(db, id);
  }
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  const players = async () => artistPlayers(lead, (await getVerification(db, 'lead', id)).evidence);
  assert.equal((await players()).label, null);
  assert.equal(await research.preview(db, lead, 'gemini_search', true), 'ready');
  assert.deepEqual(await research.run(id, 'gemini_search'), { status: 'restored' });
  assert.equal((await players()).label.value, 'Mainstreet Records');
  assert.equal((await research.run(id, 'gemini_search')).status, 'cached');
  assert.equal(calls, 1);
});

test('a missing saved MusicBrainz profile does not block later leads or repeat on batch resume', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const removed = '11111111-1111-4111-8111-111111111111';
  const available = '22222222-2222-4222-8222-222222222222';
  for (const [id, mbid] of [[501, removed], [502, available]]) {
    db.prepare(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, is_demo)
      VALUES (?, 'Name', 'Public Artist', '', '', 'BR', '', '', '', ?, '', 1, '', 'new', 0)`)
      .run(id, 'https://musicbrainz.org/artist/' + mbid);
  }
  const now = () => Date.UTC(2026, 11, 15);
  const read = fn => fn(db);
  const calls = [];
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'test' }, now, wait: async () => {},
    request: async input => {
      const path = new URL(input).pathname;
      calls.push(path);
      if (path.endsWith(removed)) return new Response(null, { status: 404 });
      if (path.endsWith(available)) return Response.json({ relations: [] });
      return Response.json({ 'release-group-count': 1, 'release-groups': [{ 'first-release-date': '2011' }] });
    } });
  const agent = createVerification({ read, write: read, adapters, now,
    currentWeights: async () => ({ version: 0, weights: initialWeights }) });
  const options = { read, agent, since: new Date(now()).toISOString(), apply: true, wait: async () => {} };
  const result = await reverifyLeads(options);
  assert.deepEqual(result.providers.musicbrainz.outcomes, { unavailable: 1, verified: 1 });
  const missing = await getVerification(db, 'lead', 501);
  assert.equal(missing.jobs[0].status, 'unavailable');
  assert.equal(missing.jobs[0].error, 'HTTP 404');
  assert.deepEqual(missing.evidence, []);
  assert.equal((await getVerification(db, 'lead', 502)).jobs[0].status, 'verified');
  const count = calls.length;
  assert.equal((await reverifyLeads(options)).providers.musicbrainz.alreadyChecked, 2);
  assert.equal(calls.length, count);
});

test('verification only refreshes agent-owned values, even when manual values matched earlier evidence', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, youtube_views)
    VALUES (1, 'One', 'One', '', '', '', '', '', '', '', '', 1, '', 'new', 100),
           (2, 'Two', 'Two', '', '', '', '', '', '', '', '', 1, '', 'new', NULL)`);
  db.prepare('UPDATE leads SET icp_reasons = ? WHERE id = 2').run(JSON.stringify(['Obsolete verification reason']));
  db.prepare('INSERT INTO content_translations VALUES (?, ?, ?)')
    .run(createHash('sha256').update('Obsolete verification reason').digest('hex'), 'en', 'Obsolete verification reason');
  let now = Date.UTC(2026, 0, 1), views = 100;
  const agent = createVerification({ read: fn => fn(db), write: fn => fn(db), now: () => now,
    currentWeights: async () => ({ version: 0, weights: initialWeights }), afterChange() {},
    adapters: { youtube: { available: true, linked: () => ({ id: 'channel' }), fetch: async () =>
      [{ field: 'youtube_views', value: views, url: 'https://www.youtube.com/@artist', method: 'measured' }] } },
  });
  const values = () => db.prepare('SELECT youtube_views, verification_owners FROM leads ORDER BY id').all().map(row => ({ ...row }));
  await agent.tick();
  await agent.tick();
  const agentOwned = '{"youtube_views":"youtube"}';
  assert.deepEqual(values(), [{ youtube_views: 100, verification_owners: null }, { youtube_views: 100, verification_owners: agentOwned }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM content_translations').get().n, 0);
  now += 8 * 86400000;
  views = 200;
  await agent.tick();
  await agent.tick();
  assert.deepEqual(values(), [{ youtube_views: 100, verification_owners: null }, { youtube_views: 200, verification_owners: agentOwned }]);
});

test('chat usage is per account and cannot spend the worker half of a provider budget', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.prepare("INSERT INTO users (id, name, role) VALUES (2, 'Partner', 'partner')").run();
  let now = Date.UTC(2026, 0, 1);
  const agent = createVerification({ write: fn => fn(db), now: () => now });
  const partner = { id: 2, role: 'partner' }, staff = { id: 1, role: 'admin' };
  await agent.configure('youtube', true, 1000);
  assert.equal(await agent.spend('youtube', 300, partner), true);
  assert.equal(await agent.spend('spotify', 1, partner), false);
  assert.equal(await agent.spend('youtube', 200, staff), true);
  assert.equal(await agent.spend('youtube', 1, staff), false);
  assert.equal(await agent.spend('youtube', 500), true);
  assert.equal(await agent.spend('youtube', 1), false);
  now += 86400000;
  assert.equal(await agent.spend('youtube', 500, staff), true);
  assert.equal(await agent.spend('youtube', 200, partner, 1), false);
  assert.equal(await agent.spend('spotify', 200, partner), true);
  await agent.configure('youtube', true, 1500);
  assert.equal(await agent.spend('youtube', 100, partner, 1), false);
  assert.equal(await agent.spend('youtube', 99, partner, 1), true);
  assert.equal(await agent.spend('youtube', 1, partner), true);
});

test('no upcoming US shows clears an agent estimate and removes it from ICP without clearing manual values', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, us_potential)
    VALUES (1, 'One', 'One', '', '', '', '', '', '', '', '', 1, '', 'new', 'medium'),
           (2, 'Two', 'Two', '', '', '', '', '', '', '', '', 1, '', 'new', NULL)`);
  let now = Date.UTC(2026, 0, 1), events = [{ venue: { country: 'United States' } }];
  const adapters = createVerificationSources({ env: { BANDSINTOWN_APP_ID: 'test' }, request: async url =>
    Response.json(new URL(url).pathname.endsWith('/events') ? events : { name: new URL(url).pathname.split('/').at(-1) }) });
  const agent = createVerification({ read: fn => fn(db), write: fn => fn(db), now: () => now,
    currentWeights: async () => ({ version: 0, weights: initialWeights }), afterChange() {}, adapters });
  const lead = id => db.prepare('SELECT us_potential, icp_score FROM leads WHERE id = ?').get(id);
  await agent.tick();
  await agent.tick();
  assert.equal(lead(2).us_potential, 'medium');
  assert.ok(lead(2).icp_score > 0);
  now += 8 * 86400000;
  events = [];
  await agent.tick();
  await agent.tick();
  assert.equal(lead(1).us_potential, 'medium');
  assert.equal(lead(2).us_potential, null);
  assert.equal(lead(2).icp_score, null);
  assert.equal(db.prepare("SELECT value FROM verification_evidence WHERE target = '2' AND field = 'us_potential' ORDER BY verified_at DESC LIMIT 1").get().value, 'null');
});

test('public adapters account for quota and do not substitute for missing ICP metrics', async () => {
  assert.ok(Object.values(createVerificationSources({ env: {} })).every(adapter => !adapter.available));
  let clock = Date.UTC(2026, 0, 1);
  const mbCalls = [], spending = [];
  const adapters = createVerificationSources({
    env: { YOUTUBE_API_KEY: 'test', SPOTIFY_CLIENT_ID: 'test', SPOTIFY_CLIENT_SECRET: 'test',
      MUSICBRAINZ_USER_AGENT: 'HandaTest/1.0 (ops@example.test)', LASTFM_API_KEY: 'test', BANDSINTOWN_APP_ID: 'test' },
    now: () => clock, wait: async ms => { clock += ms; },
    request: async (input, options) => {
      const url = new URL(input);
      if (url.hostname === 'www.googleapis.com') return Response.json(url.pathname.endsWith('/search') ?
        { items: [{ id: { channelId: 'channel' }, snippet: { title: 'Artist', thumbnails: { default: { url: 'https://yt3.ggpht.com/channel' } } } }] } :
        { items: [{ id: 'channel', statistics: { viewCount: '5200', subscriberCount: '50' } }] });
      if (url.hostname === 'accounts.spotify.com') return Response.json({ access_token: 'test' });
      if (url.hostname === 'api.spotify.com') return Response.json({ followers: { total: 42 }, popularity: 54, genres: ['mpb'] });
      if (url.hostname === 'musicbrainz.org') {
        assert.equal(options.headers['User-Agent'], `HandaCRM/${pkg.version} (ops@example.test)`);
        mbCalls.push(clock);
        return Response.json(url.pathname.endsWith('release-group') ?
          { 'release-group-count': 2, 'release-groups': [{ 'first-release-date': '2013' }, { 'first-release-date': '2015-01' }] } :
          { relations: [{ type: 'composer', work: { id: 'work' } }] });
      }
      if (url.hostname === 'ws.audioscrobbler.com') return Response.json({ artist: { stats: { listeners: '20' } } });
      assert.equal(url.searchParams.get('date'), 'upcoming');
      return Response.json([{ venue: { country: 'United States' } }, { venue: { country: 'Brasil' } }]);
    },
  });
  const spend = async (name, units) => { spending.push([name, units]); return true; };
  const [youtube] = await adapters.youtube.search('Artist', spend);
  assert.deepEqual((await adapters.youtube.fetch(youtube, spend)).map(item => item.value), [5200, 50]);
  assert.deepEqual(spending.slice(0, 2), [['youtube', 100], ['youtube', 1]]);
  const [preview] = await adapters.youtube.search('Artist', spend, { preview: true });
  assert.equal(preview.thumbnail, 'https://yt3.ggpht.com/channel');
  assert.equal(preview.subscribers, 50);
  assert.deepEqual(spending.slice(2, 4), [['youtube', 100], ['youtube', 1]]);
  const identity = { id: 'artist', url: 'https://example.test/artist' };
  assert.deepEqual((await adapters.spotify.fetch(identity, spend)).map(item => item.field),
    ['spotify_followers', 'spotify_popularity', 'spotify_genres']);
  assert.deepEqual((await adapters.musicbrainz.fetch(identity, spend)).map(item => item.value), [2, 2013, 1]);
  assert.equal(mbCalls[1] - mbCalls[0], 1100);
  assert.equal((await adapters.lastfm.fetch(identity, spend))[0].value, 20);
  assert.deepEqual((await adapters.bandsintown.fetch(identity, spend)).map(item => [item.field, item.value, item.method]),
    [['us_events', 1, 'measured'], ['us_potential', 'medium', 'estimated']]);
  await assert.rejects(adapters.youtube.search('Artist', async () => false), /budget/);
});

test('rights lookup never sends a B2C lead legal name as a fallback', async () => {
  const requests = [];
  const { musicbrainz } = createVerificationSources({
    request: async input => {
      requests.push(String(input));
      return Response.json({ artists: [], labels: [] });
    },
  });
  const lead = { name: 'Private Legal Name', artist: '', country: 'BR' };
  assert.deepEqual(await musicbrainz.rightsLookup(lead, async () => true), []);
  assert.deepEqual(requests, []);
});

test('MusicBrainz worker uses the saved artist MBID instead of searching the stage name', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const id = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const link = 'https://musicbrainz.org/artist/' + id;
  db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage)
    VALUES ('Private Legal Name', 'Stage Name', '', '', 'BR', '', '', '', ?, '', 1, '', 'new')`).run(link);
  let clock = Date.UTC(2026, 0, 1);
  const requests = [];
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' }, now: () => clock,
    wait: async ms => { clock += ms; },
    request: async input => {
      const url = new URL(input);
      requests.push(url.pathname);
      if (url.pathname.endsWith('/artist')) return Response.json({ artists: [] });
      if (url.pathname.endsWith('/release-group')) return Response.json({ 'release-group-count': 0 });
      return Response.json({ ipis: ['00000000001'] });
    },
  });
  const agent = createVerification({ adapters, read: fn => fn(db), write: fn => fn(db), now: () => clock });
  assert.equal(await agent.tick(), true);
  assert.deepEqual(requests, ['/ws/2/release-group', '/ws/2/artist/' + id]);
  assert.equal((await getVerification(db, 'lead', 1)).evidence.find(row => row.field === 'musicbrainz_rights')?.url, link);
});

test('a successful MusicBrainz refresh clears ended major affiliations and rescoring uses the latest evidence', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const id = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const url = 'https://musicbrainz.org/artist/' + id;
  db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes,
    stage, youtube_views, us_potential) VALUES ('Indie Artist', 'Indie Artist', '', '', 'BR', '', '', '', ?, '', 1, '', 'new', 500000000, 'high')`).run(url);
  let clock = Date.UTC(2026, 0, 1), unavailable = false;
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'fixture' },
    now: () => clock, wait: async ms => { clock += ms; },
    request: async input => {
      if (new URL(input).pathname.endsWith('/release-group')) return Response.json({ 'release-group-count': 0 });
      if (unavailable) return new Response(null, { status: 404 });
      return Response.json({ relations: [
        { type: 'recording contract', end: '2026-01-10', ended: true, label: { name: 'Sony Music' } },
        { type: 'publishing', end: '2026-01-09', label: { name: 'Universal Music Publishing Group' } },
      ] });
    },
  });
  const agent = createVerification({ adapters, read: fn => fn(db), write: fn => fn(db), now: () => clock,
    currentWeights: async () => ({ weights: initialWeights, version: 0 }), afterChange() {} });
  const score = () => db.prepare('SELECT icp_score FROM leads WHERE id = 1').get().icp_score;
  await agent.tick();
  assert.equal(score(), 0);
  unavailable = true;
  clock += 8 * 86400000;
  await agent.tick();
  assert.equal(score(), 0);
  assert.equal((await getVerification(db, 'lead', 1)).evidence.find(row => row.field === 'artist_major_label').value, 'Sony Music');
  unavailable = false;
  clock += 86400000;
  await agent.tick();
  assert.ok(score() >= 70);
  const latest = (await getVerification(db, 'lead', 1)).evidence.filter(row => row.field.startsWith('artist_major_'));
  assert.equal(latest.length, 2);
  assert.ok(latest.every(row => row.value === null));
});

test('publisher verification fills and refreshes the scoring field but leaves a manual work count unchanged', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const mbid = '46f0f4cd-8aab-4b33-b698-f459faf64190';
  const link = 'https://musicbrainz.org/label/' + mbid;
  let clock = Date.UTC(2026, 0, 1), workCount = 120;
  for (const [name, count] of [['Verified Publisher', null], ['Manual Publisher', 250]]) {
    const { id } = db.prepare(`INSERT INTO leads
      (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage,
        segment, business_type, publisher_profile, publisher_work_count)
      VALUES (?, '', '', '', 'BR', '', '', '', ?, '', 1, '', 'new', 'b2b', 'catalog_owner', 'publisher', ?) RETURNING id`)
      .get(name, link, count);
    db.prepare(`INSERT INTO verification_jobs (kind, target, source, status, next_at)
      VALUES ('lead', ?, 'musicbrainz', 'queued', ?)`).run(String(id), new Date(clock).toISOString());
  }
  const changes = [];
  let fallbackLookups = 0;
  const agent = createVerification({ now: () => clock, read: fn => fn(db), write: fn => fn(db),
    currentWeights: () => ({ version: 1, weights: initialWeights }), afterChange: job => changes.push(Number(job.target)),
    adapters: { musicbrainz: { available: true, async publisherEvidence(identity) {
      assert.equal(identity.id, mbid);
      return [{ field: 'publisher_work_count', value: workCount, url: link, method: 'measured' }];
    }, async rightsLookup() {
      fallbackLookups++;
      return [];
    } } },
  });
  const lead = name => db.prepare('SELECT * FROM leads WHERE name = ?').get(name);
  await agent.tick();
  await agent.tick();
  const first = lead('Verified Publisher');
  assert.equal(first.publisher_work_count, 120);
  assert.equal(fallbackLookups, 0);
  assert.equal(first.icp_score, scoringResult(scoringSignal(first), initialWeights).score);
  assert.equal(lead('Manual Publisher').publisher_work_count, 250);
  assert.deepEqual(changes, [first.id]);
  assert.equal((await getVerification(db, 'lead', lead('Manual Publisher').id)).evidence[0].value, 120);
  clock += 8 * 86400000;
  workCount = 500;
  await agent.tick();
  await agent.tick();
  const refreshed = lead('Verified Publisher');
  assert.equal(refreshed.publisher_work_count, 500);
  assert.ok(refreshed.icp_score > first.icp_score);
  assert.equal(lead('Manual Publisher').publisher_work_count, 250);
  assert.deepEqual(changes, [first.id, first.id]);
  clock += 8 * 86400000;
  workCount = null;
  await agent.tick();
  await agent.tick();
  const cleared = lead('Verified Publisher');
  assert.equal(cleared.publisher_work_count, null);
  assert.equal(cleared.icp_score, null);
  assert.equal(cleared.verification_owners, null);
  assert.equal(lead('Manual Publisher').publisher_work_count, 250);
  assert.deepEqual(changes, [first.id, first.id, first.id]);
});

test('MusicBrainz artist work relations and label profiles provide budgeted rights evidence', async t => {
  const artist = '5b11f4ce-a62d-471e-81fc-a69a8278c7da', label = '46f0f4cd-8aab-4b33-b698-f459faf64190';
  const artistUrl = 'https://musicbrainz.org/artist/' + artist;
  const labelUrl = 'https://musicbrainz.org/label/' + label;
  const db = openDb(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep,
    notes, stage, segment, business_type, ipi, icp_score)
    VALUES (1, 'Label Fixture', '', '', '', 'BR', '', '', '', '', '', 1, '', 'new', 'b2b', 'label', '00000000099', 74)`);
  let clock = Date.UTC(2026, 0, 1);
  const requestPaths = [];
  const labelProfile = { ipis: ['00000000005'], isnis: ['0000000107280584'],
    relations: [{ url: { resource: 'https://www.youtube.com/@label' } }] };
  const adapters = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'HandaTest/1.0' },
    now: () => clock, wait: async ms => { clock += ms; },
    request: async input => {
      const url = new URL(input);
      requestPaths.push(url.pathname);
      assert.equal(url.hostname, 'musicbrainz.org');
      if (url.pathname.endsWith('/label')) {
        assert.equal(url.searchParams.get('query'), 'label:"Label Fixture" AND country:BR');
        return Response.json({ labels: [{ id: label, name: 'Label Fixture', country: 'BR' }] });
      }
      if (url.pathname.endsWith('/' + label)) return Response.json(labelProfile);
      if (url.pathname.endsWith('/release')) return Response.json({ 'release-count': 20 });
      if (url.pathname.endsWith('/release-group')) return Response.json({ 'release-group-count': 0 });
      assert.match(url.searchParams.get('inc'), /work-rels/);
      return Response.json({ ipis: ['00000000002', '00000000001', '00000000002'], isnis: ['0000000123486830'],
        relations: [
          { type: 'composer', work: { id: 'empty', iswcs: [] } },
          { type: 'writer', work: { id: 'empty', iswcs: [] } },
          { type: 'lyricist', work: { id: 'known', iswcs: ['T-101.690.320-9'] } },
          { type: 'writer', work: { id: 'unknown' } },
        ],
      });
    },
  });
  const agent = createVerification({ adapters, read: fn => fn(db), write: fn => fn(db), now: () => clock });
  const profile = await adapters.musicbrainz.artistProfile({ id: artist }, agent.spend);
  const items = await adapters.musicbrainz.fetch({ id: artist, url: artistUrl }, agent.spend, profile);
  assert.deepEqual(items.find(item => item.field === 'musicbrainz_rights'), {
    field: 'musicbrainz_rights', value: { ipis: ['00000000001', '00000000002'],
      isnis: ['0000000123486830'], worksWithoutIswc: 1, workLinks: 3 }, url: artistUrl, method: 'listed',
  });
  assert.deepEqual(requestPaths, ['/ws/2/artist/' + artist, '/ws/2/release-group']);
  const company = await adapters.musicbrainz.companyEvidence({ id: 'label', name: 'Label Fixture' }, 'BR',
    { linked: async ({ youtube_url }) => youtube_url ? { id: 'label' } : null }, agent.spend);
  assert.equal(company.find(item => item.field === 'musicbrainz_rights').url, labelUrl);
  assert.equal(await agent.tick(), true);
  assert.deepEqual({ ...db.prepare('SELECT ipi, icp_score FROM leads WHERE id = 1').get() }, { ipi: '00000000099', icp_score: 74 });
  const { evidence } = await getVerification(db, 'lead', 1);
  assert.deepEqual(evidence, [{ field: 'musicbrainz_rights', source: 'musicbrainz', value: {
    ipis: ['00000000005'], isnis: ['0000000107280584'], worksWithoutIswc: 0,
  }, url: labelUrl, method: 'listed', verified_at: new Date(clock).toISOString() }]);
  assert.equal(db.prepare("SELECT used FROM agent_sources WHERE source = 'musicbrainz'").get().used, 7);
  assert.equal(await agent.backfillLeadRights(1), false);
  assert.equal((await getVerification(db, 'lead', 1, true)).evidence.length, 1);
});

test('MusicBrainz preserves a confirmed major publisher when only the artist request fits the budget', async () => {
  const artist = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
  const url = 'https://musicbrainz.org/artist/' + artist;
  const { musicbrainz } = createVerificationSources({ request: async request => {
    assert.equal(new URL(request).pathname, '/ws/2/artist/' + artist);
    return Response.json({ relations: [{ type: 'publishing contract', label: { name: 'BMG Rights Management' } }] });
  } });
  let attempts = 0;
  const evidence = await musicbrainz.artistLabelCredits({ artist: 'Fixture', musicbrainz_artist_source_url: url },
    async () => ++attempts === 1, { releaseCredits: true });
  assert.ok(evidence.some(item => item.field === 'artist_major_publisher' && item.value === 'BMG Rights Management'));
  assert.equal(attempts, 1);
});

test('only ICP falls back from Gemini to the configured OpenRouter model', async () => {
  const signals = scoringSignal({ youtube_views: 10000, notes: 'private detail' });
  const llm = createLlm({ gemini: { key: 'test', wait: async () => {}, request: async () => new Response(null, { status: 403 }) },
    openRouter: { key: 'test', model: 'test/hermes', request: async (url, options) => {
      assert.match(url, /openrouter/);
      const body = JSON.parse(options.body);
      assert.equal(body.model, 'test/hermes');
      assert.deepEqual(JSON.parse(body.messages[1].content), { signals, weights: initialWeights });
      return Response.json({ choices: [{ message: { content: '{"score":90,"reasons":["streaming"]}' } }] });
    } } });
  assert.deepEqual(await llm.score(signals, initialWeights), { score: 90, reasons: ['streaming'], model: 'test/hermes' });
  await assert.rejects(llm.audit('redacted meeting', 'playbook'), /Gemini quota cooldown/);
});

test('BDR can reuse a same-name suggestion saved with a YouTube handle or custom URL', () => {
  const candidate = { name: 'Topic Fixture', youtube_url: 'https://www.youtube.com/channel/UC' + 't'.repeat(22) };
  for (const youtube_url of ['https://www.youtube.com/@fixture', 'https://www.youtube.com/c/fixture']) {
    const pending = { name: candidate.name, youtube_url };
    assert.equal(duplicateBdrArtist([pending], candidate), pending);
    assert.equal(duplicateBdrArtist([candidate], pending), candidate);
  }
});

test('scheduler authorization, source controls, Partner chat isolation and evidence handoff', async t => {
  const db = openDb(':memory:');
  const password = 'local test password';
  const hash = hashPassword(password);
  db.prepare("UPDATE users SET email = 'admin@example.test', password_hash = ?, active = 1, must_change = 0 WHERE id = 1").run(hash);
  const insert = db.prepare("INSERT INTO users(name, email, password_hash, role, active, must_change) VALUES (?, ?, ?, 'partner', 1, 0)");
  insert.run('A', 'a@example.test', hash);
  insert.run('B', 'b@example.test', hash);
  const url = 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv';
  const catalogUrl = 'https://musicbrainz.org/artist/catalog';
  const creditLookups = [];
  const verificationAdapters = {
    wikidataArtist: async (name, country) => { creditLookups.push({ name, country }); return []; },
    youtube: { available: true,
      async search(name, spend) {
        if (!await spend('youtube', 100)) throw new Error('budget');
        if (name === 'Topic Fixture') return [{
          source: 'youtube', id: 'topic', name: name + ' - Topic', url: 'https://www.youtube.com/channel/UC' + 't'.repeat(22),
        }];
        if (name.endsWith('Referral') || name === 'Major Fixture') {
          const id = name.toLowerCase().replaceAll(' ', '-');
          return [{ source: 'youtube', id, name, url: 'https://www.youtube.com/@' + id }];
        }
        return [{ source: 'youtube', id: 'artist', name, url }, { source: 'youtube', id: 'other', name, url: url + '2' }];
      },
      async linked(subject) { return subject.youtube_url === url ? { url } : null; },
      async fetch(identity, spend) {
        if (!await spend('youtube', 1)) throw new Error('budget');
        return [{ field: 'youtube_views', value: 1500000, url: identity.url, method: 'measured' }];
      },
    },
    musicbrainz: { available: true,
      search: async name => [{ source: 'musicbrainz', id: 'catalog', name, url: catalogUrl }],
      fetch: async identity => [{ field: 'catalog_start_year', value: 2005, url: catalogUrl, method: 'measured' },
        ...(identity.name === 'Major Fixture' ? [{ field: 'artist_major_label', value: 'Sony Music', url: catalogUrl, method: 'measured' }] : [])],
    },
  };
  db.prepare("INSERT INTO agent_sources (source, enabled, budget) VALUES ('musicbrainz', 0, 100)").run();
  const modelCalls = [];
  const server = createApp(db, { verificationInterval: 0, verificationAdapters, agentToken: 'fixture-token',
    gemini: { model: 'mock', score: async signals => { modelCalls.push(signals); return { reasons: ['streaming'] }; } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); });
  async function call(path, { data, method = data ? 'POST' : 'GET', cookie, authorization, status = 200 } = {}) {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(authorization ? { authorization } : {}) },
      body: data && JSON.stringify(data),
    });
    const result = await res.json();
    assert.equal(res.status, status, path + ': ' + JSON.stringify(result));
    return { result, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async name => (await call('login', { data: { email: name + '@example.test', password } })).cookie;
  const a = await login('a'), b = await login('b'), admin = await login('admin');
  await call('bdr/chat', { status: 401 });
  await call('agent/settings', { cookie: a, status: 403 });
  await call('agent/settings', { cookie: a, method: 'PATCH', data: { dailyCap: 0 }, status: 403 });
  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { dailyCap: 21 }, status: 400 });
  assert.equal((await call('agent/settings', { cookie: admin, method: 'PATCH', data: { dailyCap: 20 } })).result.discovery.dailyCap, 20);
  assert.equal((await call('agent/settings', { cookie: admin, method: 'PATCH', data: { dailyCap: 3 } })).result.discovery.dailyCap, 3);
  await call('agent/discovery', { method: 'POST', status: 401 });
  await call('agent/discovery', { method: 'POST', authorization: 'Bearer wrong', status: 401 });
  await call('agent/discovery', { method: 'POST', authorization: 'Bearer fixture-token', status: 202 });
  await call('bdr', { cookie: a, status: 403 });
  await call('bdr/chat', { cookie: a, data: { action: 'search', name: 'private@example.test', country: 'BR' }, status: 400 });
  const { result: search } = await call('bdr/chat', { cookie: a, data: { action: 'search', name: 'Public Artist', country: 'BR' } });
  assert.equal(search.candidates.length, 2);
  assert.equal(search.result, null);
  assert.deepEqual((await call('bdr/chat', { cookie: b })).result.turns, []);
  assert.equal(modelCalls.length, 0);
  await call('bdr/chat', { cookie: a, data: { action: 'select', indices: [0, 1] }, status: 400 });
  const { result: { result } } = await call('bdr/chat', { cookie: a, data: { action: 'select', indices: [0], notes: 'private detail' } });
  assert.equal(modelCalls.length, 1);
  assert.equal(result.evaluation.score, scoringResult(scoringSignal(result.draft)).score);
  assert.ok(!JSON.stringify(modelCalls).includes('private detail'));
  assert.ok(!JSON.stringify(modelCalls).includes('Public Artist'));
  await call('bdr/chat', { cookie: a, data: { action: 'suggest' } });
  const { result: items } = await call('bdr', { cookie: admin });
  assert.equal(items[0].verification.evidence[0].value, 1500000);
  const { result: created } = await call('leads', { cookie: a, data: { ...result.draft, evaluationId: result.evaluationId }, status: 201 });
  const detail = (await call('leads/' + created.id, { cookie: a })).result;
  assert.equal(detail.lead.origin, 'partner');
  assert.equal(detail.lead.rep, db.prepare("SELECT id FROM users WHERE email = 'a@example.test'").get().id);
  assert.equal(detail.verification.evidence[0].value, 1500000);
  assert.equal((await call('bdr/chat', { cookie: a })).result.result.created, true);
  await call('leads/' + created.id, { cookie: b, status: 404 });
  const { result: lead } = await call('leads', { cookie: a, data: { name: 'Other legal name', artist: 'Other Artist', youtube_url: url }, status: 201 });
  await call('agent/tick', { method: 'POST', status: 401 });
  await call('agent/tick', { method: 'POST', authorization: 'fixture-token', status: 401 });
  await call('agent/tick', { method: 'POST', authorization: 'Bearer wrong-token', status: 401 });
  for (let i = 0; i < 3; i++) {
    await call('agent/tick', { method: 'POST', authorization: 'Bearer fixture-token', status: 202 });
    for (let wait = 0; wait < 100 && db.prepare("SELECT COUNT(*) AS n FROM verification_jobs WHERE last_run IS NOT NULL").get().n <= i; wait++) await setTimeout(5);
  }
  const verified = (await call('leads/' + lead.id, { cookie: a })).result;
  assert.equal(verified.lead.youtube_views, 1500000);
  assert.equal(verified.verification.jobs[0].status, 'verified');
  assert.equal(verified.lead.icp_score, result.evaluation.score);
  const callsBeforeDismiss = modelCalls.length;
  await call('bdr/chat', { cookie: b, data: { action: 'select', indices: [0] }, status: 400 });
  assert.equal(modelCalls.length, callsBeforeDismiss);
  await call('bdr/chat', { cookie: b, data: { action: 'search', name: 'Different Artist', country: 'BR' } });
  const { result: { result: changed } } = await call('bdr/chat', { cookie: b, data: { action: 'select', indices: [0] } });
  const { result: changedLead } = await call('leads', { cookie: b, data: {
    ...changed.draft, youtube_url: 'https://www.youtube.com/@different', evaluationId: changed.evaluationId,
  }, status: 201 });
  const changedDetail = (await call('leads/' + changedLead.id, { cookie: b })).result;
  assert.equal(changedDetail.lead.youtube_views, null);
  assert.equal(changedDetail.lead.icp_snapshot, null);
  assert.deepEqual(changedDetail.verification.evidence, []);
  assert.equal(changedDetail.verification.jobs[0].status, 'queued');
  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'musicbrainz', enabled: true, budget: 100 } });
  await call('bdr/chat', { cookie: b, data: { action: 'search', name: 'Mixed Sources', country: 'BR' } });
  const { result: { result: mixed } } = await call('bdr/chat', { cookie: b, data: { action: 'select', indices: [0, 2] } });
  assert.equal(mixed.draft.enrichment_sources, catalogUrl);
  const { result: mixedLead } = await call('leads', { cookie: b, data: {
    ...mixed.draft, enrichment_sources: 'https://musicbrainz.org/artist/other', evaluationId: mixed.evaluationId,
  }, status: 201 });
  const mixedDetail = (await call('leads/' + mixedLead.id, { cookie: b })).result;
  assert.equal(mixedDetail.lead.youtube_url, url);
  assert.equal(mixedDetail.lead.catalog_start_year, null);
  assert.equal(mixedDetail.lead.icp_snapshot, null);
  assert.deepEqual(mixedDetail.verification.evidence, []);
  assert.deepEqual(mixedDetail.verification.jobs.map(job => [job.source, job.status]), [['musicbrainz', 'queued'], ['youtube', 'queued']]);
  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'musicbrainz', enabled: false, budget: 100 } });
  const { result: settings } = await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'youtube', enabled: false, budget: 300 } });
  assert.equal(settings.sources.find(row => row.source === 'youtube').enabled, false);
  await call('leads/' + lead.id, { cookie: a, method: 'DELETE' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM verification_evidence WHERE kind = 'lead' AND target = ?").get(String(lead.id)).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM verification_jobs WHERE kind = 'lead' AND target = ?").get(String(lead.id)).n, 0);
  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'youtube', enabled: true, budget: 200 } });
  db.prepare("UPDATE agent_sources SET used = 0, chat_used = 0 WHERE source = 'youtube'").run();
  const { result: quotaError } = await call('bdr/chat', { cookie: b, data: { action: 'search', name: 'Quota Artist', country: 'BR' }, status: 429 });
  assert.equal(quotaError.error, 'Cota diária esgotada.');
  assert.equal(db.prepare("SELECT used FROM agent_sources WHERE source = 'youtube'").get().used, 0);
  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'youtube', enabled: true, budget: 1000 } });
  await call('bdr/chat', { cookie: admin, data: { action: 'search', name: 'Identity Check', country: 'BR' } });
  const quota = () => db.prepare("SELECT quota_day, quota_used FROM bdr_chats WHERE owner = (SELECT id FROM users WHERE role = 'admin')").get();
  const beforeReset = quota();
  assert.ok(beforeReset.quota_used > 0);
  const beforeDismiss = modelCalls.length;
  const { result: dismissed } = await call('bdr/chat', { cookie: admin, data: { action: 'dismiss' } });
  assert.deepEqual(dismissed.candidates, []);
  assert.equal(dismissed.result, null);
  assert.equal(dismissed.dismissed, true);
  assert.deepEqual(dismissed.turns, []);
  assert.deepEqual((await call('bdr/chat', { cookie: admin })).result, { turns: [], candidates: [], result: null });
  assert.deepEqual(quota(), beforeReset);
  assert.equal(modelCalls.length, beforeDismiss);
  assert.equal((await call('bdr/chat', { cookie: a })).result.result.evaluationId, result.evaluationId);
  const { result: fresh } = await call('bdr/chat', { cookie: a, data: { action: 'search', name: 'Partner Referral', country: 'BR', fresh: true } });
  assert.deepEqual(fresh.turns.map(turn => turn.name), ['Partner Referral']);
  await call('bdr/chat', { cookie: a, data: { action: 'select', indices: [0] } });
  await call('bdr/chat', { cookie: a, data: { action: 'suggest' } });
  const { result: queued } = await call('bdr', { cookie: admin });
  const referral = queued.find(row => row.payload.name === 'Partner Referral');
  const otherPartner = db.prepare("SELECT id FROM users WHERE email = 'b@example.test'").get().id;
  const { result: approvedReferral } = await call('bdr/' + referral.id + '/approve',
    { cookie: admin, data: { rep: otherPartner }, status: 201 });
  const approvedDetail = (await call('leads/' + approvedReferral.id, { cookie: a })).result;
  assert.equal(approvedDetail.lead.origin, 'partner');
  assert.equal(approvedDetail.lead.rep, detail.lead.rep);
  await call('leads/' + approvedReferral.id, { cookie: b, status: 404 });
  const referrer = insert.run('C', 'c@example.test', hash).lastInsertRowid;
  const c = await login('c');
  await call('bdr/chat', { cookie: c, data: { action: 'search', name: 'Inactive Referral', country: 'BR' } });
  await call('bdr/chat', { cookie: c, data: { action: 'select', indices: [0] } });
  await call('bdr/chat', { cookie: c, data: { action: 'suggest' } });
  const { result: pending } = await call('bdr', { cookie: admin });
  const inactiveReferral = pending.find(row => row.payload.name === 'Inactive Referral');
  assert.equal(inactiveReferral.referring_partner_active, true);
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(referrer);
  const { result: refreshed } = await call('bdr', { cookie: admin });
  assert.equal(refreshed.find(row => row.id === inactiveReferral.id).referring_partner_active, false);
  await call('bdr/' + inactiveReferral.id + '/approve', { cookie: admin, data: { rep: null }, status: 400 });
  await call('bdr/' + inactiveReferral.id + '/approve', { cookie: admin, data: { rep: referrer }, status: 400 });
  const { result: reassigned } = await call('bdr/' + inactiveReferral.id + '/approve',
    { cookie: admin, data: { rep: detail.lead.rep }, status: 201 });
  const reassignedDetail = (await call('leads/' + reassigned.id, { cookie: a })).result;
  assert.equal(reassignedDetail.lead.origin, 'partner');
  assert.equal(reassignedDetail.lead.rep, detail.lead.rep);
  const discoveredId = '00000000-0000-4000-8000-000000000001';
  db.exec(`INSERT INTO bdr_discovery_runs (id, day, country, started, status)
    VALUES ('fixture-discovery', '2026-01-01', 'BR', '2026-01-01', 'completed')`);
  db.prepare(`INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created)
    VALUES (?, 'fixture-discovery', 'BR', '{}', '{}', '2026-01-01')`).run(discoveredId);
  const { result: rows } = await call('bdr', { cookie: admin });
  assert.equal(rows.find(row => row.id === discoveredId)?.explanation_pending, 1);
  const blocked = await call('bdr/' + discoveredId + '/approve', { method: 'POST', data: {}, cookie: admin, status: 409 });
  assert.equal(blocked.result.error, 'Explicação do ICP pendente.');

  await call('agent/settings', { cookie: admin, method: 'PATCH', data: { source: 'musicbrainz', enabled: true, budget: 100 } });
  const { result: majorSearch } = await call('bdr/chat', { cookie: admin, data: { action: 'search', name: 'Major Fixture', country: 'BR' } });
  const indices = [majorSearch.candidates.findIndex(row => row.source === 'musicbrainz')];
  const { result: { result: excluded } } = await call('bdr/chat', { cookie: admin, data: { action: 'select', indices } });
  assert.deepEqual(excluded.evaluation.reasons, ['out_of_icp']);
  const { result: saved } = await call('leads', { cookie: admin,
    data: { ...excluded.draft, rep: detail.lead.rep, evaluationId: excluded.evaluationId }, status: 201 });
  const persisted = (await call('leads/' + saved.id, { cookie: admin })).result;
  assert.ok(persisted.verification.evidence.some(row => row.field === 'artist_major_label' && row.value === 'Sony Music'));
  const modelCallsBeforeRescore = modelCalls.length;
  await call('leads/' + saved.id, { method: 'PATCH', cookie: admin, data: { us_potential: 'high' } });
  for (let i = 0; i < 50 && (await call('icp', { cookie: admin })).result.queued; i++) await setTimeout(10);
  const { result: rescored } = await call('icp/explain/' + saved.id, { cookie: admin });
  assert.equal(rescored.stale, false);
  assert.equal(rescored.score, 0);
  assert.deepEqual(rescored.reasons, ['out_of_icp']);
  assert.equal(modelCalls.length, modelCallsBeforeRescore);
  const beforeClear = quota();
  const { result: cleared } = await call('bdr/chat', { cookie: admin, data: { action: 'clear' } });
  assert.deepEqual(cleared, { turns: [], candidates: [], result: null });
  assert.deepEqual((await call('bdr/chat', { cookie: admin })).result, cleared);
  assert.deepEqual(quota(), beforeClear);
  const majorId = '00000000-0000-4000-8000-000000000002';
  db.prepare("INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created) VALUES (?, ?, 'BR', ?, ?, ?)")
    .run(majorId, majorId, JSON.stringify({ name: 'Major Fixture', artist: 'Major Fixture', country: 'BR' }),
      JSON.stringify({ reasons: [], score: 80 }), '2026-01-01');
  const refreshedMajor = (await call('bdr/chat', { cookie: admin, data: { action: 'search', name: 'Major Fixture', country: 'BR' } })).result;
  const majorIndex = refreshedMajor.candidates.findIndex(row => row.source === 'musicbrainz');
  const reevaluated = (await call('bdr/chat', { cookie: admin, data: { action: 'select', indices: [majorIndex] } })).result.result;
  await call('bdr/chat', { cookie: admin, data: { action: 'exclude', evaluationId: reevaluated.evaluationId } });
  await call('bdr/' + majorId + '/restore', { cookie: admin, data: {}, status: 400 });
  assert.equal(db.prepare('SELECT status FROM bdr_candidates WHERE id = ?').get(majorId).status, 'dismissed');
  await call('bdr/chat', { cookie: admin, data: { action: 'search', name: 'Discard Fixture', country: 'BR' } });
  const evaluated = (await call('bdr/chat', { cookie: admin, data: { action: 'select', indices: [0] } })).result.result;
  await call('bdr/chat', { cookie: a, data: { action: 'exclude', evaluationId: evaluated.evaluationId }, status: 403 });
  const discarded = await call('bdr/chat', { cookie: admin, data: { action: 'exclude', evaluationId: evaluated.evaluationId } });
  assert.deepEqual(discarded.result, cleared);
  assert.deepEqual((await call('bdr/chat', { cookie: admin })).result, cleared);
  const listed = (await call('bdr?status=dismissed', { cookie: admin })).result.find(row => row.payload.artist === 'Discard Fixture');
  assert.equal(listed.decision_reason, 'Incompatível com o ICP');
  assert.equal(leadDuplicate(await bdrIdentities(db), { name: 'Díscard Fixture' }).id, listed.id);
  assert.ok(!(await call('bdr', { cookie: admin })).result.some(row => row.id === listed.id));
  await call('bdr/' + listed.id + '/restore', { cookie: admin, data: {}, status: 201 });
  assert.ok((await call('bdr', { cookie: admin })).result.some(row => row.id === listed.id));
  assert.ok(!(await call('bdr?status=dismissed', { cookie: admin })).result.some(row => row.id === listed.id));
  db.prepare('UPDATE bdr_chats SET quota_used = 0 WHERE owner = 1').run();
  db.prepare("UPDATE agent_sources SET used = 0, chat_used = 0 WHERE source = 'youtube'").run();
  const topicSearch = (await call('bdr/chat', { cookie: admin, data: { action: 'search', name: 'Topic Fixture', country: 'BR' } })).result;
  const topicIndex = topicSearch.candidates.findIndex(row => row.id === 'topic');
  const topic = (await call('bdr/chat', { cookie: admin, data: { action: 'select', indices: [topicIndex] } })).result.result;
  assert.equal(topic.draft.artist, 'Topic Fixture - Topic');
  assert.deepEqual(creditLookups.at(-1), { name: 'Topic Fixture', country: 'BR' });
  const namesakeId = '00000000-0000-4000-8000-000000000003';
  db.prepare("INSERT INTO bdr_candidates (id, run_id, country, payload, evaluation, created) VALUES (?, ?, 'BR', ?, ?, ?)")
    .run(namesakeId, namesakeId, JSON.stringify({ name: 'Topic Fixture', artist: 'Topic Fixture', country: 'BR', youtube_url: url }),
      JSON.stringify({ reasons: [], score: 80 }), '2026-01-01');
  await call('bdr/chat', { cookie: admin, data: { action: 'exclude', evaluationId: topic.evaluationId } });
  assert.equal(db.prepare('SELECT status FROM bdr_candidates WHERE id = ?').get(namesakeId).status, 'pending');
  assert.deepEqual((await getVerification(db, 'bdr', namesakeId)).evidence, []);
  const topicDiscard = (await call('bdr?status=dismissed', { cookie: admin })).result.find(row => row.payload.artist === 'Topic Fixture');
  assert.ok(topicDiscard);
  const identities = await bdrIdentities(db);
  assert.ok(leadDuplicate(identities.filter(row => row.id === topicDiscard.id), { name: 'Topic Fixture' }));
  assert.equal(duplicateBdrArtist(identities, { name: 'Alternate Artist',
    youtube_url: 'https://m.youtube.com/channel/UC' + 't'.repeat(22) + '/videos?view=0' }).id, topicDiscard.id);
});
