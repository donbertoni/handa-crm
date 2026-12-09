import { defaultLocale, locales, translate } from './i18n.mjs';

const root = document.getElementById('onboarding');
const h = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let locale = locales.includes(localStorage.getItem('handa-locale')) ? localStorage.getItem('handa-locale') : defaultLocale;
const t = key => h(translate(locale, key));
let code, documents, finished, urls = [], signed = false;
const digits = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
function pdfUrl(pdf) {
  const url = URL.createObjectURL(new Blob([digits(pdf)], { type: 'application/pdf' }));
  urls.push(url);
  return url;
}
async function call(action, body) {
  const response = await fetch('/api/onboarding/' + action, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept-Language': locale }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
const field = (name, key, type = 'text', extra = '') => `<label>${t(key)}<input name="${name}" type="${type}" required ${extra}></label>`;
function viewer(doc, label) {
  const url = pdfUrl(doc.pdf);
  return `<section><h2>${t(label)}</h2><iframe title="${t(label)}" src="${url}"></iframe>
    <a href="${url}" download="handa-${doc.kind}.pdf">${t("Baixar PDF")}</a></section>`;
}
function render(preserve = false) {
  const previous = preserve ? root.querySelector('form') : null;
  const previousCanvas = previous?.querySelector('canvas');
  const previousFile = previous?.elements.pdf;
  const wasSigned = signed;
  for (const url of urls) URL.revokeObjectURL(url);
  urls = [];
  document.documentElement.lang = locale;
  signed = false;
  root.innerHTML = `<header><a href="/">Handa.</a><select id="onboarding-locale" aria-label="${t("Idioma")}">${locales.map(value =>
    `<option value="${value}" ${value === locale ? 'selected' : ''}>${{ 'pt-BR': 'Português (Brasil)', en: 'English', es: 'Español' }[value]}</option>`).join('')}</select></header>
    <h1>${t("Cadastro de Partner")}</h1>
    ${finished ? `<p>${t("Assinatura enviada para revisão.")}</p><p>SHA-256: <code>${h(finished.receipt)}</code></p>`
    : !documents ? `<form id="invite">${field('code', "Código de convite", 'password', 'maxlength="32" autocomplete="off"')}
      <button class="primary">${t("Abrir convite")}</button></form>`
    : `${documents.playbook ? viewer(documents.playbook, "Playbook do Partner") : ''}
      ${documents.agreement && documents.playbook ? viewer(documents.agreement, "Contrato do Partner") + signatureForm()
        : `<p role="status">${t("Contrato do Partner em preparação")}</p>`}`}
    <p class="form-error" role="alert"></p>`;
  const form = root.querySelector('form');
  if (previous && form?.id === previous.id) {
    for (const input of previous.elements) {
      const next = input.name && form.elements.namedItem(input.name);
      if (!next || input.type === 'file') continue;
      if (input.type === 'checkbox') next.checked = input.checked;
      else next.value = input.value;
    }
    if (previousFile) form.elements.pdf.replaceWith(previousFile);
    if (previousCanvas) {
      const canvas = form.querySelector('canvas');
      previousCanvas.setAttribute('aria-label', canvas.getAttribute('aria-label'));
      canvas.replaceWith(previousCanvas);
      signed = wasSigned;
      showMethod(form.elements.method.value);
    }
  }
  if (documents?.agreement && documents.playbook && !finished) wireCanvas();
}
function signatureForm() {
  return `<form id="signature"><div class="form-grid">${field('name', "Nome completo", 'text', 'maxlength="120" autocomplete="name"')}
    ${field('cpf', "CPF", 'text', 'maxlength="14" inputmode="numeric"')}${field('email', "E-mail", 'email', 'maxlength="250" autocomplete="email"')}
    ${field('phone', "Telefone", 'tel', 'maxlength="35" autocomplete="tel"')}</div>
    <label>${t("Forma de assinatura")}<select name="method"><option value="native">${t("Assinar aqui")}</option><option value="gov">Gov.br</option></select></label>
    <div id="native-signature"><canvas width="600" height="190" aria-label="${t("Desenhe sua assinatura")}"></canvas>
      <button type="button" class="secondary" id="clear-signature">${t("Limpar assinatura")}</button></div>
    <div id="gov-signature" hidden><p><a target="_blank" rel="noopener noreferrer" href="https://assinador.iti.br/">${t("Abrir o assinador Gov.br")}</a></p>
      <button type="button" class="secondary" id="prepare-pdf">${t("Baixar contrato preenchido")}</button>
      <label>${t("PDF assinado")}<input name="pdf" type="file" accept="application/pdf,.pdf"></label></div>
    <label class="check-line"><input name="accepted" type="checkbox" required> ${t("Li e aceito o contrato do Partner.")}</label>
    <button class="primary">${t("Enviar assinatura")}</button></form>`;
}
function wireCanvas() {
  const canvas = root.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  let pointer;
  function point(event) {
    const r = canvas.getBoundingClientRect();
    return [(event.clientX - r.left) * canvas.width / r.width, (event.clientY - r.top) * canvas.height / r.height];
  }
  canvas.onpointerdown = event => {
    pointer = event.pointerId;
    canvas.setPointerCapture(pointer);
    ctx.beginPath();
    ctx.moveTo(...point(event));
  };
  canvas.onpointermove = event => {
    if (pointer !== event.pointerId) return;
    ctx.lineTo(...point(event));
    ctx.stroke();
    signed = true;
  };
  canvas.onpointerup = canvas.onpointercancel = () => { pointer = undefined; };
  root.querySelector('#clear-signature').onclick = () => { ctx.clearRect(0, 0, canvas.width, canvas.height); signed = false; };
}
const message = error => { root.querySelector('.form-error').textContent = error?.message ?? ''; };
function info(form) {
  const { name, cpf, email, phone, method } = Object.fromEntries(new FormData(form));
  return { code, name, cpf, email, phone, method, agreement: documents.agreement.id, playbook: documents.playbook.id };
}
function showMethod(method) {
  root.querySelector('#native-signature').hidden = method !== 'native';
  root.querySelector('#gov-signature').hidden = method !== 'gov';
}
root.addEventListener('change', event => {
  if (event.target.id === 'onboarding-locale') {
    locale = event.target.value;
    localStorage.setItem('handa-locale', locale);
    render(true);
    root.querySelector('#onboarding-locale').focus();
  }
  if (event.target.name === 'method') showMethod(event.target.value);
});
root.addEventListener('click', async event => {
  if (event.target.id !== 'prepare-pdf') return;
  const form = event.target.form;
  if (![form.elements.name, form.elements.cpf, form.elements.email, form.elements.phone].every(input => input.reportValidity())) return;
  event.target.disabled = true;
  try {
    message();
    const { pdf } = await call('prepare', info(form));
    const a = document.createElement('a');
    a.href = pdfUrl(pdf);
    a.download = 'handa-partner-gov.pdf';
    a.click();
  } catch (error) { message(error); }
  finally { event.target.disabled = false; }
});
root.addEventListener('submit', async event => {
  event.preventDefault();
  if (event.submitter?.disabled) return;
  if (event.submitter) event.submitter.disabled = true;
  try {
    message();
    const form = event.target;
    if (form.id === 'invite') {
      const entered = new FormData(form).get('code').trim();
      documents = await call('open', { code: entered });
      code = entered;
    } else {
      const data = { ...info(form), accepted: form.elements.accepted.checked };
      if (data.method === 'native') {
        if (!signed) throw new Error(translate(locale, "Desenhe sua assinatura"));
        data.signature = root.querySelector('canvas').toDataURL('image/png').split(',')[1];
      } else {
        const file = form.elements.pdf.files[0];
        if (!file || file.size > 5 * 1024 * 1024) throw new Error(translate(locale, "Selecione um PDF de até 5 MB."));
        data.pdf = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(',')[1]);
          reader.onerror = () => reject(new Error(translate(locale, "O arquivo não pôde ser lido.")));
          reader.readAsDataURL(file);
        });
      }
      finished = await call('submit', data);
      code = documents = null;
    }
    render();
  } catch (error) { message(error); }
  finally { if (event.submitter) event.submitter.disabled = false; }
});
render();
