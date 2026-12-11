import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArtistAgentResearch } from '../src/artist-agent.mjs';
import { openDb } from '../src/db.mjs';
import { createPublicContactCollector, extractAgent, robotsAllows } from '../src/public-contacts.mjs';

test('public contact robots rules match long wildcards and anchored literal paths', () => {
  const url = path => new URL(path, 'https://artist.example.test');
  assert.equal(robotsAllows('User-agent: *\nDisallow: /' + '*a'.repeat(80) + 'b$', url('/' + 'a'.repeat(180))), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /' + '*a'.repeat(80) + 'b$', url('/' + 'a'.repeat(180) + 'b')), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /a*a$', url('/a')), true);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /a**a$', url('/aa')), false);
  assert.equal(robotsAllows('User-agent: *\nDisallow: /booking?ref=x$\nAllow: /booking?ref=x$', url('/booking?ref=x')), true);
});

test('artist-agent research is first for high-scoring B2C leads and backfills at most two per UTC day', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  let clock = Date.UTC(2026, 0, 2);
  const insert = db.prepare("INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, segment, icp_score, icp_scored_at, website_url) VALUES (?, 'Private', 'Stage Name', '', '', 'BR', '', '', '', '', '', 1, '', 'new', ?, ?, ?, ?)");
  const site = n => 'https://artist' + n + '.example.test/contact';
  for (const [id, segment, score, at] of [[1, 'b2c', 70, '2026-01-01'], [2, 'b2c', 84, '2026-01-02'],
    [3, 'b2c', 90, '2025-12-30'], [4, 'b2c', 69, '2026-01-02'], [5, 'b2b', 95, '2026-01-02']]) {
    insert.run(id, segment, score, at, site(id));
  }
  const fetched = [];
  const collect = createPublicContactCollector({ async fetchPage(url) {
    if (url.pathname === '/robots.txt') return { status: 404 };
    fetched.push(url.href);
    return { status: 200, body: url.href === site(2)
      ? '<p>Manager: Stage Office | Agency: Fixture Agency</p><p>Booking: team@example.test</p>'
      : url.href === site(3) ? '<p>General inquiries: hello@example.test</p>'
      : '<p><a href="mailto:booking@example.test">Booking</a></p>' };
  } });
  const useDb = fn => fn(db);
  const tick = createArtistAgentResearch({ read: useDb, write: useDb, collect, spend: async () => true, now: () => clock });
  assert.equal(await tick(), true);
  assert.equal(await tick(), true);
  assert.equal(await tick(), false);
  assert.deepEqual(fetched, [site(2), site(1)]);
  clock += 86400000;
  assert.equal(await tick(), true);
  assert.equal(await tick(), false);
  assert.deepEqual(fetched, [site(2), site(1), site(3)]);
  const results = db.prepare('SELECT id, artist_agent FROM leads ORDER BY id').all();
  assert.deepEqual(JSON.parse(results[0].artist_agent), { name: '', agency: '', email: 'booking@example.test', phone: '', source: site(1) });
  assert.deepEqual(JSON.parse(results[1].artist_agent), { name: 'Stage Office', agency: 'Fixture Agency', email: 'team@example.test', phone: '', source: site(2) });
  assert.ok(results.slice(2).every(row => row.artist_agent === null));
});

test('artist-agent collector follows public booking links within the page budget and excludes registry pages', async () => {
  const calls = [];
  const collect = createPublicContactCollector({ async fetchPage(url) {
    calls.push(url.href);
    return url.pathname === '/robots.txt' ? { status: 404 } :
      { status: 200, body: url.pathname === '/booking'
        ? '<p><a href="https://wa.me/5511999990000">Artist booking</a></p>'
        : '<p>Manager: Stage Office</p><a href="https://www.themlc.com/">Artist management</a><a\n href = "/booking">\nBooking\n</a>' };
  } });
  const contact = await collect(['https://iswcnet.cisac.org/', 'https://artist.example.test/'], async () => true, { artistAgent: true });
  assert.equal(contact.phone, '+5511999990000');
  assert.equal(contact.source, 'https://artist.example.test/booking');
  assert.deepEqual(calls, ['https://artist.example.test/robots.txt', 'https://artist.example.test/', 'https://artist.example.test/booking']);
});

test('artist-agent extraction keeps press addresses separate from booking in the same paragraph', () => {
  const url = new URL('https://artist.example.test/booking');
  for (const html of [
    '<p>Press: <a href="mailto:news@example.test">Contact</a> | Booking: <a href="mailto:team@example.test">Contact</a></p>',
    '<p><a href="mailto:news@example.test">Press</a> <a href="mailto:team@example.test">Booking</a></p>',
    '<p>Imprensa: news@example.test; Contratação: team@example.test</p>',
    '<p>Booking: team@example.test; Press: news@example.test</p>',
    '<p>Press: <a href="mailto:news@example.test">Press office inquiries</a> Booking: <a href="mailto:team@example.test">Contact</a></p>',
    '<p>Press: <a href="mailto:news@example.test">Worldwide media inquiries</a> Booking: <a href="mailto:team@example.test">Representatives for all markets</a></p>',
  ]) assert.equal(extractAgent(html, url)?.email, 'team@example.test');
  assert.equal(extractAgent('<p>Booking info | <a href="mailto:news@example.test">Press</a></p>', url)?.email, undefined);
  assert.equal(extractAgent('<p>Press: ask our publicity team at <a href="mailto:news@example.test">Email</a> Booking: details coming soon</p>', url)?.email, undefined);
  assert.equal(extractAgent('<p>Booking: <a href="mailto:press@example.test">Booking</a></p>', url)?.email, undefined);
  const withPressPhone = extractAgent('<p>Booking: team@example.test Press: <a href="tel:+5511999991111">Call us</a></p>', url);
  assert.equal(withPressPhone?.email, 'team@example.test');
  assert.equal(withPressPhone?.phone, undefined);
  const withPressAlias = extractAgent('<p>Booking: <a href="mailto:press@example.test">Email</a> <a href="tel:+5511999992222">Call</a></p>', url);
  assert.equal(withPressAlias?.email, undefined);
  assert.equal(withPressAlias?.phone, '+5511999992222');
});

test('artist-agent research does not finish on a name-only result and tries the linked channel', async t => {
  const db = openDb(':memory:', { demo: false });
  t.after(() => db.close());
  db.prepare("INSERT INTO leads (id, name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, segment, icp_score, website_url, youtube_url) VALUES (1, 'Artist', 'Artist', '', '', 'BR', '', '', '', '', '', 1, '', 'new', 'b2c', 70, 'https://artist.example.test/', 'https://www.youtube.com/@fixture')").run();
  let clock = Date.UTC(2026, 0, 1), bio = 'Manager: Studio Name';
  const useDb = fn => fn(db);
  const url = 'https://www.youtube.com/channel/fixture/about';
  const tick = createArtistAgentResearch({ read: useDb, write: useDb, now: () => clock,
    collect: async () => ({ name: 'Studio Name', source: 'https://artist.example.test/' }),
    youtubeBio: async () => ({ text: bio, url }) });
  assert.equal(await tick(), true);
  assert.equal(db.prepare('SELECT artist_agent FROM leads').get().artist_agent, null);
  assert.equal(db.prepare('SELECT status FROM verification_jobs').get().status, 'unavailable');
  clock += 30 * 86400000;
  bio += '\nBooking: studio@example.test';
  assert.equal(await tick(), true);
  assert.deepEqual(JSON.parse(db.prepare('SELECT artist_agent FROM leads').get().artist_agent),
    { name: 'Studio Name', agency: '', email: 'studio@example.test', phone: '', source: url });
});

test('artist-agent extraction preserves booking anchors wrapped across source lines', () => {
  const url = new URL('https://artist.example.test/booking');
  const contact = extractAgent('<p>Booking: <a\n class="contact"\n href="mailto:team@example.test">\nContact us\n</a></p>', url);
  assert.equal(contact?.email, 'team@example.test');
  assert.equal(extractAgent('<p><a\n href="https://wa.me/5511999990000">\nArtist booking\n</a></p>', url)?.phone, '+5511999990000');
});

test('the public collector caps page bytes and scans malformed HTML without retrying every opening anchor', async () => {
  const url = new URL('https://artist.example.test/booking');
  const contact = '<p>Booking: <a href="mailto:team@example.test">Email</a></p>';
  const nested = '<a href="/unfinished">'.repeat(8000) + '</p>';
  assert.equal(extractAgent(nested + contact, url)?.email, 'team@example.test');
  assert.equal(extractAgent('é'.repeat(100000) + contact, url), null);
  const collect = createPublicContactCollector({ fetchPage: async page => page.pathname === '/robots.txt'
    ? { status: 404 } : { status: 200, body: contact + 'é'.repeat(100000) } });
  assert.equal(await collect([url.href], async () => true, { artistAgent: true }), null);
});
