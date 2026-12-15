import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { initialWeights, normalizeIcpWeights } from '../src/icp.mjs';
import { openPostgres } from '../src/postgres.mjs';
import { createVerification } from '../src/verification.mjs';
import { createVerificationSources, verificationSources } from '../src/verification-sources.mjs';

const providers = ['youtube', 'musicbrainz'];
const completed = ['verified', 'unavailable', 'ambiguous'];

export async function reverifyLeads({ read, agent, since, apply = false, wait = delay }) {
  const { leads, jobs, active, quotas } = await read(async db => ({
    leads: await db.prepare('SELECT id FROM leads WHERE is_demo = 0 ORDER BY id').all(),
    jobs: await db.prepare(`SELECT target, source, status, last_run FROM verification_jobs
      WHERE kind = 'lead' AND source IN ('youtube', 'musicbrainz')`).all(),
    active: await agent.activeSources(db),
    quotas: await db.prepare("SELECT source, budget, day, used FROM agent_sources WHERE source IN ('youtube', 'musicbrainz')").all(),
  }));
  const day = new Date().toISOString().slice(0, 10);
  const plan = {};
  for (const source of providers) {
    const existing = new Map(jobs.filter(row => row.source === source).map(row => [row.target, row]));
    const ids = leads.map(row => row.id).filter(id => {
      const job = existing.get(String(id));
      return !(job?.last_run >= since && completed.includes(job.status));
    });
    const quota = quotas.find(row => row.source === source);
    const budget = quota?.budget ?? verificationSources[source];
    const used = quota?.day === day ? quota.used : 0;
    const result = plan[source] = { enabled: active.includes(source), ready: ids.length, alreadyChecked: leads.length - ids.length,
      budget, remaining: Math.max(0, budget - used) };
    if (!apply || !result.enabled) continue;
    result.outcomes = {};
    for (const id of ids) {
      const outcome = await agent.refreshLeadSource(id, source, since);
      const status = outcome?.status ?? outcome?.skipped ?? 'busy';
      result.outcomes[status] = (result.outcomes[status] ?? 0) + 1;
      if (status === 'deferred' || status === 'error' || status === 'disabled') {
        result.stopped = outcome.error ?? status;
        break;
      }
      await wait(1100);
    }
  }
  return { leads: leads.length, since, providers: plan };
}

async function main() {
  const [mode = '--preview', start, ...extra] = process.argv.slice(2);
  const apply = mode === '--apply', now = new Date().toISOString();
  if (!process.env.DATABASE_URL || extra.length || (!apply && mode !== '--preview') ||
      (apply && (!start || !process.env.YOUTUBE_API_KEY || !process.env.MUSICBRAINZ_USER_AGENT))) {
    throw new Error('Use DATABASE_URL with --preview, then --apply <since> after backup, with YOUTUBE_API_KEY and MUSICBRAINZ_USER_AGENT.');
  }
  const since = start ? new Date(start).toISOString() : now;
  if (since > now) throw new Error('since must not be in the future.');
  const store = await openPostgres(process.env.DATABASE_URL, { readOnly: !apply, migrate: false });
  try {
    const read = work => store.withConnection(work);
    const write = work => store.withConnection(work, true);
    const currentWeights = async db => {
      const row = await db.prepare("SELECT id, weights FROM icp_proposals WHERE status = 'approved' ORDER BY id DESC LIMIT 1").get();
      return row ? { version: row.id, weights: normalizeIcpWeights(JSON.parse(row.weights)) } : { version: 0, weights: initialWeights };
    };
    const agent = createVerification({ read, write, currentWeights, adapters: createVerificationSources() });
    const result = await reverifyLeads({ read, agent, since, apply });
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', ...result }, null, 2));
    if (apply && Object.values(result.providers).some(row => !row.enabled ||
        completed.reduce((sum, status) => sum + (row.outcomes?.[status] ?? 0), 0) !== row.ready)) process.exitCode = 1;
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => {
    console.error('Lead verification stopped:', error.code ?? error.name);
    process.exitCode = 1;
  });
}
