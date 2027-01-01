import { createHash } from 'node:crypto';

export const documentChunkSize = 500_000;
export const documentMarker = 'chunked:';
const objectMarker = 'r2:';

export function splitDocument(pdf, size = documentChunkSize) {
  if (typeof pdf !== 'string' || pdf.length <= documentChunkSize) return { value: pdf, chunks: [] };
  const ref = createHash('sha256').update(pdf).digest('hex');
  const chunks = [];
  for (let i = 0; i < pdf.length; i += size) chunks.push([ref, chunks.length, pdf.slice(i, i + size)]);
  return { value: documentMarker + ref, chunks };
}

export async function readDocumentValue(db, value) {
  if (value?.startsWith(objectMarker)) {
    const key = value.slice(objectMarker.length);
    const object = await db.documents?.get(key);
    if (!object) throw new Error('Documento armazenado indisponível.');
    const bytes = Buffer.from(await object.arrayBuffer());
    if (key !== 'pdf/' + createHash('sha256').update(bytes).digest('hex')) throw new Error('Documento armazenado incompleto.');
    return bytes.toString('base64');
  }
  if (db.dialect !== 'd1' || !value?.startsWith(documentMarker)) return value;
  const ref = value.slice(documentMarker.length);
  const chunks = await db.prepare('SELECT data FROM document_chunks WHERE ref_id = ? ORDER BY chunk_index').all(ref);
  const pdf = chunks.map(chunk => chunk.data).join('');
  if (createHash('sha256').update(pdf).digest('hex') !== ref) throw new Error('Documento armazenado incompleto.');
  return pdf;
}

export async function documentWrites(db, pdf) {
  if (db.documents) {
    const bytes = Buffer.from(pdf, 'base64');
    const key = 'pdf/' + createHash('sha256').update(bytes).digest('hex');
    await db.documents.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
    return { value: objectMarker + key, writes: [] };
  }
  const { value, chunks } = db.dialect === 'd1' ? splitDocument(pdf) : { value: pdf, chunks: [] };
  return { value, writes: chunks.map(row => db.prepare(
    'INSERT OR IGNORE INTO document_chunks (ref_id, chunk_index, data) VALUES (?, ?, ?)',
  ).raw(...row)) };
}
