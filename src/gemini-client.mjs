import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const defaults = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];
const groundedDefaults = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const csv = value => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : [];
const limit = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
const retryable = new Set([429, 500, 502, 503, 504]);
export const retryAfter = (response, now) => {
  const raw = response.headers.get('retry-after');
  return !raw ? 0 : /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Math.max(0, Date.parse(raw) - now) || 0;
};

export class ProviderDeferred extends Error {
  constructor(message, nextAttempt, attempted = false) {
    super(message);
    this.name = 'ProviderDeferred';
    this.nextAttempt = nextAttempt;
    this.attempted = attempted;
  }
}

export function geminiOptions(env = process.env) {
  return { key: env.GEMINI_API_KEY, keys: csv(env.GEMINI_API_KEYS), secondaryKey: env.GEMINI_API_KEY_2,
    models: csv(env.GEMINI_MODELS), groundedModels: csv(env.GEMINI_GROUNDED_MODELS), perMinute: limit(env.GEMINI_REQUESTS_PER_MINUTE, 5),
    perDay: limit(env.GEMINI_REQUESTS_PER_DAY, 20) };
}

export function createGeminiQuota(write) {
  return async (id, update) => write(async db => {
    const current = await db.prepare('SELECT state FROM gemini_quota WHERE bucket = ?').get(id);
    const [state, result] = update(current ? JSON.parse(current.state) : {});
    await db.prepare('INSERT INTO gemini_quota (bucket, state) VALUES (?, ?) ON CONFLICT (bucket) DO UPDATE SET state = excluded.state')
      .run(id, JSON.stringify(state));
    return result;
  });
}

export function createGeminiClient({ key, keys = [], secondaryKey, models = [], groundedModels = [], model, fallbackModel, quota,
  perMinute = 5, perDay = 20, request = fetch, wait = delay, now = Date.now } = {}) {
  const credentials = [...new Set([key, ...keys, secondaryKey].filter(Boolean))];
  if (!credentials.length) return null;
  const normalize = list => [...new Set(list.map(name => name.replace(/^models\//, '')))];
  const custom = model ? [model, fallbackModel].filter(Boolean) : models;
  const chain = normalize(custom.length ? custom : defaults);
  const groundedChain = normalize(groundedModels.length ? groundedModels : custom.length ? custom : groundedDefaults);
  const memory = new Map();
  const state = quota ?? (async (id, update) => {
    const [next, result] = update(memory.get(id) ?? {});
    memory.set(id, next);
    return result;
  });
  const combinations = models => credentials.flatMap(token => models.map(model => ({
    token, model, bucket: createHash('sha256').update(token).update('\0').update(model).digest('hex'),
  })));
  const structured = combinations(chain), grounded = combinations(groundedChain);
  let previous = Promise.resolve(), next = 0;
  function generate(payload) {
    const run = previous.then(async () => {
      let earliest = Infinity, failure, attempted = false;
      for (const { token, model, bucket } of payload.tools?.some(tool => tool.google_search) ? grounded : structured) {
        if (next > now()) await wait(next - now());
        const deferUntil = await state(bucket, old => {
          const time = now(), minute = Math.floor(time / 60000), day = Math.floor(time / 86400000);
          const minuteUsed = old.minute === minute ? old.minuteUsed : 0, dayUsed = old.day === day ? old.dayUsed : 0;
          const until = Math.max(old.until ?? 0, minuteUsed >= perMinute ? (minute + 1) * 60000 : 0,
            dayUsed >= perDay ? (day + 1) * 86400000 : 0);
          return until > time ? [old, until] : [{ ...old, minute, minuteUsed: minuteUsed + 1, day, dayUsed: dayUsed + 1 }, 0];
        });
        if (deferUntil) { earliest = Math.min(earliest, deferUntil); continue; }
        attempted = true;
        next = now() + 8000;
        const response = await request('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
          method: 'POST', headers: { 'x-goog-api-key': token, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(25000), body: JSON.stringify(payload),
        });
        if (response.ok) {
          await state(bucket, old => [{ ...old, failures: 0, until: 0 }]);
          return { response: await response.json(), model };
        }
        failure = 'Gemini HTTP ' + response.status;
        const error = (await response.json().catch(() => null))?.error;
        const unsupportedGrounding = response.status === 400 && payload.tools?.some(tool => tool.google_search) &&
          /google[ _]search|grounding/i.test(error?.message ?? '') && /not supported|unsupported|not enabled/i.test(error?.message ?? '');
        if (!retryable.has(response.status) && ![401, 403, 404].includes(response.status) && !unsupportedGrounding) throw new Error(failure);
        const details = Array.isArray(error?.details) ? error.details : [];
        const retryInfo = details.find(item => /^\d+(?:\.\d+)?s$/.test(item.retryDelay));
        const projectDaily = details.some(item => item.violations?.some(violation => /RequestsPerDay/i.test(violation.quotaId)));
        const time = now();
        const until = await state(bucket, old => {
          const failures = (old.failures ?? 0) + 1;
          const suggested = Math.max(retryAfter(response, time), Number(retryInfo?.retryDelay.slice(0, -1) ?? 0) * 1000);
          const backoff = projectDaily && !suggested ? (Math.floor(time / 86400000) + 1) * 86400000 - time :
            Math.min(900000, (response.status === 429 ? 60000 : 10000) * 2 ** Math.min(7, failures - 1));
          const until = time + Math.max(suggested, backoff);
          return [{ ...old, failures, until }, until];
        });
        earliest = Math.min(earliest, until);
      }
      throw new ProviderDeferred(failure ?? 'Gemini quota cooldown', earliest, attempted);
    });
    previous = run.catch(() => {});
    return run;
  }
  return { model: chain[0], generate };
}
