import assert from 'node:assert/strict';
import { test } from 'node:test';

test('onboarding language changes retain the invite, signer fields, consent, canvas and attached file', async t => {
  let form;
  const handlers = {};
  const selectors = Object.fromEntries(['#native-signature', '#gov-signature', '#clear-signature', '.form-error', '#onboarding-locale']
    .map(key => [key, { focus() {} }]));
  const root = {
    addEventListener(event, handler) { handlers[event] = handler; },
    querySelector(key) { return key === 'form' ? form : key === 'canvas' ? form?.canvas : selectors[key]; },
    set innerHTML(html) {
      const id = html.match(/<form id="([^"]+)"/)?.[1];
      if (!id) { form = null; return; }
      const names = id === 'invite' ? ['code'] : ['name', 'cpf', 'email', 'phone', 'method', 'accepted', 'pdf'];
      const elements = names.map(name => ({ name, value: name === 'method' ? 'native' : '', checked: false,
        type: name === 'pdf' ? 'file' : name === 'accepted' ? 'checkbox' : 'text' }));
      elements.namedItem = name => elements.find(input => input.name === name);
      for (const input of elements) elements[input.name] = input;
      if (elements.pdf) elements.pdf.replaceWith = previous => { elements[elements.indexOf(elements.pdf)] = elements.pdf = previous; };
      const next = { id, elements, querySelector: () => next.canvas };
      if (id === 'signature') next.canvas = {
        getContext: () => ({ beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} }),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 100 }),
        setPointerCapture() {}, getAttribute() {}, setAttribute() {},
        toDataURL: () => 'data:image/png;base64,fixture-drawing',
        replaceWith: previous => { next.canvas = previous; },
      };
      form = next;
    },
  };
  let submitted;
  const globals = {
    document: { getElementById: () => root, documentElement: {} },
    localStorage: { getItem: () => 'pt-BR', setItem() {} },
    FormData: class extends Map { constructor({ elements }) { super(elements.map(input => [input.name, input.value])); } },
    fetch: async (path, { body }) => {
      if (path.endsWith('/open')) {
        const pdf = kind => ({ id: 1, kind, pdf: 'AA==' });
        return Response.json({ playbook: pdf('playbook'), agreement: pdf('partner_agreement') });
      }
      submitted = JSON.parse(body);
      return Response.json({ receipt: 'fixture' });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  await import('../public/onboarding.mjs');
  const language = value => handlers.change({ target: { id: 'onboarding-locale', value } });
  const submit = () => handlers.submit({ preventDefault() {}, target: form, submitter: {} });
  form.elements.code.value = 'fixture invite';
  language('en');
  assert.equal(form.elements.code.value, 'fixture invite');
  await submit();
  const details = { name: 'Test Partner', cpf: '52998224725', email: 'signed@example.test', phone: '555-0100' };
  for (const [name, value] of Object.entries(details)) form.elements[name].value = value;
  form.elements.accepted.checked = true;
  form.elements.method.value = 'gov';
  const file = new File(['fixture'], 'signed.pdf');
  form.elements.pdf.files = [file];
  const canvas = form.canvas;
  canvas.onpointerdown({ pointerId: 1, clientX: 20, clientY: 40 });
  canvas.onpointermove({ pointerId: 1, clientX: 45, clientY: 60 });
  language('es');
  for (const [name, value] of Object.entries(details)) assert.equal(form.elements[name].value, value);
  assert.equal(form.elements.accepted.checked, true);
  assert.equal(form.elements.pdf.files[0], file);
  assert.equal(form.canvas, canvas);
  assert.equal(selectors['#gov-signature'].hidden, false);
  form.elements.method.value = 'native';
  await submit();
  assert.equal(submitted.signature, 'fixture-drawing');
  assert.equal(submitted.accepted, true);
});
