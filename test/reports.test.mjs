import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPartnerPerformance, buildPerformance, buildReport } from '../src/reports.mjs';
import { csvText } from '../src/domain.mjs';

test('Partner contact totals count distinct leads in São Paulo calendar periods', () => {
  const leads = [1, 2, 3, 4, 5].map(id => ({ id, name: String(id), rep: 10, stage: 'prospecting', created: '2025-01-01' }));
  const contacts = [
    [1, '2026-07-14T14:00:00Z'], [1, '2026-07-14T15:00:00Z'], [2, '2026-07-14T02:00:00Z'],
    [3, '2026-07-12T14:00:00Z'], [4, '2026-06-30T14:00:00Z'], [5, '2026-07-15T14:00:00Z'],
  ].map(([lead, at]) => ({ lead, at }));
  const result = buildPartnerPerformance(leads, [], contacts, 10, '2026-07-14');
  assert.deepEqual(result.contacted, { day: 1, week: 2, month: 3, semester: 3 });
  assert.deepEqual(result.leads.map(row => row.contacts), [2, 1, 1, 1, 0]);
});

test('reports use stage and signing history, filters, and locked receipt attribution', () => {
  const at = day => `2026-03-${String(day).padStart(2, '0')} 12:00:00`;
  const leads = [
    { id: 1, rep: 2, tier: 'A', stage: 'signed', created: at(1), signed_at: at(9), commission_rep: 1, workflow_stage: 'signed' },
    { id: 2, rep: 1, tier: 'B', stage: 'prospecting', created: at(2), next_contact: '2026-03-07' },
  ];
  const activity = [
    { lead: 1, at: at(3), body: 'Prospecção → Splits confirmados' },
    { lead: 1, at: at(4), event: 'contact', partner_id: 1 },
    { lead: 1, at: at(6), event: 'signing_rejected', partner_id: 1 },
    { lead: 1, at: at(9), event: 'signing_approved', from_stage: 'splits_confirmed', to_stage: 'signed', partner_id: 1, requested_at: at(7) },
  ];
  const partners = [{ id: 1, name: 'Ana' }, { id: 2, name: 'Luiza' }];
  const recoveries = [{ lead: 1, rep: 1, amount: 10000, commission: 1000, status: 'pending', recovered: '2026-03-12' }];
  const data = { leads, activity, partners, recoveries };
  const report = buildReport(data, { today: '2026-03-20', tier: 'A', from: '2026-03-01' });
  assert.deepEqual(report.conversion[0], { stage: 'prospecting', entered: 1, advanced: 1, conversion: 1, days: 2 });
  assert.equal(report.conversion[2].days, 6);
  assert.deepEqual(report.partners[0], { ...partners[0], leads: 0, contacts: 1, overdue: 0, conversion: null,
    contracts: 1, recovered: 10000, commission: 1000, days: 8, approvalRate: 0.5, approvalDays: 2 });
  assert.equal(report.partners[1].conversion, 1);
  assert.deepEqual(buildReport(data, { today: '2026-03-20', partner: 1, to: '2026-03-10' }).leads.map(row => row.id), [2]);
  assert.equal(buildReport(data, { today: '2026-03-20', partner: 1, to: '2026-03-10' }).recoveries.length, 0);
});

test('split receipts credit recoveries to signers and commissions to recipients independently', () => {
  const lead = (id, commission_rep) => ({ id, country: 'BR', rep: 4, commission_rep, stage: 'signed', created: '2026-03-01' });
  const receipt = (lead, amount, split) => ({ lead, rep: null, amount, split, status: 'paid', recovered: '2026-03-12' });
  const data = {
    leads: [lead(1, 1), lead(2, 1)], activity: [], partners: [{ id: 1 }, { id: 2 }],
    recoveries: [receipt(1, 10000, [{ user: 3, commission: 1000 }]),
      receipt(2, 20000, [{ user: 1, commission: 1200 }, { user: 2, commission: 200 }, { user: 3, commission: 600 }])],
  };
  const filters = { today: '2026-03-20', country: 'BR' };
  const signer = buildReport(data, { ...filters, partner: 1 });
  const formerTeamLead = buildReport(data, { ...filters, partner: 2 });
  assert.deepEqual(signer.recoveries.map(row => row.amount), [10000, 20000]);
  assert.deepEqual(formerTeamLead.recoveries.map(row => row.amount), [null]);
  const totals = ({ recovered, commission }) => [recovered, commission];
  assert.deepEqual(buildReport(data, filters).partners.map(totals), [[30000, 1200], [0, 200]]);
  assert.deepEqual(buildPerformance(data, filters).partners.map(row => totals(row.months[0])), [[30000, 1200], [0, 200]]);
});

test('CSV exports use locale delimiters, BOM, quoting and inert user text', () => {
  assert.equal(csvText([['Artista', 'US$'], ['São \"João\"', '=1+2']], 'pt-BR'),
    '\uFEFF"Artista";"US$"\r\n"São ""João""";"\'=1+2"\r\n');
  assert.equal(csvText([['Artist', 'USD'], ['Band', 42]], 'en'), '\uFEFF"Artist","USD"\r\n"Band","42"\r\n');
});

test('recoveries without dates export for all time, with period filtering by received, due, then created', () => {
  const data = {
    leads: [{ id: 1, stage: 'prospecting', created: '2026-03-01' }], activity: [], partners: [],
    recoveries: [{ id: 1, lead: 1 }, { id: 2, lead: 1, created: '2026-03-09' },
      { id: 3, lead: 1, due: '2026-03-10', created: '2026-03-08' },
      { id: 4, lead: 1, recovered: '2026-03-08', due: '2026-03-10' }],
  };
  assert.deepEqual(buildReport(data, { today: '2026-03-20' }).recoveries.map(row => row.id), [1, 2, 3, 4]);
  assert.deepEqual(buildReport(data, { today: '2026-03-20', from: '2026-03-09', to: '2026-03-10' }).recoveries.map(row => row.id), [2, 3]);
});

test('reporting at 22:00 BRT counts activity on the São Paulo date without shifting date-only reminders', () => {
  const data = {
    leads: [{ id: 1, rep: 1, stage: 'prospecting', created: '2026-03-10 00:30:00', next_contact: '2026-03-09' }],
    activity: [{ lead: 1, at: '2026-03-10 00:45:00', event: 'contact', partner_id: 1 }],
    recoveries: [
      { id: 1, lead: 1, created: '2026-03-10 00:40:00' },
      { id: 2, lead: 1, due: '2026-03-10' },
    ],
    partners: [{ id: 1, name: 'Ana' }],
  };
  const now = new Date('2026-03-09T22:00:00-03:00');
  const all = buildReport(data, { now });
  assert.equal(all.conversion[0].entered, 1);
  assert.equal(all.partners[0].overdue, 0);
  const filtered = buildReport(data, { now, from: '2026-03-09', to: '2026-03-09' });
  assert.equal(filtered.partners[0].contacts, 1);
  assert.deepEqual(filtered.leads.map(row => row.id), [1]);
  assert.deepEqual(filtered.recoveries.map(row => row.id), [1]);
});

test('contract KPIs count the first historical signing once, for its Partner rather than the latest signing owner', () => {
  const at = date => `2026-03-${date} 12:00:00`;
  const data = {
    leads: [{ id: 1, rep: 2, stage: 'signed', commission_rep: 2, created: at('01'), signed_at: at('14') }],
    activity: [
      { lead: 1, at: at('05'), from_stage: 'splits_confirmed', to_stage: 'signed', partner_id: 1 },
      { lead: 1, at: at('07'), from_stage: 'signed', to_stage: 'prospecting', partner_id: 2 },
      { lead: 1, at: at('14'), from_stage: 'splits_confirmed', to_stage: 'signed', partner_id: 2 },
    ],
    partners: [{ id: 1, name: 'Ana' }, { id: 2, name: 'Luiza' }], recoveries: [],
  };
  const stats = filters => buildReport(data, { today: '2026-03-20', ...filters }).partners.map(row => [row.contracts, row.days]);
  assert.deepEqual(stats({}), [[1, 4], [0, null]]);
  assert.deepEqual(stats({ to: '2026-03-05', partner: 1 }), [[1, 4]]);
  assert.deepEqual(stats({ from: '2026-03-14' }), [[0, null], [0, null]]);
});
