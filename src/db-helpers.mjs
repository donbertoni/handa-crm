import { canReview, commission, hasSignedContract } from './domain.mjs';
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
  const rows = await db.prepare(`SELECT r.id, r.lead, r.amount, r.recovered, r.due, r.status, r.rate, r.fee_pct, r.paid_on, r.payment_reference, r.created,
    r.latam_split, CASE WHEN r.latam_split IS NULL THEN COALESCE(l.commission_rep, l.rep) END AS rep,
    l.rep AS follow_up_rep, l.name, l.artist, l.segment
    FROM recoveries r JOIN leads l ON l.id = r.lead
    ${staff ? '' : 'WHERE COALESCE(l.commission_rep, l.rep) = ? OR r.latam_split IS NOT NULL'} ORDER BY r.due IS NULL, r.due, r.id`)
    .all(...(staff ? [] : [user.id]));
  return rows.flatMap(({ latam_split, ...row }) => {
    if (!latam_split) return [{ ...row, commission: commission(row.amount, row.rate) }];
    const split = JSON.parse(latam_split);
    const own = split.filter(slice => slice.user === user.id);
    if (!staff && !own.length) return [];
    const shares = (staff ? split : own).map(slice => ({ ...slice, commission: commission(row.amount, slice.rate) }));
    return [{ ...row, rep: staff ? null : user.id, rate: shares.reduce((total, slice) => total + slice.rate, 0),
      commission: shares.reduce((total, slice) => total + slice.commission, 0), split: shares }];
  });
}

export function viewRecovery({ follow_up_rep, segment, fee_pct, ...row }, user) {
  if (user.role === 'partner') {
    const earnings = { artist: row.artist || row.name, commission: row.commission, status: row.status,
      recovered: row.recovered, due: row.due, paid_on: row.paid_on };
    return follow_up_rep === user.id ? { ...earnings, lead: row.lead, id: row.id } : { ...earnings, limited: true };
  }
  if (canReview(user.role) || follow_up_rep === user.id) {
    return !canReview(user.role) && segment === 'b2b' ? row : { ...row, fee_pct };
  }
  return { limited: true, artist: row.artist || row.name, amount: row.amount, commission: row.commission, rate: row.rate,
    ...(row.split && { split: row.split, recovered: row.recovered, due: row.due, status: row.status, paid_on: row.paid_on }) };
}
