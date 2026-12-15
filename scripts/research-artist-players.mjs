import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createArtistPlayerResearch } from '../src/artist-players.mjs';
import { createGemini, initialWeights, normalizeIcpWeights } from '../src/icp.mjs';
import { createGeminiQuota, geminiOptions } from '../src/gemini-client.mjs';
import { createWikidataArtist } from '../src/wikidata-artist.mjs';
import { openPostgres } from '../src/postgres.mjs';
import { createVerification } from '../src/verification.mjs';
import { createVerificationSources } from '../src/verification-sources.mjs';

export async function researchPlayers({ read, research, sources, apply, wait = delay }) {
  const leads = await read(db => db.prepare('SELECT * FROM leads WHERE is_demo = 0 ORDER BY id').all());
  const results = {};
  for (const source of sources) {
    const fallback = source === 'gemini_search';
    const result = results[source] = { plan: {}, ...(apply && { outcomes: {} }) };
    const ready = [];
    await read(async db => {
      for (const lead of leads) {
        const status = await research.preview(db, lead, source, fallback);
        result.plan[status] = (result.plan[status] ?? 0) + 1;
        if (status === 'ready') ready.push(lead.id);
      }
    });
    if (!apply) continue;
    for (const id of ready) {
      const { status, error, calledGemini } = await research.run(id, source, { fallback });
      result.outcomes[status] = (result.outcomes[status] ?? 0) + 1;
      if (calledGemini) result.geminiCalls = (result.geminiCalls ?? 0) + 1;
      if (error && status !== 'deferred') { result.stopped = error; break; }
      await wait(fallback ? 8000 : 1100);
    }
  }
  return { leads: leads.length, results };
}

async function main() {
  const [mode, phase, ...extra] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !['--preview', '--apply'].includes(mode) ||
      !['--primary', '--grounded'].includes(phase) || extra.length)
    throw new Error('Use DATABASE_URL with --preview or --apply and --primary or --grounded.');
  const apply = mode === '--apply';
  const store = await openPostgres(process.env.DATABASE_URL, { readOnly: !apply, migrate: false });
  try {
    const read = work => store.withConnection(work), write = work => store.withConnection(work, true);
    const adapters = createVerificationSources();
    const currentWeights = async db => {
      const row = await db.prepare("SELECT id, weights FROM icp_proposals WHERE status = 'approved' ORDER BY id DESC LIMIT 1").get();
      return row ? { version: row.id, weights: normalizeIcpWeights(JSON.parse(row.weights)) } : { version: 0, weights: initialWeights };
    };
    const verifier = createVerification({ read, write, adapters, currentWeights });
    const research = createArtistPlayerResearch({ read, write, adapters, verifier,
      wikidata: createWikidataArtist(), lookupArtist: createGemini({ ...geminiOptions(), quota: createGeminiQuota(write) })?.lookupArtist });
    const sources = phase === '--primary' ? ['spotify', 'youtube', 'musicbrainz', 'wikidata'] : ['gemini_search'];
    const quotas = (await verifier.settings()).sources.filter(row => sources.includes(row.source));
    const result = await researchPlayers({ read, research, sources, apply });
    console.log(JSON.stringify({ mode, ...result, quotas }, null, 2));
    if (apply && Object.entries(result.results).some(([source, row]) =>
      row.stopped || (source !== 'spotify' && row.plan.disabled))) process.exitCode = 1;
  } finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch(error => { console.error('Artist research stopped:', error.code ?? error.name); process.exitCode = 1; });
