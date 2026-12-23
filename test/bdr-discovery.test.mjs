import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBdrDiscovery } from '../src/bdr-discovery.mjs';
import { excludedArtist, isMajor } from '../src/bdr-eligibility.mjs';
import { bdrArtistCredits } from '../src/bdr-artist-credits.mjs';
import { bdrLeadFields, bdrPriority, compareBdrPriority, excludedPublisher, ingestBdr } from '../src/bdr.mjs';
import { openDb } from '../src/db.mjs';
import { assessment, initialWeights, scoringResult, scoringSignal } from '../src/icp.mjs';
import { createVerificationSources } from '../src/verification-sources.mjs';
import { createVerification, getVerification } from '../src/verification.mjs';
import { ProviderDeferred } from '../src/gemini-client.mjs';

test('discovery resumes Gemini-deferred explanations when due without rediscovering profiles', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  let clock = Date.UTC(2026, 0, 1, 8), searches = 0, evaluations = 0;
  const due = clock + 120000;
  const lead = { name: 'Fixture Deferred Artist', country: 'BR', youtube_views: 2000000000 };
  db.prepare(`INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created)
    VALUES ('BR', ?, ?, '[]', '2026-01-01')`).run(lead.name.toLowerCase(), JSON.stringify(lead));
  const read = work => work(db);
  const args = { read, write: read, now: () => clock,
    adapters: { youtube: { async discover() { searches++; return []; } } },
    verification: { activeSources: async () => ['youtube'] }, enabledMarkets: async () => ['BR'],
    currentWeights: () => ({ version: 0, weights: initialWeights }),
    evaluate: async (signals, weights) => {
      evaluations++;
      if (clock < due) throw new ProviderDeferred('Gemini HTTP 429', due);
      return { ...scoringResult(signals, weights), model: 'gemini-fixture' };
    },
  };
  assert.equal(await createBdrDiscovery(args).tick(), true);
  assert.equal(db.prepare('SELECT next_attempt FROM bdr_discovery_pending').get().next_attempt, due);
  clock = due - 1;
  assert.equal(await createBdrDiscovery(args).tick(), false);
  clock = due;
  assert.equal(await createBdrDiscovery(args).tick(), true);
  assert.equal(evaluations, 2);
  assert.equal(searches, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM bdr_discovery_pending').get().count, 0);
});

test('BDR ingestion and ICP veto known superstars and major representation but not audience size', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const strong = { country: 'BR', us_potential: 'high', youtube_views: 500_000_000 };
  const rejected = [
    { name: 'SHÁKIRA' }, { name: 'Fixture Alias', artist: 'Don-Omar' }, { name: 'Bad Bunny' },
    { name: 'Don Omar - Topic' }, { name: 'ShakiraVEVO' }, { name: 'Anitta (Official Artist Channel)' },
    { name: 'Karol G' }, { name: 'Anitta' },
    { name: 'Rubén Blades' }, { name: 'El Gran Combo de Puerto Rico' }, { name: 'Silvio Rodríguez' },
    { name: 'Caetano Veloso - Topic' }, { name: 'Caetano Emanuel Viana Teles Veloso' }, { name: 'Gilberto Gil' },
    { name: 'Shakira', segment: 'b2b', business_type: 'label' },
    { name: 'Signed Artist', label_distributor: 'Signed with Sony Music Latin' },
    { name: 'Major Legal Name', label_distributor: 'Universal Music Group (UMG)' },
    { name: 'Major Renamed', label_distributor: 'Sony Music (formerly Sony BMG)' },
    { name: 'Major Acronym', label_distributor: 'Universal Music Brasil Ltda. (UMG)' },
    { name: 'Universal Regional', label_distributor: 'Universal Music Ltda. (S&D)' },
    { name: 'Warner Regional', label_distributor: 'WM Brazil' },
    { name: 'Major Publishing', publishing_situation: 'Warner/Chappell' },
    { name: 'Major Publishing Legal Name', publishing_situation: 'Universal Music Publishing Group (UMPG)' },
    { name: 'Declared Publishing', publishing_ownership: 'major' },
  ].map(row => ({ ...strong, ...row }));
  const independent = { ...strong, name: 'Indie Fixture', publishing_ownership: 'independent',
    youtube_views: 7_000_000_000, youtube_subscribers: 8_000_000, spotify_monthly_listeners: 15_000_000,
    publishing_situation: 'Sony Music Publishing credited on one track; catalogue scope unverified' };
  for (const row of rejected) {
    assert.deepEqual(assessment(scoringResult(scoringSignal(row))),
      { score: 0, verdict: 'low', reasons: ['out_of_icp'], evidence: null }, row.name);
  }
  assert.equal(assessment(scoringResult(scoringSignal(independent))).verdict, 'high');
  for (const name of ['1Kilo', 'Hungria', 'Fernandinho'])
    assert.equal(assessment(scoringResult(scoringSignal({ ...independent, name, catalog_start_year: 1985 }))).verdict, 'high');
  assert.equal(isMajor('Sony Music (until 2029)', 'label', 2026), true);
  assert.equal(isMajor('Sony Music (until 2026)', 'label', 2026), true);
  assert.equal(isMajor('Sony Music (until 2025)', 'label', 2026), false);
  for (const affiliation of ['Formerly signed to Universal Music Group (UMG); now independent',
    'Former label Universal Music Group (UMG)', 'ex-gravadora Universal Music Group (UMG)',
    'Universal Music Group (ex)', 'Universal Music Group (UMG, until 2022)',
    'Antiga gravadora Universal Music Group (UMG)', 'Anteriormente representado por Universal Music Group (UMG)',
    'Universal Music Group (hasta 2021)']) {
    assert.equal(assessment(scoringResult(scoringSignal({ ...independent, label_distributor: affiliation }))).verdict, 'high', affiliation);
  }
  assert.equal(assessment(scoringResult(scoringSignal({ ...independent, name: 'Don Omar Tribute - Topic' }))).verdict, 'high');
  const { items } = await ingestBdr(db, { items: [...rejected, independent] }, ['BR'], { version: 0, weights: initialWeights });
  assert.deepEqual(items.map(item => item.status), [...rejected.map(() => 'invalid'), 'queued']);
  assert.deepEqual(db.prepare('SELECT payload FROM bdr_candidates').all().map(row => JSON.parse(row.payload).name), [independent.name]);
});

test('BDR checks compound affiliations and preserves label, distributor and publisher on ingest', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  for (const separator of [' / ', ',', ';', '|', '·', '•']) {
    assert.equal(isMajor(['Sony Music', 'Epic Records'].join(separator), 'label'), true);
  }
  assert.equal(isMajor('Independent / Warner/Chappell; Other', 'publisher'), true);
  const independentFields = { label: 'Indie Label', distributor: 'Indie Distributor', publisher: 'Indie Publisher' };
  const records = [
    { name: 'Compound Label', label_distributor: 'Sony Music / Epic Records' },
    { name: 'Major Label', label: 'Sony Music' },
    { name: 'Major Distributor', distributor: 'Sony Music' },
    { name: 'Major Publisher', publisher: 'Indie Publisher • Warner/Chappell' },
    { name: 'Independent', ...independentFields },
    { name: 'Former Deals', label: 'Sony Music (former; RCA) / Epic Records (until 2022)' },
    { name: 'No Credits', distributor: '', publisher: null },
  ].map(row => ({ ...row, country: 'BR' }));
  const { items } = await ingestBdr(db, { items: records }, ['BR'], { version: 0, weights: initialWeights });
  assert.deepEqual(items.map(item => item.status), ['invalid', 'invalid', 'invalid', 'invalid', 'queued', 'queued', 'queued']);
  const stored = JSON.parse(db.prepare('SELECT payload FROM bdr_candidates WHERE id = ?').get(items[4].id).payload);
  for (const [field, value] of Object.entries(independentFields)) assert.equal(stored[field], value);
  assert.equal(bdrLeadFields(stored).distributor, independentFields.distributor);
  assert.equal(bdrLeadFields(stored).publisher, independentFields.publisher);
});

test('compound affiliations preserve shared former status and slash-containing major names', () => {
  for (const value of [
    'former Sony Music / Universal Music',
    'Former labels: Sony Music, Universal Music',
    'Sony Music / Universal Music (former)',
    'Sony Music / Universal Music (until 2025)',
  ]) assert.equal(isMajor(value, 'label', 2026), false, value);
  assert.equal(isMajor('Sony Music (former), Universal Music', 'label', 2026), true);
  assert.equal(isMajor('Sony Music, Universal Music (former)', 'label', 2026), true);
  assert.equal(isMajor('Former Sony Music, Universal Music', 'label', 2026), true);
  assert.equal(isMajor('Sony Music (former; RCA) / Epic Records (until 2022)', 'label', 2026), false);
  assert.equal(isMajor('Indie Publisher/Warner/Chappell', 'publisher', 2026), true);
  assert.equal(isMajor('Sony/ATV Music Publishing/Indie Publisher', 'publisher', 2026), true);
  assert.equal(isMajor('Indie Publisher/Warner/Chappell (former)', 'publisher', 2026), false);
});

test('MusicBrainz and Wikidata can veto a high-scoring prospect despite ambiguous Spotify', async () => {
  const artist = { name: 'Caetano Veloso - Topic', artist: 'Caetano Veloso', country: 'BR', youtube_views: 2_000_000_000 };
  const unlistedAlias = { ...artist, name: 'Fixture Stage Alias', artist: 'Fixture Stage Alias' };
  const at = '2026-12-01T00:00:00.000Z';
  const lookup = async (majorSource, type, value) => bdrArtistCredits(unlistedAlias, {
    at, spend: async () => {}, sources: ['spotify', 'musicbrainz'],
    adapters: {
      spotify: { artistLabelCredits: async () => null },
      musicbrainz: { artistLabelCredits: async () => majorSource === 'musicbrainz' ? [
        { field: 'artist_major_' + type, value, method: 'measured', url: 'https://musicbrainz.org/artist/example' },
      ] : [] },
      wikidataArtist: async () => majorSource === 'wikidata' ? [
        { field: 'artist_player_' + type, value, method: 'listed', url: 'https://www.wikidata.org/wiki/Q1' },
      ] : [],
    },
  });
  const { evidence: ambiguous } = await lookup(null);
  assert.equal(excludedArtist(artist, ambiguous), 'mainstream_artist');
  for (const [source, type, holder] of [
    ['musicbrainz', 'label', 'PolyGram'], ['wikidata', 'label', 'Universal Music Ltda.'], ['wikidata', 'publisher', 'BMG Rights Management (Brazil) Ltda.'],
  ]) {
    const { evidence } = await lookup(source, type, holder);
    assert.equal(excludedArtist(unlistedAlias, evidence), 'major_' + type);
    assert.equal(scoringResult(scoringSignal(unlistedAlias, undefined, evidence)).score, 0);
  }
  for (const source of ['spotify', 'youtube']) {
    const release = { field: 'artist_player_label', value: 'WM Brazil', method: 'listed', source };
    assert.equal(excludedArtist(unlistedAlias, [release]), null);
  }
  assert.equal(excludedArtist(unlistedAlias, [
    { field: 'artist_major_label', value: null, method: 'measured', source: 'musicbrainz' },
    { field: 'artist_player_label', value: 'WM Brazil', method: 'listed', source: 'musicbrainz' },
  ]), null);
});

test('discovery filters Caetano and a Wikidata major-label artist while retaining a large independent act', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const names = ['Caetano Veloso - Topic', 'Fixture Major', '1Kilo'];
  const adapters = {
    youtube: {
      available: true,
      discover: async () => names.map((name, i) => ({ name, id: String(i), source: 'youtube', url: 'https://www.youtube.com/@fixture' + i })),
      fetch: async profile => [{ field: 'youtube_views', value: 8_000_000_000, method: 'measured', url: profile.url },
        { field: 'artist_country', value: 'BR', method: 'measured', url: profile.url }],
    },
    spotify: { available: true, resolveSubject: async () => ({ status: 'ambiguous' }), artistLabelCredits: async () => null },
    wikidataArtist: async name => name === names[1] ? [{ field: 'artist_player_label',
      value: 'WM Brazil', url: 'https://www.wikidata.org/wiki/Q1', method: 'listed' }] : [],
  };
  const read = work => work(db);
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const verification = createVerification({ read, write: read, adapters, currentWeights, now });
  const evaluate = async (signals, weights) => ({ ...scoringResult(signals, weights, ['streaming']), model: 'gemini-fixture' });
  const discovery = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights, now, evaluate, enabledMarkets: async () => ['BR'] });
  assert.equal(await discovery.tick(), true);
  assert.deepEqual(db.prepare('SELECT payload FROM bdr_candidates').all().map(row => JSON.parse(row.payload).name), ['1Kilo']);
});

test('discovery skips high-scoring artists if Wikidata or MusicBrainz affiliation lookup fails', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const names = ['Wikidata Unavailable', 'MusicBrainz Unavailable', 'Healthy Independent'];
  const adapters = {
    youtube: {
      available: true,
      discover: async () => names.map((name, i) => ({ name, id: String(i), url: 'https://www.youtube.com/@fixture' + i })),
      fetch: async ({ url }) => [{ field: 'youtube_views', value: 8_000_000_000, method: 'measured', url },
        { field: 'artist_country', value: 'BR', method: 'measured', url }],
    },
    musicbrainz: {
      available: true,
      search: async () => [],
      artistLabelCredits: async ({ artist }) => {
        if (artist === names[1]) throw new Error('HTTP 503');
        return [];
      },
    },
    wikidataArtist: async artist => {
      if (artist === names[0]) throw new ProviderDeferred('HTTP 503', Date.UTC(2026, 0, 2), true);
      return [];
    },
  };
  const read = work => work(db);
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const verification = createVerification({ read, write: read, adapters, currentWeights, now });
  let evaluations = 0;
  const evaluate = async (signals, weights) => {
    evaluations++;
    return { ...scoringResult(signals, weights, ['streaming']), model: 'gemini-fixture' };
  };
  const discovery = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights, now, evaluate, enabledMarkets: async () => ['BR'] });
  assert.equal(await discovery.tick(), true);
  assert.deepEqual(db.prepare('SELECT payload FROM bdr_candidates').all().map(row => JSON.parse(row.payload).name), [names[2]]);
  assert.deepEqual({ ...db.prepare('SELECT issues, queued FROM bdr_discovery_runs').get() }, { issues: 2, queued: 1 });
  assert.equal(evaluations, 1);
});

test('discovery retains active affiliation evidence when the optional MusicBrainz release request hits quota', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const read = work => work(db);
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const mbid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const profileUrl = 'https://musicbrainz.org/artist/' + mbid;
  const requests = [];
  const { musicbrainz } = createVerificationSources({ now, wait: async () => {}, request: async raw => {
    requests.push(new URL(raw).pathname);
    return Response.json({ relations: [{ type: 'recording contract', label: { name: 'Independent Records' } }] });
  } });
  const adapters = {
    youtube: {
      available: true,
      discover: async () => [{ name: 'Independent Fixture', id: 'fixture', url: 'https://www.youtube.com/@fixture' }],
      fetch: async ({ url }) => [{ field: 'youtube_views', value: 8_000_000_000, method: 'measured', url },
        { field: 'artist_country', value: 'BR', method: 'measured', url }],
    },
    musicbrainz: {
      available: true,
      search: async () => [],
      artistLabelCredits: (subject, spend, options) =>
        musicbrainz.artistLabelCredits({ ...subject, musicbrainz_artist_source_url: profileUrl }, spend, options),
    },
  };
  const verification = createVerification({ read, write: read, adapters, currentWeights, now });
  await verification.configure('musicbrainz', true, 4);
  const discovery = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights, now,
    evaluate: async (signals, weights) => ({ ...scoringResult(signals, weights, ['streaming']), model: 'gemini-fixture' }),
    enabledMarkets: async () => ['BR'] });
  assert.equal(await discovery.tick(), true);
  assert.deepEqual(requests, ['/ws/2/artist/' + mbid]);
  assert.deepEqual({ ...db.prepare('SELECT issues, queued FROM bdr_discovery_runs').get() }, { issues: 1, queued: 1 });
  const candidate = db.prepare('SELECT id FROM bdr_candidates').get();
  const { evidence } = await getVerification(db, 'bdr', candidate.id);
  assert.equal(evidence.find(item => item.field === 'artist_player_label')?.value, 'Independent Records');
});

test('B2B scores use independently evidenced factors and leave unknown values unscored', () => {
  const assess = lead => scoringResult(scoringSignal({ segment: 'b2b', country: 'BR', ...lead }));
  assert.equal(assess({ youtube_views: 2000000000 }).score, null);
  assert.deepEqual(assess({ catalog_release_count: 200 }), {
    score: 95, reasons: ['catalog', 'latam'], evidence: { coverage: 40, confidence: 'medium', missing: ['roster', 'distribution', 'usAudience'] },
  });
  assert.equal(assess({ catalog_release_count: 200, roster_size: 0 }).score, 58);
});

test('publisher priority and MusicBrainz recovery evidence do not change the numeric ICP', () => {
  const owner = { segment: 'b2b', business_type: 'catalog_owner', country: 'BR', catalog_release_count: 200 };
  const independent = { ...owner, publisher_profile: 'independent_publisher', global_subpublishing: 'none' };
  assert.equal(scoringSignal(owner).globalSubpublishing, null);
  assert.equal(scoringSignal(independent).globalSubpublishing, 'none');
  assert.deepEqual(scoringResult(scoringSignal(owner)), scoringResult(scoringSignal(independent)));
  const rights = (worksWithoutIswc, workLinks) => [{ source: 'musicbrainz', field: 'musicbrainz_rights',
    value: { ipis: ['00000000123'], worksWithoutIswc, workLinks } }];
  const row = (id, payload, score, evidence) => ({ id, score, priority: bdrPriority(payload, evidence) });
  assert.deepEqual([row('unknown', owner, 99, rights(0, undefined)), row('no-links', owner, 91, rights(0, 0)),
    row('iswc', owner, 80, rights(3, 4)), row('publisher', independent, 70, []), row('other', owner, 98, [])]
    .sort(compareBdrPriority).map(x => x.id), ['publisher', 'iswc', 'no-links', 'unknown', 'other']);
  for (const name of ['Sony/ATV Music Publishing Brasil', 'Universal Music Publishing Group', 'Warner-Chappell Music']) {
    assert.ok(excludedPublisher({ ...owner, name }), name);
  }
  assert.ok(excludedPublisher({ ...owner, name: 'Local Affiliate' }, 'Another Name, Local Affiliate'));
  assert.ok(!excludedPublisher({ ...owner, name: 'Local Affiliate' }, 'Another Name'));
});

test('publisher evidence counts linked works, not record releases, and leaves missing work counts unknown', async () => {
  const id = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const site = { type: 'official homepage', url: { resource: 'https://editorial.example/' } };
  const work = { type: 'publisher', work: { id: 'work-1' } };
  let relations = [site, work, work];
  const { musicbrainz } = createVerificationSources({ env: { MUSICBRAINZ_USER_AGENT: 'mock' }, wait: async () => {},
    request: async raw => new URL(raw).pathname.endsWith('/release') ? Response.json({ 'release-count': 0 }) :
      Response.json({ name: 'Editorial Sol', country: 'MX', type: 'Publisher', relations }),
  });
  const evidence = () => musicbrainz.publisherEvidence({ id, name: 'Editorial Sol' }, 'MX', async () => true);
  assert.deepEqual((await evidence()).filter(row => /catalog|work_count/.test(row.field)).map(row => [row.field, row.value]),
    [['publisher_work_count', 1]]);
  relations = [site];
  const withoutWorks = await evidence();
  assert.ok(!withoutWorks.some(row => row.field === 'catalog_release_count'));
  assert.equal(withoutWorks.find(row => row.field === 'publisher_work_count')?.value, null);
  assert.ok(scoringResult(scoringSignal({ segment: 'b2b', country: 'MX' })).evidence.missing.includes('catalog'));
});

test('publisher lookup uses a country-scoped public listing and MBID, and its Alta candidate takes the shared slot', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const now = () => Date.UTC(2026, 0, 1);
  const publisher = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  const major = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const label = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const channel = 'UC' + 'a'.repeat(22);
  const matchedByName = 'UC' + 'b'.repeat(22);
  const linkedPublisherChannel = 'https://www.youtube.com/@editorialsol';
  const requests = [];
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'mock', MUSICBRAINZ_USER_AGENT: 'mock' },
    wait: async () => {}, now, request: async raw => {
      const u = new URL(raw);
      requests.push(u);
      if (u.hostname === 'www.googleapis.com') return Response.json({ items: u.searchParams.get('regionCode') === 'BR' ? [
        { snippet: { channelTitle: 'Brazilian Records', channelId: channel, title: 'Another Artist - Song' } },
      ] : [] });
      if (u.pathname === '/ws/2/artist') return Response.json({ artists: [] });
      if (u.pathname === '/ws/2/label') {
        const query = u.searchParams.get('query');
        if (query === 'type:publisher AND country:MX') return Response.json({ count: 8, labels: u.searchParams.get('offset') === '6' ? [
          { id: publisher, name: 'Editorial Sol', country: 'MX', type: 'Publisher' },
          { id: label, name: 'Not a Publisher', country: 'MX', type: 'Original Production' },
        ] : [
          { id: major, name: 'Sony Music Publishing México', country: 'MX', type: 'Publisher' },
          { id: major.slice(0, -1) + 'f', name: 'Previously Seen Publisher', country: 'MX', type: 'Publisher' },
          ...Array.from({ length: 4 }, (_, i) => ({ id: major.slice(0, -1) + i,
            name: 'Warner Chappell Affiliate ' + i, country: 'MX', type: 'Publisher' })),
        ] });
        if (query.startsWith('type:')) return Response.json({ labels: [] });
        return Response.json({ labels: [{ id: label, name: 'Brazilian Records', country: 'BR' }] });
      }
      if (u.pathname.endsWith(publisher)) return Response.json({ name: 'Editorial Sol', country: 'MX', type: 'Publisher',
        ipis: ['00000000123'], relations: [{ type: 'official homepage', url: { resource: 'https://editorial.example/' } },
          { type: 'social network', url: { resource: linkedPublisherChannel + '/videos?view=0' } },
          ...Array.from({ length: 500 }, (_, i) => ({ type: 'publisher', work: { id: String(i) } }))] });
      if (u.pathname.endsWith(label)) return Response.json({ relations: [{ url: { resource: 'https://www.youtube.com/channel/' + channel } }] });
      assert.equal(u.pathname, '/ws/2/release');
      return Response.json({ 'release-count': 240 });
    },
  });
  const discoverYouTube = adapters.youtube.discover;
  adapters.youtube.discover = async (input, spend) => input.country === 'MX' ? [
    { name: 'Editorial Sol', segment: 'b2b', business_type: 'label', id: matchedByName,
      url: 'https://www.youtube.com/channel/' + matchedByName },
  ] : discoverYouTube(input, spend);
  const read = fn => fn(db), write = read;
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const seen = await ingestBdr(db, { items: [{ name: 'Previously Seen Publisher', country: 'MX', segment: 'b2b',
    business_type: 'catalog_owner' }] }, ['MX'], currentWeights());
  const verification = createVerification({ read, write, adapters, currentWeights, now });
  const discovery = createBdrDiscovery({ read, write, adapters, verification, currentWeights, now,
    enabledMarkets: async () => ['MX', 'BR'],
    evaluate: async (signals, weights) => ({ ...scoringResult(signals, weights), model: 'gemini-fixture' }),
  });
  await discovery.configure(1);
  await discovery.tick();
  const [result] = db.prepare('SELECT * FROM bdr_candidates WHERE id <> ?').all(seen.items[0].id);
  const payload = JSON.parse(result.payload);
  assert.equal(payload.name, 'Editorial Sol');
  assert.equal(payload.publisher_profile, 'publisher');
  assert.equal(payload.global_subpublishing, null);
  assert.equal(payload.publisher_work_count, 500);
  assert.equal(payload.catalog_release_count, null);
  assert.equal(payload.youtube_url, linkedPublisherChannel);
  assert.equal(JSON.parse(result.evaluation).score, 95);
  assert.ok((await getVerification(db, 'bdr', result.id)).evidence.some(row => row.field === 'official_website'));
  assert.ok(requests.some(u => u.pathname.endsWith(label)));
  assert.ok(requests.some(u => u.pathname === '/ws/2/label' && u.searchParams.get('offset') === '6'));
  assert.ok(!requests.some(u => u.pathname.endsWith(major)));
  assert.ok(!requests.some(u => u.pathname.endsWith(major.slice(0, -1) + 'f')));
  assert.equal((await discovery.settings()).runs.reduce((total, row) => total + row.queued, 0), 1);
});

test('daily discovery promotes only a company corroborated by a linked label catalogue', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const channel = 'UC' + 'a'.repeat(22);
  const other = 'UC' + 'b'.repeat(22);
  const label = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
  let releaseCount = 240;
  const now = () => Date.UTC(2026, 0, 1);
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture', MUSICBRAINZ_USER_AGENT: 'fixture' },
    now, wait: async () => {}, request: async raw => {
      const url = new URL(raw);
      if (url.hostname === 'www.googleapis.com') return Response.json({ items: [
        { snippet: { channelTitle: 'Fixture Records', channelId: channel, title: 'Another Artist - Song' } },
        { snippet: { channelTitle: 'Unlinked Records', channelId: other, title: 'Another Artist - Song' } },
      ] });
      if (url.pathname.endsWith('/artist')) return Response.json({ artists: [] });
      if (url.pathname.endsWith('/label')) return Response.json({ labels: [{ name: url.searchParams.get('query').includes('Unlinked') ?
        'Unlinked Records' : 'Fixture Records', country: 'BR', id: label }] });
      if (url.pathname.endsWith(label)) return Response.json({ ipis: ['00000000123'], isnis: ['0000000107280584'],
        relations: [{ url: { resource: 'https://www.youtube.com/channel/' + channel } }] });
      assert.match(url.pathname, /\/release$/);
      return Response.json({ 'release-count': releaseCount });
    } });
  const read = fn => fn(db);
  const write = read;
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const changed = [];
  const verification = createVerification({ read, write, adapters, currentWeights, now, afterChange: job => changed.push(job.target) });
  const evaluate = async (signals, weights) => ({ ...scoringResult(signals, weights, ['catalog']), model: 'gemini-fixture' });
  const discovery = createBdrDiscovery({ read, write, adapters, verification, currentWeights, now, evaluate, enabledMarkets: async () => ['BR'] });
  await discovery.tick();
  const rows = db.prepare('SELECT id, payload, evaluation, model FROM bdr_candidates').all();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.model, 'gemini-fixture');
  assert.equal(JSON.parse(row.payload).segment, 'b2b');
  assert.equal(JSON.parse(row.payload).name, 'Fixture Records');
  assert.equal(JSON.parse(row.evaluation).score, 95);
  assert.ok((await getVerification(db, 'bdr', row.id)).evidence.some(item =>
    item.field === 'catalog_release_count' && item.url === 'https://musicbrainz.org/label/' + label));
  assert.deepEqual((await getVerification(db, 'bdr', row.id)).evidence.find(item => item.field === 'musicbrainz_rights'), {
    source: 'musicbrainz', field: 'musicbrainz_rights', value: { ipis: ['00000000123'], isnis: ['0000000107280584'], worksWithoutIswc: 0 },
    url: 'https://musicbrainz.org/label/' + label, verified_at: new Date(now()).toISOString(), method: 'listed',
  });
  releaseCount = 2;
  db.prepare("INSERT INTO verification_jobs (kind, target, source, next_at, status) VALUES ('bdr', ?, 'musicbrainz', ?, 'queued')")
    .run(row.id, new Date(now()).toISOString());
  await verification.tick();
  const refreshed = db.prepare('SELECT payload, evaluation, model FROM bdr_candidates WHERE id = ?').get(row.id);
  assert.equal(JSON.parse(refreshed.payload).catalog_release_count, 2);
  assert.ok(JSON.parse(refreshed.evaluation).score < 70);
  assert.equal(refreshed.model, null);
  assert.deepEqual(changed, [row.id]);
});

test('daily discovery studies providers before promoting only verified high-fit candidates under a shared cap', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  db.exec(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, icp_score)
    VALUES ('Mc-X', '', 'private@example.test', '', 'BR', 'samba', '', '', '', '', 1, 'private notes', 'new', 97)`);
  let clock = Date.UTC(2026, 0, 1);
  const now = () => clock;
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  await ingestBdr(db, { items: [{ name: 'Já na fila', country: 'BR' }] }, ['BR'], currentWeights());
  const sources = [];
  const studies = [];
  const modelCalls = [];
  let available = true;
  const discoveryRows = {
    BR: ['MC X', 'Ja-na-fila', 'Brazil High', 'Brazil Low', 'No Country', 'Wrong Country', 'Other Brazil High',
      'Shakira', 'Don Omar', 'Major Contract'],
    MX: ['Mexico High'],
  };
  const channelCountry = new Map();
  const majorChannel = 'UC' + 'm'.repeat(22);
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'test-youtube', MUSICBRAINZ_USER_AGENT: 'test-bdr' },
    wait: async () => {}, now, request: async raw => {
      const url = new URL(raw);
      const query = url.searchParams;
      if (url.hostname === 'www.googleapis.com') {
        if (url.pathname.endsWith('/search')) {
          if (query.get('type') === 'channel') return Response.json({ items: [] });
          const country = query.get('regionCode');
          sources.push(['youtube', country, query.get('q')]);
          assert.equal(query.get('videoCategoryId'), '10');
          return Response.json({ items: discoveryRows[country].map(name => {
            const channelId = name === 'Major Contract' ? majorChannel : name;
            channelCountry.set(channelId, name === 'Wrong Country' ? 'US' : name === 'No Country' ? undefined : country);
            return { snippet: { channelId, channelTitle: name + ' - Topic' } };
          }) });
        }
        const id = query.get('id');
        studies.push(id);
        return Response.json({ items: [{ snippet: { country: channelCountry.get(id) },
          statistics: { viewCount: id === 'Brazil Low' ? '20' : '7000000000', subscriberCount: '8000000' } }] });
      }
      assert.equal(url.hostname, 'musicbrainz.org');
      if (url.pathname.endsWith('/artist')) {
        if (query.get('query').startsWith('artist:')) return Response.json({ artists: [] });
        const country = query.get('query').match(/^country:(\w+)/)[1];
        sources.push(['musicbrainz', country, query.get('query')]);
        return Response.json({ artists: country === 'BR' ? [
          { id: 'brazil-high', name: 'Brazil High', country },
          { id: 'major-contract', name: 'Major Contract', country },
          { id: 'foreign', name: 'Foreign', country: 'US' },
        ] : [] });
      }
      if (url.pathname.endsWith('/release-group')) return Response.json({ 'release-group-count': 1,
        'release-groups': [{ 'first-release-date': '2004-01-01' }] });
      if (url.pathname.endsWith('/artist/major-contract')) {
        assert.ok(query.get('inc').includes('label-rels'));
        return Response.json({ relations: [
          { type: 'recording contract', label: { name: 'Sony Music Latin' } },
          { type: 'youtube', url: { resource: 'https://www.youtube.com/channel/' + majorChannel } },
        ] });
      }
      assert.match(url.pathname, /artist\/brazil-high$/);
      return Response.json({ relations: [] });
    } });
  const read = fn => fn(db);
  let transactions = Promise.resolve();
  const write = fn => transactions = transactions.then(async () => {
    db.exec('BEGIN');
    try {
      const result = await fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
  const verification = createVerification({ read, write, adapters, currentWeights, now });
  const evaluate = async (signals, weights) => {
    modelCalls.push(signals);
    if (!available) throw new Error('model unavailable');
    return { ...scoringResult(signals, weights, ['streaming']), model: 'gemini-mock' };
  };
  const args = { read, write, adapters, verification, currentWeights, enabledMarkets: async () => ['BR', 'MX'],
    evaluate, now };
  const agent = createBdrDiscovery(args);
  const anotherWorker = createBdrDiscovery(args);
  assert.equal((await agent.settings()).dailyCap, 20);
  await agent.configure(1);
  await Promise.all([agent.tick(), anotherWorker.tick()]);
  const { runs } = await agent.settings();
  assert.deepEqual([...runs].sort((a, b) => a.country.localeCompare(b.country)).map(row => [row.country, row.status, row.found,
    row.duplicate, row.below_threshold]), [['BR', 'completed', 8, 2, 4], ['MX', 'completed', 1, 0, 0]]);
  assert.deepEqual(sources.map(row => row.slice(0, 2)).sort(), [
    ['musicbrainz', 'BR'], ['musicbrainz', 'MX'], ['youtube', 'BR'], ['youtube', 'MX'],
  ]);
  assert.ok(sources.some(([source, country, query]) => source === 'youtube' && country === 'BR' && /samba/i.test(query)));
  assert.ok(!studies.some(id => ['MC X', 'Ja-na-fila'].includes(id)));
  assert.ok(!studies.some(id => ['Shakira', 'Don Omar'].includes(id)));
  assert.equal(runs.reduce((sum, row) => sum + row.queued, 0), 1);
  const [candidate] = db.prepare(`SELECT b.* FROM bdr_candidates b JOIN bdr_discovery_runs r ON b.run_id = r.id`).all();
  assert.equal(candidate.status, 'pending');
  assert.equal(candidate.model, 'gemini-mock');
  assert.equal(JSON.parse(candidate.evaluation).verdict, 'high');
  assert.ok(JSON.parse(candidate.evaluation).score >= 70);
  assert.ok(JSON.parse(candidate.payload).verification_owners.youtube_views);
  assert.ok((await getVerification(db, 'bdr', candidate.id)).evidence.some(item =>
    item.field === 'youtube_views' && item.method === 'measured' && item.url && item.verified_at));
  assert.ok(modelCalls.length >= 1);
  assert.ok(modelCalls.every(signals => !Object.hasOwn(signals, 'name') && !/private/.test(JSON.stringify(signals))));
  await agent.tick();
  assert.equal(sources.length, 4);
  clock += 86400000;
  available = false;
  await agent.tick();
  assert.equal(sources.length, 8);
  assert.equal((await agent.settings()).runs.length, 4);
  const failed = (await agent.settings()).runs.filter(row => row.day === '2026-01-02');
  assert.ok(failed.reduce((sum, run) => sum + run.explanation_pending, 0) > 0);
  assert.equal(failed.reduce((sum, run) => sum + run.queued, 0), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM bdr_candidates').get().count, 2);
  const waiting = db.prepare('SELECT payload FROM bdr_discovery_pending').all();
  assert.ok(waiting.length);
  assert.ok(!waiting.some(row => JSON.parse(row.payload).name === 'Major Contract'));
  db.prepare('INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created) VALUES (?, ?, ?, ?, ?)')
    .run('BR', 'don omar', JSON.stringify({ name: 'Don Omar', country: 'BR', youtube_views: 2_000_000_000 }), '[]', new Date(now()).toISOString());

  discoveryRows.BR = [];
  discoveryRows.MX = [];
  available = true;
  clock += 86400000;
  await verification.configure('youtube', true, 0);
  await verification.configure('musicbrainz', true, 0);
  await agent.tick();
  assert.equal(sources.length, 8);
  assert.ok((await agent.settings()).runs.some(row => row.day === '2026-01-03' && row.status === 'deferred' && row.queued === 1));
  const resumed = db.prepare("SELECT b.payload, b.model FROM bdr_candidates b JOIN bdr_discovery_runs r ON b.run_id = r.id WHERE r.day = '2026-01-03'").all();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].model, 'gemini-mock');
  assert.ok(waiting.some(row => JSON.parse(row.payload).name === JSON.parse(resumed[0].payload).name));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM bdr_discovery_pending').get().count, waiting.length - 1);
  await verification.configure('youtube', true, 9500);
  await verification.configure('musicbrainz', true, 1500);
  await agent.tick();
  assert.equal(sources.length, 12);
  assert.ok((await agent.settings()).runs.filter(row => row.day === '2026-01-03').every(row => row.status === 'completed'));
  await agent.configure(0);
  clock += 86400000;
  await agent.tick();
  assert.equal(sources.length, 12);
});

test('failed discovery retries stored candidates once after backoff and still respects the daily cap', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const hour = 3600000;
  let clock = Date.UTC(2026, 0, 1, 8), modelReady = false, searches = 0, evaluations = 0;
  const pending = db.prepare(`INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created)
    VALUES ('BR', ?, ?, '[]', '2026-01-01')`);
  for (const name of ['Pending artist A', 'Pending artist B', 'Pending artist C']) {
    pending.run(name.toLowerCase(), JSON.stringify({ name, country: 'BR', youtube_views: 2000000000 }));
  }
  const read = fn => fn(db), write = read;
  const args = { read, write, now: () => clock,
    adapters: { youtube: { async discover() { searches++; return []; } } },
    verification: { activeSources: async () => ['youtube'] },
    enabledMarkets: async () => ['BR'],
    currentWeights: () => ({ version: 0, weights: initialWeights }),
    evaluate: async (signals, weights) => {
      evaluations++;
      if (!modelReady) throw new Error('Gemini HTTP 429');
      return { ...scoringResult(signals, weights), model: 'gemini-fixture' };
    },
  };
  const agent = createBdrDiscovery(args);
  await agent.configure(2);
  assert.equal(await agent.tick(), true);
  const [initial] = (await agent.settings()).runs;
  assert.equal(initial.status, 'error');
  assert.equal(initial.retry_count, 0);
  clock += hour - 1;
  assert.equal(await agent.tick(), false);
  clock++;
  assert.equal(await createBdrDiscovery(args).tick(), true);
  const [failed] = (await agent.settings()).runs;
  assert.equal(failed.id, initial.id);
  assert.equal(failed.status, 'error');
  assert.equal(failed.retry_count, 1);
  clock += hour;
  modelReady = true;
  const previousEvaluations = evaluations;
  assert.equal(await agent.tick(), false);
  assert.equal(evaluations, previousEvaluations);

  clock = Date.UTC(2026, 0, 2, 8);
  modelReady = false;
  assert.equal(await agent.tick(), true);
  clock += hour;
  modelReady = true;
  const beforeRecovery = evaluations;
  assert.equal(await agent.tick(), true);
  const [recovered] = (await agent.settings()).runs;
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.queued, 2);
  assert.equal(recovered.retry_count, 1);
  assert.equal(evaluations - beforeRecovery, 2);
  assert.equal(searches, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM bdr_discovery_pending').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM bdr_candidates WHERE run_id = ?').get(recovered.id).count, 2);
  assert.equal(await agent.tick(), false);
});

test('discovery does not spend the same-day retry when all provider searches are budget-blocked', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  let clock = Date.UTC(2026, 0, 1, 8), searchError = 'HTTP 503';
  const useDb = fn => fn(db);
  const agent = createBdrDiscovery({ read: useDb, write: useDb, now: () => clock,
    adapters: { youtube: { async discover() { if (searchError) throw new Error(searchError); return []; } } },
    verification: { activeSources: async () => ['youtube'] },
    enabledMarkets: async () => ['BR'],
    currentWeights: () => ({ version: 0, weights: initialWeights }),
  });
  await agent.tick();
  const [initial] = (await agent.settings()).runs;
  assert.equal(initial.status, 'error');
  clock += 3600000;
  searchError = 'budget';
  await agent.tick();
  const [blocked] = (await agent.settings()).runs;
  assert.equal(blocked.id, initial.id);
  assert.equal(blocked.status, 'error');
  assert.equal(blocked.retry_count, 0);
  searchError = null;
  await agent.tick();
  const [recovered] = (await agent.settings()).runs;
  assert.equal(recovered.id, initial.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.retry_count, 1);
});

test('daily discovery gives artists and businesses ten slots each when both have qualified candidates', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const pending = db.prepare(`INSERT INTO bdr_discovery_pending (country, identity, payload, evidence, created)
    VALUES ('BR', ?, ?, '[]', '2026-01-01')`);
  for (let i = 0; i < 12; i++) {
    const artist = { name: 'Artist ' + i, country: 'BR', youtube_views: 2000000000 };
    const publisher = { name: 'Publisher ' + i, country: 'BR', segment: 'b2b', business_type: 'catalog_owner',
      catalog_release_count: 200, ...(i === 11 && { publisher_profile: 'independent_publisher' }) };
    for (const candidate of [artist, publisher]) pending.run(candidate.name.toLowerCase(), JSON.stringify(candidate));
  }
  const read = fn => fn(db), write = read;
  const discovery = createBdrDiscovery({ read, write, adapters: {}, verification: { activeSources: async () => [] },
    currentWeights, now, enabledMarkets: async () => ['BR'],
    evaluate: async (signals, weights) => ({ ...scoringResult(signals, weights), model: 'gemini-fixture' }),
  });
  await discovery.tick();
  const candidates = db.prepare('SELECT payload FROM bdr_candidates ORDER BY rowid').all().map(row => JSON.parse(row.payload));
  assert.deepEqual(candidates.map(row => row.segment ?? 'b2c'), Array.from({ length: 10 }, () => ['b2c', 'b2b']).flat());
  assert.equal(candidates[1].name, 'Publisher 11');
  assert.equal((await discovery.settings()).runs[0].queued, 20);
});

test('discovery and chat share a quota ceiling that leaves half for verification', async t => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const agent = createVerification({ read: fn => fn(db), write: fn => fn(db), adapters: {} });
  await agent.configure('youtube', true, 408);
  assert.equal(await agent.spendDiscovery('youtube', 100, 1), true);
  assert.equal(await agent.spendDiscovery('youtube', 2, 1), false);
  assert.equal(await agent.spend('youtube', 104, { id: 1, role: 'admin' }), true);
  assert.equal(await agent.spend('youtube', 1, { id: 1, role: 'admin' }), false);
  assert.equal(await agent.spend('youtube', 204), true);
  assert.equal(await agent.spend('youtube', 1), false);
});

test('market searches get quota before studies and budget-only skips can retry the same day', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const now = () => Date.UTC(2026, 0, 1);
  const read = fn => fn(db);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const events = [];
  const adapters = { youtube: { available: true, async discover({ country }, spend) {
    if (!await spend('youtube', 100)) throw Error('budget');
    events.push('search ' + country);
    return [{ id: country, name: 'Artist ' + country, url: 'https://www.youtube.com/@' + country }];
  }, async fetch(identity, spend) {
    events.push('study ' + identity.id);
    if (!await spend('youtube', 100)) throw Error('budget');
    return [];
  } } };
  const verification = createVerification({ read, write: read, adapters, currentWeights, now });
  await verification.configure('youtube', true, 808);
  const agent = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights,
    enabledMarkets: () => ['BR', 'MX', 'CL'], now });
  await agent.tick();
  assert.deepEqual(events.map(event => event.split(' ')[0]), ['search', 'search', 'study', 'study']);
  const first = events.filter(event => event.startsWith('search')).map(event => event.slice(7));
  assert.equal((await agent.settings()).runs.length, 2);
  const skipped = ['BR', 'MX', 'CL'].find(country => !first.includes(country));
  await verification.configure('youtube', true, 1608);
  await agent.tick();
  assert.deepEqual(events.slice(4), ['search ' + skipped, 'study ' + skipped]);
  assert.equal((await agent.settings()).runs.length, 3);
});

test('MusicBrainz-only discoveries study linked channels in order and keep the most followed within budget', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const requests = [];
  const channelUrl = id => 'https://www.youtube.com/channel/' + id;
  const artist = { id: 'mb', name: 'Linked Musician', country: 'BR', url: 'https://musicbrainz.org/artist/mb' };
  const adapters = {
    youtube: { available: true, discover: async () => [], linked: ({ youtube_url: url }) => ({ id: url.split('/').at(-1), url }),
      async fetch({ id, url }, spend) {
        if (!await spend('youtube', 1)) throw Error('budget');
        requests.push(id);
        return [{ field: 'youtube_views', value: 2_000_000_000, url, method: 'measured' },
          { field: 'youtube_subscribers', value: id === 'first' ? 20_000 : 100_000, url, method: 'measured' }];
      } },
    musicbrainz: { available: true, discover: async () => [artist],
      artistProfile: async () => ({ youtube: ['first', 'best', 'over-budget'].map(channelUrl) }),
      fetch: async () => [{ field: 'catalog_start_year', value: 2005, url: artist.url, method: 'measured' }] },
  };
  const read = fn => fn(db);
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const verification = createVerification({ read, write: read, adapters, currentWeights, now });
  await verification.configure('youtube', true, 8);
  const agent = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights,
    evaluate: async (signals, weights) => ({ ...scoringResult(signals, weights), model: 'gemini-mock' }), enabledMarkets: () => ['BR'], now });
  await agent.tick();
  assert.deepEqual(requests, ['first', 'best']);
  const { id, payload } = db.prepare('SELECT id, payload FROM bdr_candidates').get();
  assert.equal(JSON.parse(payload).youtube_url, channelUrl('best'));
  const { evidence } = await getVerification(db, 'bdr', id);
  assert.equal(evidence.find(row => row.field === 'youtube_views').url, channelUrl('best'));
  assert.equal(evidence.find(row => row.field === 'catalog_start_year').url, artist.url);
});

test('YouTube discovery only returns the artist’s own plausible channel', async () => {
  const rows = [
    ['topic', 'Ana Luz - Topic', 'Song title'],
    ['live-topic', 'Clara Luz - Topic', 'Canção - Ao Vivo'],
    ['official', 'Banda Lua (Official)', 'Another track'],
    ['name', 'Mar Azul', 'Mar Azul — Canción'],
    ['vevo', 'LuaVEVO', 'Lua - Video'],
    ['label', 'Som Records', 'Mar Azul - Canción'],
    ['label-topic', 'Som Records - Topic', 'Mar Azul - Canción'],
    ['production', 'Som Produções', 'Mar Azul - Canción'],
    ['aggregator', 'Various Artists VEVO', 'Lua - Video'],
    ['unsigned-match', 'Som TV', 'Artista - Canción'],
    ['generic', 'Random Channel', 'A new song'],
  ];
  const { youtube } = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture' },
    request: async () => Response.json({ items: rows.map(([channelId, channelTitle, title]) => ({ snippet: { channelId, channelTitle, title } })) }) });
  const artists = await youtube.discover({ country: 'BR', market: 'Brasil' }, () => true);
  assert.deepEqual(artists.map(({ name, url }) => [name, url]), [
    ['Ana Luz', 'https://www.youtube.com/channel/topic'],
    ['Clara Luz', 'https://www.youtube.com/channel/live-topic'],
    ['Banda Lua', 'https://www.youtube.com/channel/official'],
    ['Mar Azul', 'https://www.youtube.com/channel/name'],
    ['Lua', 'https://www.youtube.com/channel/vevo'],
  ]);
});

test('a MusicBrainz homonym contributes evidence only with a matching channel relation, including on refresh', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  const performers = [
    { name: 'Linked Artist', channel: 'UC' + 'a'.repeat(22), id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
    { name: 'Unlinked Artist', channel: 'UC' + 'b'.repeat(22), id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
  ];
  const channelUrl = channel => 'https://www.youtube.com/channel/' + channel;
  const studied = [];
  const adapters = createVerificationSources({ env: { YOUTUBE_API_KEY: 'fixture', MUSICBRAINZ_USER_AGENT: 'fixture' }, wait: async () => {},
    request: async raw => {
      const url = new URL(raw);
      if (url.hostname === 'www.googleapis.com') {
        if (url.pathname.endsWith('/search')) return Response.json({ items: performers.map(row =>
          ({ snippet: { channelId: row.channel, channelTitle: row.name + ' - Topic' } })) });
        const handle = url.searchParams.get('forHandle');
        if (handle) return Response.json({ items: [{ id: performers[handle === '@linked' ? 0 : 1].channel,
          snippet: { title: 'Artist' } }] });
        return Response.json({ items: [{ snippet: { country: 'BR' }, statistics: { viewCount: '2000000000' } }] });
      }
      assert.equal(url.hostname, 'musicbrainz.org');
      if (url.pathname.endsWith('/artist')) return Response.json({ artists: performers.map(({ id, name }) => ({ id, name, country: 'BR' })) });
      if (url.pathname.endsWith('/release-group')) {
        studied.push(url.searchParams.get('artist'));
        return Response.json({ 'release-group-count': 1, 'release-groups': [{ 'first-release-date': '2005-01-01' }] });
      }
      const id = url.pathname.split('/').at(-1);
      const channel = id === performers[0].id ? performers[0].channel : 'UC' + 'c'.repeat(22);
      return Response.json({ relations: [{ url: { resource: channelUrl(channel) } }] });
    } });
  const read = fn => fn(db);
  const now = () => Date.UTC(2026, 0, 1);
  const currentWeights = () => ({ version: 0, weights: initialWeights });
  const verification = createVerification({ read, write: read, adapters, currentWeights, now, afterChange: () => {} });
  const agent = createBdrDiscovery({ read, write: read, adapters, verification, currentWeights,
    evaluate: async (signals, weights) => ({ ...scoringResult(signals, weights), model: 'gemini-mock' }), enabledMarkets: () => ['BR'], now });
  await agent.tick();
  for (let i = 0; i < 4; i++) assert.equal(await verification.tick(), true);
  const candidates = db.prepare('SELECT id, payload FROM bdr_candidates').all();
  assert.equal(candidates.length, 2);
  for (const candidate of candidates) {
    const payload = JSON.parse(candidate.payload);
    const linked = payload.name === performers[0].name;
    const { evidence, jobs } = await getVerification(db, 'bdr', candidate.id);
    assert.equal(jobs.find(row => row.source === 'musicbrainz')?.status, linked ? 'verified' : 'unavailable');
    assert.equal(evidence.some(row => row.source === 'musicbrainz'), linked);
    assert.equal(payload.catalog_start_year, linked ? 2005 : undefined);
    assert.equal(evidence.find(row => row.field === 'youtube_views')?.url, channelUrl(performers[linked ? 0 : 1].channel));
  }
  assert.deepEqual(studied, [performers[0].id, performers[0].id]);
  const linkedCandidate = candidates.find(row => JSON.parse(row.payload).name === performers[0].name);
  const addLead = db.prepare(`INSERT INTO leads (name, artist, email, phone, country, genre, distributor, publisher,
    links, source, rep, notes, stage, youtube_url) VALUES ('Linked Artist', '', '', '', 'BR', '', '', '', '', '', 1, '', 'new', ?) RETURNING id`);
  const lead = addLead.get('https://m.youtube.com/@linked/videos?view=0');
  db.prepare('UPDATE bdr_candidates SET lead = ? WHERE id = ?').run(lead.id, linkedCandidate.id);
  const enqueue = db.prepare(`INSERT INTO verification_jobs (kind, target, source, next_at, status)
    VALUES ('lead', ?, 'musicbrainz', '2026-01-01', 'queued')
    ON CONFLICT (kind, target, source) DO UPDATE SET next_at = excluded.next_at, status = excluded.status`);
  enqueue.run(String(lead.id));
  assert.equal(await verification.tick(), true);
  assert.equal((await getVerification(db, 'lead', String(lead.id))).jobs[0].status, 'verified');
  db.prepare('UPDATE leads SET youtube_url = ? WHERE id = ?').run('https://youtube.com/@unlinked', lead.id);
  enqueue.run(String(lead.id));
  assert.equal(await verification.tick(), true);
  assert.equal((await getVerification(db, 'lead', String(lead.id))).jobs[0].status, 'unavailable');
  assert.deepEqual(studied, [performers[0].id, performers[0].id, performers[0].id]);
});
