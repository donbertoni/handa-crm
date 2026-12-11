export const backfillCommissionRoles = `
  UPDATE leads SET commission_role = (
    SELECT role FROM users WHERE users.id = COALESCE(leads.commission_rep, leads.rep)
  ) WHERE commission_role IS NULL AND COALESCE(workflow_stage, stage) IN ('signed', 'claim', 'recovered', 'artist_paid', 'commission_paid');
`;

export const latamDefaults = Object.freeze({
  crm_partner: 600, crm_team_override: 100, team_close: 700,
  sourced_partner: 800, sourced_team_override: 50,
});

export function validLatamRates(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === Object.keys(latamDefaults).length &&
    Object.keys(latamDefaults).every(key => Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 1000) &&
    value.crm_partner + value.crm_team_override <= 1000 && value.sourced_partner + value.sourced_team_override <= 1000;
}

export function latamSplit({ role, origin, route, closer, teamLead, manager }, rates = latamDefaults) {
  let partner = 0, team = 0;
  if (role === 'partner' && !(origin === 'handa' && route === 'direct')) {
    partner = origin === 'partner' ? rates.sourced_partner : rates.crm_partner;
    team = origin === 'partner' ? rates.sourced_team_override : rates.crm_team_override;
  } else if (role === 'team_lead' && !(origin === 'handa' && route === 'direct')) {
    team = rates.team_close;
    teamLead = closer;
  }
  const managerRate = 1000 - partner - (teamLead ? team : 0);
  return [
    ...(partner ? [{ role: 'partner', user: closer, rate: partner }] : []),
    ...(team && teamLead ? [{ role: 'team_lead', user: teamLead, rate: team }] : []),
    ...(managerRate ? [{ role: 'manager', user: manager, rate: managerRate }] : []),
  ];
}
