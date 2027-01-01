import { canReview, commission, hasSignedContract, marketCode } from './domain.mjs';
import { legacyIcpScore } from './icp.mjs';

const legacyLabels = {
  contacted: 'Contato feito', qualified: 'Qualificado', diagnosis: 'Diagnóstico / levantamento',
  proposal: 'Proposta enviada', negotiation: 'Negociação',
};

export function viewLead({ stage, workflow_stage, commission_rep, commission_role, deal_fee_pct, deal_partner_pct,
  split_approved_by, split_approved_at, artist_agent: _artistAgent, ...lead }, manager = true) {
  const workflow = workflow_stage ?? (stage === 'signed' || stage === 'lost' ? stage : 'prospecting');
  return {
    ...lead,
    ...(legacyIcpScore(lead) && !lead.icp_pending_revision ? { icp_pending_revision: 'formula' } : {}),
    ...(manager ? { commission_rep: hasSignedContract(workflow) ? commission_rep ?? lead.rep : null,
      commission_role: hasSignedContract(workflow) ? commission_role : null,
      deal_fee_pct, deal_partner_pct, split_approved_by, split_approved_at } : {}),
    stage: workflow,
    legacyStage: !workflow_stage ? legacyLabels[stage] ?? null : null,
  };
}

export function legacyStageFor(stage) {
  if (hasSignedContract(stage)) return 'signed';
  if (stage === 'lost') return 'lost';
  return { verified: 'diagnosis', splits_confirmed: 'proposal' }[stage] ?? 'new';
}

export async function getRecoveries(db, user) {
  const staff = canReview(user.role);
  const team = user.role === 'team_lead' && user.market;
  const members = new Set(team ? (await db.prepare("SELECT id FROM users WHERE role = 'partner' AND market = ?").all(user.market))
    .map(({ id }) => id) : []);
  const rows = await db.prepare(`SELECT r.id, r.lead, r.amount, r.recovered, r.due, r.status, r.rate, r.fee_pct, r.paid_on, r.payment_reference, r.created,
    r.latam_split, CASE WHEN r.latam_split IS NULL THEN COALESCE(l.commission_rep, l.rep) END AS rep,
    l.rep AS follow_up_rep, l.name, l.artist, l.segment, l.country
    FROM recoveries r JOIN leads l ON l.id = r.lead
    ${staff || team ? '' : 'WHERE COALESCE(l.commission_rep, l.rep) = ? OR r.latam_split IS NOT NULL'} ORDER BY r.due IS NULL, r.due, r.id`)
    .all(...(staff || team ? [] : [user.id]));
  return rows.flatMap(({ latam_split, country, ...row }) => {
    if (team && marketCode(country) !== user.market) return [];
    const visible = id => id === user.id || members.has(id);
    if (!latam_split) {
      if (team && !visible(row.rep)) return [];
      const earnings = commission(row.amount, row.rate);
      return [{ ...row, commission: earnings, ...(team && { ownCommission: row.rep === user.id ? earnings : 0 }) }];
    }
    const split = JSON.parse(latam_split);
    const shares = split.filter(slice => staff || visible(slice.user)).map(slice => ({ ...slice, commission: commission(row.amount, slice.rate) }));
    if (!shares.length) return [];
    return [{ ...row, rep: staff ? null : user.id,
      ...(team && { ownCommission: shares.filter(slice => slice.user === user.id).reduce((total, slice) => total + slice.commission, 0) }),
      rate: shares.reduce((total, slice) => total + slice.rate, 0),
      commission: shares.reduce((total, slice) => total + slice.commission, 0), split: shares }];
  });
}

export function viewRecovery({ follow_up_rep, segment, fee_pct, ownCommission, ...row }, user) {
  if (user.role === 'partner') {
    const earnings = { artist: row.artist || row.name, commission: row.commission, status: row.status,
      recovered: row.recovered, due: row.due, paid_on: row.paid_on };
    return follow_up_rep === user.id ? { ...earnings, lead: row.lead, id: row.id } : { ...earnings, limited: true };
  }
  if (user.role === 'team_lead') {
    const { payment_reference, ...visible } = row;
    return visible;
  }
  if (canReview(user.role) || follow_up_rep === user.id) {
    return !canReview(user.role) && segment === 'b2b' ? row : { ...row, fee_pct };
  }
  return { limited: true, artist: row.artist || row.name, amount: row.amount, commission: row.commission, rate: row.rate,
    ...(row.split && { split: row.split, recovered: row.recovered, due: row.due, status: row.status, paid_on: row.paid_on }) };
}
