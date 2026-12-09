import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createVerificationSources, verificationSources } from '../src/verification-sources.mjs';
import { createVerification } from '../src/verification.mjs';

export async function previewRights(read, musicbrainz, now = Date.now) {
  const day = () => new Date(now()).toISOString().slice(0, 10);
  const started = day();
  const leads = await read(db => db.prepare(`SELECT id, name, artist, segment, business_type, country, links, enrichment_sources, ipi
    FROM leads WHERE is_demo = 0 ORDER BY id`).all());
  let requests = 0;
  const quota = async () => {
    if (day() !== started) throw new Error('O dia da cota do MusicBrainz mudou.');
    const row = await read(db => db.prepare("SELECT enabled, budget, day, used FROM agent_sources WHERE source = 'musicbrainz'").get());
    const used = row?.day === started ? row.used : 0;
    const budget = row?.budget ?? verificationSources.musicbrainz;
    if (row?.enabled === 0 || used + requests + 2 * leads.length > budget) throw new Error('Cota do MusicBrainz insuficiente para a consulta.');
  };
  const spend = async (source, units) => {
    if (source !== 'musicbrainz') return false;
    requests += units;
    await quota();
    return true;
  };
  const summary = { leads: leads.length, ipiFound: 0, isniFound: 0, ipiNotFound: 0, leadsWithWorksMissingIswc: 0,
    worksMissingIswc: 0, noRightsEvidence: 0 };
  const recovery = [];
  await quota();
  for (const lead of leads) {
    const publicName = lead.artist?.trim() || (lead.segment === 'b2b' && lead.business_type === 'label' ? lead.name?.trim() : '');
    const items = await musicbrainz.rightsLookup({ ...lead, name: publicName }, spend);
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
    if (signals) recovery.push({ id: lead.id, name: publicName || null, signals, ipiMissing, ipiUnlinked, worksWithoutIswc });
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
    const ids = await read(db => db.prepare(`SELECT id FROM leads WHERE is_demo = 0 AND NOT EXISTS
      (SELECT 1 FROM verification_evidence WHERE kind = 'lead' AND target = CAST(leads.id AS TEXT)
        AND source = 'musicbrainz' AND field = 'musicbrainz_rights') ORDER BY id`).all());
    const agent = createVerification({ adapters: createVerificationSources(), read, write });
    let verified = 0, unmatched = 0, failed = 0, deferred = 0;
    for (const [index, { id }] of ids.entries()) {
      try {
        if (await agent.backfillLeadRights(id)) verified++;
        else unmatched++;
      } catch (error) {
        if (error.message === 'budget') {
          deferred = ids.length - index;
          break;
        }
        if (!/^(provider|HTTP \d{3})$/.test(error.message)) throw error;
        failed++;
      }
    }
    console.log(JSON.stringify({ verified, unmatched, failed, deferred }));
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
