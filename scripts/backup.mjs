import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const retention = Number(process.env.BACKUP_RETENTION ?? 7);
if (!Number.isSafeInteger(retention) || retention < 1) throw new Error('BACKUP_RETENTION deve ser um inteiro positivo.');
const directory = resolve(process.env.BACKUP_DIR ?? resolve(homedir(), 'handa-backups'));
const path = resolve(process.env.HANDA_DB ?? resolve(homedir(), 'handa-data/handa.db'));
const name = 'handa-' + new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID() + '.sqlite3';
const destination = resolve(directory, name);
process.umask(0o077);
await mkdir(directory, { recursive: true, mode: 0o700 });
const source = new DatabaseSync(path, { readOnly: true });
const partial = destination + '.partial';
try {
  await backup(source, partial);
  await chmod(partial, 0o600);
  await rename(partial, destination);
} catch (error) {
  await rm(partial, { force: true });
  throw error;
} finally {
  source.close();
}
const files = (await readdir(directory, { withFileTypes: true }))
  .filter(file => file.isFile() && /^handa-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]{36}\.sqlite3$/.test(file.name))
  .map(file => file.name).sort().reverse();
for (const file of files.slice(retention)) await rm(resolve(directory, file), { force: true });
console.log('Backup concluído: ' + destination);
