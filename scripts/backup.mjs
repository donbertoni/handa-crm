import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const retention = Number(process.env.BACKUP_RETENTION ?? 7);
if (!Number.isSafeInteger(retention) || retention < 1) throw new Error('BACKUP_RETENTION deve ser um inteiro positivo.');
const directory = resolve(process.env.BACKUP_DIR ?? resolve(homedir(), 'handa-backups'));
const path = resolve(process.env.HANDA_DB ?? resolve(homedir(), 'handa-data/handa.db'));
const format = process.env.DATABASE_URL ? 'json' : 'sqlite3';
const database = process.env.DATABASE_URL ? decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1)) : basename(path);
if (!database) throw new Error('A URL do PostgreSQL deve conter o nome do banco.');
const prefix = 'handa-' + encodeURIComponent(database) + '-';
const name = prefix + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID() + '.' + format;
const destination = resolve(directory, name);
process.umask(0o077);
await mkdir(directory, { recursive: true, mode: 0o700 });
const partial = destination + '.partial';
try {
  if (format === 'json') {
    const { openPostgres } = await import('../src/postgres.mjs');
    const { snapshot } = await import('./migrate-sqlite-to-pg.mjs');
    const store = await openPostgres(process.env.DATABASE_URL);
    try {
      const data = await store.withConnection(snapshot);
      await writeFile(partial, JSON.stringify({ version: 1, data }), { flag: 'wx', mode: 0o600 });
    } finally {
      await store.close();
    }
  } else {
    const source = new DatabaseSync(path, { readOnly: true });
    try { await backup(source, partial); } finally { source.close(); }
  }
  await chmod(partial, 0o600);
  await rename(partial, destination);
} catch (error) {
  await rm(partial, { force: true });
  throw error;
}
const files = (await readdir(directory, { withFileTypes: true }))
  .filter(file => file.isFile() && file.name.startsWith(prefix) && file.name.endsWith('.' + format) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]{36}\.(sqlite3|json)$/.test(file.name.slice(prefix.length)))
  .map(file => file.name).sort().reverse();
for (const file of files.slice(retention)) await rm(resolve(directory, file), { force: true });
console.log('Backup concluído: ' + destination);
