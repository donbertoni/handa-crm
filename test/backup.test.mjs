import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDb } from '../src/db.mjs';

test('backup online inclui dados do WAL e retém apenas seus próprios arquivos', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'handa-backup-'));
  const path = join(dir, 'active.db');
  const live = openDb(path);
  t.after(async () => { live.close(); await rm(dir, { recursive: true, force: true }); });
  const run = (file = path) => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url))], {
    env: { ...process.env, DATABASE_URL: '', HANDA_DB: file, BACKUP_DIR: dir, BACKUP_RETENTION: '1' },
  });
  await writeFile(join(dir, 'outro.sqlite3'), '');
  await run();
  const [first] = (await readdir(dir)).filter(name => name.startsWith('handa-'));
  const otherPath = join(dir, 'outro.db');
  openDb(otherPath).close();
  await run(otherPath);
  const [otherBackup] = (await readdir(dir)).filter(name => name.startsWith('handa-outro.db-'));
  assert.ok(otherBackup);
  live.prepare('UPDATE settings SET rate = ?').run(1500);
  assert.ok((await stat(path + '-wal')).size > 0);
  await run();
  const files = await readdir(dir);
  const snapshots = files.filter(name => name.startsWith('handa-active.db-'));
  assert.equal(snapshots.length, 1);
  assert.notEqual(snapshots[0], first);
  assert.ok(files.includes('outro.sqlite3'));
  assert.ok(files.includes(otherBackup));
  const snapshot = join(dir, snapshots[0]);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  const copy = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.equal(copy.prepare('SELECT rate FROM settings').get().rate, 1500);
  } finally {
    copy.close();
  }
});
