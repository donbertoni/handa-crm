import { hasSignedContract, saoPauloDay, stages } from './domain.mjs';
import { viewLead } from './db.mjs';

const ordered = stages.map(([key]) => key);
const forward = ordered.slice(0, -1);
const byLabel = new Map(stages.map(([key, label]) => [label, key]));
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const millis = value => Date.parse(value.replace(' ', 'T') +
  (dateOnly.test(value) || /(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? '' : 'Z'));
const day = value => !value || dateOnly.test(value) ? value : saoPauloDay(millis(value));
const days = (start, end) => Math.max(0, (millis(end) - millis(start)) / 86400000);
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const ratio = (converted, total) => total ? converted / total : null;

function stageEvent(entry) {
  if (entry.to_stage) return { from: entry.from_stage, to: entry.to_stage, at: entry.at, partner: entry.partner_id };
  if (entry.event) return null;
  const legacy = entry.body.match(/^(?:Lead cadastrado · |Etapa atualizada automaticamente: )?(?:([^\n]+?) → )?([^\n]+)$/);
  if (!legacy || (!legacy[1] && !entry.body.startsWith('Lead cadastrado · '))) return null;
  const from = byLabel.get(legacy[1]?.replace(/ \(antes: .+\)$/, ''));
  const to = byLabel.get(legacy[2]);
  return to && (!legacy[1] || from) ? { from, to, at: entry.at } : null;
}

export function buildReport({ leads, activity, recoveries, partners }, { from, to, tier, partner, now, today = saoPauloDay(now) }) {
  const inPeriod = value => value && (!from || day(value) >= from) && (!to || day(value) <= to);
  const asOf = !to || to > today ? today : to;
  const tierLeads = leads.filter(lead => !tier || lead.tier === tier);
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
    return events.length ? events : [{ to: lead.stage === 'prospecting' ? 'prospecting' : null, at: lead.created }];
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
  const receipts = recoveries.filter(row => all.has(row.lead) && (!partner || row.rep === partner) &&
    ((!from && !to) || inPeriod(row.recovered || row.due || row.created)));
  const ranking = partners.filter(row => !partner || row.id === partner).map(owner => {
    const owned = current.filter(lead => lead.rep === owner.id);
    const cohort = owned.filter(lead => inPeriod(lead.created));
    const ownerReceipts = receipts.filter(row => row.rep === owner.id && row.status !== 'expected' && row.recovered);
    const contactLeads = new Set();
    const signingTimes = [];
    const approvalTimes = [];
    let approvals = 0, rejections = 0;
    for (const lead of all.values()) {
      const signed = firstSignings.get(lead.id);
      if (signed && (signed.partner ?? lead.commission_rep ?? lead.rep) === owner.id && inPeriod(signed.at)) {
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
      recovered: ownerReceipts.reduce((sum, row) => sum + row.amount, 0),
      commission: ownerReceipts.reduce((sum, row) => sum + row.commission, 0), days: average(signingTimes),
      approvalRate: ratio(approvals, approvals + rejections), approvalDays: average(approvalTimes) };
  });
  return { conversion, partners: ranking, leads: current.filter(lead => inPeriod(lead.created)), recoveries: receipts };
}
