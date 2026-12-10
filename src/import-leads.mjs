import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb } from './db.mjs';
import { normalizeSearch, spreadsheetRankFromNotes, tiers } from './domain.mjs';
import { importedArtistEvent } from './import-provenance.mjs';

export function importLeads(db, source, rows) {
  const manager = db.prepare("SELECT id FROM users WHERE role = 'admin' AND name = ?").get('João Bertoni');
  if (!manager) throw new Error('Não foi possível localizar o responsável pela importação.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const seen = new Set(db.prepare('SELECT name, artist FROM leads').all()
      .flatMap(row => [row.name, row.artist]).map(normalizeSearch).filter(Boolean));
    const add = db.prepare(`INSERT INTO leads
      (name, artist, email, phone, country, genre, distributor, publisher, links, source, rep, notes, stage, workflow_stage, tier, spreadsheet_rank)
      VALUES (?, ?, ?, ?, 'Brasil', '', '', '', ?, ?, ?, ?, 'new', 'prospecting', ?, ?)`);
    const log = db.prepare('INSERT INTO activity (lead, author, body) VALUES (?, ?, ?)');
    const recordArtist = db.prepare('INSERT INTO activity (lead, author, body, event) VALUES (?, ?, ?, ?)');
    let imported = 0;
    let duplicates = 0;
    for (const row of rows) {
      const name = row.name.trim();
      const key = normalizeSearch(name);
      if (!key) throw new Error('Uma linha não tem nome do artista.');
      if (row.tier != null && !tiers.some(([tier]) => row.tier === tier)) throw new Error('Tier inválido na importação.');
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      const added = add.run(name, name, row.email ?? '', row.phone ?? '', row.links ?? '', source, manager.id,
        row.notes ?? '', row.tier ?? null, spreadsheetRankFromNotes(row.notes));
      log.run(added.lastInsertRowid, manager.id, 'Artista importado de ' + source + '.');
      recordArtist.run(added.lastInsertRowid, manager.id, name, importedArtistEvent);
      seen.add(key);
      imported++;
    }
    db.exec('COMMIT');
    return { source, imported, duplicates };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argument = process.argv[2];
  if (!argument || resolve(argument) === resolve(homedir(), 'handa-data/handa.db')) {
    throw new Error('Informe um banco privado que não esteja sendo servido pela demonstração.');
  }
  const { source, rows } = JSON.parse(readFileSync(0, 'utf8'));
  const db = openDb(resolve(argument));
  try {
    console.log(JSON.stringify(importLeads(db, source, rows)));
  } finally {
    db.close();
  }
}
