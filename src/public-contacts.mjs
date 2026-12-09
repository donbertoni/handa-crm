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
const webPage = value => {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        !url.hostname.startsWith('[') && !isIP(url.hostname)) {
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
    const end = rule.value.endsWith('$');
    const pattern = (end ? rule.value.slice(0, -1) : rule.value).split('*')
      .map(fragment => fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    if (!new RegExp('^' + pattern + (end ? '$' : '')).test(path)) continue;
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

export function createPublicContactCollector({ fetchPage = read } = {}) {
  return async (links, spend) => {
    const selected = [...new Set(links)].slice(0, 2).map(webPage).filter(Boolean);
    const found = [];
    const policies = new Map();
    for (const page of selected) {
      try {
        if (!policies.has(page.origin)) {
          if (!await spend()) break;
          policies.set(page.origin, await fetchPage(new URL('/robots.txt', page)));
        }
        const robots = policies.get(page.origin);
        if (!robots || (robots.status !== 404 && (robots.status !== 200 || !robotsAllows(robots.body, page)))) continue;
        if (!await spend()) break;
        const result = await fetchPage(page);
        if (result?.status === 200) found.push(...extract(result.body, page));
      } catch {}
    }
    return found;
  };
}
