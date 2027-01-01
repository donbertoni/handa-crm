import { randomUUID } from 'node:crypto';
import { backfillRightsOptions, readBackfillLeads } from './verification.mjs';
import { musicBrainzRightsTarget, verificationSources } from './verification-sources.mjs';

export async function backfillScope(read) {
  const leads = await read(readBackfillLeads);
  const pending = leads.filter(lead => !lead.has_rights);
  const eligible = pending.flatMap(lead => {
    const target = musicBrainzRightsTarget(lead, backfillRightsOptions);
    return target ? [{ lead, target }] : [];
  });
  return { eligible, leads: leads.length, skippedAlreadyVerified: leads.length - pending.length,
    skippedNoPublicTerm: pending.length - eligible.length };
}

const utcDay = time => new Date(time).toISOString().slice(0, 10);
const quotaError = 'Cota do MusicBrainz insuficiente para a consulta.';
const dayError = 'O dia da cota do MusicBrainz mudou.';
const estimatedRequests = entries => entries.reduce((units, { target }) => units + (target.id ? 1 : 2), 0);

function rightsReport(scope, completed) {
  const summary = { ...scope, ipiFound: 0, isniFound: 0, ipiNotFound: 0, leadsWithWorksMissingIswc: 0,
    worksMissingIswc: 0, noRightsEvidence: 0 };
  const recovery = [];
  for (const { lead, target, item } of completed) {
    if (!item) { summary.noRightsEvidence++; continue; }
    const { ipis, isnis, worksWithoutIswc } = item.value;
    const manual = String(lead.ipi ?? '').match(/\d{11}/g) ?? [];
    const ipiMissing = Array.isArray(ipis) && !ipis.length && !lead.ipi;
    const ipiUnlinked = Array.isArray(ipis) && Boolean(manual.length) && !ipis.some(ipi => manual.includes(ipi));
    summary.ipiFound += Number(Boolean(ipis?.length));
    summary.isniFound += Number(Boolean(isnis?.length));
    summary.ipiNotFound += Number(ipiMissing);
    summary.leadsWithWorksMissingIswc += Number(worksWithoutIswc > 0);
    summary.worksMissingIswc += worksWithoutIswc;
    const signals = Number(ipiMissing) + Number(ipiUnlinked) + Number(worksWithoutIswc > 0);
    if (signals) recovery.push({ id: lead.id, name: target.name || null, signals, ipiMissing, ipiUnlinked, worksWithoutIswc });
  }
  const top10 = recovery.sort((a, b) => b.signals - a.signals || b.worksWithoutIswc - a.worksWithoutIswc || a.id - b.id).slice(0, 10);
  return { ...summary, top10 };
}

async function createPreview(read, musicbrainz, now, chargeRequests, saved) {
  const day = saved?.day ?? utcDay(now());
  const { eligible, ...scope } = saved ? { eligible: saved.eligible, ...saved.scope } : await backfillScope(read);
  const reserve = chargeRequests ? 0 : estimatedRequests(eligible);
  let requests = saved?.requests ?? 0;
  const completed = saved?.completed ?? [];
  const quota = async needed => {
    if (utcDay(now()) !== day) throw new Error(dayError);
    const row = await read(db => db.prepare("SELECT enabled, budget, day, used FROM agent_sources WHERE source = 'musicbrainz'").get());
    const used = row?.day === day ? row.used : 0;
    const budget = row?.budget ?? verificationSources.musicbrainz;
    const available = row?.enabled === 0 ? 0 : Math.max(0, budget - used);
    if (row?.enabled === 0 || needed > available) throw Object.assign(new Error(quotaError), { quota: { needed, available } });
  };
  const spend = async (source, units) => {
    if (source !== 'musicbrainz') return false;
    if (chargeRequests) {
      if (utcDay(now()) !== day) throw new Error(dayError);
      if (!await chargeRequests(units, day)) throw new Error(utcDay(now()) === day ? quotaError : dayError);
    } else await quota(requests + units + reserve);
    requests += units;
    return true;
  };
  return {
    day, scope, completed, eligible: eligible.length,
    snapshot: () => ({ day, scope, eligible, completed, requests }),
    async advance(limit) {
      const remaining = eligible.slice(completed.length);
      await quota(chargeRequests ? estimatedRequests(remaining) : requests + reserve);
      for (const entry of remaining.slice(0, limit)) {
        const items = await musicbrainz.rightsLookup(entry.lead, spend, backfillRightsOptions);
        completed.push({ ...entry, at: new Date(now()).toISOString(), item: items.find(item => item.field === 'musicbrainz_rights') });
      }
    },
    report: () => ({ mode: 'preview', day, requests, ...rightsReport(scope, completed) }),
  };
}

export async function previewRights(read, musicbrainz, now = Date.now) {
  const preview = await createPreview(read, musicbrainz, now);
  await preview.advance(preview.eligible);
  return preview.report();
}

const stopReason = error => {
  if (error.message === 'HTTP 503') return 'musicbrainz_503';
  if (error.message === quotaError) return 'quota';
  if (error.message === dayError) return 'quota_day_changed';
  if (/^(provider|HTTP \d{3})$/.test(error.message) || ['TimeoutError', 'AbortError'].includes(error.name) ||
      error instanceof TypeError && error.message === 'fetch failed') return 'musicbrainz_error';
  return null;
};

export function createRightsBackfill({ read, musicbrainz, verification, persistent = false, now = Date.now }) {
  const batchSize = 2;
  let run, busy = false;
  const response = (status, data) => ({ status, data });
  const conflict = error => response(409, { error });
  const stopped = (reason, progress) => response({ musicbrainz_503: 503, quota: 429, quota_day_changed: 409 }[reason] ?? 502,
    { ...progress, stopped: reason, done: false });
  const previewProgress = () => ({ ...run.preview.report(), runId: run.id, eligible: run.preview.eligible,
    processed: run.preview.completed.length, done: run.preview.completed.length === run.preview.eligible });
  const applyProgress = () => ({ mode: 'apply', runId: run.id, day: run.preview.day, eligible: run.preview.eligible,
    processed: run.applied, verified: run.saved.filter(row => row.item).length, changedOrVerified: run.changedOrVerified,
    done: run.applied === run.preview.completed.length, ...rightsReport(run.preview.scope, run.saved) });
  return async (mode, input) => {
    if (!musicbrainz?.available || !musicbrainz.rightsLookup) return response(503, { error: 'musicbrainz_unavailable' });
    if (busy) return conflict('backfill_busy');
    busy = true;
    let lease, locked = false;
    try {
      if (persistent) {
        lease = randomUUID();
        const time = now();
        const result = await read(db => db.prepare(`INSERT INTO rights_backfill_runs (slot, lease, expires)
          VALUES (1, ?, ?) ON CONFLICT (slot) DO UPDATE SET lease = excluded.lease, expires = excluded.expires
          WHERE rights_backfill_runs.lease IS NULL OR rights_backfill_runs.expires <= ?
          RETURNING state`).get(lease, time + 300000, time));
        if (!result) return conflict('backfill_busy');
        locked = true;
        const saved = JSON.parse(result.state);
        run = saved && { ...saved, preview: await createPreview(read, musicbrainz, now, verification.chargeBackfillRequests, saved.preview) };
      }
      if (input.runId == null && mode === 'preview') {
        if (run?.preview.day === utcDay(now())) return conflict('backfill_already_started');
        const preview = await createPreview(read, musicbrainz, now, verification.chargeBackfillRequests);
        run = { id: randomUUID(), preview, stopped: null, quota: null, applied: 0, changedOrVerified: 0, saved: [], started: false };
      } else if (!run || run.id !== input.runId) return conflict('backfill_run_not_found');
      if (mode === 'preview') {
        if (!run.stopped && (!run.started || run.preview.completed.length < run.preview.eligible)) {
          run.started = true;
          try { await run.preview.advance(batchSize); } catch (error) {
            run.stopped = stopReason(error) ?? 'preview_failed';
            run.quota = error.quota ?? null;
            if (run.stopped === 'preview_failed') throw error;
          }
        }
        const progress = previewProgress();
        return run.stopped ? stopped(run.stopped, { ...progress, ...run.quota }) : response(200, progress);
      }
      if (run.stopped || !previewProgress().done) return conflict('clean_preview_required');
      if (input.backupConfirmed !== true) return conflict('backup_confirmation_required');
      for (const entry of run.preview.completed.slice(run.applied, run.applied + batchSize)) {
        if (!entry.item || await verification.saveBackfillLeadRights(entry.lead, [entry.item], entry.at)) run.saved.push(entry);
        else run.changedOrVerified++;
        run.applied++;
      }
      return response(200, applyProgress());
    } finally {
      try {
        if (locked) await read(db => db.prepare('UPDATE rights_backfill_runs SET state = ?, lease = NULL WHERE slot = 1 AND lease = ?')
          .run(run ? JSON.stringify({ ...run, preview: run.preview.snapshot() }) : null, lease));
      } finally { busy = false; }
    }
  };
}
