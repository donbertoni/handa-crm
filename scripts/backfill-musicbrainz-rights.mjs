import { DatabaseSync } from 'node:sqlite';
import { createVerificationSources } from '../src/verification-sources.mjs';
import { createVerification } from '../src/verification.mjs';

if (process.argv[2] !== '--apply' || !process.env.MUSICBRAINZ_USER_AGENT ||
    Boolean(process.env.DATABASE_URL) === Boolean(process.env.HANDA_DB)) {
  throw new Error('Após um backup, informe --apply, MUSICBRAINZ_USER_AGENT e exatamente um de DATABASE_URL ou HANDA_DB.');
}

let store;
if (process.env.DATABASE_URL) {
  const { openPostgres } = await import('../src/postgres.mjs');
  store = await openPostgres(process.env.DATABASE_URL);
} else {
  store = new DatabaseSync(process.env.HANDA_DB);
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
