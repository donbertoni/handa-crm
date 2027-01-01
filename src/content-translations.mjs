import { createHash } from 'node:crypto';
import { businessWeights, icpReasons } from './icp.mjs';

export const contentTranslationSchema = `
  CREATE TABLE IF NOT EXISTS content_translations (
    content_hash TEXT NOT NULL, locale TEXT NOT NULL, translated TEXT,
    PRIMARY KEY (content_hash, locale)
  );
`;
const hash = text => createHash('sha256').update(text).digest('hex');
const textValue = value => typeof value === 'string' && value.trim() && value.length <= 5000;
const leadFields = ['notes', 'contact_note', 'signing_reason'];
const strategyFields = ['title', 'body', 'latam_note', 'decision_note'];
const reasonCodes = new Set([...icpReasons, ...Object.keys(businessWeights)]);
export const freeTextReasons = serialized => {
  try {
    const reasons = JSON.parse(serialized ?? '[]');
    return Array.isArray(reasons) ? reasons.filter(value => textValue(value) && !reasonCodes.has(value)) : [];
  } catch { return []; }
};
const rejection = 'Assinatura rejeitada: ';
const activityNote = row => row.event === 'signing_rejected' && row.body.startsWith(rejection) ? row.body.slice(rejection.length) :
  ['note', 'contact', 'signing_rejected'].includes(row.event) && row.body !== 'Contato realizado.' ? row.body : null;
export const leadTranslationTexts = (lead, activity = []) => [
  ...leadFields.map(field => lead[field]), ...freeTextReasons(lead.icp_reasons), ...activity.map(activityNote),
].filter(textValue);

const matchingSources = db => `
  SELECT 1 FROM leads WHERE notes = ? OR contact_note = ? OR signing_reason = ?
  UNION ALL SELECT 1 FROM activity WHERE
    (event IN ('note', 'contact') AND body <> 'Contato realizado.' AND body = ?)
    OR (event = 'signing_rejected' AND (body = ? OR (body NOT LIKE '${rejection}%' AND body = ?)))
  UNION ALL SELECT 1 FROM strategy_ideas WHERE title = ? OR body = ? OR latam_note = ? OR decision_note = ?
  UNION ALL SELECT 1 FROM leads WHERE ${db.dialect === 'postgres'
    ? 'jsonb_exists(CAST(icp_reasons AS jsonb), ?)'
    : 'EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(icp_reasons) THEN icp_reasons END) WHERE value = ?)'}
`;
const sourceArgs = text => [text, text, text, text, rejection + text, text, text, text, text, text, text];
export function deleteUnusedTranslation(db, text) {
  if (!textValue(text)) return;
  return db.prepare(`DELETE FROM content_translations WHERE content_hash = ?
    AND NOT EXISTS (${matchingSources(db)})`).run(hash(text), ...sourceArgs(text));
}

export async function purgeUnusedTranslations(db, texts) {
  for (const text of new Set(texts)) await deleteUnusedTranslation(db, text);
}

export function contentTranslations(read, write, translateBatch, schedule = task => setImmediate(() => void task())) {
  const queue = new Map();
  let working = false;
  async function drain() {
    if (working) return;
    working = true;
    try {
      while (queue.size) {
        const [{ locale }] = queue.values();
        const batch = [];
        let size = 0;
        for (const row of queue.values()) {
          if (row.locale !== locale || batch.length === 12 || size + row.text.length > 15000) continue;
          batch.push(row);
          size += row.text.length;
        }
        try {
          const claimed = await write(async db => {
            const rows = [];
            for (const row of batch) {
              if (queue.get(row.key) !== row) continue;
              if (await db.prepare(`INSERT INTO content_translations (content_hash, locale)
                SELECT ?, ? WHERE EXISTS (${matchingSources(db)})
                ON CONFLICT (content_hash, locale) DO NOTHING RETURNING content_hash`)
                .get(row.hash, locale, ...sourceArgs(row.text))) rows.push(row);
            }
            return rows;
          });
          if (claimed.length) {
            const items = claimed.map(({ hash, text }) => ({ id: hash, text }));
            const translated = await translateBatch(items, locale).catch(() => null);
            const values = new Map();
            if (Array.isArray(translated)) {
              for (const item of translated) {
                if (typeof item?.id !== 'string') continue;
                values.set(item.id, !values.has(item.id) && textValue(item.translation) ? item.translation : null);
              }
            }
            await write(async db => {
              for (const row of claimed) {
                if (queue.get(row.key) !== row) continue;
                const value = values.get(row.hash);
                if (value) {
                  await db.prepare('UPDATE content_translations SET translated = ? WHERE content_hash = ? AND locale = ? AND translated IS NULL')
                    .run(value, row.hash, locale);
                } else {
                  await db.prepare('DELETE FROM content_translations WHERE content_hash = ? AND locale = ? AND translated IS NULL')
                    .run(row.hash, locale);
                }
              }
            });
          }
        } catch {
          // Keep serving the original if the cache is unavailable.
        } finally {
          for (const row of batch) if (queue.get(row.key) === row) queue.delete(row.key);
        }
      }
    } finally { working = false; }
  }

  function fields(path, data) {
    if (path === '/api/strategy') return data.map(row => [row, strategyFields]);
    const leadRows = (lead, keys) => {
      const rows = [[lead, keys]];
      if (lead.icp_reasons) {
        const reasons = JSON.parse(lead.icp_reasons);
        if (Array.isArray(reasons) && reasons.some(reason => !reasonCodes.has(reason))) {
          (lead.localized ??= {}).icp_reasons = reasons;
          rows.push([reasons, Object.keys(reasons).filter(index => !reasonCodes.has(reasons[index]))]);
        }
      }
      return rows;
    };
    if (path === '/api/bootstrap') return (data.leads ?? []).flatMap(row => leadRows(row, ['contact_note']));
    if (/^\/api\/icp\/explain\/\d+$/.test(path) && Array.isArray(data.reasons)) {
      return [[data.reasons, Object.keys(data.reasons).filter(index => !reasonCodes.has(data.reasons[index]))]];
    }
    if (/^\/api\/leads\/\d+$/.test(path) && data.lead) return [...leadRows(data.lead, leadFields),
      ...data.activity.flatMap(row => {
        if (row.event === 'signing_rejected' && activityNote(row)) {
          row.reason = activityNote(row);
          return [[row, ['reason']]];
        }
        return ['note', 'contact'].includes(row.event) && row.body !== 'Contato realizado.' ? [[row, ['body']]] : [];
      })];
    return [];
  }
  return {
    async localize(path, data, locale) {
      if (!translateBatch) return;
      const rows = fields(path, data);
      for (const [row] of rows) if (row.localized) row.localized.locale = locale;
      const texts = new Map(rows.flatMap(([row, keys]) => keys.filter(key => textValue(row[key])).map(key => [hash(row[key]), row[key]])));
      if (!texts.size) return;
      const cache = await read(async db => {
        const found = new Map();
        const hashes = [...texts.keys()];
        const limit = db.dialect === 'd1' ? 99 : 100;
        for (let i = 0; i < hashes.length; i += limit) {
          const part = hashes.slice(i, i + limit);
          const entries = await db.prepare(`SELECT content_hash, translated FROM content_translations
            WHERE locale = ? AND content_hash IN (${part.map(() => '?').join(',')})`).all(locale, ...part);
          for (const entry of entries) found.set(entry.content_hash, entry.translated);
        }
        return found;
      });
      for (const [row, keys] of rows) for (const key of keys) {
        if (!textValue(row[key])) continue;
        const digest = hash(row[key]);
        if (cache.get(digest)) {
          if (Array.isArray(row)) row[key] = cache.get(digest);
          else (row.localized ??= { locale })[key] = cache.get(digest);
        }
        else if (!cache.has(digest) && queue.size < 48) {
          const queueKey = locale + ':' + digest;
          if (!queue.has(queueKey)) queue.set(queueKey, { key: queueKey, hash: digest, locale, text: row[key] });
        }
      }
      if (queue.size) schedule(drain);
    },
  };
}
