import { HttpError } from './auth.mjs';

export const businessTypes = ['label', 'distributor', 'catalog_owner', 'music_fund'];
export const segmentFields = {
  segment: "TEXT NOT NULL DEFAULT 'b2c' CHECK (segment IN ('b2c', 'b2b'))",
  business_type: "TEXT CHECK (business_type IN ('label', 'distributor', 'catalog_owner', 'music_fund'))",
  roster_size: 'INTEGER',
  distribution_markets: 'INTEGER',
  catalog_release_count: 'INTEGER',
  publisher_work_count: 'INTEGER',
  publisher_profile: "TEXT CHECK (publisher_profile IN ('publisher', 'independent_publisher'))",
  global_subpublishing: "TEXT CHECK (global_subpublishing IN ('none', 'active'))",
};
export const splitFields = {
  deal_fee_pct: 'INTEGER',
  deal_partner_pct: 'INTEGER',
  split_approved_by: 'BIGINT REFERENCES users(id)',
  split_approved_at: 'TEXT',
};
const numericFields = ['roster_size', 'distribution_markets', 'catalog_release_count', 'publisher_work_count'];

export function leadSegment(input) {
  const segment = input.segment ?? 'b2c';
  if (!['b2b', 'b2c'].includes(segment)) throw new HttpError(400, 'Segmento inválido.', {}, 'segment');
  if (segment === 'b2c') return { segment, business_type: null, publisher_profile: null, global_subpublishing: null,
    ...Object.fromEntries(numericFields.map(key => [key, null])) };
  if (!businessTypes.includes(input.business_type)) throw new HttpError(400, 'Selecione o tipo de empresa.', {}, 'business_type');
  const result = { segment, business_type: input.business_type };
  for (const [key, allowed] of [['publisher_profile', ['publisher', 'independent_publisher']], ['global_subpublishing', ['none', 'active']]]) {
    const value = input.business_type === 'catalog_owner' ? input[key] || null : null;
    if (value !== null && !allowed.includes(value)) throw new HttpError(400, 'Valor inválido.', {}, key);
    result[key] = value;
  }
  for (const key of numericFields) {
    const raw = key === 'publisher_work_count' && input.business_type !== 'catalog_owner' ? null : input[key];
    const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (value != null && value !== '' && (!Number.isSafeInteger(value) || value < 0 ||
      value > (key === 'distribution_markets' ? 250 : 1000000))) throw new HttpError(400, 'Valor inválido.', {}, key);
    result[key] = value === '' ? null : value ?? null;
  }
  return result;
}

export function receiptTerms(lead, rates) {
  const fee = (lead.segment === 'b2b' ? lead.deal_fee_pct : null) ?? rates.handa_fee_pct;
  if (lead.origin === 'handa' && lead.handa_route === 'direct') return { fee, partner: 0 };
  const standard = lead.origin === 'partner' ? rates.partner_sourced_pct : rates.handa_supplied_pct;
  return { fee, partner: Math.min(fee, (lead.segment === 'b2b' ? lead.deal_partner_pct : null) ?? standard) };
}
