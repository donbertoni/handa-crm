import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('approved SDR actions keep signed copy separate from the optional channel link', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handlers = {};
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, {
      classList: { toggle() {} }, focus() {}, querySelector() { return null; },
      removeAttribute() {}, showModal() { this.open = true; },
    });
    return nodes.get(id);
  };
  const draft = { id: 'key', kind: 'first_contact', language: 'pt-BR', subject: 'Subject', body: 'Copy & paste', signature: 'Sender' };
  const user = { role: 'partner', name: 'Partner Fixture', locale: 'pt-BR' };
  const leadDetail = { lead: { id: 1, name: 'Artist', segment: 'b2c', stage: 'prospecting', country: 'BR',
    created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' }, activity: [],
    artist_agent: { email: 'office@example.test', source: 'https://artist.example.test/booking' } };
  let row, clipboardMode = 'success', legacyCopyResult = false, copied, selected, decision, copyButton, quotaExhausted = false;
  const actions = [];
  const globals = {
    document: { documentElement: {}, getElementById: element, addEventListener(event, handler) { handlers[event] = handler; },
      execCommand(command) { assert.equal(command, 'copy'); return legacyCopyResult; } },
    navigator: { clipboard: { async writeText(message) {
      actions.push(['copy', message]);
      if (clipboardMode === 'blocked') throw Error('Clipboard blocked');
      copied = message;
    }, async write([item]) {
      actions.push(['reserve clipboard']);
      const message = await (await item.data['text/plain']).text();
      actions.push(['copy', message]);
      if (clipboardMode === 'blocked') throw Error('Clipboard blocked');
      copied = message;
    } } },
    ClipboardItem: class { constructor(data) { this.data = data; } },
    CSS: { escape: value => value },
    FormData: class { constructor(form) { return new Map(Object.entries(form.fields)); } },
    fetch: async (path, options) => {
      if (path === '/api/leads/1') return Response.json(leadDetail);
      if (path === '/api/sdr/leads/1/drafts/key') {
        actions.push(['approve']);
        assert.equal(options.method, 'PATCH');
        decision = JSON.parse(options.body);
        if (quotaExhausted) return Response.json({ error: 'Cota diária esgotada.' }, { status: 429 });
        row = { ...row, status: 'approved', ...decision };
      }
      return Response.json(path === '/api/sdr/queue' ? [] : path === '/api/sdr/leads/1'
        ? { drafts: [row], contacts: [], events: [] } : { user, leads: [] });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './domain.mjs' && context.parentURL === new URL('../public/app.mjs', import.meta.url).href)
        return nextResolve(new URL('../src/domain.mjs', import.meta.url).href, context);
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  await import('../public/app.mjs');
  const click = button => handlers.click({ target: { closest: () => button }, preventDefault() {} });
  async function render(status, channel, destination) {
    row = { ...draft, status, channel, destination };
    await click({ dataset: { action: 'sdr', id: '1' }, classList: { contains: () => false } });
    return element('dialog').innerHTML;
  }
  const showLead = () => click({ dataset: { action: 'detail', id: '1' }, classList: { contains: () => false } });
  await showLead();
  assert.match(element('dialog').innerHTML, /Agente \/ Empresário/);
  assert.match(element('dialog').innerHTML, /https:\/\/artist\.example\.test\/booking/);
  assert.doesNotMatch(element('dialog').innerHTML, /data-form="artist-agent"/);
  assert.doesNotMatch(await render('draft', 'whatsapp', '5511999990000'), /data-action="sdr-copy"|https:\/\/wa\.me\/|Copy &amp; paste/);
  const phone = await render('approved', 'whatsapp', '5511999990000');
  assert.match(phone, /data-action="sdr-copy" data-message="Subject\n\nCopy &amp; paste\n\nSender"/);
  assert.match(phone, /https:\/\/wa\.me\/5511999990000\?text=Copy%20%26%20paste%0A%0ASender/);
  assert.match(phone, /Abrir no WhatsApp/);
  assert.match(phone, /Registrar envio manual/);
  const email = await render('approved', 'email', 'person+qa@example.test');
  assert.match(email, /mailto:person%2Bqa%40example.test\?subject=Subject&amp;body=Copy%20%26%20paste%0A%0ASender/);
  assert.match(email, /Abrir no e-mail/);
  for (const [channel, destination] of [['whatsapp', null], ['whatsapp', 'invalid'], ['email', null], ['copy', null]]) {
    const html = await render('approved', channel, destination);
    assert.match(html, /data-action="sdr-copy"/);
    assert.doesNotMatch(html, /https:\/\/wa\.me\/|mailto:/);
  }
  const fallback = { hidden: true, focus() {}, select() { selected = this.value; } };
  const status = {};
  const message = 'Subject\n\nCopy & paste\n\nSender';
  const copy = {
    dataset: { action: 'sdr-copy', message }, classList: { contains: () => false }, focus() {},
    closest: () => ({ querySelector: selector => selector === '.sdr-copy-fallback' ? fallback : status }),
  };
  await click(copy);
  assert.equal(copied, message);
  assert.equal(status.textContent, 'Mensagem copiada');
  assert.equal(fallback.hidden, true);
  clipboardMode = 'blocked';
  legacyCopyResult = true;
  await click(copy);
  assert.equal(selected, message);
  assert.equal(status.textContent, 'Mensagem copiada');
  assert.equal(fallback.hidden, true);
  legacyCopyResult = false;
  await click(copy);
  assert.equal(selected, message);
  assert.equal(fallback.hidden, false);
  assert.match(status.textContent, /Copie o texto selecionado/);

  user.role = 'admin';
  const login = { fields: {}, dataset: { form: 'login' }, closest() { return this; }, querySelector() { return {}; } };
  await handlers.submit({ target: login, preventDefault() {} });
  await showLead();
  assert.match(element('dialog').innerHTML, /data-form="artist-agent"/);
  leadDetail.lead.segment = 'b2b';
  await showLead();
  assert.doesNotMatch(element('dialog').innerHTML, /Agente \/ Empresário|data-form="artist-agent"/);
  const pending = await render('draft');
  assert.match(pending, /Aprovar e copiar/);
  assert.doesNotMatch(pending, /<select name="channel"/);
  const approvedMessage = 'Edited subject\n\nEdited body\n\nSender';
  copyButton = { ...copy, dataset: { message: approvedMessage } };
  element('dialog').querySelector = selector => selector.includes('[data-sdr-draft="key"]') ? copyButton : null;
  const controls = { '[data-sdr-signature]': { textContent: 'Sender' } };
  const form = { fields: { subject: 'Edited subject', body: 'Edited body' },
    dataset: { form: 'sdr-decision', id: '1', draft: 'key' }, closest() { return this; },
    querySelector: selector => controls[selector] ??= {} };
  await handlers.submit({ target: form, submitter: { value: 'approve' }, preventDefault() {} });
  assert.deepEqual(decision, { ...form.fields, action: 'approve', channel: 'copy' });
  assert.deepEqual(actions.slice(-3), [['reserve clipboard'], ['approve'], ['copy', approvedMessage]]);
  assert.match(element('dialog').innerHTML, /class="primary" data-action="sdr-copy"/);
  assert.equal(selected, approvedMessage);
  assert.match(element('toast').textContent, /Copie o texto selecionado/);
  quotaExhausted = true;
  await render('draft');
  await handlers.submit({ target: form, submitter: { value: 'approve' }, preventDefault() {} });
  assert.deepEqual(actions.slice(-2), [['reserve clipboard'], ['approve']]);
  assert.equal(row.status, 'draft');
});
