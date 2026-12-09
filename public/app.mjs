import { stages, statuses } from './domain.mjs';

const q = id => document.getElementById(id);
const main = q('main');
const dialog = q('dialog');
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD' });
const number = new Intl.NumberFormat('pt-BR');
const dateFormat = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeZone: 'UTC' });
const timestamp = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const money = value => value == null ? '—' : currency.format(value / 100);
const date = value => value ? dateFormat.format(new Date(value + 'T00:00:00Z')) : 'Não definido';
const at = value => timestamp.format(new Date(value.replace(' ', 'T') + 'Z'));
const e = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const initials = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase();
const normalize = text => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const names = Object.fromEntries(stages);
const state = { user: Number(localStorage.getItem('handa-demo-user')) || 1, page: '', search: '', stage: '', rep: '' };

const paths = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  funnel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  leads: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  wallet: '<path d="M20 8V6a2 2 0 0 0-2-2H6a3 3 0 0 0 0 6h14a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3V7"/><path d="M21 13h-5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="m9 3-.7 2.5-2 .9-2.4-.7-2 3.5 1.9 1.7v2.2l-1.9 1.7 2 3.5 2.4-.7 2 .9L9 21h6l.7-2.5 2-.9 2.4.7 2-3.5-1.9-1.7v-2.2l1.9-1.7-2-3.5-2.4.7-2-.9L15 3z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 4 4"/>',
  trend: '<path d="m3 17 6-6 4 4 7-8m-5 0h5v5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
};
const icon = key => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[key]}</svg>`;
const options = (choices, current) => choices.map(([id, label]) =>
  `<option value="${e(id)}"${String(id) === String(current) ? ' selected' : ''}>${e(label)}</option>`).join('');
const stageBadge = stage => `<span class="pill stage-${e(stage)}">${e(names[stage])}</span>`;
const statusBadge = status => `<span class="pill status-${e(status)}">${e(Object.fromEntries(statuses)[status])}</span>`;
const empty = label => `<div class="empty">${e(label)}</div>`;
const repName = id => state.data.reps.find(rep => rep.id === id)?.name ?? '—';
const repOptions = () => state.data.reps.map(({ id, name }) => [id, name]);
const isManager = () => state.data.user.role === 'manager';
const title = (tag, name, description, action = '') => `<section class="page-heading"><div><p class="eyebrow"><i></i> ${tag}</p><h1>${name}</h1><p class="subtitle">${description}</p></div>${action}</section>`;
const stat = (label, value, caption, glyph) => `<article class="metric"><div class="metric-top"><span>${label}</span><i>${icon(glyph)}</i></div><strong>${value}</strong><small>${caption}</small></article>`;
const addLead = () => `<button class="primary" data-action="new">${icon('plus')} Novo lead</button>`;

async function api(path, method = 'GET', body, user = state.user) {
  const response = await fetch('/api/' + path, {
    method, headers: { 'X-Demo-User': user, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Não foi possível concluir a ação.');
  return data;
}

function pages() {
  return isManager() ? [
    ['dashboard', 'Visão geral'], ['funnel', 'Funil'], ['leads', 'Leads'], ['wallet', 'Recebimentos'], ['settings', 'Configurações'],
  ] : [['funnel', 'Meu funil'], ['leads', 'Meus leads'], ['wallet', 'Meus ganhos']];
}

function render() {
  const tabs = pages();
  if (!tabs.some(([id]) => id === state.page)) state.page = tabs[0][0];
  q('nav').innerHTML = tabs.map(([id, label]) => `<button class="nav-button ${id === state.page ? 'active' : ''}" data-page="${id}" ${id === state.page ? 'aria-current="page"' : ''}>${icon(id)}<span>${label}</span></button>`).join('');
  q('breadcrumb').textContent = Object.fromEntries(tabs)[state.page];
  q('avatar').textContent = initials(state.data.user.name);
  main.innerHTML = ({ dashboard, funnel, leads, wallet, settings })[state.page]();
  main.removeAttribute('aria-busy');
}

function dashboard() {
  const { leads, recoveries, reps } = state.data;
  const signed = leads.filter(lead => lead.stage === 'signed').length;
  const open = leads.filter(lead => !['lost', 'signed'].includes(lead.stage));
  const count = Math.max(1, ...stages.map(([stage]) => leads.filter(l => l.stage === stage).length));
  const conversion = leads.length ? number.format(Math.round(signed / leads.length * 1000) / 10) + '%' : '0%';
  return title('Gestão de direitos musicais', 'Visão geral', 'Acompanhe seus leads, contratos e comissões em um só lugar.', addLead()) +
    `<div class="grid metrics">
      ${stat('Leads ativos', number.format(open.length), number.format(leads.length) + ' leads cadastrados', 'leads')}
      ${stat('Valor estimado em aberto', money(open.reduce((total, lead) => total + (lead.estimate ?? 0), 0)), 'Royalties mecânicos estimados', 'wallet')}
      ${stat('Contratos assinados', number.format(signed), 'Leads na etapa de contrato', 'check')}
      ${stat('Taxa de conversão', conversion, 'Contratos assinados / total de leads', 'trend')}
    </div>
    <div class="grid overview">
      <section class="panel"><div class="panel-heading"><div><h2>Leads por etapa</h2><p>Distribuição em todo o funil comercial.</p></div><button class="secondary" data-page="funnel">Ver funil ${icon('arrow')}</button></div>
      <div class="bars">${stages.map(([stage, label]) => {
        const total = leads.filter(l => l.stage === stage).length;
        return `<div class="bar-row"><span><i class="dot stage-${stage}"></i>${label}</span><div class="bar"><div class="stage-${stage}" style="width:${total / count * 100}%"></div></div><b>${total}</b></div>`;
      }).join('')}</div></section>
      <section class="panel"><div class="panel-heading"><div><h2>Comissões da equipe</h2><p>Por representante e situação do pagamento.</p></div></div>
      <div class="rep-list">${reps.map(rep => {
        const entries = recoveries.filter(row => row.rep === rep.id);
        const sum = value => entries.filter(r => r.status === value).reduce((total, r) => total + r.commission, 0);
        return `<article class="rep-row"><div class="person"><span class="avatar">${e(initials(rep.name))}</span><strong>${e(rep.name)}</strong></div><dl><div><dt>Previsto</dt><dd>${money(sum('expected'))}</dd></div><div><dt>A receber</dt><dd>${money(sum('pending'))}</dd></div><div><dt>Pago</dt><dd>${money(sum('paid'))}</dd></div></dl></article>`;
      }).join('')}</div></section>
    </div>`;
}

function filters(board = false) {
  return `<div class="filters">
    <label class="search">${icon('search')}<input id="search" type="search" value="${e(state.search)}" placeholder="Buscar por artista, e-mail ou país" aria-label="Buscar leads"></label>
    ${board ? '' : `<select id="stage-filter" aria-label="Filtrar por etapa">${options([['', 'Todas as etapas'], ...stages], state.stage)}</select>`}
    ${isManager() ? `<select id="rep-filter" aria-label="Filtrar por representante">${options([['', 'Todos os representantes'], ...repOptions()], state.rep)}</select>` : ''}
    <span id="result-count" class="muted">${number.format(matching(board).length)} lead(s)</span>
  </div>`;
}

function matching(board = false) {
  const query = normalize(state.search.trim());
  return state.data.leads.filter(l => (!query || [l.name, l.artist, l.country, l.email, l.phone].some(value => normalize(value).includes(query))) &&
    (board || !state.stage || l.stage === state.stage) && (!state.rep || String(l.rep) === state.rep));
}

function leads() {
  return title('Relacionamento', isManager() ? 'Leads' : 'Meus leads', 'Organize os contatos e acompanhe o histórico de cada artista.', addLead()) +
    filters() + `<section id="results" class="panel table-panel">${leadResults()}</section>`;
}

function leadResults() {
  const rows = matching();
  if (!rows.length) return empty('Nenhum lead encontrado.');
  return `<div class="table-wrap"><table><thead><tr><th>Artista</th><th>País</th><th>Etapa</th>${isManager() ? '<th>Representante</th>' : ''}<th>Estimativa</th><th>Atualizado em</th></tr></thead><tbody>
  ${rows.map(l => `<tr><td><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button><small>${e(l.artist && l.artist !== l.name ? l.name : l.email)}</small></td><td>${e(l.country || '—')}</td><td>${stageBadge(l.stage)}</td>${isManager() ? `<td>${e(repName(l.rep))}</td>` : ''}<td>${money(l.estimate)}</td><td>${date(l.updated.slice(0, 10))}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function funnel() {
  return title('Relacionamento', isManager() ? 'Funil comercial' : 'Meu funil', 'Acompanhe o caminho de cada artista até a assinatura do contrato.', addLead()) +
    filters(true) + `<div class="board" id="results" tabindex="0" aria-label="Etapas do funil">${boardResults()}</div>`;
}

function boardResults() {
  const rows = matching(true);
  return stages.map(([stage, label]) => {
    const items = rows.filter(l => l.stage === stage);
    return `<section class="lane"><h2><i class="dot stage-${stage}"></i>${label}<span>${items.length}</span></h2>
      ${items.map(l => `<article class="lead-card"><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button>
        <small>${e([l.country, l.genre].filter(Boolean).join(' · ') || 'Sem detalhes')}</small><strong>${money(l.estimate)}</strong>
        <label><span class="sr-only">Mover ${e(l.artist || l.name)} para outra etapa</span><select data-move="${l.id}">${options([['', 'Mover para…'], ...stages.filter(([id]) => id !== stage)], '')}</select></label></article>`).join('') || empty('Sem leads')}
    </section>`;
  }).join('');
}

function wallet() {
  const manager = isManager();
  const { recoveries, leads } = state.data;
  const sum = status => recoveries.filter(r => r.status === status).reduce((total, r) => total + r.commission, 0);
  const today = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const unpaid = recoveries.filter(r => r.status !== 'paid' && r.due);
  const upcoming = unpaid.filter(r => r.due >= today);
  const overdue = unpaid.filter(r => r.due < today);
  const groups = Map.groupBy(recoveries, r => r.lead);
  const dueList = (items, fallback) => items.length ? `<ul class="due-list">${items.map(row =>
    `<li>${icon('calendar')} <span><strong>${e(row.artist || row.name)}</strong><small>${date(row.due)}</small></span><b>${money(row.commission)}</b></li>`).join('')}</ul>` : empty(fallback);
  return title('Royalties mecânicos', manager ? 'Recebimentos' : 'Meus ganhos',
    manager ? 'Registre os valores recuperados e acompanhe os repasses à equipe.' : 'Acompanhe suas comissões por artista e os pagamentos previstos.',
    manager ? `<button class="primary" data-action="recovery" ${leads.some(l => l.stage === 'signed') ? '' : 'disabled'}>${icon('plus')} Registrar recebimento</button>` : '') +
    `<div class="grid metrics three">
      ${stat('Previsto', money(sum('expected')), 'Comissão estimada, ainda não recebida', 'calendar')}
      ${stat('A receber', money(sum('pending')), 'Valor recuperado, repasse pendente', 'wallet')}
      ${stat('Pago', money(sum('paid')), 'Comissões já repassadas', 'check')}
    </div>
    <div class="grid overview wallet"><section class="panel table-panel"><div class="panel-heading"><div><h2>Comissões por artista</h2><p>Calculadas sobre o valor recuperado para o artista.</p></div></div>
      ${recoveries.length ? `<div class="table-wrap"><table><thead><tr><th>Artista</th>${manager ? '<th>Representante</th>' : ''}<th>Valor recuperado / previsto</th><th>Comissão</th><th>Recebimento</th><th>Vencimento</th><th>Status</th>${manager ? '<th>Ações</th>' : ''}</tr></thead><tbody>
      ${[...groups.values()].flatMap(rows => rows.map(row => `<tr><td><b>${e(row.artist || row.name)}</b></td>${manager ? `<td>${e(repName(row.rep))}</td>` : ''}<td>${money(row.amount)}</td><td><b>${money(row.commission)}</b><small>${number.format(row.rate / 100)}%</small></td><td>${date(row.recovered)}</td><td>${date(row.due)}</td><td>${statusBadge(row.status)}</td>${manager ? `<td><button class="text-button" data-action="recovery" data-id="${row.id}">Editar</button></td>` : ''}</tr>`)).join('')}
      </tbody></table></div>` : empty('Nenhum recebimento registrado.')}
    </section><section class="panel"><div class="panel-heading"><div><h2>Próximos vencimentos</h2><p>Datas informadas no CRM, sem calendário fixo.</p></div></div>
      ${dueList(upcoming, 'Nenhum vencimento próximo.')}
      ${overdue.length ? `<h3 class="overdue-title">Vencidos</h3>${dueList(overdue, '')}` : ''}
    </section></div>`;
}

function settings() {
  return title('Administração', 'Configurações', 'Gerencie o percentual aplicado às novas comissões.') +
    `<section class="panel settings"><h2>Comissão dos representantes</h2><p>O percentual incide sobre o valor recuperado para o artista, não sobre a taxa da Handa. Alterações não afetam os recebimentos já registrados.</p>
      <form data-form="settings"><label class="field">Percentual (%)<input name="rate" type="number" min="0" max="100" step="0.01" required value="${state.data.rate / 100}"></label>
      <button class="primary">Salvar configuração</button><p class="form-error" role="alert"></p></form>
    </section>`;
}

function showDialog(label, content) {
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialog-title">${e(label)}</h2><button class="icon-button" aria-label="Fechar" data-action="close">${icon('close')}</button></div><div class="dialog-body">${content}</div>`;
  if (!dialog.open) dialog.showModal();
}

const field = (key, label, value, type = 'text', attributes = '') =>
  `<label class="field">${label}<input name="${key}" type="${type}" value="${e(value)}" ${attributes}></label>`;
const textarea = (key, label, value, max) => `<label class="field wide">${label}<textarea name="${key}" maxlength="${max}" rows="3">${e(value)}</textarea></label>`;
const select = (key, label, choices, current, attrs = '') =>
  `<label class="field">${label}<select name="${key}" ${attrs}>${options(choices, current)}</select></label>`;
const actions = (label, back = 'close') => `<div class="form-actions"><button type="button" class="secondary" data-action="${back}">Cancelar</button><button class="primary">${label}</button></div><p class="form-error" role="alert"></p>`;
const amountField = (key, label, value, min = 0, required = '') => field(key, label, value == null ? '' : value / 100, 'number', 'step="0.01" min="' + min + '" max="10000000000" ' + required);

function leadForm(lead = {}) {
  showDialog(lead.id ? 'Editar lead' : 'Novo lead', `<form data-form="lead" data-id="${lead.id || ''}"><div class="form-grid">
    ${field('name', 'Nome do artista *', lead.name, 'text', 'required maxlength="250"')}
    ${field('artist', 'Nome artístico', lead.artist, 'text', 'maxlength="250"')}
    ${field('email', 'E-mail', lead.email, 'email', 'maxlength="250"')}
    ${field('phone', 'Telefone / WhatsApp', lead.phone, 'tel', 'maxlength="250"')}
    ${field('country', 'País', lead.country, 'text', 'maxlength="250"')}
    ${field('genre', 'Gênero musical', lead.genre, 'text', 'maxlength="250"')}
    ${field('distributor', 'Distribuidora', lead.distributor, 'text', 'maxlength="250"')}
    ${field('publisher', 'Editora', lead.publisher, 'text', 'maxlength="250"')}
    ${field('tracks', 'Número de faixas no catálogo', lead.tracks, 'number', 'min="0" max="1000000" step="1"')}
    ${amountField('estimate', 'Royalties mecânicos estimados (US$)', lead.estimate)}
    ${field('source', 'Origem do lead', lead.source, 'text', 'maxlength="250"')}
    ${select('stage', 'Etapa', stages, lead.stage || 'new')}
    ${isManager() ? select('rep', 'Representante responsável *', [['', 'Selecione'], ...repOptions()], lead.rep, 'required') : ''}
    ${textarea('links', 'Plataformas / links (Spotify, catálogo etc.)', lead.links, 2000)}
    ${textarea('notes', 'Notas', lead.notes, 5000)}
  </div>${actions('Salvar lead')}</form>`);
}

function recoveryForm(row = {}, selectedLead) {
  const choices = state.data.leads.filter(l => l.stage === 'signed' || l.id === row.lead).map(l => [l.id, l.artist || l.name]);
  showDialog(row.id ? 'Editar recebimento' : 'Registrar recebimento', `<form data-form="recovery" data-id="${row.id || ''}">
    <div class="form-grid">
    ${select('lead', 'Artista com contrato assinado *', [['', 'Selecione'], ...choices], row.lead || selectedLead, row.id ? 'disabled' : 'required')}
    ${amountField('amount', 'Valor recuperado ou previsto (US$) *', row.amount, 0.01, 'required')}
    ${field('recovered', 'Data do recebimento', row.recovered, 'date')}
    ${field('due', 'Previsão de pagamento ao representante', row.due, 'date')}
    ${select('status', 'Status', statuses, row.status || 'expected')}
    </div><p class="muted">Quando não houver previsão confirmada, deixe a data de pagamento em branco.</p>${actions('Salvar recebimento')}</form>`);
}

function linkList(value) {
  if (!value) return '—';
  return value.split(/\s+/).map(item => {
    try {
      const url = new URL(item);
      if (['http:', 'https:'].includes(url.protocol)) return `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">${e(item)}</a>`;
    } catch {}
    return e(item);
  }).join(' ');
}

async function showDetail(id) {
  const { lead, activity, recoveries } = await api('leads/' + id);
  const pairs = [['Nome', e(lead.name)], ['E-mail', e(lead.email)], ['Telefone / WhatsApp', e(lead.phone)],
    ['País', e(lead.country)], ['Gênero musical', e(lead.genre)], ['Representante', e(repName(lead.rep))],
    ['Distribuidora', e(lead.distributor)], ['Editora', e(lead.publisher)], ['Faixas', lead.tracks ?? '—'],
    ['Estimativa', money(lead.estimate)], ['Origem', e(lead.source)], ['Cadastrado em', at(lead.created)],
    ['Atualizado em', at(lead.updated)], ['Plataformas / links', linkList(lead.links)], ['Notas', e(lead.notes)]];
  showDialog(lead.artist || lead.name, `<div class="detail-actions">
    ${stageBadge(lead.stage)} <button class="secondary" data-action="edit" data-id="${id}">Editar lead</button>
    ${isManager() && lead.stage === 'signed' ? `<button class="primary" data-action="recovery" data-lead="${id}">${icon('plus')} Registrar recebimento</button>` : ''}
    ${!recoveries.length ? `<button class="danger" data-action="delete" data-id="${id}">Excluir lead</button>` : ''}
  </div><dl class="details">${pairs.map(([label, value]) => `<div><dt>${label}</dt><dd>${value === '' ? '—' : value}</dd></div>`).join('')}</dl>
  <section class="history"><h3>Histórico de atividades</h3><form data-form="note" data-id="${id}">
    ${textarea('note', 'Adicionar nota', '', 5000)}<button class="secondary">Salvar nota</button><p class="form-error" role="alert"></p>
  </form><ul>${activity.map(item => `<li><b>${e(item.authorName)}</b><small>${at(item.at)}</small><p>${e(item.body)}</p></li>`).join('')}</ul></section>`);
}

let toastTimer;
function toast(message) {
  q('toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { q('toast').textContent = ''; }, 4200);
}

async function refresh() {
  state.data = await api('bootstrap');
  render();
}

function refreshResults() {
  const board = state.page === 'funnel';
  q('results').innerHTML = board ? boardResults() : leadResults();
  q('result-count').textContent = number.format(matching(board).length) + ' lead(s)';
}

document.addEventListener('input', event => {
  if (event.target.id !== 'search') return;
  state.search = event.target.value;
  refreshResults();
});

document.addEventListener('change', async event => {
  const target = event.target;
  if (target.id === 'profile') {
    const before = state.user;
    state.user = Number(target.value);
    target.disabled = true;
    try {
      const data = await api('bootstrap');
      state.data = data;
      localStorage.setItem('handa-demo-user', String(state.user));
      Object.assign(state, { page: '', search: '', stage: '', rep: '' });
      if (dialog.open) dialog.close();
      render();
    } catch (error) {
      state.user = before;
      target.value = before;
      toast(error.message);
    } finally {
      target.disabled = false;
    }
  } else if (target.id === 'stage-filter' || target.id === 'rep-filter') {
    state[target.id === 'stage-filter' ? 'stage' : 'rep'] = target.value;
    refreshResults();
  } else if (target.dataset.move && target.value) {
    target.disabled = true;
    try {
      await api('leads/' + target.dataset.move, 'PATCH', { stage: target.value });
      await refresh();
      toast('Etapa atualizada.');
    } catch (error) {
      toast(error.message);
      target.value = '';
      target.disabled = false;
    }
  }
});

document.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action], button[data-page], .brand');
  if (!button) return;
  if (button.classList.contains('brand') || button.dataset.page) {
    event.preventDefault();
    if (!state.data) return;
    state.page = button.dataset.page || '';
    render();
    main.focus();
    return;
  }
  const { action, id, lead } = button.dataset;
  try {
    if (action === 'close') dialog.close();
    if (action === 'new') leadForm();
    if (action === 'detail') await showDetail(id);
    if (action === 'edit') leadForm(state.data.leads.find(l => l.id === Number(id)));
    if (action === 'recovery') recoveryForm(state.data.recoveries.find(r => r.id === Number(id)), Number(lead));
    if (action === 'delete' && confirm('Excluir este lead e o histórico de atividades?')) {
      await api('leads/' + id, 'DELETE');
      dialog.close();
      await refresh();
      toast('Lead excluído.');
    }
  } catch (error) {
    toast(error.message);
  }
});

document.addEventListener('submit', async event => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const errorBox = form.querySelector('.form-error');
  const button = form.querySelector('button:not([type="button"])');
  button.disabled = true;
  errorBox.textContent = '';
  const data = Object.fromEntries(new FormData(form));
  const { form: key, id } = form.dataset;
  try {
    if (key === 'lead') {
      data.tracks = data.tracks === '' ? null : Number(data.tracks);
      data.estimate = data.estimate === '' ? null : Math.round(Number(data.estimate) * 100);
      if ('rep' in data) data.rep = Number(data.rep);
      await api(id ? 'leads/' + id : 'leads', id ? 'PATCH' : 'POST', data);
      dialog.close();
    }
    if (key === 'note') {
      await api('leads/' + id + '/activity', 'POST', data);
      await showDetail(id);
    }
    if (key === 'recovery') {
      if ('lead' in data) data.lead = Number(data.lead);
      data.amount = Math.round(Number(data.amount) * 100);
      await api(id ? 'recoveries/' + id : 'recoveries', id ? 'PATCH' : 'POST', data);
      dialog.close();
    }
    if (key === 'settings') await api('settings', 'PATCH', { rate: Math.round(Number(data.rate) * 100) });
    await refresh();
    toast(({ lead: 'Lead salvo.', note: 'Nota adicionada.', recovery: 'Recebimento salvo.', settings: 'Configuração salva.' })[key]);
  } catch (error) {
    if (errorBox.isConnected && (!dialog.contains(form) || dialog.open)) errorBox.textContent = error.message;
    else toast(error.message);
  } finally {
    button.disabled = false;
  }
});

try {
  const users = await api('users');
  if (!users.some(user => user.id === state.user)) state.user = users[0].id;
  q('profile').innerHTML = options(users.map(user => [user.id, user.name + ' · ' + (user.role === 'manager' ? 'Gerente' : 'Representante')]), state.user);
  await refresh();
} catch (error) {
  main.removeAttribute('aria-busy');
  main.innerHTML = `<p class="form-error">${e(error.message)}</p>`;
}
