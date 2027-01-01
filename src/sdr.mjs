import { randomUUID } from 'node:crypto';
import { HttpError } from './auth.mjs';
import { artistAgent } from './artist-agent.mjs';
import { marketCode } from './domain.mjs';
import { latestInstruction, redactTranscript } from './meetings.mjs';
import { handaDraft, handaKnowledgeVersion, handaOpenings, handaSignature } from './sdr-handa.mjs';

export const sdrTables = {
  sdr_drafts: ['id', 'lead', 'kind', 'parent', 'status', 'language', 'classification', 'subject', 'body', 'model',
    'instruction_version', 'channel', 'destination', 'created_at', 'created_by', 'sent_at', 'sent_by', 'artist_agent_recipient'],
  sdr_events: ['id', 'draft', 'actor', 'event', 'at', 'details'],
  sdr_contacts: ['id', 'lead', 'kind', 'value', 'source_url', 'listed_at', 'confirmed_by', 'confirmed_at'],
  sdr_contact_checks: ['lead', 'day'],
};
export const sdrSchema = `
CREATE TABLE IF NOT EXISTS sdr_drafts (
  id TEXT PRIMARY KEY, lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, parent TEXT REFERENCES sdr_drafts(id) ON DELETE CASCADE, status TEXT NOT NULL,
  language TEXT NOT NULL, classification TEXT, subject TEXT NOT NULL, body TEXT NOT NULL, model TEXT,
  instruction_version INTEGER NOT NULL, channel TEXT, destination TEXT, created_at TEXT NOT NULL,
  created_by BIGINT REFERENCES users(id), sent_at TEXT, sent_by BIGINT REFERENCES users(id), UNIQUE (parent, kind)
);
CREATE INDEX IF NOT EXISTS sdr_drafts_lead ON sdr_drafts(lead, created_at);
CREATE TABLE IF NOT EXISTS sdr_events (
  id TEXT PRIMARY KEY, draft TEXT NOT NULL REFERENCES sdr_drafts(id) ON DELETE CASCADE,
  actor BIGINT REFERENCES users(id), event TEXT NOT NULL, at TEXT NOT NULL, details TEXT
);
CREATE TABLE IF NOT EXISTS sdr_contacts (
  id TEXT PRIMARY KEY, lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE, kind TEXT NOT NULL,
  value TEXT NOT NULL, source_url TEXT NOT NULL, listed_at TEXT NOT NULL, confirmed_by BIGINT REFERENCES users(id),
  confirmed_at TEXT, UNIQUE (lead, kind, value)
);
CREATE TABLE IF NOT EXISTS sdr_contact_checks (
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE, day TEXT NOT NULL, PRIMARY KEY (lead, day)
);`;

const bad = (message, status = 400) => { throw new HttpError(status, message); };
const classifications = ['interested', 'not_now', 'no'];
const languageFor = market => market === 'BR' ? 'pt-BR' : market === 'HT' ? 'en' : 'es';
const instant = () => new Date().toISOString();
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
const normalizeContact = (kind, value) => {
  if (kind === 'email') {
    const email = typeof value === 'string' ? value.trim() : '';
    return /^[^@\s?&#:/]+@[^@\s?&#:/]+\.[^@\s?&#:/]+$/.test(email) ? email : null;
  }
  return typeof value === 'string' && /^\+[1-9]\d{7,14}$/.test(value.replace(/[\s().-]/g, '')) ? value.replace(/\D/g, '') : null;
};
const audit = (db, draft, actor, event, details = null) => db.prepare(
  'INSERT INTO sdr_events (id, draft, actor, event, at, details) VALUES (?, ?, ?, ?, ?, ?)')
  .run(randomUUID(), draft, actor, event, instant(), details == null ? null : JSON.stringify(details));

export function createSdr({ read, write, generate, collect, spendPersonal, now = Date.now }) {
  const generating = new Set();
  let running = false;
  async function config(db) {
    return db.prepare('SELECT sdr_followup_days FROM settings WHERE id = 1').get();
  }
  const dailyTarget = async db => (await db.prepare('SELECT sdr_target FROM agent_daily_goals WHERE id = 1').get())?.sdr_target ?? 10;
  const dayStart = () => new Date(now()).toISOString().slice(0, 10) + 'T00:00:00.000Z';
  async function getLead(db, id, partner = null) {
    const lead = await db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
    if (!lead || (partner != null && lead.rep !== partner)) bad('Lead não encontrado.', 404);
    return lead;
  }
  const contacts = (db, id) => db.prepare('SELECT * FROM sdr_contacts WHERE lead = ? ORDER BY listed_at DESC, id').all(id);
  const confirmedContacts = (db, id) => db.prepare('SELECT kind, value, confirmed_at FROM sdr_contacts WHERE lead = ? AND confirmed_at IS NOT NULL ORDER BY confirmed_at DESC, id').all(id);
  const agentRecipient = lead => {
    const contact = artistAgent(lead);
    const email = normalizeContact('email', contact?.email);
    const whatsapp = normalizeContact('phone', contact?.phone);
    return email || whatsapp ? JSON.stringify({ email, whatsapp }) : null;
  };
  function directDestinations(lead, rows, channel) {
    if (channel !== 'email' && channel !== 'whatsapp') return [];
    const kind = channel === 'email' ? 'email' : 'phone';
    return [lead[kind], ...rows.filter(row => row.kind === kind && row.confirmed_at).map(row => row.value)]
      .map(value => normalizeContact(kind, value)).filter(Boolean);
  }
  function pinnedAgentDestinations(draft) {
    if (!draft.artist_agent_recipient) return null;
    if (draft.channel === 'copy' || !draft.channel) {
      return draft.artist_agent_recipient === 'agent' ? {} : JSON.parse(draft.artist_agent_recipient);
    }
    return { [draft.channel]: draft.destination };
  }
  function approvedDestination(lead, rows, draft) {
    if (draft.status !== 'approved' || !draft.destination) return null;
    if (draft.artist_agent_recipient) return draft.destination;
    const current = directDestinations(lead, rows, draft.channel);
    if (draft.channel !== 'email') return current.includes(draft.destination) ? draft.destination : null;
    const email = normalizeContact('email', draft.destination);
    return email && current.some(value => value.toLowerCase() === email.toLowerCase()) ? email : null;
  }
  const signatureFor = (draft, user, lead) => handaSignature(draft.language, user, marketCode(lead.country));
  async function list(db, lead, user, partner) {
    const publicContacts = await contacts(db, lead.id);
    const rows = await db.prepare('SELECT * FROM sdr_drafts WHERE lead = ? ORDER BY created_at DESC, id DESC').all(lead.id);
    const copyContacts = rows.some(row => row.status === 'approved' && row.channel === 'copy') ? await confirmedContacts(db, lead.id) : [];
    const drafts = rows
      .map(row => ['draft', 'approved'].includes(row.status) ? { ...row,
        body: row.body.replace(/\n\n(?:Att,|Atentamente,|Best regards,)\n[^\n]+$/u, ''),
        signature: signatureFor(row, user, lead),
        destination: approvedDestination(lead, publicContacts, row),
        ...(row.status === 'approved' && row.channel === 'copy' ? {
          email: (row.artist_agent_recipient ? pinnedAgentDestinations(row).email :
            directDestinations(lead, copyContacts, 'email')[0]) ?? null,
          whatsapp: (row.artist_agent_recipient ? pinnedAgentDestinations(row).whatsapp :
            directDestinations(lead, copyContacts, 'whatsapp')[0]) ?? null,
        } : {}),
      } : row)
      .map(({ artist_agent_recipient, ...row }) => row);
    const events = await db.prepare(`SELECT e.*, u.name AS actor_name FROM sdr_events e JOIN sdr_drafts d ON d.id = e.draft
      LEFT JOIN users u ON u.id = e.actor WHERE d.lead = ? ORDER BY e.at, e.id`).all(lead.id);
    if (partner != null) return {
      drafts: drafts.map(({ destination, ...row }) => row.status === 'approved' ? { ...row, destination } :
        row.status === 'draft' ? { ...row, subject: '', body: '' } : row),
      events: events.map(({ details, ...event }) => event),
      contacts: [],
    };
    return { drafts, events, contacts: publicContacts };
  }
  async function prepare(db, id, kind, parent, classification, partner) {
    const lead = await getLead(db, id, partner);
    const country = marketCode(lead.country);
    if (!country) bad('Defina o mercado do lead antes de gerar um rascunho.');
    if (!['first_contact', 'follow_up', 'reply'].includes(kind)) bad('Tipo de rascunho inválido.');
    if (kind === 'reply' && !classifications.includes(classification)) bad('Classifique a resposta recebida.');
    let recipient = agentRecipient(lead);
    if (kind !== 'first_contact') {
      const sent = await db.prepare("SELECT * FROM sdr_drafts WHERE id = ? AND lead = ? AND status = 'sent' AND kind IN ('first_contact', 'follow_up')").get(parent, id);
      if (!sent) bad('Registre o envio antes de criar uma ação de acompanhamento.');
      const pinned = pinnedAgentDestinations(sent);
      recipient = pinned && JSON.stringify(pinned);
      parent = kind === 'reply' ? sent.id : sent.kind === 'first_contact' ? sent.id : bad('Já existe um acompanhamento.', 409);
    } else parent = null;
    if (await db.prepare("SELECT 1 FROM sdr_drafts WHERE lead = ? AND kind = 'reply' LIMIT 1").get(id)) {
      bad('Uma resposta já foi registrada.', 409);
    }
    const previous = kind === 'first_contact'
      ? await db.prepare("SELECT 1 FROM sdr_drafts WHERE lead = ? AND kind = 'first_contact' AND status <> 'discarded'").get(id)
      : await db.prepare('SELECT 1 FROM sdr_drafts WHERE parent = ? AND kind = ?').get(parent, kind);
    if (previous) bad('Já existe um rascunho para esta ação.', 409);
    const instruction = await latestInstruction(db, 'sdr:' + country);
    return { lead, country, language: languageFor(country), instruction, parent, recipient,
      classification: kind === 'reply' ? classification : null };
  }
  async function draft(id, kind, parent, classification, actor, partner) {
    if (!['first_contact', 'follow_up', 'reply'].includes(kind)) bad('Tipo de rascunho inválido.');
    const request = `${id}:${kind}`;
    if (generating.has(request)) {
      if (partner != null) await read(db => getLead(db, id, partner));
      bad('Já há uma geração de rascunho SDR em andamento.', 409);
    }
    generating.add(request);
    try {
      return await generateDraft(id, kind, parent, classification, actor, partner);
    } finally {
      generating.delete(request);
    }
  }
  async function generateDraft(id, kind, parent, classification, actor, partner) {
    const replyId = kind === 'reply' ? randomUUID() : null;
    const data = await (replyId || (generate && partner != null) ? write : read)(async db => {
      const prepared = await prepare(db, id, kind, parent, classification, partner);
      if (replyId) {
        await db.prepare(`INSERT INTO sdr_drafts
          (id, lead, kind, parent, status, language, classification, subject, body, instruction_version, created_at, created_by, artist_agent_recipient)
          VALUES (?, ?, 'reply', ?, 'reply_logged', ?, ?, '', '', ?, ?, ?, ?)`)
          .run(replyId, id, prepared.parent, prepared.language, classification, prepared.instruction.version, instant(), actor, prepared.recipient);
        await audit(db, replyId, actor, 'reply_logged', { classification });
        const superseded = await db.prepare(`UPDATE sdr_drafts SET status = 'superseded' WHERE lead = ?
          AND kind IN ('first_contact', 'follow_up') AND status IN ('draft', 'approved') RETURNING id`).all(id);
        for (const row of superseded) await audit(db, row.id, actor, 'superseded', { reply: replyId });
      }
      const quotaExhausted = !!generate && partner != null && !await spendPersonal(db, { id: partner, role: 'partner' });
      if (quotaExhausted && !replyId) bad('Cota diária esgotada.', 429);
      return { ...prepared, quotaExhausted };
    });
    if (data.quotaExhausted) return { id: replyId, quotaExhausted: true };
    const { lead, country, language, instruction } = data;
    const clean = (value, max) => {
      const result = redactTranscript(text(value, max) ?? '');
      return result.includes('[') ? null : result || null;
    };
    const publicName = clean(lead.segment === 'b2b' ? lead.name : lead.artist, 250);
    const input = { kind, classification: data.classification, language, country, publicName,
      genre: clean(lead.genre, 250), segment: lead.segment, businessType: lead.business_type,
      publicSignals: { catalogTracks: lead.tracks, catalogReleases: lead.catalog_release_count,
        rosterSize: lead.roster_size, distributionMarkets: lead.distribution_markets, youtubeViews: lead.youtube_views } };
    const openings = handaOpenings(language, kind, data.classification);
    let output;
    if (generate) for (const retry of [false, true]) {
      let candidate;
      try { candidate = await generate(input, instruction.instruction, { retry }); } catch { break; }
      if (openings.includes(candidate?.body) && candidate?.subject === '') {
        output = candidate;
        break;
      }
    }
    const message = handaDraft({ body: output?.body, kind, classification: data.classification, language,
      segment: lead.segment, businessType: lead.business_type, agentRecipient: data.recipient, artist: publicName });
    return write(async db => {
      const fresh = replyId ? { ...data, lead: await getLead(db, id, partner) } :
        await prepare(db, id, kind, parent, classification, partner);
      if (fresh.country !== country || fresh.lead.segment !== lead.segment || fresh.lead.business_type !== lead.business_type ||
          fresh.recipient !== data.recipient || (data.recipient && fresh.lead.artist !== lead.artist)) {
        bad('O perfil do lead mudou. Tente novamente.', 409);
      }
      const key = replyId ?? randomUUID();
      if (replyId) await db.prepare("UPDATE sdr_drafts SET status = 'draft', subject = ?, body = ?, model = ? WHERE id = ?")
        .run(message.subject, message.body, output?.model ?? null, key);
      else await db.prepare(`INSERT INTO sdr_drafts
        (id, lead, kind, parent, status, language, classification, subject, body, model, instruction_version, created_at, created_by, artist_agent_recipient)
        VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(key, id, kind, fresh.parent, language, data.classification, message.subject, message.body, output?.model ?? null, instruction.version, instant(), actor, data.recipient);
      await audit(db, key, actor, 'generated', {
        classification: data.classification, knowledgeVersion: handaKnowledgeVersion, instructionVersion: instruction.version,
        source: output ? 'model' : 'template',
      });
      return { id: key };
    });
  }
  async function decide(db, lead, row, input, user) {
    const actor = user.id;
    const action = input.action;
    if (action === 'sent') {
      if (row.status !== 'approved') bad('Aprove o rascunho antes de registrar o envio.', 409);
      const changed = await db.prepare("UPDATE sdr_drafts SET status = 'sent', sent_at = ?, sent_by = ? WHERE id = ? AND status = 'approved'")
        .run(instant(), actor, row.id);
      if (!(changed.changes ?? changed.rowCount)) bad('Este rascunho já foi alterado.', 409);
    } else if (action === 'discard') {
      if (!['draft', 'approved'].includes(row.status)) bad('Este rascunho já foi alterado.', 409);
      const changed = await db.prepare("UPDATE sdr_drafts SET status = 'discarded' WHERE id = ? AND status = ?").run(row.id, row.status);
      if (!(changed.changes ?? changed.rowCount)) bad('Este rascunho já foi alterado.', 409);
    } else if (action === 'edit' || action === 'approve') {
      if (row.status !== 'draft') bad('Este rascunho já foi alterado.', 409);
      const subject = text(input.subject ?? row.subject, 160);
      const body = text(input.body ?? row.body, 5000);
      if (!subject || !body) bad('Preencha o assunto e a mensagem.');
      let destination = null;
      let recipient = row.artist_agent_recipient;
      if (action === 'approve') {
        if (row.kind === 'first_contact') {
          const current = agentRecipient(lead);
          if (recipient !== current) bad('O contato do agente mudou. Descarte este rascunho e gere outro.', 409);
          recipient = current;
        }
        if (!['email', 'whatsapp', 'copy'].includes(input.channel)) bad('Escolha um canal SDR.');
        if (!lead.is_demo) {
          const since = dayStart();
          const { total, same_lead } = await db.prepare(`SELECT COUNT(DISTINCT d.lead) AS total,
            MAX(CASE WHEN d.lead = ? THEN 1 ELSE 0 END) AS same_lead
            FROM sdr_events e JOIN sdr_drafts d ON d.id = e.draft JOIN leads l ON l.id = d.lead
            WHERE l.is_demo = 0 AND e.event = 'approve' AND e.at >= ?`).get(lead.id, since);
          if (!same_lead && Number(total) >= await dailyTarget(db)) bad('Cota diária esgotada.', 429);
        }
        if (input.channel !== 'copy') {
          destination = (recipient
            ? pinnedAgentDestinations({ ...row, artist_agent_recipient: recipient })[input.channel]
            : directDestinations(lead, await confirmedContacts(db, lead.id), input.channel)[0]) ?? null;
          if (!destination) bad('Não há contato válido para este canal.');
        }
      }
      const changed = await db.prepare("UPDATE sdr_drafts SET subject = ?, body = ?, status = ?, channel = ?, destination = ?, artist_agent_recipient = ? WHERE id = ? AND status = 'draft' AND subject = ? AND body = ?")
        .run(subject, body, action === 'approve' ? 'approved' : 'draft', action === 'approve' ? input.channel : null,
          destination, recipient, row.id, row.subject, row.body);
      if (!(changed.changes ?? changed.rowCount)) bad('Este rascunho já foi alterado.', 409);
      if (action === 'approve' && (subject !== row.subject || body !== row.body)) await audit(db, row.id, actor, 'edit', { subject, body });
    } else bad('Ação SDR inválida.');
    await audit(db, row.id, actor, action, action === 'sent' ? { signature: signatureFor(row, user, lead) } :
      action === 'edit' ? { subject: input.subject ?? row.subject, body: input.body ?? row.body } : null);
    return { id: row.id };
  }
  async function tick(limit = 5) {
    if (running) return;
    running = true;
    try {
      const due = await read(async db => {
        const { sdr_followup_days: days } = await config(db);
        const { total } = await db.prepare(`SELECT COUNT(*) AS total FROM sdr_drafts
          WHERE kind = 'follow_up' AND created_by IS NULL AND created_at >= ?`).get(dayStart());
        const remaining = Math.min(limit, await dailyTarget(db) - Number(total));
        if (remaining <= 0) return [];
        return db.prepare(`SELECT d.id, d.lead FROM sdr_drafts d WHERE d.status = 'sent' AND d.kind = 'first_contact' AND d.sent_at <= ?
          AND NOT EXISTS (SELECT 1 FROM sdr_drafts n WHERE n.lead = d.lead AND (n.kind = 'reply' OR (n.parent = d.id AND n.kind = 'follow_up')))
          ORDER BY d.sent_at LIMIT ?`).all(new Date(now() - days * 86400000).toISOString(), remaining);
      });
      for (const item of due) {
        try { await draft(item.lead, 'follow_up', item.id, null, null); } catch (error) {
          if (!(error instanceof HttpError)) throw error;
        }
      }
    } finally { running = false; }
  }
  async function route(user, method, path, input) {
    const staff = user.role === 'admin' || user.role === 'gestor';
    const partner = user.role === 'partner' ? user.id : null;
    if (!staff && (partner == null || !path.startsWith('/api/sdr/leads/'))) bad('Acesso negado.', 403);
    if (path === '/api/sdr/settings') {
      if (user.role !== 'admin') bad('Acesso negado.', 403);
      if (method === 'GET') return read(config);
      if (method !== 'PATCH' || !Number.isInteger(input.days) || input.days < 1 || input.days > 60) bad('Informe de 1 a 60 dias.');
      return write(async db => {
        await db.prepare('UPDATE settings SET sdr_followup_days = ? WHERE id = 1').run(input.days);
        return config(db);
      });
    }
    if (path === '/api/sdr/queue' && method === 'GET') return read(db => db.prepare(`SELECT d.id, d.lead, d.kind, d.status, d.subject,
      COALESCE(NULLIF(l.artist, ''), l.name) AS name FROM sdr_drafts d JOIN leads l ON l.id = d.lead
      WHERE d.status IN ('draft', 'approved') ORDER BY d.created_at, d.id`).all());
    const match = path.match(/^\/api\/sdr\/leads\/([1-9]\d*)(?:\/(contacts|drafts)\/?([\w-]+)?)?$/);
    const id = Number(match?.[1]), section = match?.[2], key = match?.[3];
    if (!Number.isSafeInteger(id)) bad('Lead não encontrado.', 404);
    if (!staff && (section === 'contacts' || (key && input.action !== 'sent'))) bad('Acesso negado.', 403);
    if (!section && method === 'GET') return read(async db => list(db, await getLead(db, id, partner), user, partner));
    if (section === 'drafts' && !key && method === 'POST') return draft(id, input.kind, input.parent ?? null, input.classification, user.id, partner);
    if (section === 'drafts' && key && method === 'PATCH') return write(async db => {
      const lead = await getLead(db, id, partner);
      const row = await db.prepare('SELECT * FROM sdr_drafts WHERE id = ? AND lead = ?').get(key, id);
      if (!row) bad('Rascunho não encontrado.', 404);
      return decide(db, lead, row, input, user);
    });
    if (section === 'contacts' && key && method === 'PATCH') return write(async db => {
      const row = await db.prepare('SELECT id FROM sdr_contacts WHERE id = ? AND lead = ?').get(key, id);
      if (!row) bad('Contato não encontrado.', 404);
      await db.prepare('UPDATE sdr_contacts SET confirmed_by = ?, confirmed_at = ? WHERE id = ?').run(user.id, instant(), key);
      return { id: key };
    });
    if (section === 'contacts' && !key && method === 'POST') {
      const links = await write(async db => {
        await getLead(db, id);
        const found = await db.prepare(`SELECT url FROM verification_evidence WHERE kind = 'lead' AND target = ?
          AND source IN ('musicbrainz', 'youtube') AND field = 'official_website' GROUP BY url ORDER BY MAX(verified_at) DESC, url LIMIT 2`).all(String(id));
        if (!found.length) return [];
        const attempt = await db.prepare(`INSERT INTO sdr_contact_checks (lead, day) VALUES (?, ?)
          ON CONFLICT (lead, day) DO NOTHING RETURNING lead`).get(id, new Date(now()).toISOString().slice(0, 10));
        return attempt ? found : [];
      });
      const found = collect ? await collect([...new Set(links.map(row => row.url))]) : [];
      return write(async db => {
        await getLead(db, id);
        for (const row of found) await db.prepare(`INSERT INTO sdr_contacts (id, lead, kind, value, source_url, listed_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (lead, kind, value) DO NOTHING`)
          .run(randomUUID(), id, row.kind, row.value, row.source, instant());
        return contacts(db, id);
      });
    }
    bad('Ação SDR inválida.', 404);
  }
  return { route, tick };
}
