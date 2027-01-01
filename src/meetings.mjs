import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from './auth.mjs';

export const meetingSchema = `
CREATE TABLE IF NOT EXISTS agent_instructions (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, version INTEGER NOT NULL, instruction TEXT NOT NULL,
  created TEXT NOT NULL, author BIGINT NOT NULL REFERENCES users(id), UNIQUE(agent, version)
);
CREATE TABLE IF NOT EXISTS fireflies_config (
  id INTEGER PRIMARY KEY CHECK(id = 1), ciphertext TEXT, delete_after INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY, lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE RESTRICT, author BIGINT NOT NULL REFERENCES users(id),
  transcript TEXT NOT NULL, analysis TEXT NOT NULL, playbook BIGINT NOT NULL REFERENCES document_versions(id), instruction_version INTEGER NOT NULL,
  created TEXT NOT NULL, source TEXT NOT NULL, external_id TEXT UNIQUE,
  delete_state TEXT, next_attempt TEXT
);
CREATE TABLE IF NOT EXISTS meeting_delete_attempts (
  id TEXT PRIMARY KEY, meeting TEXT NOT NULL REFERENCES meetings(id), at TEXT NOT NULL, state TEXT NOT NULL
);`;

export async function latestInstruction(db, agent) {
  return await db.prepare('SELECT version, instruction FROM agent_instructions WHERE agent = ? ORDER BY version DESC LIMIT 1')
    .get(agent) ?? { version: 0, instruction: '' };
}

export const externalId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
export const redactTranscript = transcript => transcript
  .replace(/(?:[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+|"(?:[^"\\\r\n]|\\[^\r\n])*")@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, '[email]')
  .replace(/(?<!\d)\d{3}[. ]?\d{3}[. ]?\d{3}[- ]?\d{2}(?!\d)/gu, '[CPF]')
  .replace(/(?<!\p{N})\+?\(?\d[\s().-]*(?:\d[\s().-]*){7,14}\d(?!\p{N})/gu, '[phone]');

export async function extractPlaybook(pdf, { worker = false } = {}) {
  if (worker) globalThis.pdfjsWorker ??= await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const job = getDocument({ data: Uint8Array.from(Buffer.from(pdf, 'base64')), isEvalSupported: false, useSystemFonts: !worker });
  try {
    const doc = await job.promise;
    let text = '';
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      text += content.items.map(item => item.str ?? '').join(' ') + '\n';
      if (text.length > 150000) throw new Error('Playbook limit');
    }
    if (!text.trim()) throw new Error('Empty Playbook');
    return text;
  } finally { await job.destroy(); }
}

export function firefliesEncryption(key) {
  const bytes = typeof key === 'string' ? Buffer.from(key, 'base64') : Buffer.alloc(0);
  if (bytes.length !== 32) return null;
  return {
    encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', bytes, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    decrypt(value) {
      const packed = Buffer.from(value, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', bytes, packed.subarray(0, 12));
      cipher.setAuthTag(packed.subarray(12, 28));
      return Buffer.concat([cipher.update(packed.subarray(28)), cipher.final()]).toString('utf8');
    },
  };
}

export function createFireflies(request = fetch) {
  const graphql = async (key, query, id) => {
    const response = await request('https://api.fireflies.ai/graphql', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { id } }), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Fireflies HTTP ' + response.status);
    const result = await response.json();
    if (result.errors?.length || !result.data) throw new Error('Fireflies GraphQL');
    return result.data;
  };
  return {
    async pull(key, id) {
      const { transcript } = await graphql(key, 'query Transcript($id: String!) { transcript(id: $id) { id sentences { speaker_name text } } }', id);
      if (!transcript || transcript.id !== id || !Array.isArray(transcript.sentences)) throw new Error('Fireflies transcript');
      return transcript.sentences.map(item => [item.speaker_name, item.text].filter(Boolean).join(': ')).join('\n');
    },
    async remove(key, id) {
      const { deleteTranscript } = await graphql(key, 'mutation Delete($id: String!) { deleteTranscript(id: $id) { id } }', id);
      if (deleteTranscript?.id !== id) throw new Error('Fireflies deletion');
    },
  };
}

export async function firefliesConfig(db) {
  return await db.prepare('SELECT ciphertext, delete_after FROM fireflies_config WHERE id = 1').get() ??
    { ciphertext: null, delete_after: 1 };
}

export function createCleanup({ write, fireflies, encryption, now = Date.now }) {
  let active = false;
  return async function cleanup() {
    if (active || !encryption) return;
    active = true;
    try {
      const task = await write(async db => {
        const config = await firefliesConfig(db);
        if (!config.delete_after || !config.ciphertext) return;
        const when = now();
        const last = await db.prepare('SELECT at FROM meeting_delete_attempts ORDER BY at DESC LIMIT 1').get();
        if (last && when - Date.parse(last.at) < 6600) return;
        const meeting = await db.prepare(`SELECT id, external_id FROM meetings WHERE source = 'fireflies'
          AND delete_state IN ('queued','failed') AND next_attempt <= ? ORDER BY next_attempt, id LIMIT 1`).get(new Date(when).toISOString());
        if (!meeting) return;
        const key = encryption.decrypt(config.ciphertext);
        const attempts = await db.prepare('SELECT count(*) AS total FROM meeting_delete_attempts WHERE meeting = ?').get(meeting.id);
        const id = randomUUID();
        await db.prepare("INSERT INTO meeting_delete_attempts (id, meeting, at, state) VALUES (?, ?, ?, 'started')")
          .run(id, meeting.id, new Date(when).toISOString());
        const next = new Date(when + Math.min(3600000, 30000 * 2 ** Math.min(Number(attempts.total), 8))).toISOString();
        await db.prepare("UPDATE meetings SET delete_state = 'failed', next_attempt = ? WHERE id = ?").run(next, meeting.id);
        return { meeting, key, id };
      });
      if (!task) return;
      let state = 'failed';
      try { await fireflies.remove(task.key, task.meeting.external_id); state = 'deleted'; } catch {}
      await write(async db => {
        await db.prepare('UPDATE meeting_delete_attempts SET state = ? WHERE id = ?').run(state, task.id);
        await db.prepare('UPDATE meetings SET delete_state = ? WHERE id = ?').run(state, task.meeting.id);
      });
    } finally { active = false; }
  };
}

export function meetingTranscript(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 100000) throw new HttpError(400, 'Informe uma transcrição de até 100.000 caracteres.');
  return value.trim();
}
