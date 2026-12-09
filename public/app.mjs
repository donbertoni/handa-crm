import { formatDateEntry, hasSignedContract, localCalendarDay, normalizeSearch, parseDateEntry, parseUSD, stages, statuses, tiers } from './domain.mjs';

const q = id => document.getElementById(id);
const main = q('main');
const dialog = q('dialog');
const auth = q('auth');
const currency = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD' });
const number = new Intl.NumberFormat('pt-BR');
const timestamp = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const money = value => value == null ? '—' : `<span class="money">${currency.format(value / 100)}</span>`;
const date = value => value ? value.split('-').reverse().join('/') : 'Não definido';
const at = value => timestamp.format(new Date(value.replace(' ', 'T') + 'Z'));
const e = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const initials = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase();
const names = Object.fromEntries(stages);
const state = { page: '', search: '', stage: '', rep: '', tier: '' };

const paths = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  funnel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  leads: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  wallet: '<path d="M20 8V6a2 2 0 0 0-2-2H6a3 3 0 0 0 0 6h14a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3V7"/><path d="M21 13h-5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="m9 3-.7 2.5-2 .9-2.4-.7-2 3.5 1.9 1.7v2.2l-1.9 1.7 2 3.5 2.4-.7 2 .9L9 21h6l.7-2.5 2-.9 2.4.7 2-3.5-1.9-1.7v-2.2l1.9-1.7-2-3.5-2.4.7-2-.9L15 3z"/>',
  users: '<circle cx="10" cy="8" r="3"/><path d="M3 20v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M17 5a3 3 0 0 1 0 6m2 3a4 4 0 0 1 2 4v2"/>',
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
const tierName = tier => Object.fromEntries(tiers)[tier];
const tierBadge = tier => tierName(tier) ? ` <span class="pill stage-verified">${tierName(tier)}</span>` : '';
const statusBadge = status => `<span class="pill status-${e(status)}">${e(Object.fromEntries(statuses)[status])}</span>`;
const empty = label => `<div class="empty">${e(label)}</div>`;
const owners = () => [...state.data.managers, ...state.data.reps];
const repName = id => id === state.data.user.id ? state.data.user.name : owners().find(rep => rep.id === id)?.name ?? '—';
const repOptions = () => owners().map(({ id, name }) => [id, name]);
const isManager = () => state.data.user.role === 'manager';
const title = (tag, name, description, action = '') => `<section class="page-heading"><div><p class="eyebrow"><i></i> ${tag}</p><h1>${name}</h1><p class="subtitle">${description}</p></div>${action}</section>`;
const stat = (label, value, caption, glyph) => `<article class="metric"><div class="metric-top"><span>${label}</span><i>${icon(glyph)}</i></div><strong>${value}</strong><small>${caption}</small></article>`;
const addLead = () => `<button class="primary" data-action="new">${icon('plus')} Cadastrar artista</button>`;
const artistCount = count => number.format(count) + (count === 1 ? ' artista' : ' artistas');

async function api(path, method = 'GET', body) {
  const response = await fetch('/api/' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || 'Não foi possível concluir a ação.');
    error.status = response.status;
    if (response.status === 409 && data.existing) error.existing = data.existing;
    if (response.status === 409 && data.duplicateReceipt) error.duplicateReceipt = true;
    if (response.status === 401 && state.data) showAuth(null, 'Sua sessão expirou. Entre novamente.');
    throw error;
  }
  return data;
}

function pages() {
  return isManager() ? [
    ['dashboard', 'Visão geral'], ['funnel', 'Funil'], ['leads', 'Leads'], ['wallet', 'Recebimentos'], ['settings', 'Configurações'], ['users', 'Usuários'],
  ] : [['funnel', 'Meu funil'], ['leads', 'Meus leads'], ['wallet', 'Meus ganhos']];
}

function render() {
  const tabs = pages();
  if (!tabs.some(([id]) => id === state.page)) state.page = tabs[0][0];
  q('nav').innerHTML = tabs.map(([id, label]) => `<button class="nav-button ${id === state.page ? 'active' : ''}" data-page="${id}" ${id === state.page ? 'aria-current="page"' : ''}>${icon(id)}<span>${label}</span></button>`).join('');
  q('breadcrumb').textContent = Object.fromEntries(tabs)[state.page];
  q('avatar').textContent = initials(state.data.user.name);
  q('account-name').textContent = state.data.user.name;
  q('account-role').textContent = state.data.user.role === 'manager' ? 'Gerente' : 'Representante';
  try {
    main.innerHTML = ({ dashboard, funnel, leads, wallet, settings, users })[state.page]();
  } catch (error) {
    console.error(error);
    main.innerHTML = '<p class="form-error" role="alert">Não foi possível carregar esta área. Tente novamente ou selecione outra opção no menu.</p>';
  }
  main.removeAttribute('aria-busy');
}

function dashboard() {
  const { leads, recoveries, reps } = state.data;
  const signed = leads.filter(lead => hasSignedContract(lead.stage)).length;
  const open = leads.filter(lead => lead.stage !== 'lost' && !hasSignedContract(lead.stage));
  const count = Math.max(1, ...stages.map(([stage]) => leads.filter(l => l.stage === stage).length));
  const conversion = leads.length ? number.format(Math.round(signed / leads.length * 1000) / 10) + '%' : '0%';
  const recovered = recoveries.filter(row => row.recovered && row.status !== 'expected').reduce((total, row) => total + row.amount, 0);
  return title('Gestão de direitos musicais', 'Visão geral', 'Acompanhe seus leads, contratos e comissões em um só lugar.', addLead()) +
    `<div class="grid metrics dashboard-metrics">
      ${stat('Leads ativos', number.format(open.length), number.format(leads.length) + ' leads cadastrados', 'leads')}
      ${stat('Valor estimado em aberto', money(open.reduce((total, lead) => total + (lead.estimate ?? 0), 0)), 'Royalties mecânicos estimados', 'wallet')}
      ${stat('Royalties recuperados', money(recovered), 'Valores que a Handa já recebeu', 'wallet')}
      ${stat('Contratos assinados', number.format(signed), 'Leads com contrato ou em etapa posterior', 'check')}
      ${stat('Taxa de conversão', conversion, 'Contratos assinados / total de leads', 'trend')}
    </div>
    ${followUps()}
    <div class="grid overview">
      <section class="panel"><div class="panel-heading"><div><h2>Leads por etapa</h2><p>Distribuição em todo o funil comercial.</p></div><button class="secondary" data-page="funnel">Ver funil ${icon('arrow')}</button></div>
      <div class="bars">${stages.map(([stage, label]) => {
        const total = leads.filter(l => l.stage === stage).length;
        return `<div class="bar-row"><span><i class="dot stage-${stage}"></i>${label}</span><svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect class="stage-${stage}" width="${total / count * 100}" height="8"/></svg><b>${total}</b></div>`;
      }).join('')}</div></section>
      <section class="panel"><div class="panel-heading"><div><h2>Comissões da equipe</h2><p>Por representante e situação do pagamento.</p></div></div>
      <div class="rep-list">${[...reps, ...state.data.managers.filter(manager => recoveries.some(row => row.rep === manager.id))].map(rep => {
        const entries = recoveries.filter(row => row.rep === rep.id);
        const sum = value => entries.filter(r => r.status === value).reduce((total, r) => total + r.commission, 0);
        return `<article class="rep-row"><div class="person"><span class="avatar">${e(initials(rep.name))}</span><strong>${e(rep.name)}</strong></div><dl><div><dt>Previsto</dt><dd>${money(sum('expected'))}</dd></div><div><dt>A receber</dt><dd>${money(sum('pending'))}</dd></div><div><dt>Pago</dt><dd>${money(sum('paid'))}</dd></div></dl></article>`;
      }).join('')}</div></section>
    </div>`;
}

function filters(board = false) {
  return `<div class="filters">
    <label class="search">${icon('search')}<input id="search" type="search" value="${e(state.search)}" placeholder="Buscar por artista, IPI, sociedade ou contato" aria-label="Buscar leads"></label>
    ${board ? '' : `<select id="stage-filter" aria-label="Filtrar por etapa">${options([['', 'Todas as etapas'], ...stages], state.stage)}</select>`}
    <select id="tier-filter" aria-label="Filtrar por tier">${options([['', 'Todos os tiers'], ...tiers], state.tier)}</select>
    ${isManager() ? `<select id="rep-filter" aria-label="Filtrar por representante">${options([['', 'Todos os representantes'], ...repOptions()], state.rep)}</select>` : ''}
    <span id="result-count" class="muted">${artistCount(matching(board).length)}</span>
  </div>`;
}

function matching(board = false) {
  const query = normalizeSearch(state.search);
  return state.data.leads.filter(l => (!query || [l.name, l.artist, l.country, l.email, l.phone, l.ipi, l.society].some(value => normalizeSearch(value).includes(query))) &&
    (board || !state.stage || l.stage === state.stage) && (!state.rep || String(l.rep) === state.rep) &&
    (!state.tier || l.tier === state.tier));
}

function followUps() {
  const today = localCalendarDay();
  const contacts = state.data.leads.filter(lead => lead.next_contact)
    .sort((a, b) => a.next_contact.localeCompare(b.next_contact) || a.id - b.id);
  return `<section class="panel follow-ups"><div class="panel-heading"><div><h2>Próximos contatos</h2><p>Lembretes dos artistas com data agendada, começando pelos atrasados.</p></div></div>
    ${contacts.length ? `<ul class="due-list">${contacts.map(lead => `<li><button class="text-button follow-up" data-action="detail" data-id="${lead.id}">${icon('calendar')} <span>
      <strong>${e(lead.artist || lead.name)}</strong>${lead.contact_note ? `<small>${e(lead.contact_note)}</small>` : ''}</span>
      <b>${date(lead.next_contact)} ${lead.next_contact < today ? '<span class="pill stage-lost">Atrasado</span>' : ''}</b>
    </button></li>`).join('')}</ul>` : empty('Nenhum próximo contato agendado. Abra um artista e edite a data para criar um lembrete.')}</section>`;
}

function leads() {
  return title('Relacionamento', isManager() ? 'Leads' : 'Meus leads', 'Organize os contatos e acompanhe o histórico de cada artista.', addLead()) +
    (isManager() ? '' : followUps()) + filters() + `<section id="results" class="panel table-panel">${leadResults()}</section>`;
}

function leadResults() {
  const rows = matching();
  if (!rows.length) return empty('Nenhum lead encontrado.');
  return `<div class="table-wrap"><table><thead><tr><th>Artista</th><th>País</th><th>Etapa</th>${isManager() ? '<th>Representante</th>' : ''}<th>Estimativa</th><th>Atualizado em</th></tr></thead><tbody>
  ${rows.map(l => `<tr><td><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button>${tierBadge(l.tier)}<small>${e(l.artist && l.artist !== l.name ? l.name : l.email)}</small></td><td>${e(l.country || '—')}</td><td>${stageBadge(l.stage)}</td>${isManager() ? `<td>${e(repName(l.rep))}</td>` : ''}<td>${money(l.estimate)}</td><td>${date(l.updated.slice(0, 10))}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function funnel() {
  return title('Relacionamento', isManager() ? 'Funil comercial' : 'Meu funil', 'Acompanhe cada artista da prospecção ao pagamento da comissão.', addLead()) +
    (isManager() ? '' : followUps()) + filters(true) + `<div class="board" id="results" tabindex="0" aria-label="Etapas do funil">${boardResults()}</div>`;
}

function boardResults() {
  const rows = matching(true);
  return stages.map(([stage, label]) => {
    const items = rows.filter(l => l.stage === stage);
    return `<section class="lane"><h2><i class="dot stage-${stage}"></i>${label}<span>${items.length}</span></h2>
      ${items.map(l => `<article class="lead-card"><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button>${tierBadge(l.tier)}
        <small>${e([l.country, l.genre].filter(Boolean).join(' · ') || 'Sem detalhes')}</small><strong>${money(l.estimate)}</strong>
        <select aria-label="Mover ${e(l.artist || l.name)} para outra etapa" data-move="${l.id}">${options([['', 'Mover para…'], ...stages.filter(([id]) => id !== stage)], '')}</select></article>`).join('') || empty('Sem leads')}
    </section>`;
  }).join('');
}

function wallet() {
  const manager = isManager();
  const { recoveries, leads, rate, commissionTotals } = state.data;
  const sum = status => commissionTotals[status];
  const today = localCalendarDay();
  const pending = recoveries.filter(r => r.status === 'pending' && r.due);
  const upcoming = pending.filter(r => r.due >= today);
  const overdue = pending.filter(r => r.due < today);
  const expected = recoveries.filter(r => r.status === 'expected' && r.due);
  const groups = new Map();
  for (const row of recoveries) {
    const key = row.lead ?? row.artist;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const rateNote = rate === 1000 ? '' : ' O percentual atual para novos recebimentos é de ' + number.format(rate / 100) + '%.';
  const commissionNote = 'A comissão padrão é de 10% do valor que a Handa recupera para o artista. A comissão aparece assim que um recebimento é registrado no CRM, não na assinatura do contrato.' + rateNote;
  const columns = ['Artista', ...(manager ? ['Comissão de'] : []), 'Valor recuperado / previsto', 'Comissão',
    'Data em que a Handa recebeu', 'Previsão de pagamento', 'Status', 'Pagamento da comissão', ...(manager ? ['Ações'] : [])];
  const rowCells = row => row.limited ? [
    `<b>${e(row.artist)}</b>`, money(row.amount), `<b>${money(row.commission)}</b>`, '—', '—', '—', '—',
  ] : [
    `<b>${e(row.artist || row.name)}</b>`, ...(manager ? [e(repName(row.rep))] : []), money(row.amount),
    `<b>${money(row.commission)}</b><small>${number.format(row.rate / 100)}%</small>`,
    date(row.recovered), date(row.due), statusBadge(row.status),
    row.status === 'paid' ? (row.paid_on ? date(row.paid_on) : 'Data não registrada') +
      (row.payment_reference ? `<small>Ref.: ${e(row.payment_reference)}</small>` : '') : '—',
    ...(manager ? [`<button class="text-button" data-action="recovery" data-id="${row.id}">Editar</button>`] : []),
  ];
  const rows = [...groups.values()].map(group => group.map(row =>
    `<tr class="earnings-row">${rowCells(row).map((value, i) => `<td><span class="mobile-heading" aria-hidden="true">${columns[i]}</span><span>${value}</span></td>`).join('')}</tr>`).join('')).join('');
  const dueList = (items, fallback) => items.length ? `<ul class="due-list">${items.map(row =>
    `<li>${icon('calendar')} <span><strong>${e(row.artist || row.name)}</strong><small>${date(row.due)}</small></span><b>${money(row.commission)}</b></li>`).join('')}</ul>` : empty(fallback);
  return title('Royalties mecânicos', manager ? 'Recebimentos' : 'Meus ganhos',
    manager ? 'Registre os valores recuperados e acompanhe os repasses à equipe.' : 'Acompanhe suas comissões por artista e os pagamentos previstos.',
    manager ? `<button class="primary" data-action="recovery" ${leads.some(l => hasSignedContract(l.stage)) ? '' : 'disabled'}>${icon('plus')} Registrar recebimento</button>` : '') +
    (manager ? '' : `<aside class="commission-note">${icon('wallet')} <p><strong>Como sua comissão funciona</strong>${commissionNote}</p></aside>`) +
    `<div class="grid metrics three">
      ${stat('Previsto', money(sum('expected')), 'Comissão estimada, ainda não recebida', 'calendar')}
      ${stat('A receber', money(sum('pending')), manager ? 'A Handa recebeu; a comissão ainda não foi paga' : 'A Handa recebeu; sua comissão ainda não foi paga', 'wallet')}
      ${stat('Pago', money(sum('paid')), 'Comissões já repassadas', 'check')}
    </div>
    <div class="grid overview wallet"><section class="panel table-panel"><div class="panel-heading"><div><h2>Comissões por artista</h2><p>Calculadas sobre o valor recuperado para o artista.</p></div></div>
      ${recoveries.length ? `<table class="earnings-table${manager ? ' earnings-manager' : ''}" role="table"><thead><tr>${columns.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>` :
        empty(manager ? 'Nenhum recebimento registrado.' : 'Você ainda não tem comissões registradas. ' + commissionNote)}
    </section><section class="panel"><div class="panel-heading"><div><h2>Próximos vencimentos</h2><p>Datas informadas no CRM, sem calendário fixo.</p></div></div>
      <h3 class="due-heading">Pendente · a receber</h3>
      ${dueList(upcoming, 'Nenhum pagamento pendente a vencer.')}
      ${overdue.length ? `<h3 class="overdue-title">Pendentes vencidos</h3>${dueList(overdue, '')}` : ''}
      <h3 class="due-heading">Previsto · estimativa</h3>
      ${dueList(expected, 'Nenhuma estimativa com data prevista.')}
    </section></div>`;
}

function settings() {
  return title('Administração', 'Configurações', 'Gerencie o percentual aplicado às novas comissões.') +
    `<section class="panel settings"><h2>Comissão dos representantes</h2><p>O percentual incide sobre o valor recuperado para o artista, não sobre a taxa da Handa. Alterações não afetam os recebimentos já registrados.</p>
      <form data-form="settings" novalidate><label class="field">Percentual (%)<input name="rate" type="number" min="0" max="100" step="0.01" required value="${state.data.rate / 100}"></label>
      <button class="primary">Salvar configuração</button><p class="form-error" role="alert"></p></form>
    </section>`;
}

function showAuth(user = null, message = '') {
  if (dialog.open) dialog.close();
  Object.assign(state, { data: null, users: null, page: '', search: '', stage: '', rep: '', tier: '' });
  main.innerHTML = '';
  q('workspace').hidden = true;
  auth.hidden = false;
  auth.innerHTML = `<section class="panel auth-card"><div class="brand"><img src="/icon-192.png" width="40" height="40" alt=""><span><b>Handa<span class="brand-dot">.</span></b><small>CRM · América Latina</small></span></div>
    <h1>${user ? 'Defina sua senha' : 'Entre no Handa CRM'}</h1>
    <p>${user ? 'Olá, ' + e(user.name) + '. Troque a senha temporária para continuar.' : 'Use o e-mail e a senha da sua conta.'}</p>
    <form data-form="${user ? 'change-password' : 'login'}" novalidate>
    ${user ? field('password', 'Nova senha (12 caracteres ou mais)', '', 'password', 'autocomplete="new-password"')
      : field('email', 'E-mail', '', 'email', 'autocomplete="username"') + field('password', 'Senha', '', 'password', 'autocomplete="current-password"')}
    <button class="primary">${user ? 'Salvar nova senha' : 'Entrar'}</button>
    ${user ? '<button type="button" class="secondary" data-action="logout">Sair</button>' : ''}
    <p class="form-error" role="alert">${e(message)}</p></form></section>`;
}

async function enter(user) {
  if (user.must_change) return showAuth(user);
  await refresh();
  auth.hidden = true;
  auth.innerHTML = '';
  q('workspace').hidden = false;
}

async function loadUsers() {
  state.users = await api('users');
}

function users() {
  return title('Administração', 'Usuários', 'Crie contas, desative acessos e gere senhas temporárias.', '<button class="primary" data-action="new-user">Criar usuário</button>') +
    `<section class="panel"><div class="table-wrap"><table class="users-table" role="table"><thead><tr><th>Nome</th><th>E-mail</th><th>Perfil</th><th>Acesso</th><th>Ações</th></tr></thead>
    <tbody>${(state.users ?? []).map(user => `<tr><td><strong>${e(user.name)}</strong></td><td>${e(user.email || '—')}</td><td>${user.role === 'manager' ? 'Gerente' : 'Representante'}</td>
    <td><small class="mobile-heading" aria-hidden="true">Acesso</small>${user.active ? (user.must_change ? 'Senha temporária' : 'Ativo') : 'Inativo'}</td><td>${user.id === state.data.user.id ? 'Sua conta' :
      `<div class="user-actions"><button class="secondary" data-action="reset-user" data-id="${user.id}">${user.active ? 'Redefinir senha' : 'Ativar acesso'}</button>
        ${user.active ? `<button class="danger" data-action="disable-user" data-id="${user.id}">Desativar</button>` : ''}</div>`}</td></tr>`).join('')}</tbody></table></div></section>`;
}

function userForm(user) {
  showDialog(user ? 'Gerar senha temporária' : 'Criar usuário', `<form class="dialog-form" data-form="${user ? 'reset-user' : 'new-user'}" data-id="${user?.id ?? ''}" novalidate>
    <div class="form-content"><div class="form-grid">
    ${user ? '' : field('name', 'Nome completo *', '', 'text', 'maxlength="250"')}
    ${field('email', 'E-mail da conta *', user?.email, 'email', 'maxlength="254"')}
    ${user ? '' : select('role', 'Perfil', [['rep', 'Representante'], ['manager', 'Gerente']], 'rep')}
    </div></div>${actions(user ? 'Gerar senha' : 'Criar usuário')}</form>`);
}

function temporaryPassword(result) {
  showDialog('Senha temporária gerada', `<p>Compartilhe esta senha por um canal privado com <strong>${e(result.user.email)}</strong>. Ela não será exibida novamente e deve ser trocada no primeiro acesso.</p>
    ${field('temporary', 'Senha temporária', result.temporaryPassword, 'text', 'readonly autocomplete="off"')}`);
}

function showDialog(label, content) {
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialog-title">${e(label)}</h2><button class="icon-button" aria-label="Fechar" data-action="close">${icon('close')}</button></div><div class="dialog-body">${content}</div>`;
  dialog.classList.toggle('form-dialog', Boolean(dialog.querySelector('.dialog-form')));
  if (!dialog.open) dialog.showModal();
}

const field = (key, label, value, type = 'text', attributes = '') =>
  `<label class="field">${label}<input name="${key}" type="${type}" value="${e(value)}" ${attributes}></label>`;
const textarea = (key, label, value, max) => `<label class="field wide">${label}<textarea name="${key}" maxlength="${max}" rows="3">${e(value)}</textarea></label>`;
const select = (key, label, choices, current, attrs = '') =>
  `<label class="field">${label}<select name="${key}" ${attrs}>${options(choices, current)}</select></label>`;
const actions = label => `<div class="form-footer"><p class="form-error" role="alert"></p><div class="form-actions"><button type="button" class="secondary" data-action="close">Cancelar</button><button class="primary">${label}</button></div></div>`;
const amountField = (key, label, value, required = '') => field(key, label, value == null ? '' : number.format(value / 100), 'text', 'inputmode="decimal" placeholder="Ex.: 1.234,56" maxlength="24" ' + required);
const dateField = (key, label, value) => field(key, label, value ? value.split('-').reverse().join('/') : '', 'text', 'inputmode="numeric" placeholder="dd/mm/aaaa" maxlength="10" data-date');

function leadForm(lead = {}) {
  showDialog(lead.id ? 'Editar artista' : 'Cadastrar artista', `<form class="dialog-form" data-form="lead" data-id="${lead.id || ''}" novalidate><div class="form-content">
    <p class="form-hint">${isManager() ? 'Preencha o nome completo e selecione o responsável.' : 'Só o nome completo é obrigatório. Você pode preencher os outros dados depois.'}</p>
    <div class="form-grid">
    ${field('name', 'Nome completo do artista *', lead.name, 'text', 'required maxlength="250" autocomplete="off"')}
    ${isManager() ? select('rep', 'Responsável *', [['', 'Selecione'], ...repOptions()], lead.rep, 'required') : ''}
    </div>${isManager() && lead.commission_rep ? `<p class="form-hint">A comissão continua com ${e(repName(lead.commission_rep))} (responsável na assinatura).</p>` : ''}
    <details class="optional-fields" ${lead.id ? 'open' : ''}><summary>Dados opcionais</summary><div class="form-grid">
    ${field('artist', 'Nome artístico', lead.artist, 'text', 'placeholder="Como aparece no Spotify, por exemplo" maxlength="250"')}
    ${field('ipi', 'IPI', lead.ipi, 'text', 'inputmode="numeric" maxlength="250"')}
    ${field('society', 'Sociedade de gestão coletiva', lead.society, 'text', 'placeholder="Ex.: UBC, ABRAMUS" maxlength="250"')}
    ${field('email', 'E-mail', lead.email, 'email', 'maxlength="250"')}
    ${field('phone', 'Telefone / WhatsApp', lead.phone, 'tel', 'maxlength="250"')}
    ${field('country', 'País', lead.country, 'text', 'maxlength="250"')}
    ${field('genre', 'Gênero musical', lead.genre, 'text', 'maxlength="250"')}
    ${field('distributor', 'Distribuidora', lead.distributor, 'text', 'maxlength="250"')}
    ${field('publisher', 'Editora / publishing', lead.publisher, 'text', 'maxlength="250"')}
    ${field('tracks', 'Número de faixas no catálogo', lead.tracks, 'number', 'min="0" max="1000000" step="1"')}
    ${amountField('estimate', 'Estimativa da Handa (US$)', lead.estimate)}
    ${field('source', 'Origem do lead', lead.source, 'text', 'maxlength="250"')}
    ${select('stage', 'Etapa', stages, lead.stage || 'prospecting')}
    ${select('tier', 'Tier', [['', 'Não classificado'], ...tiers], lead.tier ?? '')}
    ${dateField('next_contact', 'Próximo contato', lead.next_contact)}
    ${textarea('contact_note', 'Nota do próximo contato', lead.contact_note, 5000)}
    ${textarea('links', 'Plataformas / links (Spotify, catálogo etc.)', lead.links, 2000)}
    ${textarea('notes', 'Notas', lead.notes, 5000)}
  </div></details></div>${actions('Salvar artista')}</form>`);
}

function recoveryForm(row = {}, selectedLead) {
  const choices = state.data.leads.filter(l => hasSignedContract(l.stage) || l.id === row.lead).map(l => [l.id, l.artist || l.name]);
  showDialog(row.id ? 'Editar recebimento' : 'Registrar recebimento', `<form class="dialog-form" data-form="recovery" data-id="${row.id || ''}" novalidate>
    <div class="form-content"><div class="form-grid">
    ${select('lead', 'Artista com contrato assinado *', [['', 'Selecione'], ...choices], row.lead || selectedLead, row.id ? 'disabled' : 'required')}
    ${amountField('amount', 'Valor recuperado ou previsto (US$) *', row.amount, 'required')}
    ${dateField('recovered', 'Data em que a Handa recebeu', row.recovered)}
    ${dateField('due', 'Previsão de pagamento', row.due)}
    ${select('status', 'Status', statuses, row.status || 'expected')}
    </div><div class="form-grid payment-fields" ${row.status === 'paid' ? '' : 'hidden'}>
    ${dateField('paid_on', 'Data do pagamento da comissão', row.paid_on)}
    ${field('payment_reference', 'Referência da transação (opcional)', row.payment_reference, 'text', 'maxlength="250"')}
    </div><p class="muted">Datas no formato dd/mm/aaaa. Se não houver previsão confirmada, deixe a previsão de pagamento em branco.</p></div>${actions('Salvar recebimento')}</form>`);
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
  const { lead, activity, can_delete } = await api('leads/' + id);
  const pairs = [['Nome completo', e(lead.name)], ['Nome artístico', e(lead.artist)], ['IPI', e(lead.ipi)], ['Sociedade de gestão coletiva', e(lead.society)],
    ['E-mail', e(lead.email)], ['Telefone / WhatsApp', e(lead.phone)],
    ['País', e(lead.country)], ['Gênero musical', e(lead.genre)], ['Representante', e(repName(lead.rep))],
    ['Distribuidora', e(lead.distributor)], ['Editora / publishing', e(lead.publisher)], ['Faixas', lead.tracks ?? '—'],
    ['Estimativa da Handa', money(lead.estimate)], ['Origem', e(lead.source)], ['Cadastrado em', at(lead.created)],
    ['Atualizado em', at(lead.updated)], ['Plataformas / links', linkList(lead.links)], ['Notas', e(lead.notes)]];
  if (lead.legacyStage) pairs.push(['Etapa antes da migração', e(lead.legacyStage)]);
  if (lead.tier) pairs.push(['Tier', tierBadge(lead.tier)]);
  if (isManager() && lead.commission_rep) pairs.push(['Comissão de', e(repName(lead.commission_rep))]);
  pairs.push(['Próximo contato', date(lead.next_contact)], ['Nota do próximo contato', e(lead.contact_note)]);
  showDialog(lead.artist || lead.name, `<div class="detail-actions">
    ${stageBadge(lead.stage)} <button class="secondary" data-action="edit" data-id="${id}">Editar lead</button>
    ${isManager() && hasSignedContract(lead.stage) ? `<button class="primary" data-action="recovery" data-lead="${id}">${icon('plus')} Registrar recebimento</button>` : ''}
    ${can_delete ? `<button class="danger" data-action="delete" data-id="${id}">Excluir lead</button>` : ''}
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
  const scrollLeft = state.page === 'funnel' ? q('results')?.scrollLeft : null;
  render();
  if (state.page === 'funnel' && scrollLeft != null && q('results')) q('results').scrollLeft = scrollLeft;
}

function refreshResults() {
  const board = state.page === 'funnel';
  q('results').innerHTML = board ? boardResults() : leadResults();
  q('result-count').textContent = artistCount(matching(board).length);
}

document.addEventListener('input', event => {
  if (event.target.hasAttribute('data-date')) {
    event.target.value = formatDateEntry(event.target.value);
    const form = event.target.form;
    if (event.target.name === 'recovered' && event.target.value.length === 10 &&
      form?.dataset.form === 'recovery' && form.elements.status.value === 'expected') {
      form.elements.status.value = 'pending';
    }
    return;
  }
  if (event.target.id !== 'search') return;
  state.search = event.target.value;
  refreshResults();
});

document.addEventListener('change', async event => {
  const target = event.target;
  if (['stage-filter', 'rep-filter', 'tier-filter'].includes(target.id)) {
    state[target.id.split('-')[0]] = target.value;
    refreshResults();
  } else if (target.name === 'status' && target.form?.dataset.form === 'recovery') {
    target.form.querySelector('.payment-fields').hidden = target.value !== 'paid';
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
    if (button.dataset.page === 'users') {
      try {
        await loadUsers();
      } catch (error) {
        toast(error.message);
        return;
      }
    }
    state.page = button.dataset.page || '';
    render();
    main.focus({ preventScroll: true });
    return;
  }
  const { action, id, lead } = button.dataset;
  try {
    if (action === 'logout') {
      await api('logout', 'POST', {});
      showAuth();
    }
    if (action === 'new-user') userForm();
    if (action === 'reset-user') userForm(state.users.find(user => user.id === Number(id)));
    if (action === 'disable-user' && confirm('Desativar o acesso deste usuário?')) {
      await api('users/' + id, 'PATCH', { active: false });
      await loadUsers();
      render();
      toast('Acesso desativado.');
    }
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
    if (key === 'login' || key === 'change-password') {
      const { user } = await api(key, 'POST', data);
      await enter(user);
      return;
    }
    if (key === 'new-user' || key === 'reset-user') {
      const path = key === 'new-user' ? 'users' : 'users/' + id + '/reset-password';
      const result = await api(path, 'POST', data);
      temporaryPassword(result);
      await loadUsers();
      await refresh();
      return;
    }
    if (key === 'lead') {
      if (form.elements.tracks.validity.badInput) throw new Error('Informe um número inteiro de faixas.');
      data.tracks = data.tracks === '' ? null : Number(data.tracks);
      data.estimate = parseUSD(data.estimate);
      data.next_contact = parseDateEntry(data.next_contact);
      if ('rep' in data) data.rep = Number(data.rep);
      const save = payload => api(id ? 'leads/' + id : 'leads', id ? 'PATCH' : 'POST', payload);
      try {
        await save(data);
      } catch (error) {
        if (!error.existing) throw error;
        if (!confirm('Já existe um artista parecido: ' + error.existing.name + '. Salvar mesmo assim?')) return;
        await save({ ...data, force: true });
      }
      dialog.close();
    }
    if (key === 'note') {
      await api('leads/' + id + '/activity', 'POST', data);
      await showDetail(id);
    }
    if (key === 'recovery') {
      if ('lead' in data) data.lead = Number(data.lead);
      data.amount = parseUSD(data.amount);
      data.recovered = parseDateEntry(data.recovered);
      data.due = parseDateEntry(data.due);
      data.paid_on = data.status === 'paid' ? parseDateEntry(data.paid_on) : null;
      const save = payload => api(id ? 'recoveries/' + id : 'recoveries', id ? 'PATCH' : 'POST', payload);
      try {
        await save(data);
      } catch (error) {
        if (!error.duplicateReceipt) throw error;
        if (!confirm(error.message + ' Salvar mesmo assim?')) return;
        await save({ ...data, force: true });
      }
      dialog.close();
    }
    if (key === 'settings') {
      if (!data.rate) throw new Error('Informe um percentual de 0 a 100.');
      await api('settings', 'PATCH', { rate: Math.round(Number(data.rate) * 100) });
    }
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
  const { user } = await api('session');
  await enter(user);
} catch (error) {
  showAuth(null, error.status === 401 ? '' : error.message);
}
