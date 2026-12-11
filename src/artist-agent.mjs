import { randomUUID } from 'node:crypto';
import { extractAgent, webPage } from './public-contacts.mjs';

export const artistAgent = lead => lead.segment === 'b2c' && lead.artist_agent ? JSON.parse(lead.artist_agent) : null;

export function sourcedArtistAgent(input) {
  const { name = '', agency = '', email = '', phone = '', source = '' } = input;
  if (![name, agency, email, phone, source].every(value => typeof value === 'string')) return undefined;
  const values = { name: name.trim(), agency: agency.trim(), email: email.trim(), phone: phone.trim().replace(/[\s().-]/g, '') };
  if (!Object.values(values).some(Boolean) && !source.trim()) return null;
  const url = source.length <= 2000 && webPage(source.trim());
  if (!url || !Object.values(values).some(Boolean) ||
      [values.name, values.agency, values.email].some(value => value.length > 250 || /[\r\n]/.test(value)) ||
      (values.email && !/^[^@\s?&#:/]+@[^@\s?&#:/]+\.[^@\s?&#:/]+$/.test(values.email)) ||
      (values.phone && !/^\+[1-9]\d{7,14}$/.test(values.phone))) return undefined;
  return { ...values, source: url.href };
}

const source = 'artist_agent';
const eligible = "segment = 'b2c' AND icp_score >= 70 AND is_demo = 0 AND artist_agent IS NULL";
const dayMs = 86400000;
const iso = ms => new Date(ms).toISOString();

function researchLinks(lead) {
  const about = webPage(lead.youtube_url);
  if (about && ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(about.hostname) &&
      /^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)\/?$/.test(about.pathname)) {
    about.pathname = about.pathname.replace(/\/$/, '') + '/about';
    about.search = '';
  }
  const other = (lead.links ?? '').match(/https:\/\/[^\s,;]+/gi) ?? [];
  return [lead.website_url, about?.href, lead.instagram_url, ...other].map(webPage).filter(Boolean).map(url => url.href);
}

export function createArtistAgentResearch({ read, write, collect, spend, youtubeBio, now = Date.now }) {
  let running = false;
  return async function tickArtistAgents() {
    if (running) return false;
    running = true;
    try {
      const start = now();
      const at = iso(start);
      const day = at.slice(0, 10);
      const due = "j.last_run IS NULL OR j.next_at <= ?";
      const query = `SELECT l.* FROM leads l LEFT JOIN verification_jobs j ON j.kind = 'lead'
        AND j.target = CAST(l.id AS TEXT) AND j.source = ? WHERE ${eligible} AND (${due})
        ORDER BY CASE WHEN j.last_run IS NULL THEN 0 ELSE 1 END, COALESCE(l.icp_scored_at, '') DESC, l.id LIMIT 1`;
      const remaining = async db => {
        const config = await db.prepare('SELECT enabled FROM agent_sources WHERE source = ?').get('public_contacts');
        if (config && !config.enabled) return false;
        const { count } = await db.prepare('SELECT COUNT(*) AS count FROM verification_jobs WHERE source = ? AND last_run >= ?').get(source, day);
        return Number(count) < 2;
      };
      if (!await read(async db => await remaining(db) && await db.prepare(query).get(source, at))) return false;
      const claim = randomUUID();
      const lead = await write(async db => {
        if (!await remaining(db)) return null;
        const candidate = await db.prepare(query).get(source, at);
        if (!candidate) return null;
        await db.prepare("INSERT INTO verification_jobs (kind, target, source, next_at, status, last_run, claim) VALUES ('lead', ?, ?, ?, 'running', ?, ?) ON CONFLICT (kind, target, source) DO UPDATE SET next_at = excluded.next_at, status = excluded.status, last_run = excluded.last_run, claim = excluded.claim")
          .run(String(candidate.id), source, iso(start + dayMs), at, claim);
        return candidate;
      });
      if (!lead) return false;
      let budgetBlocked = false, contact = null;
      let found = await collect(researchLinks(lead), async () => {
        const allowed = await spend(day);
        if (!allowed) budgetBlocked = true;
        return allowed;
      }, { artistAgent: true });
      if (!found?.email && !found?.phone && youtubeBio && lead.youtube_url) {
        try {
          const bio = await youtubeBio(lead, day);
          if (bio && webPage(bio.url)) found = extractAgent(bio.text, webPage(bio.url)) ?? found;
        } catch (error) {
          if (error.message === 'budget') budgetBlocked = true;
        }
      }
      if (found?.email || found?.phone) contact = sourcedArtistAgent(found) ?? null;
      await write(async db => {
        const changed = await db.prepare("UPDATE verification_jobs SET status = ?, next_at = ?, claim = NULL WHERE kind = 'lead' AND target = ? AND source = ? AND claim = ?")
          .run(contact ? 'verified' : budgetBlocked ? 'deferred' : 'unavailable',
            iso(start + (budgetBlocked ? 1 : 30) * dayMs), String(lead.id), source, claim);
        if (contact && (changed.changes ?? changed.rowCount)) {
          await db.prepare("UPDATE leads SET artist_agent = ? WHERE id = ? AND " + eligible + " AND artist = ? AND name = ?")
            .run(JSON.stringify(contact), lead.id, lead.artist, lead.name);
        }
      });
      return true;
    } finally { running = false; }
  };
}
