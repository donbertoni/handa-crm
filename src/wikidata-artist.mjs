import { normalizeSearch, marketCode } from './domain.mjs';
import { ProviderDeferred, retryAfter } from './gemini-client.mjs';
import { isMajor } from './bdr-eligibility.mjs';

const countryIds = { AR: 'Q414', BO: 'Q750', BR: 'Q155', CL: 'Q298', CO: 'Q739', CR: 'Q800',
  CU: 'Q241', DO: 'Q786', EC: 'Q736', GT: 'Q774', HT: 'Q790', HN: 'Q783', MX: 'Q96', NI: 'Q811',
  PA: 'Q804', PE: 'Q419', PR: 'Q1183', PY: 'Q733', SV: 'Q792', UY: 'Q77', VE: 'Q717' };
const artists = new Set(['Q639669', 'Q177220', 'Q36834', 'Q753110', 'Q2252262']);
const producers = new Set(['Q183945']);
const entityId = /^Q[1-9]\d*$/;
const normalize = value => normalizeSearch(value ?? '').replace(/[\p{P}\s]+/gu, ' ').trim();
function currentClaim(row, today) {
  const qualifies = (field, compare) => (row.qualifiers?.[field] ?? []).every(snak => {
    const time = snak.datavalue?.value?.time;
    const date = typeof time === 'string' && time.match(/^\+(\d{4})-(\d{2})-(\d{2})T/);
    if (!date) return false;
    const [, year, month, day] = date;
    const boundary = month === '00' ? year : day === '00' ? year + '-' + month : date[0].slice(1, -1);
    return compare(boundary, today.slice(0, boundary.length));
  });
  return qualifies('P580', (start, current) => start <= current) && qualifies('P582', (end, current) => end > current);
}
const ids = (entity, field, today) => (entity.claims?.[field] ?? []).filter(row => row.rank !== 'deprecated' &&
  (today ? currentClaim(row, today) : !row.qualifiers?.P582?.length))
  .map(row => row.mainsnak?.datavalue?.value?.id).filter(id => entityId.test(id ?? ''));

export function createWikidataArtist({ request = fetch, now = Date.now } = {}) {
  async function api(params, site = 'www.wikidata.org') {
    const response = await request('https://' + site + '/w/api.php?' + new URLSearchParams({ ...params, format: 'json' }), {
      headers: { 'User-Agent': 'HandaCRM artist research (https://github.com/donbertoni/handa-crm/issues)' },
      signal: AbortSignal.timeout(12000),
    });
    if ([429, 503].includes(response.status)) throw new ProviderDeferred('HTTP ' + response.status,
      now() + Math.max(300000, retryAfter(response, now())), true);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    if (data.error) throw new Error('provider');
    return data;
  }
  return async (artist, country) => {
    const code = marketCode(country);
    const market = countryIds[code];
    if (!market) return [];
    const language = code === 'BR' ? 'pt' : code === 'HT' ? 'fr' : 'es';
    const found = await api({ action: 'wbsearchentities', search: artist, language, uselang: language, limit: '8' });
    const candidates = [...new Set((found.search ?? []).filter(row =>
      entityId.test(row.id) && [row.label, row.match?.text].some(name => normalize(name) === normalize(artist))).map(row => row.id))];
    if (!candidates.length) {
      const { query } = await api({ action: 'query', titles: artist, prop: 'pageprops', ppprop: 'wikibase_item', redirects: '1' },
        language + '.wikipedia.org');
      for (const page of Object.values(query?.pages ?? {})) {
        const id = page.pageprops?.wikibase_item;
        if (entityId.test(id ?? '')) candidates.push(id);
      }
    }
    if (!candidates.length) return [];
    const { entities } = await api({ action: 'wbgetentities', ids: candidates.join('|'), props: 'claims' });
    const matches = Object.values(entities ?? {}).filter(entity =>
      [...ids(entity, 'P27'), ...ids(entity, 'P495')].includes(market) &&
      ids(entity, 'P106').some(id => producers.has(id) || artists.has(id)));
    if (matches.length !== 1) return [];
    const [entity] = matches;
    const occupations = ids(entity, 'P106');
    const roles = [occupations.some(id => producers.has(id)) && 'producer', occupations.some(id => artists.has(id)) && 'artist'].filter(Boolean);
    const url = 'https://www.wikidata.org/wiki/' + entity.id;
    const item = (field, value) => ({ field: 'artist_player_' + field, value, url, method: 'listed' });
    const today = new Date(now()).toISOString().slice(0, 10);
    const holders = ['label', 'publisher'].flatMap((field, i) => {
      const values = [...new Set(ids(entity, i ? 'P123' : 'P264', today))];
      return values.map(id => [field, id]);
    });
    const labels = holders.length ? (await api({ action: 'wbgetentities', ids: holders.map(([, id]) => id).join('|'),
      props: 'labels', languages: language + '|en' })).entities : {};
    return [...(roles.length === 1 ? [item('role', roles[0])] : []), ...holders.flatMap(([field, id]) => {
      const value = labels?.[id]?.labels?.[language]?.value ?? labels?.[id]?.labels?.en?.value;
      if (typeof value !== 'string' || !value.trim() || value.length > 250) return [];
      return [item(field, value.trim()), ...(isMajor(value, field, Number(today.slice(0, 4)))
        ? [{ field: 'artist_major_' + field, value: value.trim(), url, method: 'measured' }] : [])];
    })];
  };
}
