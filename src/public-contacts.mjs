import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const agent = 'HandaCRM';
const privateIPs = new BlockList();
for (const [ip, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  privateIPs.addSubnet(ip, prefix);
}
export const webPage = value => {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        !url.hostname.startsWith('[') && !isIP(url.hostname) && url.hostname.includes('.') &&
        !/(?:ecad|iswc|themlc|mlcnet|mlc-net)/i.test(url.hostname)) {
      url.hash = '';
      return url;
    }
  } catch {}
  return null;
};
async function read(url) {
  const signal = AbortSignal.timeout(6000);
  const { address } = await lookup(url.hostname, { family: 4 });
  if (signal.aborted || privateIPs.check(address)) return null;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: false, signal, headers: { 'User-Agent': agent + '/1.0 (public professional contacts)' },
      lookup: (_name, options, callback) => options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4),
    }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        return resolve({ status: response.statusCode });
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        if ((size += chunk.length) > 256_000) response.destroy(new Error('Page too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: 200, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function matchesRobotsRule(rule, path) {
  const end = rule.endsWith('$');
  const fragments = (end ? rule.slice(0, -1) : rule).split('*');
  if (fragments.length === 1) return end ? path === fragments[0] : path.startsWith(fragments[0]);
  const prefix = fragments.shift();
  if (!path.startsWith(prefix)) return false;
  let offset = prefix.length, limit = path.length;
  if (end) {
    const suffix = fragments.pop();
    if (!path.endsWith(suffix)) return false;
    limit -= suffix.length;
    if (offset > limit) return false;
  }
  for (const fragment of fragments) {
    if (!fragment) continue;
    const match = path.indexOf(fragment, offset);
    if (match < 0 || match + fragment.length > limit) return false;
    offset = match + fragment.length;
  }
  return true;
}

export function robotsAllows(robots, url) {
  let group = null;
  const groups = [];
  for (const line of robots.split(/\r?\n/)) {
    const rule = line.replace(/#.*$/, '').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (!rule) continue;
    const [, key, value] = rule;
    const lower = key.toLowerCase();
    if (lower === 'user-agent') {
      if (!group || group.rules.length) groups.push(group = { agents: [], rules: [] });
      group.agents.push(value.toLowerCase());
    } else if (group && (lower === 'allow' || lower === 'disallow')) group.rules.push({ allow: lower === 'allow', value });
  }
  const specific = groups.filter(item => item.agents.includes(agent.toLowerCase()));
  const path = url.pathname + url.search;
  const rules = (specific.length ? specific : groups.filter(item => item.agents.includes('*'))).flatMap(item => item.rules);
  let winner;
  for (const rule of rules) {
    if (!rule.value.startsWith('/')) continue;
    if (!matchesRobotsRule(rule.value, path)) continue;
    if (!winner || winner.value.length < rule.value.length || (winner.value.length === rule.value.length && rule.allow)) winner = rule;
  }
  return winner?.allow ?? true;
}

function extract(html, url) {
  const rows = [];
  html = html.replace(/<!--[\s\S]*?-->|<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '');
  for (const anchor of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
    const [, , href, contents] = anchor;
    const label = contents.replace(/<[^>]+>/g, ' ').toLowerCase();
    const professional = /\b(?:booking|management|press|business|imprensa|prensa|contrataciones|contratacao|contratação|assessoria|representación)\b/i;
    const email = href.match(/^mailto:([a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,})(?:\?|$)/i)?.[1];
    if (email && (professional.test(label) || professional.test(email.split('@')[0].replace(/[._-]/g, ' ')))) {
      rows.push({ kind: 'email', value: email.toLowerCase(), source: url.href });
    }
    const phone = href.match(/^tel:(\+[1-9][\d(). -]{7,25})(?:$)/i)?.[1] ??
      href.match(/^https:\/\/wa\.me\/([1-9]\d{7,14})(?:[/?#]|$)/i)?.[1];
    const digits = phone?.replace(/\D/g, '');
    if (digits && /^[1-9]\d{7,14}$/.test(digits) && professional.test(label)) {
      rows.push({ kind: 'phone', value: '+' + digits, source: url.href });
    }
  }
  return rows;
}

const agentRole = /(?:\b(?:booking|management|manager|mánager|empresári[oa]|empresari[oa]|contratación|contrataciones|contratação|contratacao|representación|agenciamento)\b)/iu;
const pressRole = /\b(?:press|prensa|imprensa|media|mídia)\b/iu;
const officialSite = /\b(?:website|site oficial|sitio oficial)\b/i;
const agentAgency = /(?:agência|agency|agencia|escritório|oficina)\s*:\s*([^<>|\r\n]{1,120})/iu;
const agentName = /(?:manager|mánager|empresári[oa]|empresari[oa])\s*:\s*([^<>|@:\r\n]{1,100})(?=[|\r\n<]|$)/iu;
const emailAddress = /[a-z\d._%+-]+@[a-z\d.-]+\.[a-z]{2,}/i;
const phoneNumber = /\+[1-9](?:[\d(). -]{6,24})\d/;
const plainText = html => html.replace(/<[^>]+>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ');
const agentAnchors = /<a\b[^>]*\bhref\s*=\s*["']([^"'?#]+)(?:[?#][^"']*)?["'][^>]*>([\s\S]*?)<\/a>/gi;
const emailRole = value => value.split('@')[0].replace(/[._%+-]/g, ' ');
const joinHtmlLines = html => html.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>|<[^>]+>/gi,
  element => element.replace(/\r?\n\s*/g, ' '));

function contactValues(block) {
  const contacts = {};
  let role, offset = 0;
  const add = (kind, value, label) => {
    if (!value) return;
    const alias = kind === 'email' ? emailRole(value) : '';
    if (!pressRole.test(alias) && (label ?? role ?? (agentRole.test(alias) ? 'agent' : null)) === 'agent') {
      contacts[kind] ??= value;
    }
  };
  const scanText = text => {
    const tokens = new RegExp('(?<email>' + emailAddress.source + ')|(?<phone>' + phoneNumber.source +
      ')|(?<heading>' + agentRole.source + '|' + pressRole.source + ')\\s*[:–—]|(?<separator>[|;•])', 'giu');
    for (const { groups } of text.matchAll(tokens)) {
      if (groups.heading) role = pressRole.test(groups.heading) ? 'press' : 'agent';
      else if (groups.separator) role = undefined;
      else if (groups.email) add('email', groups.email);
      else add('phone', groups.phone);
    }
  };
  for (const match of block.matchAll(agentAnchors)) {
    const [anchor, href, htmlLabel] = match;
    scanText(plainText(block.slice(offset, match.index)));
    offset = match.index + anchor.length;
    const label = plainText(htmlLabel).replace(emailAddress, '').replace(phoneNumber, '');
    const anchorRole = pressRole.test(label) ? 'press' : agentRole.test(label) ? 'agent' : undefined;
    const email = href.match(/^mailto:(.+)$/i)?.[1].match(emailAddress)?.[0];
    const phone = href.match(/^tel:(.+)$/i)?.[1].match(phoneNumber)?.[0] ??
      href.match(/^https:\/\/wa\.me\/([1-9]\d{7,14})\/?$/i)?.[1]?.replace(/^/, '+');
    if (email || phone) {
      add('email', email, role ?? anchorRole);
      add('phone', phone, role ?? anchorRole);
    } else if ((role ?? anchorRole) !== 'press' && (role === 'agent' || anchorRole === 'agent' || officialSite.test(label))) {
      contacts.links ??= [];
      contacts.links.push(href);
    }
  }
  scanText(plainText(block.slice(offset)));
  return contacts;
}

export function extractAgent(html, url, links = []) {
  const clean = joinHtmlLines(html.replace(/<!--[\s\S]*?-->|<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, ''));
  const descriptions = [...clean.matchAll(/<meta\s+(?:name|property)=["'](?:og:)?description["']\s+content=["']([^"']+)["']/gi)].map(match => match[1]);
  let partial = null;
  for (const block of [...clean.split(/<\/(?:div|p|li|section|footer)>|<br\s*\/?>|\r?\n/i), ...descriptions]) {
    const plain = plainText(block).trim();
    if (plain.length > 600) continue;
    const { email, phone, links: related = [] } = contactValues(block);
    links.push(...related);
    if (!email && !phone && !agentRole.test(plain)) continue;
    const agency = plain.match(agentAgency)?.[1].trim();
    const labeledName = block.match(agentName)?.[1].trim();
    const name = labeledName && /^[\p{L}\p{M}][\p{L}\p{M} .'-]{1,99}$/u.test(labeledName) ? labeledName : '';
    if (email || phone) return { name: name || partial?.name, agency: agency || partial?.agency, email, phone, source: url.href };
    if (!partial && (agency || name)) partial = { name, agency, source: url.href };
  }
  return partial;
}

export function createPublicContactCollector({ fetchPage = read } = {}) {
  return async (links, spend, { artistAgent = false } = {}) => {
    const selected = [...new Set(links)].map(webPage).filter(Boolean).slice(0, 2);
    const found = [];
    const policies = new Map();
    let partial = null;
    for (let index = 0; index < selected.length && index < 2; index++) {
      const page = selected[index];
      try {
        if (!policies.has(page.origin)) {
          if (!await spend()) break;
          policies.set(page.origin, await fetchPage(new URL('/robots.txt', page)));
        }
        const robots = policies.get(page.origin);
        if (!robots || (robots.status !== 404 && (robots.status !== 200 || !robotsAllows(robots.body, page)))) continue;
        if (!await spend()) break;
        const result = await fetchPage(page);
        if (result?.status === 200) {
          if (artistAgent) {
            const links = [];
            const contact = extractAgent(result.body, page, links);
            if (contact?.email || contact?.phone) return contact;
            partial ??= contact;
            for (const href of links) {
              const linked = webPage(URL.parse(href, page)?.href);
              if (linked && !selected.some(existing => existing.href === linked.href)) {
                selected.splice(index + 1, 0, linked);
                break;
              }
            }
          } else found.push(...extract(result.body, page));
        }
      } catch {}
    }
    return artistAgent ? partial : found;
  };
}
