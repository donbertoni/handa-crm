import { crmDateMillis, hasSignedContract, marketCode, saoPauloDate as day, saoPauloDay, stages } from './domain.mjs';
import { viewLead } from './db-helpers.mjs';

const ordered = stages.map(([key]) => key);
const forward = ordered.slice(0, -1);
const byLabel = new Map(stages.map(([key, label]) => [label, key]));
const days = (start, end) => Math.max(0, (crmDateMillis(end) - crmDateMillis(start)) / 86400000);
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const ratio = (converted, total) => total ? converted / total : null;
const signingPartner = (event, lead) => event.partner ?? lead.commission_rep ?? lead.rep;
const recoveryOwner = lead => lead.commission_rep ?? lead.rep;
const isRecipient = (row, owner) => row.split ? row.split.some(slice => slice.user === owner) : row.rep === owner;
const ownerCommission = (row, owner) => row.split ?
  row.split.filter(slice => slice.user === owner).reduce((sum, slice) => sum + slice.commission, 0) :
  row.rep === owner ? row.commission : 0;

function stageEvent(entry) {
  if (entry.to_stage) return { from: entry.from_stage, to: entry.to_stage, at: entry.at, partner: entry.partner_id };
  if (entry.event) return null;
  const legacy = entry.body.match(/^(?:Lead cadastrado · |Etapa atualizada automaticamente: )?(?:([^\n]+?) → )?([^\n]+)$/);
  if (!legacy || (!legacy[1] && !entry.body.startsWith('Lead cadastrado · '))) return null;
  const from = byLabel.get(legacy[1]?.replace(/ \(antes: .+\)$/, ''));
  const to = byLabel.get(legacy[2]);
  return to && (!legacy[1] || from) ? { from, to, at: entry.at } : null;
}

export function buildReport({ leads, activity, recoveries, partners }, { from, to, tier, partner, country, segment, now, today = saoPauloDay(now), useCurrentStageWithoutHistory = false }) {
  const inPeriod = value => value && (!from || day(value) >= from) && (!to || day(value) <= to);
  const asOf = !to || to > today ? today : to;
  const tierLeads = leads.filter(lead => (!tier || lead.tier === tier) && (!country || marketCode(lead.country) === country) &&
    (!segment || (lead.segment ?? 'b2c') === segment));
  const all = new Map(tierLeads.map(lead => [lead.id, viewLead(lead)]));
  const current = [...all.values()].filter(lead => !partner || lead.rep === partner);
  const entries = new Map();
  const transitions = new Map();
  for (const row of activity) {
    if (!all.has(row.lead)) continue;
    if (!entries.has(row.lead)) entries.set(row.lead, []);
    entries.get(row.lead).push(row);
    const event = stageEvent(row);
    if (!event) continue;
    if (!transitions.has(row.lead)) transitions.set(row.lead, []);
    transitions.get(row.lead).push(event);
  }
  function timeline(lead) {
    const events = transitions.get(lead.id) ?? [];
    if (events[0]?.from) return [{ to: events[0].from, at: lead.created }, ...events];
    return events.length ? events : [{ to: useCurrentStageWithoutHistory || lead.stage === 'prospecting' ? lead.stage : null, at: lead.created }];
  }
  const firstSignings = new Map([...transitions].flatMap(([id, events]) => {
    const first = events.find(event => hasSignedContract(event.to) && !hasSignedContract(event.from));
    return first ? [[id, first]] : [];
  }));
  const conversion = ordered.map((stage, index) => {
    let entered = 0, advanced = 0;
    const durations = [];
    for (const lead of current) {
      const events = timeline(lead).filter(event => day(event.at) <= asOf);
      const entry = events.findIndex(event => event.to === stage);
      if (entry < 0 || !inPeriod(events[entry].at)) continue;
      entered++;
      const next = events[entry + 1];
      if (next) durations.push(days(events[entry].at, next.at));
      if (index < forward.length - 1 && events.slice(entry + 1).some(event => forward.indexOf(event.to) > index)) advanced++;
    }
    return { stage, entered, advanced: index < forward.length - 1 ? advanced : null,
      conversion: index < forward.length - 1 ? ratio(advanced, entered) : null, days: average(durations) };
  });
  const receipts = recoveries.filter(row => all.has(row.lead) &&
    (!partner || recoveryOwner(all.get(row.lead)) === partner || isRecipient(row, partner)) &&
    ((!from && !to) || inPeriod(row.recovered || row.due || row.created)))
    .map(row => ({ ...row, segment: all.get(row.lead).segment ?? 'b2c' }));
  const received = receipts.filter(row => row.status !== 'expected' && row.recovered);
  const ranking = partners.filter(row => !partner || row.id === partner).map(owner => {
    const owned = current.filter(lead => lead.rep === owner.id);
    const cohort = owned.filter(lead => inPeriod(lead.created));
    const contactLeads = new Set();
    const signingTimes = [];
    const approvalTimes = [];
    let approvals = 0, rejections = 0;
    for (const lead of all.values()) {
      const signed = firstSignings.get(lead.id);
      if (signed && signingPartner(signed, lead) === owner.id && inPeriod(signed.at)) {
        signingTimes.push(days(lead.created, signed.at));
      }
      for (const row of entries.get(lead.id) ?? []) {
        if (row.partner_id !== owner.id || !inPeriod(row.at)) continue;
        if (row.event === 'contact') contactLeads.add(lead.id);
        if (row.event === 'signing_approved') {
          approvals++;
          if (row.requested_at) approvalTimes.push(days(row.requested_at, row.at));
        }
        if (row.event === 'signing_rejected') rejections++;
      }
    }
    const converted = cohort.filter(lead => timeline(lead).some(event => hasSignedContract(event.to) && day(event.at) <= asOf) ||
      (hasSignedContract(lead.stage) && !to)).length;
    return { ...owner, leads: cohort.length, contacts: contactLeads.size,
      overdue: owned.filter(lead => lead.next_contact && lead.next_contact < asOf && lead.stage !== 'lost' &&
        (!from || lead.next_contact >= from)).length,
      conversion: ratio(converted, cohort.length), contracts: signingTimes.length,
      recovered: received.reduce((sum, row) => sum + (recoveryOwner(all.get(row.lead)) === owner.id ? row.amount : 0), 0),
      commission: received.reduce((sum, row) => sum + ownerCommission(row, owner.id), 0), days: average(signingTimes),
      approvalRate: ratio(approvals, approvals + rejections), approvalDays: average(approvalTimes) };
  });
  return { conversion, partners: ranking, leads: current.filter(lead => inPeriod(lead.created)),
    recoveries: partner ? receipts.map(row => recoveryOwner(all.get(row.lead)) === partner ? row : { ...row, amount: null }) : receipts };
}

export function buildPartnerPerformance(leads, activity, contacts, owner, today = saoPauloDay()) {
  const { conversion, partners } = buildReport({ leads, activity, recoveries: [], partners: [{ id: owner }] },
    { partner: owner, today, useCurrentStageWithoutHistory: true });
  const date = new Date(today + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  const starts = { day: today, week: date.toISOString().slice(0, 10), month: today.slice(0, 7) + '-01',
    semester: today.slice(0, 4) + (today.slice(5, 7) < '07' ? '-01-01' : '-07-01') };
  const contacted = Object.fromEntries(Object.keys(starts).map(period => [period, new Set()]));
  const counts = new Map();
  for (const contact of contacts) {
    const at = day(contact.at);
    if (!at || at > today) continue;
    counts.set(contact.lead, (counts.get(contact.lead) ?? 0) + 1);
    for (const [period, start] of Object.entries(starts)) if (at >= start) contacted[period].add(contact.lead);
  }
  return {
    conversion: conversion.filter(row => row.advanced != null).map(({ stage, entered, advanced, conversion }) => ({ stage, entered, advanced, conversion })),
    closing: partners[0].conversion,
    contacted: Object.fromEntries(Object.entries(contacted).map(([period, ids]) => [period, ids.size])),
    leads: leads.map(lead => ({ id: lead.id, name: lead.artist || lead.name, contacts: counts.get(lead.id) ?? 0 })),
  };
}

export function buildPerformance(data, filters) {
  const months = new Map();
  const month = value => day(value)?.slice(0, 7);
  const intoPeriod = value => day(value) && (!filters.from || day(value) >= filters.from) && (!filters.to || day(value) <= filters.to);
  const leads = new Map(data.leads.filter(lead => marketCode(lead.country) === filters.country &&
    (!filters.segment || (lead.segment ?? 'b2c') === filters.segment)).map(lead => [lead.id, lead]));
  const owners = new Set(Array.from(leads.values(), lead => lead.rep));
  const signings = new Map();
  for (const entry of data.activity) {
    const lead = leads.get(entry.lead);
    const event = lead && stageEvent(entry);
    if (!event || signings.has(entry.lead) || !hasSignedContract(event.to) || hasSignedContract(event.from)) continue;
    const partner = signingPartner(event, lead);
    signings.set(entry.lead, { partner, at: event.at });
    owners.add(partner);
  }
  for (const recovery of data.recoveries) if (leads.has(recovery.lead)) {
    owners.add(recoveryOwner(leads.get(recovery.lead)));
    if (recovery.split) for (const slice of recovery.split) owners.add(slice.user);
    else owners.add(recovery.rep);
  }
  const rows = data.partners.filter(partner => owners.has(partner.id)).map(partner => {
    const report = buildReport(data, { ...filters, partner: partner.id });
    const result = report.partners[0];
    const open = key => {
      if (!months.has(key)) months.set(key, { leads: 0, contracts: 0, recovered: 0, commission: 0 });
      return months.get(key);
    };
    months.clear();
    for (const lead of report.leads) if (month(lead.created)) open(month(lead.created)).leads++;
    for (const event of signings.values()) {
      if (event.partner === partner.id && intoPeriod(event.at)) open(month(event.at)).contracts++;
    }
    for (const row of report.recoveries) {
      if (row.status === 'expected' || !intoPeriod(row.recovered)) continue;
      const entry = open(month(row.recovered));
      entry.recovered += row.amount ?? 0;
      entry.commission += ownerCommission(row, partner.id);
    }
    return { ...result,
      icp: average(report.leads.filter(lead => lead.origin === 'partner' && !lead.icp_pending_revision && lead.icp_score != null).map(lead => lead.icp_score)),
      stages: report.conversion,
      months: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, row]) => ({ month, ...row })),
    };
  });
  return { country: filters.country, partners: rows };
}
