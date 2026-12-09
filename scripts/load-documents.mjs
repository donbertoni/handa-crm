import { readFile } from 'node:fs/promises';
import { openDb } from '../src/db.mjs';
import { openPostgres } from '../src/postgres.mjs';
import { saveDocument } from '../src/onboarding.mjs';

const [playbook, template] = process.argv.slice(2);
if (!playbook || !template || (!process.env.HANDA_DB && !process.env.DATABASE_URL)) {
  throw new Error('Usage: set HANDA_DB or DATABASE_URL, then pass the Playbook and artist contract PDF paths.');
}
const items = await Promise.all([
  ['playbook', 'Handa Partner Playbook: Brazil', playbook],
  ['artist_contract_template', 'Contrato de recuperação de royalties (Autor)', template],
].map(async ([kind, label, path]) => ({ kind, label, pdf: (await readFile(path)).toString('base64') })));
const store = process.env.DATABASE_URL ? await openPostgres(process.env.DATABASE_URL) : openDb(process.env.HANDA_DB);
try {
  const load = async db => {
    const result = [];
    for (const item of items) result.push(await saveDocument(db, item));
    return result;
  };
  let result;
  if (store.withConnection) result = await store.withConnection(load, true);
  else {
    store.exec('BEGIN IMMEDIATE');
    try { result = await load(store); store.exec('COMMIT'); }
    catch (error) { store.exec('ROLLBACK'); throw error; }
  }
  console.log(JSON.stringify(result));
} finally { await store.close(); }
