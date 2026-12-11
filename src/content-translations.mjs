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

export function contentTranslations(read, write, translateBatch) {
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
              if (await db.prepare(`INSERT INTO content_translations (content_hash, locale) VALUES (?, ?)
                ON CONFLICT (content_hash, locale) DO NOTHING RETURNING content_hash`).get(row.hash, locale)) rows.push(row);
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
        if (row.event === 'signing_rejected') {
          row.reason = row.body.replace(/^Assinatura rejeitada: /, '');
          return [[row, ['reason']]];
        }
        return ['note', 'contact'].includes(row.event) && row.body !== 'Contato realizado.' ? [[row, ['body']]] : [];
      })];
    return [];
  }
  return {
    async purge(db, path, data) {
      const hashes = new Set(fields(path, data).flatMap(([row, keys]) =>
        keys.filter(key => textValue(row[key])).map(key => hash(row[key]))));
      for (const [key, row] of queue) if (hashes.has(row.hash)) queue.delete(key);
      for (const digest of hashes) await db.prepare('DELETE FROM content_translations WHERE content_hash = ?').run(digest);
    },
    async localize(path, data, locale) {
      if (!translateBatch) return;
      const rows = fields(path, data);
      for (const [row] of rows) if (row.localized) row.localized.locale = locale;
      const texts = new Map(rows.flatMap(([row, keys]) => keys.filter(key => textValue(row[key])).map(key => [hash(row[key]), row[key]])));
      if (!texts.size) return;
      const cache = await read(async db => {
        const found = new Map();
        const hashes = [...texts.keys()];
        for (let i = 0; i < hashes.length; i += 100) {
          const part = hashes.slice(i, i + 100);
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
      setImmediate(() => void drain());
    },
  };
}
