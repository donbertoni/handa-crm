import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { backfillScope, previewRights } from '../src/rights-backfill.mjs';
import { createVerificationSources } from '../src/verification-sources.mjs';
import { createVerification } from '../src/verification.mjs';

export { previewRights };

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
