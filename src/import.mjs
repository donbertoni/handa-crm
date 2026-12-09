import { unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/node';
import { HttpError } from './auth.mjs';
import { normalizeSearch, parseDateEntry } from './domain.mjs';

export const importFields = {
  name: ['Nome completo', 'Nome civil', 'Nome civil do artista', 'Nombre legal', 'Nombre completo', 'Full name', 'Legal name', 'name'],
  artist: ['Nome artístico', 'Artista', 'Nombre artístico', 'Artist', 'Stage name'],
  email: ['E-mail', 'Email', 'Correo', 'Correo electrónico'],
  phone: ['Telefone', 'Teléfono', 'Phone'],
  country: ['País', 'Country'],
  genre: ['Gênero', 'Género', 'Genre'],
  distributor: ['Distribuidora', 'Distribuidor', 'Distributor'],
  publisher: ['Editora', 'Editorial', 'Publisher'],
  links: ['Links', 'Enlaces'],
  tracks: ['Faixas', 'Pistas', 'Tracks'],
  estimate: ['Estimativa', 'Estimación', 'Estimate'],
  tier: ['Tier', 'Nivel', 'Nível'],
  rep: ['Partner', 'Responsável', 'Responsable', 'Assigned to'],
  ipi: ['IPI'],
  society: ['Sociedade de gestão coletiva', 'Sociedad de gestión colectiva', 'Collecting society'],
  next_contact: ['Próximo contato', 'Próximo contacto', 'Next contact', 'Next follow-up'],
  contact_note: ['Nota do próximo contato', 'Nota del próximo contacto', 'Next contact note', 'Next follow-up note'],
  notes: ['Notas', 'Notes'],
};

const bad = message => { throw new HttpError(400, message); };
const normalizeHeader = value => normalizeSearch(String(value ?? '')).replace(/[^\p{L}\p{N}]/gu, '');
export function autoMap(headers) {
  const normalized = headers.map(normalizeHeader);
  return Object.fromEntries(Object.entries(importFields).flatMap(([key, aliases]) => {
    const index = normalized.findIndex(value => [key, ...aliases].some(alias => normalizeHeader(alias) === value));
    return index < 0 ? [] : [[key, index]];
  }));
}

export function parseCsv(buffer) {
  const contents = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  let quoted = false, commas = 0, semicolons = 0;
  for (const character of contents) {
    if (character === '"') quoted = !quoted;
    if (!quoted && /[\r\n]/.test(character)) break;
    if (!quoted && character === ',') commas++;
    if (!quoted && character === ';') semicolons++;
  }
  const delimiter = semicolons > commas ? ';' : ',';
  const rows = [];
  let row = [], field = '', state = 'start';
  for (let i = 0; i < contents.length; i++) {
    const character = contents[i];
    if (state === 'quoted') {
      if (character !== '"') field += character;
      else if (contents[i + 1] === '"') { field += '"'; i++; }
      else state = 'closed';
    } else if (character === delimiter || character === '\r' || character === '\n') {
      row.push(field);
      field = '';
      state = 'start';
      if (character !== delimiter) {
        rows.push(row);
        row = [];
        if (character === '\r' && contents[i + 1] === '\n') i++;
      }
    } else if (state === 'closed' || (character === '"' && state !== 'start')) {
      bad('O arquivo não pôde ser lido.');
    } else if (character === '"') {
      state = 'quoted';
    } else {
      field += character;
      state = 'text';
    }
  }
  if (state === 'quoted') bad('O arquivo não pôde ser lido.');
  if (row.length || field || state === 'closed') rows.push([...row, field]);
  return rows;
}

export async function readImport({ filename, file }) {
  const name = typeof filename === 'string' ? filename.trim().split(/[\\/]/).at(-1) : '';
  const extension = name.split('.').at(-1)?.toLowerCase();
  if (name.length > 250 || !['csv', 'xlsx'].includes(extension)) bad('Selecione um arquivo CSV ou XLSX.');
  if (typeof file !== 'string' || !file || !/^[A-Za-z\d+/]+={0,2}$/.test(file)) bad('O arquivo não pôde ser lido.');
  const bytes = Buffer.from(file, 'base64');
  if (bytes.length > 5 * 1024 * 1024) throw new HttpError(413, 'O tamanho da solicitação excede o limite permitido.');
  let contents;
  try {
    if (extension === 'xlsx') {
      let size = 0, entries = 0;
      unzipSync(bytes, { filter(entry) {
        size += entry.originalSize;
        if (size > 20 * 1024 * 1024 || ++entries > 200) throw new Error();
        return false;
      } });
      contents = await readSheet(bytes, 1);
    } else {
      contents = parseCsv(bytes);
    }
  } catch {
    bad('O arquivo não pôde ser lido.');
  }
  const [header = [], ...records] = contents;
  if (!header.some(value => typeof value === 'string' && value.trim()) || !records.some(row => row.some(value => value != null && value !== ''))) {
    bad('Inclua uma linha de cabeçalho e pelo menos um lead.');
  }
  if (contents.length > 2001 || contents.some(row => row.length > 60)) bad('O arquivo deve ter até 2.000 leads e 60 colunas.');
  const headers = header.map(value => String(value ?? '').trim().slice(0, 250));
  const rows = records.flatMap((row, index) => row.some(value => value != null && String(value).trim())
    ? [{ line: index + 2, values: row }] : []);
  if (!rows.length) bad('Inclua uma linha de cabeçalho e pelo menos um lead.');
  return { name, headers, rows, mapping: autoMap(headers) };
}

export function importPayload(row, mapping, defaults, owners, locale) {
  const fields = Object.fromEntries(Object.entries(mapping).flatMap(([key, column]) => {
    const value = row[column];
    if (value == null || String(value).trim() === '') return [];
    let text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).trim();
    if (['email', 'phone'].includes(key) && text.startsWith("'+")) text = text.slice(1);
    if (key === 'tracks') return [[key, /^\d+$/.test(text) ? Number(text) : text]];
    if (key === 'estimate' && typeof value === 'number') return [[key, Math.round(value * 100)]];
    if (key === 'next_contact' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) {
      try { text = parseDateEntry(text, locale) || text; } catch { /* CRM validation reports the invalid value. */ }
    }
    return [[key, text]];
  }));
  const assigned = fields.rep ?? defaults.rep;
  const ownerMatches = owners.filter(owner => String(owner.id) === String(assigned) ||
    (typeof assigned === 'string' && [owner.name, owner.email].some(value => value && normalizeSearch(value) === normalizeSearch(assigned))));
  fields.rep = ownerMatches.length === 1 ? ownerMatches[0].id : null;
  fields.tier = String(fields.tier ?? defaults.tier ?? '').trim().toUpperCase().replace(/^(TIER|NIVEL|NÍVEL)\s+/, '') || null;
  return fields;
}

const artistKey = lead => normalizeSearch(lead.artist || lead.name || '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const emailKey = lead => (lead.email ?? '').trim().toLowerCase();
export function duplicateIds(leads, candidate) {
  const artist = artistKey(candidate), email = emailKey(candidate);
  return leads.filter(lead => (artist && artistKey(lead) === artist) || (email && emailKey(lead) === email)).map(lead => lead.id);
}
