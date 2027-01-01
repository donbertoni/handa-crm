import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const agent = 'HandaCRM';
const maxPageBytes = 200_000;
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
        if ((size += chunk.length) > maxPageBytes) response.destroy(new Error('Page too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: 200, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function readPublicPage(url, fetchPage = fetch) {
  if (!webPage(url.href)) return null;
  const signal = AbortSignal.timeout(6000);
  const address = await lookup(url.hostname, { family: 4 });
  if (!address || privateIPs.check(address.address) || signal.aborted) return null;
  const response = await fetchPage(url, { signal, redirect: 'manual',
    headers: { 'User-Agent': agent + '/1.0 (public professional contacts)' } });
  if (response.status !== 200 || Number(response.headers.get('content-length')) > maxPageBytes) {
    await response.body?.cancel();
    return { status: response.status };
  }
  const decoder = new TextDecoder();
  const chunks = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > maxPageBytes) return null;
    chunks.push(decoder.decode(chunk, { stream: true }));
  }
  return { status: 200, body: chunks.join('') + decoder.decode() };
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

const tagStart = /^<(\/?)([a-z][a-z\d-]{0,31})(?=[\s/>])/i;
const attribute = /(?:^|\s)([\w:-]{1,64})\s{0,32}=\s{0,32}(?:"([^"]{0,2048})"|'([^']{0,2048})')/g;

function* htmlBlocks(html) {
  const lower = html.replace(/[A-Z]/g, char => char.toLowerCase());
  let block = '', anchor = null, offset = 0;
  const append = value => {
    if (block.length <= 4000) block += value.slice(0, 4001 - block.length);
  };
  const flush = () => {
    const value = block;
    block = '';
    anchor = null;
    return value.length <= 4000 ? value : '';
  };
  while (offset < html.length) {
    if (html[offset] !== '<') {
      let end = offset + 1;
      while (end < html.length && html[end] !== '<' && html[end] !== '\n') end++;
      if (html[offset] === '\n') {
        if (anchor) append(' ');
        else yield flush();
        offset++;
      } else {
        append(html.slice(offset, end));
        offset = end;
      }
      continue;
    }
    if (html.startsWith('<!--', offset)) {
      const end = html.indexOf('-->', offset + 4);
      if (end < 0) break;
      offset = end + 3;
      continue;
    }
    const match = html.slice(offset, offset + 35).match(tagStart);
    if (!match) {
      append(' ');
      offset++;
      continue;
    }
    const [, closing, rawName] = match;
    const name = rawName.toLowerCase();
    let end = offset + match[0].length, quote;
    for (; end < html.length; end++) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = undefined;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '>' || char === '<') break;
    }
    const tag = end - offset <= 3072 ? html.slice(offset, end) : '';
    offset = html[end] === '>' ? end + 1 : end;
    if (!closing && (name === 'script' || name === 'style')) {
      const close = lower.indexOf('</' + name, offset);
      offset = close < 0 ? html.length : close;
    } else if (name === 'a') {
      if (anchor) append('</a>');
      anchor = !closing;
      if (anchor) {
        const href = [...tag.matchAll(attribute)].find(([, key]) => key.toLowerCase() === 'href');
        append(href ? '<a href=' + (href[2] == null ? "'" + href[3] + "'" : '"' + href[2] + '"') + '>' : '<a>');
      }
    } else if (name === 'meta' && !closing) {
      const attributes = Object.fromEntries([...tag.matchAll(attribute)].map(([, key, double, single]) => [key.toLowerCase(), double ?? single]));
      if (/^(?:og:)?description$/i.test(attributes.name ?? attributes.property ?? '') && attributes.content) yield attributes.content;
    } else if (closing && ['div', 'p', 'li', 'section', 'footer'].includes(name)) {
      yield flush();
    } else if (name === 'br') {
      if (anchor) append(' ');
      else yield flush();
    } else append(' ');
  }
  yield flush();
}

function extract(html, url) {
  const rows = [];
  for (const block of htmlBlocks(html)) for (const anchor of block.matchAll(agentAnchors)) {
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
const emailAddress = /[a-z\d._%+-]{1,64}@[a-z\d.-]{1,253}\.[a-z]{2,63}/i;
const phoneNumber = /\+[1-9](?:[\d(). -]{6,24})\d/;
const plainText = html => html.replace(/<[^>]+>/g, ' ').replace(/&(?:nbsp|#160);/gi, ' ');
const agentAnchors = /<a href=(["'])([^"'<>]{1,2048})\1>([^<]{0,600})<\/a>/gi;
const emailRole = value => value.split('@')[0].replace(/[._%+-]/g, ' ');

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
      ')|(?<heading>' + agentRole.source + '|' + pressRole.source + ')\\s{0,32}[:–—]|(?<separator>[|;•])', 'giu');
    for (const { groups } of text.matchAll(tokens)) {
      if (groups.heading) role = pressRole.test(groups.heading) ? 'press' : 'agent';
      else if (groups.separator) role = undefined;
      else if (groups.email) add('email', groups.email);
      else add('phone', groups.phone);
    }
  };
  for (const match of block.matchAll(agentAnchors)) {
    const [anchor, , href, htmlLabel] = match;
    scanText(plainText(block.slice(offset, match.index)));
    offset = match.index + anchor.length;
    const label = plainText(htmlLabel).replace(emailAddress, '').replace(phoneNumber, '');
    const anchorRole = pressRole.test(label) ? 'press' : agentRole.test(label) ? 'agent' : undefined;
    const target = href.split(/[?#]/, 1)[0];
    const email = target.match(/^mailto:(.+)$/i)?.[1].match(emailAddress)?.[0];
    const phone = target.match(/^tel:(.+)$/i)?.[1].match(phoneNumber)?.[0] ??
      target.match(/^https:\/\/wa\.me\/([1-9]\d{7,14})\/?$/i)?.[1]?.replace(/^/, '+');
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
  if (Buffer.byteLength(html) > maxPageBytes) return null;
  let partial = null;
  for (const block of htmlBlocks(html)) {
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
        if (result?.status === 200 && Buffer.byteLength(result.body) <= maxPageBytes) {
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
