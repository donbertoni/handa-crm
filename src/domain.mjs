export const stages = [
  ['prospecting', 'Prospecção'],
  ['verified', 'Verificação feita'],
  ['splits_confirmed', 'Splits confirmados'],
  ['signed', 'Contrato assinado'],
  ['claim', 'Registro/claim'],
  ['recovered', 'Valor recuperado'],
  ['artist_paid', 'Pago ao artista'],
  ['commission_paid', 'Comissão paga'],
  ['lost', 'Perdido'],
];

export const socialFields = [
  ['instagram_url', 'Instagram'], ['tiktok_url', 'TikTok'], ['youtube_url', 'YouTube'],
  ['spotify_url', 'Spotify'], ['x_url', 'X'], ['facebook_url', 'Facebook'],
  ['linkedin_url', 'LinkedIn'], ['website_url', 'Site oficial'],
];
export const audienceFields = [
  ['youtube_views', 'Visualizações no YouTube'], ['spotify_monthly_listeners', 'Ouvintes mensais no Spotify'],
  ['us_listeners', 'Ouvintes nos EUA'], ['us_share_bps', 'Parcela do público nos EUA (%)'],
];
export const enrichmentFields = [...socialFields.map(([key]) => key), ...audienceFields.map(([key]) => key),
  'us_audience', 'us_potential', 'enrichment_sources'];

export function publicUrl(value) {
  if (typeof value !== 'string' || value.trim().length > 2000) return null;
  try {
    const url = new URL(value.trim());
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
  return null;
}

export const hasSignedContract = stage =>
  ['signed', 'claim', 'recovered', 'artist_paid', 'commission_paid'].includes(stage);
export const canReview = role => role === 'admin' || role === 'gestor';
export const currentRole = role => ({ manager: 'admin', rep: 'partner' })[role] ?? role;

export const statuses = [['expected', 'Previsto'], ['pending', 'Pendente'], ['paid', 'Pago']];
export const tiers = [['A', 'TIER A'], ['B', 'TIER B']];
export const latamMarkets = 'AR BO BR CL CO CR CU DO EC SV GT HT HN MX NI PA PY PE PR UY VE'.split(' ');
export const spreadsheetRanks = ['Tier 1', 'Tier 2', 'Tier 3', 'Tier 4', 'G1', 'G2', 'G3', 'G4'];
export const spreadsheetRankFromNotes = (notes = '') =>
  /^Grupo \/ nicho:[ \t]*(Tier [1-4]|G[1-4])\b/m.exec(notes)?.[1] ?? null;
export const commission = (cents, basisPoints = 1000) =>
  Number((BigInt(cents) * BigInt(basisPoints) + 5000n) / 10000n);

export const normalizeSearch = value => value.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
export const isProducerLead = (lead, evidence = []) => {
  if (!lead || lead.segment === 'b2b') return false;
  const role = ['manual_artist', 'wikidata', 'gemini_search'].map(source =>
    evidence.find(row => row.field === 'artist_player_role' && row.source === source)?.value).find(Boolean);
  if (role) return role === 'producer';
  return typeof lead.notes === 'string' && normalizeSearch(lead.notes).split(/\r?\n/).some(line =>
    /^(?:(?:estrutura \/ fonte|grupo \/ nicho):\s*(?:[^·\n]+·\s*)?)?(?:produtor(?:a)?|productor(?:a)?|producer)\b/.test(line.trim()));
};
const marketAliases = new Map(latamMarkets.flatMap(code => [code, ...['pt-BR', 'es', 'en'].map(locale =>
  new Intl.DisplayNames([locale], { type: 'region' }).of(code))].map(name => [normalizeSearch(name), code])));
export const marketCode = value => typeof value === 'string' ? marketAliases.get(normalizeSearch(value)) ?? null : null;

export function csvText(rows, locale) {
  const delimiter = locale === 'en' ? ',' : ';';
  return '\uFEFF' + rows.map(row => row.map(value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(delimiter)).join('\r\n') + '\r\n';
}

export function parseUSD(input, locale = 'pt-BR') {
  const value = input.trim();
  if (!value) return null;
  if (/R\$|\bBRL\b|\breais\b/i.test(value)) throw new Error('Informe valores em dólares (US$).');
  const raw = value.replace(/^(?:US)?\$\s*/i, '');
  const commaGroups = /^\d{1,3}(?:,\d{3})+$/;
  if (locale !== 'en' && commaGroups.test(raw)) {
    throw new Error('Para valores inteiros, use 1.234 ou 1234.');
  }
  let parts;
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(raw) || /^\d+,\d{1,2}$/.test(raw)) {
    parts = raw.replace(/\./g, '').split(',');
  } else if (/^\d+(?:\.\d{1,2})?$/.test(raw) || /^\d{1,3}(?:,\d{3})+\.\d{1,2}$/.test(raw) || commaGroups.test(raw)) {
    parts = raw.replace(/,/g, '').split('.');
  } else {
    throw new Error('Informe um valor em dólares com até duas casas decimais (ex.: 1.234,56).');
  }
  const cents = Number(parts[0]) * 100 + Number((parts[1] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > 1_000_000_000_000) {
    throw new Error('Informe um valor de até US$ 10.000.000.000,00.');
  }
  return cents;
}

export function formatDateEntry(input) {
  const digits = input.replace(/\D/g, '').slice(0, 8);
  return [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)].filter(Boolean).join('/');
}

export function parseDateEntry(input, locale = 'pt-BR') {
  if (!input.trim()) return null;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(input.trim());
  if (!match) throw new Error(locale === 'en' ? 'Enter dates in MM/DD/YYYY format.' : 'Informe as datas no formato dd/mm/aaaa.');
  const [, first, second, year] = match;
  const [day, month] = locale === 'en' ? [second, first] : [first, second];
  return [year, month, day].join('-');
}

export const localCalendarDay = (date = new Date()) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');

const saoPauloCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
});
export const saoPauloDay = (date = new Date()) => saoPauloCalendar.format(date);
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
export const crmDateMillis = value => Date.parse(value.replace(' ', 'T') +
  (dateOnly.test(value) || /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? '' : 'Z'));
export const saoPauloDate = value => !value || dateOnly.test(value) ? value : saoPauloDay(crmDateMillis(value));
