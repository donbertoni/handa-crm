import { createWorkerApp } from './server.mjs';
import { bootstrapD1, openD1 } from './src/d1.mjs';
import { createPublicContactCollector, readPublicPage } from './src/public-contacts.mjs';
import { createLogin } from './src/auth.mjs';
import { counters } from './src/request.mjs';
import { extractPlaybook } from './src/meetings.mjs';

const requestLimits = { login: createLogin(false), api: counters(5 * 60 * 1000), invite: counters(5 * 60 * 1000) };

function application(env, ctx) {
  const store = openD1(env.DB);
  return { store, app: createWorkerApp(store, {
    env,
    trustProxy: false,
    requestLimits,
    bounded: true,
    extractPlaybookText: pdf => extractPlaybook(pdf, { worker: true }),
    defer: promise => ctx.waitUntil(promise),
    collectPublicContacts: createPublicContactCollector({ fetchPage: readPublicPage }),
    serveAsset(req, name) {
      const url = new URL(req.url);
      url.pathname = '/' + name;
      return env.ASSETS.fetch(new Request(url, { method: req.method, headers: req.headers }));
    },
    async loadFont() {
      try { return (await import('./src/worker-font.mjs')).default; }
      catch (error) { if (error.code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw error; }
    },
  }) };
}

export default {
  async fetch(request, env, ctx) {
    const { store, app } = application(env, ctx);
    if (new URL(request.url).pathname === '/api/login' && request.method === 'POST' &&
        (env.INITIAL_MANAGER_EMAIL || env.INITIAL_MANAGER_PASSWORD)) {
      try { await bootstrapD1(store, env.INITIAL_MANAGER_EMAIL, env.INITIAL_MANAGER_PASSWORD); }
      catch (error) {
        console.error('Falha interna: gerente inicial:', error.code ?? error.name);
        return Response.json({ error: 'Não foi possível concluir a ação.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    return app.fetch(request);
  },
  scheduled(event, env, ctx) {
    if (!['17 * * * *', '43 6 * * *'].includes(event.cron)) return;
    const { app } = application(env, ctx);
    if (event.cron === '43 6 * * *') app.runDiscovery();
    else app.runHourly();
  },
};
