import { unzipSync } from 'fflate';
import { readSheet } from 'read-excel-file/node';
import { Parser } from 'saxen';
import { HttpError } from './auth.mjs';
import { normalizeSearch, parseDateEntry } from './domain.mjs';

export const importFields = {
  name: ['Nome completo', 'Nome civil', 'Nome civil do artista', 'Nombre legal', 'Nombre completo', 'Full name', 'Legal name', 'name'],
  artist: ['Nome artístico', 'Artista', 'Artista / Selo', 'Nombre artístico', 'Artist', 'Stage name'],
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
  segment: ['Segmento', 'Segment'],
  business_type: ['Tipo de empresa', 'Tipo de negocio', 'Business type'],
  roster_size: ['Artistas no catálogo', 'Artistas en el catálogo', 'Artists on the roster', 'Roster size'],
  distribution_markets: ['Mercados de distribuição', 'Mercados de distribución', 'Distribution markets'],
  catalog_release_count: ['Lançamentos no catálogo', 'Lanzamientos en el catálogo', 'Catalog releases'],
  rep: ['Partner', 'Responsável', 'Responsable', 'Assigned to'],
  ipi: ['IPI'],
  society: ['Sociedade de gestão coletiva', 'Sociedad de gestión colectiva', 'Collecting society'],
  next_contact: ['Próximo contato', 'Próximo contacto', 'Next contact', 'Next follow-up'],
  contact_note: ['Nota do próximo contato', 'Nota del próximo contacto', 'Next contact note', 'Next follow-up note'],
  notes: ['Notas', 'Notes'],
};

const bad = message => { throw new HttpError(400, message); };
const maxFileBytes = 5 * 1024 * 1024;
const maxRows = 2001, maxColumns = 60, maxCellLength = 5000;
const sheetLimit = () => bad('O arquivo deve ter até 2.000 leads e 60 colunas.');
function checkFileSize(bytes) {
  if (bytes > maxFileBytes) throw new HttpError(413, 'O tamanho da solicitação excede o limite permitido.');
}
const normalizeHeader = value => normalizeSearch(String(value ?? '')).replace(/[^\p{L}\p{N}]/gu, '');
export function autoMap(headers) {
  const normalized = headers.map(normalizeHeader);
  return Object.fromEntries(Object.entries(importFields).flatMap(([key, aliases]) => {
    const index = normalized.findIndex(value => [key, ...aliases].some(alias => normalizeHeader(alias) === value));
    return index < 0 ? [] : [[key, index]];
  }));
}

export function parseCsv(buffer) {
  checkFileSize(buffer.byteLength);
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
  const append = character => {
    if (field.length >= maxCellLength) bad('Cada célula CSV deve ter até 5.000 caracteres.');
    field += character;
  };
  const pushCell = () => {
    if (row.length >= maxColumns) sheetLimit();
    row.push(field);
  };
  for (let i = 0; i < contents.length; i++) {
    const character = contents[i];
    if (rows.length >= maxRows || row.length >= maxColumns) sheetLimit();
    if (state === 'quoted') {
      if (character !== '"') append(character);
      else if (contents[i + 1] === '"') { append('"'); i++; }
      else state = 'closed';
    } else if (character === delimiter || character === '\r' || character === '\n') {
      pushCell();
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
      append(character);
      state = 'text';
    }
  }
  if (state === 'quoted') bad('O arquivo não pôde ser lido.');
  if (row.length || field || state === 'closed') {
    pushCell();
    rows.push(row);
  }
  return rows;
}

function scanXml(xml, openTag) {
  const parser = new Parser();
  parser.on('openTag', (tag, attributes, decode) => openTag(tag.split(':').at(-1), attributes, decode));
  parser.on('error', error => { throw error; });
  parser.parse(xml);
}

function firstWorksheet(archive) {
  const decoder = new TextDecoder();
  const read = path => {
    if (!Object.hasOwn(archive, path)) throw new Error();
    return decoder.decode(archive[path]);
  };
  let firstId, target;
  scanXml(read('xl/workbook.xml'), (tag, attributes, decode) => {
    if (tag !== 'sheet' || firstId) return;
    const attrs = attributes();
    if (!attrs.name || !decode(attrs.name)) return;
    const ids = Object.keys(attrs).filter(key => key.split(':').at(-1) === 'id');
    if (ids.length !== 1 || !(firstId = decode(attrs[ids[0]]))) throw new Error();
  });
  if (!firstId) throw new Error();
  scanXml(read('xl/_rels/workbook.xml.rels'), (tag, attributes, decode) => {
    if (tag !== 'Relationship') return;
    const attrs = attributes();
    if (decode(attrs.Id ?? '') === firstId && /^(?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument)\/relationships\/worksheet$/.test(decode(attrs.Type ?? ''))) {
      target = decode(attrs.Target ?? '');
    }
  });
  if (!target) throw new Error();
  return read(target.startsWith('/') ? target.slice(1) : 'xl/' + target);
}

function checkWorksheetLimits(xml) {
  let rows = 0, cells = 0;
  scanXml(xml, (kind, attributes, decode) => {
    if (kind === 'row') {
      cells = 0;
      const index = attributes().r;
      if (++rows > maxRows || (index && Number(decode(index)) > maxRows)) sheetLimit();
    }
    if (kind === 'c') {
      const address = attributes().r;
      if (++cells > maxColumns) sheetLimit();
      const [, column, row] = /^([A-Z]+)(\d+)$/.exec(decode(address ?? '')) ?? [];
      if (!column) bad('O arquivo não pôde ser lido.');
      const index = [...column].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
      if (index > maxColumns || Number(row) > maxRows) sheetLimit();
    }
  });
}

export async function readImport({ filename, file }) {
  const name = typeof filename === 'string' ? filename.trim().split(/[\\/]/).at(-1) : '';
  const extension = name.split('.').at(-1)?.toLowerCase();
  if (name.length > 250 || !['csv', 'xlsx'].includes(extension)) bad('Selecione um arquivo CSV ou XLSX.');
  if (typeof file !== 'string' || !file || !/^[A-Za-z\d+/]+={0,2}$/.test(file)) bad('O arquivo não pôde ser lido.');
  checkFileSize(Math.floor(file.replace(/=+$/, '').length * 3 / 4));
  const bytes = Buffer.from(file, 'base64');
  let contents;
  try {
    if (extension === 'xlsx') {
      let size = 0, entries = 0;
      const archive = unzipSync(bytes, { filter(entry) {
        size += Math.max(entry.size, entry.originalSize);
        if (size > 20 * 1024 * 1024 || ++entries > 200) throw new Error();
        return true;
      } });
      checkWorksheetLimits(firstWorksheet(archive));
      contents = await readSheet(bytes, 1);
    } else {
      contents = parseCsv(bytes);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    bad('O arquivo não pôde ser lido.');
  }
  const [header = [], ...records] = contents;
  if (!header.some(value => typeof value === 'string' && value.trim()) || !records.some(row => row.some(value => value != null && value !== ''))) {
    bad('Inclua uma linha de cabeçalho e pelo menos um lead.');
  }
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
  if (assigned != null) {
    const ownerMatches = owners.filter(owner => String(owner.id) === String(assigned) ||
      (typeof assigned === 'string' && [owner.name, owner.email].some(value => value && normalizeSearch(value) === normalizeSearch(assigned))));
    fields.rep = ownerMatches.length === 1 ? ownerMatches[0].id : null;
  }
  const tier = fields.tier ?? defaults.tier;
  if (tier != null) fields.tier = String(tier).trim().toUpperCase().replace(/^(TIER|NIVEL|NÍVEL)\s+/, '') || null;
  if (fields.segment) fields.segment = fields.segment.toLowerCase();
  if (fields.business_type) {
    const aliases = {
      gravadora: 'label', 'sello discografico': 'label', 'record label': 'label',
      distribuidora: 'distributor', distribuidor: 'distributor',
      'titular de catalogo / editora': 'catalog_owner', 'titular de catalogo / editorial': 'catalog_owner',
      'catalog owner / publisher': 'catalog_owner', 'fundo musical': 'music_fund', 'fondo musical': 'music_fund',
      'music fund': 'music_fund',
    };
    const type = normalizeSearch(fields.business_type);
    fields.business_type = Object.hasOwn(aliases, type) ? aliases[type] : type;
  }
  return fields;
}

const nameKey = value => normalizeSearch(value ?? '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const emailKey = lead => (lead.email ?? '').trim().toLowerCase();
export function duplicateIds(leads, candidate) {
  const email = emailKey(candidate), artist = nameKey(candidate.artist), name = artist || nameKey(candidate.name);
  const emailMatches = email ? leads.filter(lead => emailKey(lead) === email) : [];
  if (emailMatches.length || !name) return emailMatches.map(lead => lead.id);
  return leads.filter(lead => {
    const existingEmail = emailKey(lead), existingArtist = nameKey(lead.artist);
    if ((email && existingEmail && email !== existingEmail) || (artist && existingArtist && artist !== existingArtist)) return false;
    return name === existingArtist || name === nameKey(lead.name);
  }).map(lead => lead.id);
}
