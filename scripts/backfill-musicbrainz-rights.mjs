import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createVerificationSources, musicBrainzRightsTarget, verificationSources } from '../src/verification-sources.mjs';
import { backfillRightsOptions, createVerification, readBackfillLeads } from '../src/verification.mjs';

async function backfillScope(read) {
  const leads = await read(readBackfillLeads);
  const pending = leads.filter(lead => !lead.has_rights);
  const eligible = pending.flatMap(lead => {
    const target = musicBrainzRightsTarget(lead, backfillRightsOptions);
    return target ? [{ lead, target }] : [];
  });
  return { eligible, leads: leads.length, skippedAlreadyVerified: leads.length - pending.length,
    skippedNoPublicTerm: pending.length - eligible.length };
}

export async function previewRights(read, musicbrainz, now = Date.now) {
  const day = () => new Date(now()).toISOString().slice(0, 10);
  const started = day();
  const { eligible, ...scope } = await backfillScope(read);
  const applyUnits = eligible.reduce((units, { target }) => units + (target.id ? 1 : 2), 0);
  let requests = 0;
  const quota = async () => {
    if (day() !== started) throw new Error('O dia da cota do MusicBrainz mudou.');
    const row = await read(db => db.prepare("SELECT enabled, budget, day, used FROM agent_sources WHERE source = 'musicbrainz'").get());
    const used = row?.day === started ? row.used : 0;
    const budget = row?.budget ?? verificationSources.musicbrainz;
    if (row?.enabled === 0 || used + requests + applyUnits > budget) throw new Error('Cota do MusicBrainz insuficiente para a consulta.');
  };
  const spend = async (source, units) => {
    if (source !== 'musicbrainz') return false;
    requests += units;
    await quota();
    return true;
  };
  const summary = { ...scope, ipiFound: 0, isniFound: 0, ipiNotFound: 0, leadsWithWorksMissingIswc: 0,
    worksMissingIswc: 0, noRightsEvidence: 0 };
  const recovery = [];
  await quota();
  for (const { lead, target } of eligible) {
    const items = await musicbrainz.rightsLookup(lead, spend, backfillRightsOptions);
    const rights = items.find(item => item.field === 'musicbrainz_rights')?.value;
    if (!rights) { summary.noRightsEvidence++; continue; }
    const { ipis, isnis, worksWithoutIswc } = rights;
    const manual = String(lead.ipi ?? '').match(/\d{11}/g) ?? [];
    const ipiMissing = Array.isArray(ipis) && !ipis.length && !lead.ipi;
    const ipiUnlinked = Array.isArray(ipis) && Boolean(manual.length) && !ipis.some(ipi => manual.includes(ipi));
    summary.ipiFound += Number(Boolean(ipis?.length));
    summary.isniFound += Number(Boolean(isnis?.length));
    summary.ipiNotFound += Number(ipiMissing);
    summary.leadsWithWorksMissingIswc += Number(worksWithoutIswc > 0);
    summary.worksMissingIswc += worksWithoutIswc;
    const signals = Number(ipiMissing) + Number(ipiUnlinked) + Number(worksWithoutIswc > 0);
    if (signals) recovery.push({ id: lead.id, name: target.name || null, signals, ipiMissing, ipiUnlinked, worksWithoutIswc });
  }
  const top10 = recovery.sort((a, b) => b.signals - a.signals || b.worksWithoutIswc - a.worksWithoutIswc || a.id - b.id).slice(0, 10);
  return { mode: 'preview', day: started, requests, ...summary, top10 };
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  const apply = mode === '--apply';
  if (extra.length || (mode && !apply && mode !== '--preview') || !process.env.MUSICBRAINZ_USER_AGENT ||
      Boolean(process.env.DATABASE_URL) === Boolean(process.env.HANDA_DB)) {
    throw new Error('Informe MUSICBRAINZ_USER_AGENT e exatamente um de DATABASE_URL ou HANDA_DB. Use --apply só após um backup.');
  }

  let store;
  if (process.env.DATABASE_URL) {
    const { openPostgres } = await import('../src/postgres.mjs');
    store = await openPostgres(process.env.DATABASE_URL, { readOnly: !apply });
  } else {
    store = new DatabaseSync(process.env.HANDA_DB, { readOnly: !apply });
  }
  const read = work => store.withConnection ? store.withConnection(work) : work(store);
  const write = async work => {
    if (store.withConnection) return store.withConnection(work, true);
    store.exec('BEGIN IMMEDIATE');
    try {
      const result = await work(store);
      store.exec('COMMIT');
      return result;
    } catch (error) {
      store.exec('ROLLBACK');
      throw error;
    }
  };
  try {
    if (!apply) {
      console.log(JSON.stringify(await previewRights(read, createVerificationSources().musicbrainz)));
      return;
    }
    const { eligible, ...scope } = await backfillScope(read);
    const agent = createVerification({ adapters: createVerificationSources(), read, write });
    let verified = 0, unmatched = 0, failed = 0, deferred = 0;
    for (const [index, { lead: { id } }] of eligible.entries()) {
      try {
        if (await agent.backfillLeadRights(id)) verified++;
        else unmatched++;
      } catch (error) {
        if (error.message === 'budget') {
          deferred = eligible.length - index;
          break;
        }
        if (!/^(provider|HTTP \d{3})$/.test(error.message)) throw error;
        failed++;
      }
    }
    console.log(JSON.stringify({ ...scope, verified, unmatched, failed, deferred }));
    if (failed || deferred) process.exitCode = 1;
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => {
    console.error('MusicBrainz backfill interrompido:', error.message.split('\n')[0].replace(/postgres(?:ql)?:\/\/\S+/gi, '[database URL]'));
    process.exitCode = 1;
  });
}
