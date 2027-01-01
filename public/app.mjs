import { audienceFields, canReview, crmDateMillis, csvText, currentRole, formatDateEntry, hasSignedContract, isProducerLead, latamMarkets, localCalendarDay, marketCode, normalizeSearch, parseDateEntry, parseUSD, publicUrl, saoPauloDate, socialFields, stages, statuses, tiers } from './domain.mjs';
import { defaultLocale, locales, translate } from './i18n.mjs';

const q = id => document.getElementById(id);
const main = q('main');
const dialog = q('dialog');
const auth = q('auth');
const t = (key, values) => translate(locale, key, values);
const localized = (row, field) => row.localized?.locale === locale ? row.localized[field] ?? row[field] : row[field];
let locale, number, amountFormat, timestamp;
const countryName = code => marketCode(code) ? new Intl.DisplayNames([locale], { type: 'region' }).of(marketCode(code)) : code ?? '';
const countries = (codes = latamMarkets) => codes.map(code => [code, countryName(code)])
  .sort((a, b) => a[1].localeCompare(b[1], locale));
function setLocale(value) {
  locale = locales.includes(value) ? value : defaultLocale;
  try { globalThis.localStorage?.setItem('handa-locale', locale); } catch {}
  if (document.documentElement) document.documentElement.lang = locale;
  const format = locale === 'es' ? 'es-419' : locale === 'en' ? 'en-US' : locale;
  number = new Intl.NumberFormat(format);
  amountFormat = new Intl.NumberFormat(format, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  timestamp = new Intl.DateTimeFormat(format, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function storedLocale() {
  try { return globalThis.localStorage?.getItem('handa-locale'); } catch { return null; }
}
setLocale(storedLocale());
if (auth.firstElementChild) auth.firstElementChild.textContent = t("Carregando…");
if (main.firstElementChild) main.firstElementChild.textContent = t("Carregando…");
const money = value => value == null ? '—' : `<span class="money">US$ ${amountFormat.format(value / 100)}</span>`;
const dateEntry = value => {
  if (!value) return '';
  const [year, month, day] = value.split('-');
  return (locale === 'en' ? [month, day, year] : [day, month, year]).join('/');
};
const date = value => dateEntry(value) || t("Não definido");
const at = value => timestamp.format(crmDateMillis(value));
const parseDate = value => parseDateEntry(value, locale);
const e = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const initials = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase();
const names = Object.fromEntries(stages);
const scoreFilters = { icpFilter: '', icpMinimum: '', icpSort: -1 };
const state = { page: '', search: '', stage: '', rep: '', tier: '', genre: '', country: '', segment: '', ...scoreFilters };
let navigation = 0;

const paths = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  funnel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/>',
  leads: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  wallet: '<path d="M20 8V6a2 2 0 0 0-2-2H6a3 3 0 0 0 0 6h14a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3V7"/><path d="M21 13h-5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="m9 3-.7 2.5-2 .9-2.4-.7-2 3.5 1.9 1.7v2.2l-1.9 1.7 2 3.5 2.4-.7 2 .9L9 21h6l.7-2.5 2-.9 2.4.7 2-3.5-1.9-1.7v-2.2l1.9-1.7-2-3.5-2.4.7-2-.9L15 3z"/>',
  users: '<circle cx="10" cy="8" r="3"/><path d="M3 20v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M17 5a3 3 0 0 1 0 6m2 3a4 4 0 0 1 2 4v2"/>',
  approvals: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="m8 12 3 3 5-6"/>',
  strategy: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 12h.01"/>',
  sdr: '<path d="M4 5h16v12H8l-4 3zM8 9h8m-8 4h5"/>',
  reports: '<path d="M4 3v17h17M8 16v-4m5 4V8m5 8V5"/>',
  prospecting: '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/>',
  performance: '<path d="M4 19V5m0 14h16M8 15l4-5 4 2 4-6"/>',
  alerts: '<path d="M12 8v5m0 4h.01M10.3 4.5 3 17a2 2 0 0 0 1.7 3h14.6a2 2 0 0 0 1.7-3L13.7 4.5a2 2 0 0 0-3.4 0Z"/>',
  icp: '<path d="m3 17 6-6 4 4 7-8m-5 0h5v5"/>',
  documents: '<path d="M6 3h9l4 4v14H6zM9 12h7m-7 4h7"/>',
  import: '<path d="M12 4v11m-4-4 4 4 4-4M4 16v4h16v-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 4 4"/>',
  trend: '<path d="m3 17 6-6 4 4 7-8m-5 0h5v5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
};
const brandMark = `<svg width="40" height="40" viewBox="0 0 192 192" aria-hidden="true" focusable="false">
  <rect width="192" height="192" rx="52" fill="#19573f"/>
  <g fill="none" stroke="#80b5a0" stroke-width="2"><circle cx="96" cy="96" r="57"/><circle cx="96" cy="96" r="52"/></g>
  <path d="M89 115V67l35-10v48" fill="none" stroke="#eafff2" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  <g fill="#eafff2"><ellipse cx="79" cy="117" rx="15" ry="10" transform="rotate(-22 79 117)"/><ellipse cx="114" cy="106" rx="15" ry="10" transform="rotate(-22 114 106)"/></g>
</svg>`;
const icon = key => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[key]}</svg>`;
const options = (choices, current) => choices.map(([id, label]) =>
  `<option value="${e(id)}"${String(id) === String(current) ? ' selected' : ''}>${e(label)}</option>`).join('');
const translated = choices => choices.map(([id, label]) => [id, t(label)]);
const languagePicker = () => `<select class="language-picker" data-locale aria-label="${t("Idioma")}">${options([['pt-BR', 'Português (Brasil)'], ['es', 'Español'], ['en', 'English']], locale)}</select>`;
const stageBadge = stage => `<span class="pill stage-${e(stage)}">${e(t(names[stage]))}</span>`;
const tierName = tier => Object.fromEntries(tiers)[tier];
const tierBadge = tier => tierName(tier) ? ` <span class="pill stage-verified">${tierName(tier)}</span>` : '';
const statusBadge = status => `<span class="pill status-${e(status)}">${e(t(Object.fromEntries(statuses)[status]))}</span>`;
const empty = label => `<div class="empty">${e(label)}</div>`;
const owners = () => [...state.data.managers, ...state.data.reps];
const repName = id => id === state.data.user.id ? state.data.user.name : owners().find(rep => rep.id === id)?.name ?? '—';
const repOptions = () => owners().map(({ id, name }) => [id, name]);
const isAdmin = () => state.data.user.role === 'admin';
const isManager = () => canReview(state.data.user.role);
const isTeamLead = () => state.data.user.role === 'team_lead';
const canEdit = lead => state.data.user.role !== 'gestor' && (!isTeamLead() || !lead || lead.rep === state.data.user.id);
const roleLabel = role => t({ admin: 'LATAM Manager', gestor: 'Handa Global', partner: 'Partner', team_lead: 'Team Lead do país', manager: 'LATAM Manager' }[currentRole(role)]);
const managementPages = new Set(['approvals', 'dashboard', 'alerts', 'sdr', 'icp', 'import', 'reports', 'users', 'strategy', 'settings']);
const title = (tag, name, description, action = '') => `<section class="page-heading"><div><p class="eyebrow"><i></i> ${tag}</p><h1>${name}</h1>
  ${(managementPages.has(state.page) && !(state.page === 'strategy' && state.data.user.role === 'partner') || isManager() && ['wallet', 'performance'].includes(state.page)) ? `<span class="pill stage-verified">${t("Acesso restrito à gestão")}</span>` : ''}
  <p class="subtitle">${description}</p></div>${action}</section>`;
const stat = (label, value, caption, glyph) => `<article class="metric"><div class="metric-top"><span>${label}</span><i>${icon(glyph)}</i></div><strong>${value}</strong><small>${caption}</small></article>`;
const addLead = () => canEdit() ? `<button class="primary" data-action="new">${icon('plus')} ${t("Cadastrar artista")}</button>` : '';
const artistCount = count => t(count === 1 ? '{count} artista' : '{count} artistas', { count: number.format(count) });

async function api(path, method = 'GET', body, contentType = 'application/json') {
  const response = await fetch('/api/' + path, {
    method, headers: { 'Accept-Language': locale, ...(body != null ? { 'Content-Type': contentType } : {}) },
    ...(body != null ? { body: contentType === 'application/json' ? JSON.stringify(body) : body } : {}),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || t("Não foi possível concluir a ação."));
    error.status = response.status;
    if (response.status === 409 && data.existing) error.existing = data.existing;
    if (response.status === 409 && data.duplicateReceipt) error.duplicateReceipt = true;
    if (response.status === 401 && state.data) showAuth(null, t("Sua sessão expirou. Entre novamente."));
    throw error;
  }
  return data;
}

function pageGroups() {
  return isManager() ? [
    ['Início', [['approvals', 'Aprovações'], ['dashboard', 'Visão geral'], ['alerts', 'Alertas']]],
    ['Agentes', [['prospecting', 'Agente BDR'], ['sdr', 'Agente SDR'], ['icp', 'Aprendizado ICP']]],
    ['Vendas', [['leads', 'Leads'], ['funnel', 'Funil'], ...(isAdmin() ? [['import', 'Importar leads']] : [])]],
    ['Financeiro', [['wallet', 'Recebimentos']]],
    ['Gestão', [['reports', 'Relatórios'], ['performance', 'Performance'], ['users', 'Equipe'], ['strategy', 'Estratégia']]],
    ['Ajuda', [['documents', 'Documentação']]],
    [null, [['settings', 'Configurações']]],
  ] : [[null, [['funnel', 'Meu funil'], ['leads', 'Meus leads'], ['prospecting', 'Agente BDR'], ['wallet', 'Meus ganhos'],
    ...(isTeamLead() ? [['users', 'Equipe']] : [['performance', 'Performance']]), ['strategy', 'Estratégia'], ['documents', 'Documentação']]]];
}

const pages = () => pageGroups().flatMap(([, tabs]) => tabs);

function render() {
  q('workspace-language').innerHTML = languagePicker();
  q('workspace-label').textContent = t("Área de trabalho");
  q('breadcrumb-root').textContent = t("Área de trabalho");
  q('workspace-brand').textContent = t("CRM · América Latina");
  q('workspace-logout').textContent = t("Sair");
  q('sidebar').setAttribute?.('aria-label', t("Menu principal"));
  const tabs = pages();
  if (!tabs.some(([id]) => id === state.page)) state.page = tabs[0][0];
  const buttons = items => items.map(([id, label]) => `<button class="nav-button ${id === state.page ? 'active' : ''}" data-page="${id}" ${id === state.page ? 'aria-current="page"' : ''}>${icon(id)}<span>${t(label)}</span></button>`).join('');
  q('nav').innerHTML = pageGroups().map(([group, items]) => group ?
    `<div class="nav-group" role="group" aria-label="${t(group)}"><p class="nav-group-label">${t(group)}</p>${buttons(items)}</div>` : buttons(items)).join('');
  q('breadcrumb').textContent = t(Object.fromEntries(tabs)[state.page]);
  q('avatar').textContent = initials(state.data.user.name);
  q('account-name').textContent = state.data.user.name;
  q('account-role').textContent = roleLabel(state.data.user.role);
  try {
    main.innerHTML = ({ dashboard, funnel, prospecting, leads, wallet, sdr: sdrPage, approvals, reports, performance, alerts, settings, icp: icpPage, documents, users, strategy, import: importPage })[state.page]();
  } catch (error) {
    console.error(error);
    main.innerHTML = `<p class="form-error" role="alert">${t("Não foi possível carregar esta área. Tente novamente ou selecione outra opção no menu.")}</p>`;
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
  return title(t("Gestão de direitos musicais"), t("Visão geral"), t("Acompanhe seus leads, contratos e comissões em um só lugar."), addLead()) +
    `<div class="grid metrics dashboard-metrics">
      ${stat(t("Leads ativos"), number.format(open.length), t("{count} leads cadastrados", { count: number.format(leads.length) }), 'leads')}
      ${stat(t("Valor estimado em aberto"), money(open.reduce((total, lead) => total + (lead.estimate ?? 0), 0)), t("Royalties mecânicos estimados"), 'wallet')}
      ${stat(t("Royalties recuperados"), money(recovered), t("Valores que a Handa já recebeu"), 'wallet')}
      ${stat(t("Contratos assinados"), number.format(signed), t("Leads com contrato ou em etapa posterior"), 'check')}
      ${stat(t("Taxa de conversão"), conversion, t("Contratos assinados / total de leads"), 'trend')}
    </div>
    ${isManager() && state.data.agentGoals ? dailyAgentGoals(state.data.agentGoals) : ''}
    ${followUps()}
    <div class="grid overview">
      <section class="panel"><div class="panel-heading"><div><h2>${t("Leads por etapa")}</h2><p>${t("Distribuição em todo o funil comercial.")}</p></div><button class="secondary" data-page="funnel">${t("Ver funil")} ${icon('arrow')}</button></div>
      <div class="bars">${stages.map(([stage, label]) => {
        const total = leads.filter(l => l.stage === stage).length;
        return `<div class="bar-row"><span><i class="dot stage-${stage}"></i>${t(label)}</span><svg class="bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect class="stage-${stage}" width="${total / count * 100}" height="8"/></svg><b>${total}</b></div>`;
      }).join('')}</div></section>
      <section class="panel"><div class="panel-heading"><div><h2>${t("Comissões da equipe")}</h2><p>${t("Por representante e situação do pagamento.")}</p></div></div>
      <div class="rep-list">${[...reps, ...state.data.managers.filter(manager => recoveries.some(row =>
        row.split ? row.split.some(slice => slice.user === manager.id) : row.rep === manager.id))].map(rep => {
        const sum = value => recoveries.filter(r => r.status === value).reduce((total, r) => total + (r.split ?
          r.split.filter(slice => slice.user === rep.id).reduce((subtotal, slice) => subtotal + slice.commission, 0) :
          r.rep === rep.id ? r.commission : 0), 0);
        return `<article class="rep-row"><div class="person"><span class="avatar">${e(initials(rep.name))}</span><strong>${e(rep.name)}</strong></div><dl><div><dt>${t("Previsto")}</dt><dd>${money(sum('expected'))}</dd></div><div><dt>${t("A receber")}</dt><dd>${money(sum('pending'))}</dd></div><div><dt>${t("Pago")}</dt><dd>${money(sum('paid'))}</dd></div></dl></article>`;
      }).join('')}</div></section>
    </div>`;
}

function dailyAgentGoals({ bdrTarget, sdrTarget, queued, approved, sent }) {
  return `<section class="panel document-section"><h2>${t("Metas diárias dos agentes")}</h2>
    <p>${t("Progresso de hoje (UTC)")}</p>
    <ul><li>${e(t("BDR: {count} de {target} sugestões colocadas na fila", { count: number.format(queued), target: number.format(bdrTarget) }))}</li>
    <li>${e(t("SDR: {count} de {target} contatos com envio registrado", { count: number.format(sent), target: number.format(sdrTarget) }))}</li>
    <li>${e(t("Contatos com aprovação hoje: {count}", { count: number.format(approved) }))}</li></ul>
    <p>${t("O SDR exige aprovação humana. O envio é sempre manual.")}</p></section>`;
}

const segments = [['b2c', 'B2C'], ['b2b', 'B2B']];
const segmentChoices = () => [['', t("Todos os segmentos")], ...segments];
const businessTypes = [['label', 'Gravadora'], ['distributor', 'Distribuidora'], ['catalog_owner', 'Titular de catálogo / editora'], ['music_fund', 'Fundo musical']];
const publisherProfiles = { publisher: 'Editora musical', independent_publisher: 'Editora independente' };
const subpublishingStatuses = { none: 'Sem subedição global', active: 'Com subedição global' };
const segmentBadge = row => `<span class="pill">${row.segment === 'b2b' ? 'B2B' : 'B2C'}</span>`;

function segmentSwitch(selected = state.segment, action = 'filter-segment', choices = [
  ['', t("Todos")], ['b2c', t("B2C (individuais)")], ['b2b', t("B2B (corporativos)")],
]) {
  return `<div class="segment-switch" role="group" aria-label="${t("Segmento")}">
    ${choices.map(([segment, label]) =>
      `<button type="button" class="secondary" data-action="${action}" data-segment="${segment}" aria-pressed="${selected === segment}">${e(label)}</button>`).join('')}
  </div>`;
}

const genreKey = genre => genre?.trim().toLocaleLowerCase(locale) ?? '';

function filters(board = false) {
  const genres = new Map();
  for (const { genre } of state.data.leads) {
    const key = genreKey(genre);
    if (key && !genres.has(key)) genres.set(key, genre.trim());
  }
  const genreChoices = [...genres].sort((a, b) => a[1].localeCompare(b[1], locale));
  if (state.genre && !genres.has(state.genre)) state.genre = '';
  return `<div class="filters">
    <label class="search">${icon('search')}<input id="search" type="search" value="${e(state.search)}" placeholder="${t("Buscar por artista, IPI, sociedade ou contato")}" aria-label="${t("Buscar leads")}"></label>
    ${board ? '' : `<select id="stage-filter" aria-label="${t("Filtrar por etapa")}">${options([['', t("Todas as etapas")], ...translated(stages)], state.stage)}</select>`}
    <select id="tier-filter" aria-label="${t("Filtrar por tier")}">${options([['', t("Todos os tiers")], ...tiers], state.tier)}</select>
    <select id="country-filter" aria-label="${t("Filtrar por país")}">${options([['', t("Todos os países")], ...countries()], state.country)}</select>
    <select id="genre-filter" aria-label="${t("Gênero")}">${options([['', t("Todos os gêneros")], ...genreChoices], state.genre)}</select>
    ${isManager() ? `<select id="rep-filter" aria-label="${t("Filtrar por representante")}">${options([['', t("Todos os representantes")], ...repOptions()], state.rep)}</select>` : ''}
    <select id="icp-filter" aria-label="${t("Filtrar por pontuação ICP")}">${options([['', t("Todas as pontuações")],
      ...Object.entries(icpBands).map(([key, label]) => [key, t(label) + (icpRanges[key] ? ' · ' + icpRanges[key] : '')])], state.icpFilter)}</select>
    <label class="icp-minimum">${t("Nota mínima")} <input id="icp-minimum" type="number" min="0" max="100" step="1" value="${e(state.icpMinimum)}"></label>
    <span id="result-count" class="muted">${artistCount(matching(board).length)}</span>
  </div>`;
}

const icpReasons = lead => JSON.parse(lead.icp_reasons ?? '[]');
const insufficientIcp = lead => icpReasons(lead).includes('insufficient');
const currentIcpScore = lead => lead.icp_pending_revision || insufficientIcp(lead) ? null : lead.icp_score;
const icpBands = { high: 'Alta', medium: 'Média', low: 'Baixa', insufficient: 'Evidência insuficiente', unscored: 'Sem nota' };
const icpRanges = { high: '70–100', medium: '40–69', low: '0–39' };
const icpBand = lead => {
  const score = currentIcpScore(lead);
  return score == null ? insufficientIcp(lead) && !lead.icp_pending_revision ? 'insufficient' : 'unscored'
    : score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
};

function matching(board = false) {
  const query = normalizeSearch(state.search);
  const rows = state.data.leads.filter(l => (!query || [l.name, l.artist, countryName(l.country), l.email, l.phone, l.ipi, l.society].some(value => normalizeSearch(value).includes(query))) &&
    (board || !state.stage || l.stage === state.stage) && (!state.rep || String(l.rep) === state.rep) &&
    (!state.tier || l.tier === state.tier) && (!state.genre || genreKey(l.genre) === state.genre) &&
    (!state.country || marketCode(l.country) === state.country) && (!state.segment || (l.segment ?? 'b2c') === state.segment) &&
    (!state.icpFilter || icpBand(l) === state.icpFilter) &&
    (state.icpMinimum === '' || (currentIcpScore(l) != null && currentIcpScore(l) >= Number(state.icpMinimum))));
  rows.sort((a, b) => (Number(currentIcpScore(a) == null) - Number(currentIcpScore(b) == null)) ||
    (board ? -1 : state.icpSort) * (currentIcpScore(a) - currentIcpScore(b)));
  return rows;
}

function followUps() {
  const today = localCalendarDay();
  const contacts = state.data.leads.filter(lead => lead.next_contact)
    .sort((a, b) => a.next_contact.localeCompare(b.next_contact) || a.id - b.id);
  return `<section class="panel follow-ups"><div class="panel-heading"><div><h2>${t("Próximos contatos")}</h2><p>${t("Lembretes dos artistas com data agendada, começando pelos atrasados.")}</p></div></div>
    ${contacts.length ? `<ul class="due-list">${contacts.map(lead => `<li><button class="text-button follow-up" data-action="detail" data-id="${lead.id}">${icon('calendar')} <span>
      <strong>${e(lead.artist || lead.name)}</strong>${lead.contact_note ? `<small>${e(localized(lead, 'contact_note'))}</small>` : ''}</span>
      <b>${date(lead.next_contact)} ${lead.next_contact < today ? `<span class="pill stage-lost">${t("Atrasado")}</span>` : ''}</b>
    </button></li>`).join('')}</ul>` : empty(t("Nenhum próximo contato agendado. Abra um artista e edite a data para criar um lembrete."))}</section>`;
}

function leads() {
  const actions = isAdmin() ? `<div class="lead-actions">${addLead()}<button class="secondary" data-page="import">${t("Importar leads")}</button></div>` : addLead();
  return title(t("Relacionamento"), isManager() ? t("Leads") : t("Meus leads"), t("Organize os contatos e acompanhe o histórico de cada artista."), actions) +
    segmentSwitch() + (isManager() ? '' : followUps()) + filters() + `<section id="results" class="panel table-panel">${leadResults()}</section>`;
}

function leadResults() {
  const rows = matching();
  if (!rows.length) return empty(t("Nenhum lead encontrado."));
  return `<div class="table-wrap"><table><thead><tr><th>${t("Artista")}</th>
  <th${state.icpSort ? ` aria-sort="${state.icpSort === -1 ? 'descending' : 'ascending'}"` : ''}><button class="text-button" data-action="icp-sort">${t("Pontuação ICP")}${state.icpSort ? state.icpSort === -1 ? ' ↓' : ' ↑' : ''}</button></th>
  <th>${t("País")}</th><th>${t("Etapa")}</th>${isManager() ? `<th>${t("Representante")}</th>` : ''}
  <th>${t("Estimativa")}</th><th>${t("Atualizado em")}</th></tr></thead><tbody>
  ${rows.map(l => `<tr><td><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button>${segmentBadge(l)}${tierBadge(l.tier)}<small>${e(l.artist && l.artist !== l.name ? l.name : l.email)}</small></td><td>${icpBadge(l)}</td><td>${e(countryName(l.country) || '—')}</td><td>${stageBadge(l.stage)}</td>${isManager() ? `<td>${e(repName(l.rep))}</td>` : ''}<td>${money(l.estimate)}</td><td>${date(l.updated.slice(0, 10))}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function funnel() {
  return title(t("Relacionamento"), isManager() ? t("Funil comercial") : t("Meu funil"), t("Acompanhe cada artista da prospecção ao pagamento da comissão."), addLead()) +
    segmentSwitch() + (isManager() ? '' : followUps()) + filters(true) + `<div class="board" id="results" tabindex="0" aria-label="${t("Etapas do funil")}">${boardResults()}</div>`;
}

const canMove = lead => canEdit(lead) && (isAdmin() || (!hasSignedContract(lead.stage) && lead.signing_status !== 'pending'));
const stageOptions = lead => translated(stages.filter(([key]) => isAdmin() || !hasSignedContract(key) || key === lead.stage));
const signedLabel = partner => e(t("Assinado, trazido por {name}", { name: partner }));
const signingBadge = lead => (lead.commission_rep || lead.commission_owner_name) && hasSignedContract(lead.stage)
  ? `<span class="pill stage-signed">${signedLabel(lead.commission_owner_name || repName(lead.commission_rep))}</span>`
  : lead.signing_status === 'pending' ? `<span class="pill stage-verified">${t("Aguardando assinatura")}</span>` : '';
const signingButton = lead => (state.data.user.role === 'partner' || isTeamLead()) && canEdit(lead) && lead.stage === 'splits_confirmed' && lead.signing_status !== 'pending'
  ? `<button class="secondary" data-action="request-signing" data-id="${lead.id}">${t("Enviar para assinatura")}</button>` : '';

function boardResults() {
  const rows = matching(true);
  return stages.map(([stage, label]) => {
    const items = rows.filter(l => l.stage === stage);
    return `<section class="lane"><h2><i class="dot stage-${stage}"></i>${t(label)}<span>${items.length}</span></h2>
      ${items.map(l => `<article class="lead-card"><button class="text-button row-title" data-action="detail" data-id="${l.id}">${e(l.artist || l.name)}</button>${segmentBadge(l)}${tierBadge(l.tier)}
        ${signingBadge(l)}${icpBadge(l)}<small>${e([countryName(l.country), l.genre].filter(Boolean).join(' · ') || t("Sem detalhes"))}</small><strong>${money(l.estimate)}</strong>
        ${canMove(l) ? `<select aria-label="${e(t("Mover {name} para outra etapa", { name: l.artist || l.name }))}" data-move="${l.id}">${options([['', t("Mover para…")], ...stageOptions(l).filter(([id]) => id !== stage)], '')}</select>` : ''}
        ${signingButton(l)}</article>`).join('') || empty(t("Sem leads"))}
    </section>`;
  }).join('');
}

function wallet() {
  const manager = isManager();
  const admin = isAdmin();
  const { recoveries, leads, commissionTotals } = state.data;
  const recoveryHint = admin && !leads.some(lead => hasSignedContract(lead.stage))
    ? t("Disponível quando um lead chegar a Contrato assinado.") : '';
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
  const commissionNote = t("Nos contratos padrão, 80% ficam com o artista, 10% com Kosi e Matt e 10% compõem o pool LatAm. Recebimentos anteriores mantêm sua divisão original.");
  const commissionCell = row => `<b>${money(row.commission)}</b>${row.split?.length ?
    row.split.map(slice => `<small>${roleLabel(slice.role)}${manager ? ' · ' + e(repName(slice.user)) : ''} · ${number.format(slice.rate / 100)}% · ${money(slice.commission)}</small>`).join('') :
    row.rate == null ? '' : `<small>${number.format(row.rate / 100)}%</small>`}`;
  const columns = [t("Artista"), ...(manager ? [t("Comissão de")] : []), t("Valor recuperado / previsto"), t("Comissão"),
    t("Data em que a Handa recebeu"), t("Previsão de pagamento"), t("Status"), t("Pagamento da comissão"), ...(admin ? [t("Ações")] : [])];
  const rowCells = row => row.limited ? [
    `<b>${e(row.artist)}</b>`, row.amount == null ? '—' : money(row.amount), commissionCell(row),
    row.recovered ? date(row.recovered) : '—', row.due ? date(row.due) : '—', row.status ? statusBadge(row.status) : '—',
    row.paid_on ? date(row.paid_on) : '—',
  ] : [
    `<b>${e(row.artist || row.name)}</b>`, ...(manager ? [row.split ? e(t("Pool LatAm")) : e(repName(row.rep))] : []), row.amount == null ? '—' : money(row.amount),
    commissionCell(row),
    date(row.recovered), date(row.due), statusBadge(row.status),
    row.status === 'paid' ? (row.paid_on ? date(row.paid_on) : t("Data não registrada")) +
      (row.payment_reference ? `<small>${t("Ref.:")} ${e(row.payment_reference)}</small>` : '') : '—',
    ...(admin ? [`<button class="text-button" data-action="recovery" data-id="${row.id}">${t("Editar")}</button>`] : []),
  ];
  const rows = [...groups.values()].map(group => group.map(row =>
    `<tr class="earnings-row">${rowCells(row).map((value, i) => `<td><span class="mobile-heading" aria-hidden="true">${columns[i]}</span><span>${value}</span></td>`).join('')}</tr>`).join('')).join('');
  const dueList = (items, fallback) => items.length ? `<ul class="due-list">${items.map(row =>
    `<li>${icon('calendar')} <span><strong>${e(row.artist || row.name)}</strong><small>${date(row.due)}</small></span><b>${money(row.commission)}</b></li>`).join('')}</ul>` : empty(fallback);
  return title(t("Royalties mecânicos"), manager ? t("Recebimentos") : t("Meus ganhos"),
    admin ? t("Registre os valores recuperados e acompanhe os repasses à equipe.") : manager ? t("Acompanhe os recebimentos e repasses à equipe.") : t("Acompanhe suas comissões por artista e os pagamentos previstos."),
    admin ? `<div class="recovery-entry"><button class="primary" data-action="recovery"${recoveryHint ? ` disabled title="${e(recoveryHint)}" aria-describedby="recovery-entry-hint"` : ''}>${icon('plus')} ${t("Registrar recebimento")}</button>
      ${recoveryHint ? `<p id="recovery-entry-hint">${e(recoveryHint)}</p>` : ''}</div>` : '') +
    `<aside class="commission-note">${icon('wallet')} <div><p><strong>${t("Perfil")}:</strong> ${e(roleLabel(state.data.user.role))}</p>
      <p><strong>${t("Remuneração padrão")}:</strong> ${e(rolePay(state.data.user.role))}</p>
      <p><strong>${t("Como sua comissão funciona")}</strong> ${e(commissionNote)}</p></div></aside>` +
    (state.data.signedContracts?.length ? `<section class="panel signed-contracts"><div class="panel-heading"><h2>${t("Contratos assinados")}</h2></div>
      <ul class="due-list">${state.data.signedContracts.map(contract => `<li><span><strong>${e(contract.artist)}</strong><small>${signedLabel(state.data.user.name)}</small></span>
      ${contract.signed_at ? `<time>${date(contract.signed_at.slice(0, 10))}</time>` : ''}</li>`).join('')}</ul></section>` : '') +
    `<div class="grid metrics three">
      ${stat(t("Previsto"), money(sum('expected')), t("Comissão estimada, ainda não recebida"), 'calendar')}
      ${stat(t("A receber"), money(sum('pending')), manager ? t("A Handa recebeu; a comissão ainda não foi paga") : t("A Handa recebeu; sua comissão ainda não foi paga"), 'wallet')}
      ${stat(t("Pago"), money(sum('paid')), t("Comissões já repassadas"), 'check')}
    </div>
    <div class="grid overview wallet"><section class="panel table-panel"><div class="panel-heading"><div><h2>${t("Comissões por artista")}</h2><p>${t("Calculadas sobre o valor recuperado para o artista.")}</p></div></div>
      ${recoveries.length ? `<table class="earnings-table${manager ? ' earnings-manager' : ''}" role="table"><thead><tr>${columns.map(label => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>` :
        empty(manager ? [t("Nenhum recebimento registrado."), recoveryHint].filter(Boolean).join(' ') : t("Você ainda não tem comissões registradas.") + ' ' + commissionNote)}
    </section><section class="panel"><div class="panel-heading"><div><h2>${t("Próximos vencimentos")}</h2><p>${t("Datas informadas no CRM, sem calendário fixo.")}</p></div></div>
      <h3 class="due-heading">${t("Pendente · a receber")}</h3>
      ${dueList(upcoming, t("Nenhum pagamento pendente a vencer."))}
      ${overdue.length ? `<h3 class="overdue-title">${t("Pendentes vencidos")}</h3>${dueList(overdue, '')}` : ''}
      <h3 class="due-heading">${t("Previsto · estimativa")}</h3>
      ${dueList(expected, t("Nenhuma estimativa com data prevista."))}
    </section></div>`;
}

const strategyStatuses = { submitted: 'Enviada', approved: 'Aprovada', rejected: 'Rejeitada' };
function strategyHistory(review = false) {
  return `<section class="panel document-section"><h2>${t("Propostas de estratégia")}</h2>
    ${(state.strategyIdeas ?? []).filter(idea => !review || idea.can_decide || idea.status !== 'submitted').map(idea => `<article class="document-item"><h3>${e(localized(idea, 'title'))} · ${e(countryName(idea.country))}</h3>
      <p>${t("Enviada")} · ${e(idea.submitted_name)} · ${e(roleLabel(idea.submitted_role))} · ${e(at(idea.submitted_at))}</p>
      <p>${e(localized(idea, 'body')).replaceAll('\n', '<br>')}</p>
      ${idea.latam_at ? `<p>${t("Aprovada")} · ${e(idea.latam_name)} · ${roleLabel('admin')} · ${e(at(idea.latam_at))}
        ${idea.latam_note ? ' · ' + e(localized(idea, 'latam_note')) : ''}</p>` : ''}
      ${idea.status !== 'submitted' ? `<p>${t(strategyStatuses[idea.status])} · ${e(idea.decided_name)} · ${e(roleLabel(idea.decided_role))} · ${e(at(idea.decided_at))}
        ${idea.decision_note ? ' · ' + e(localized(idea, 'decision_note')) : ''}</p>` : `<p>${e(t("Aguardando {role}", { role: roleLabel(idea.pending_role) }))}</p>`}
      ${review && idea.can_decide ?
        `<form data-form="strategy-decision" data-id="${e(idea.id)}">
          ${field('note', t("Nota da decisão (opcional)"), '', 'text', 'maxlength="1000"')}
          <div class="lead-actions"><button class="primary" name="status" value="approved">${t("Aprovar")}</button>
          <button class="secondary" name="status" value="rejected">${t("Rejeitar")}</button></div>
          <p class="form-error" role="alert"></p></form>` : ''}
    </article>`).join('') || empty(t("Nenhuma proposta de estratégia."))}</section>`;
}

function strategy() {
  const markets = isTeamLead() ? state.data.markets.filter(code => code === state.data.user.market) : state.data.markets;
  return title(t(state.data.user.role === 'partner' ? "Relacionamento" : "Gestão"), t("Estratégia"), t("Envie ideias e playbooks para aprovação e acompanhe as decisões.")) +
    `<section class="panel document-section"><form data-form="strategy-submit" class="form-grid">
      ${field('title', t("Título"), '', 'text', 'required maxlength="150"')}
      ${select('country', t("País"), countries(markets), state.data.user.market ?? '', 'required')}
      <label class="field wide">${t("Ideia ou playbook")}<textarea name="body" required maxlength="5000" rows="5"></textarea></label>
      <button class="primary">${t("Enviar para aprovação")}</button><p class="form-error" role="alert"></p>
    </form></section>` + strategyHistory();
}

function approvals() {
  const rows = state.data.leads.filter(lead => lead.signing_status === 'pending');
  return title(t("Relacionamento"), t("Aprovações"), t("Revise os contratos enviados para assinatura.")) + strategyHistory(true) + sdrQueue() +
    `<section class="panel"><div class="table-wrap"><table><thead><tr>${[
      "Artista", "Partner", "Estimativa", "Solicitado em", "Ações",
    ].map(label => `<th>${t(label)}</th>`).join('')}</tr></thead><tbody>
    ${rows.map(lead => `<tr><td><button class="text-button" data-action="detail" data-id="${lead.id}">${e(lead.artist || lead.name)}</button></td>
      <td>${e(repName(lead.rep))}</td><td>${money(lead.estimate)}</td><td>${at(lead.signing_requested_at)}</td>
      <td><div class="user-actions"><button class="primary" data-action="approve-signing" data-id="${lead.id}">${t("Aprovar assinatura")}</button>
      <button class="secondary" data-action="reject-signing" data-id="${lead.id}">${t("Rejeitar")}</button></div></td></tr>`).join('')}
    </tbody></table></div>${rows.length ? '' : empty(t("Nenhuma assinatura pendente."))}</section>`;
}

const draftKinds = { first_contact: 'Primeiro contato SDR', follow_up: 'Acompanhamento SDR', reply: 'Resposta SDR' };
const draftStates = { draft: 'Aguardando aprovação', approved: 'Rascunho aprovado', discarded: 'Rascunho descartado',
  superseded: 'Rascunho substituído pela resposta', sent: 'Envio registrado', reply_logged: 'Resposta registrada' };
const replyClasses = { interested: 'Interessado', not_now: 'Agora não', no: 'Não interessado' };
const sdrBase = id => 'sdr/leads/' + id;
const sdrError = '<p class="form-error" role="alert"></p>';
function sdrQueue() {
  return `<section class="panel document-section"><h2>${t("Fila de aprovação SDR")}</h2>
    ${(state.sdrQueue ?? []).map(row => `<p><button class="text-button" data-action="sdr" data-id="${row.lead}">${e(row.name)}</button>
      · ${t(draftKinds[row.kind])} · ${t(draftStates[row.status])} · ${e(row.subject)}</p>`).join('') || empty(t("Nenhum rascunho SDR na fila."))}</section>`;
}
function sdrLeadChoices(query = '') {
  const filter = normalizeSearch(query);
  return [['', t("Selecione um lead")], ...state.data.leads
    .filter(lead => [lead.artist, lead.name].some(name => normalizeSearch(name).includes(filter)))
    .map(lead => [lead.id, lead.artist || lead.name]).sort((a, b) => a[1].localeCompare(b[1], locale))];
}
function sdrPage() {
  return title(t("Relacionamento"), t("Agente SDR"), t("Nada é enviado automaticamente. Revise e aprove cada rascunho.")) +
    `<section class="panel document-section"><form class="form-grid" data-form="sdr-quick">
      <label class="field">${t("Buscar leads")}<input id="sdr-search" type="search"></label>
      ${select('lead', t("Lead"), sdrLeadChoices(), '', 'required')}
      <button class="primary">${t("Gerar primeiro contato")}</button>${sdrError}
    </form></section>` + sdrQueue();
}
async function showSdr(id) {
  const { drafts, contacts, events } = await api(sdrBase(id));
  const active = drafts.some(row => row.kind === 'first_contact' && row.status !== 'discarded');
  const reply = drafts.some(row => row.kind === 'reply');
  const sent = drafts.find(row => row.status === 'sent' && row.kind !== 'reply');
  const followUp = drafts.some(row => row.kind === 'follow_up');
  const form = (kind, label, parent = '', extra = '') => `<form class="form-grid" data-form="sdr-generate" data-id="${id}">
    <input type="hidden" name="kind" value="${kind}"><input type="hidden" name="parent" value="${e(parent)}">
    ${extra}<button class="${kind === 'first_contact' ? 'primary' : 'secondary'}">${t(label)}</button>${sdrError}</form>`;
  const controls = row => {
    const signedBody = [row.body, row.signature].filter(Boolean).join('\n\n');
    if (row.status === 'draft') {
      if (!isManager()) return '';
      return `<form data-form="sdr-decision" data-id="${id}" data-draft="${e(row.id)}">
      ${field('subject', t("Assunto SDR"), row.subject, 'text', 'maxlength="160" required')}
      ${textarea('body', t("Mensagem SDR"), row.body, 5000)}
      <p class="meeting-transcript" data-sdr-signature>${e(row.signature)}</p>
      <div class="lead-actions"><button class="secondary" name="action" value="edit">${t("Salvar edição")}</button>
      <button class="primary" name="action" value="approve">${t("Aprovar e copiar")}</button>
      <button class="secondary" formnovalidate name="action" value="discard">${t("Descartar rascunho")}</button></div>${sdrError}</form>`;
    }
    if (row.status !== 'approved') return '';
    const message = encodeURIComponent(signedBody);
    const email = row.channel === 'email' ? row.destination : row.email;
    const phone = row.channel === 'whatsapp' ? row.destination : row.whatsapp;
    return `<p>${e(row.subject)}</p><p class="meeting-transcript">${e(signedBody)}</p>
      <div class="lead-actions">
        <button type="button" class="primary" data-action="sdr-copy" data-message="${e(row.subject + '\n\n' + signedBody)}">${t("Copiar mensagem")}</button>
        ${/^[1-9]\d{7,14}$/.test(phone ?? '') ? `<a class="secondary" href="https://wa.me/${phone}?text=${e(message)}" target="_blank" rel="noopener noreferrer">${t("Abrir no WhatsApp")}</a>` : ''}
        ${email ? `<a class="secondary" href="${e('mailto:' + encodeURIComponent(email) + '?subject=' + encodeURIComponent(row.subject) + '&body=' + message)}" target="_blank" rel="noopener noreferrer">${t("Abrir no e-mail")}</a>` : ''}
      </div>
      <textarea class="sdr-copy-fallback" aria-label="${t("Mensagem SDR")}" rows="6" readonly hidden></textarea>
      <p class="sdr-copy-status" role="status"></p>
      <form data-form="sdr-decision" data-id="${id}" data-draft="${e(row.id)}">
        <button class="primary" name="action" value="sent">${t("Registrar envio manual")}</button>
        ${isManager() ? `<button class="secondary" name="action" value="discard">${t("Descartar rascunho")}</button>` : ''}${sdrError}</form>`;
  };
  showDialog(t("Agente SDR"), `<div class="form-content">
    <p>${isManager() ? t("Nada é enviado automaticamente. Revise e aprove cada rascunho.") : t("A equipe precisa aprovar o rascunho antes do envio manual.")}</p>
    ${!active ? form('first_contact', 'Gerar primeiro contato') : ''}
    ${sent && !reply && !followUp ? form('follow_up', 'Gerar acompanhamento', sent.id) : ''}
    ${sent && !reply ? form('reply', 'Registrar resposta e criar rascunho', sent.id, select('classification', t("Classificação da resposta"), translated(Object.entries(replyClasses)), 'interested')) : ''}
    ${drafts.map(row => `<section class="document-item" data-sdr-draft="${e(row.id)}"><h3>${t(draftKinds[row.kind])}</h3><p>${t(draftStates[row.status])}
      · ${e(row.language)}${row.classification ? ' · ' + t(replyClasses[row.classification]) : ''}</p>
      ${row.classification === 'interested' ? `<p>${t("Próximo passo sugerido: agendar reunião.")}</p>` : ''}
      ${controls(row)}
      <details><summary>${t("Histórico SDR")}</summary><ul>${events.filter(event => event.draft === row.id).map(event =>
        `<li>${t(({ generated: 'Rascunho gerado', edit: 'Rascunho editado', approve: 'Rascunho aprovado', discard: 'Rascunho descartado',
          superseded: 'Rascunho substituído pela resposta', sent: 'Envio registrado', reply_logged: 'Resposta registrada' })[event.event])} · ${e(at(event.at))}${event.actor ? ' · ' + e(event.actor_name ?? event.actor) : ''}</li>`).join('')}</ul></details></section>`).join('')}
    ${isManager() ? `<section class="document-item"><h3>${t("Contatos profissionais públicos")}</h3>
      <form data-form="sdr-public" data-id="${id}"><button class="secondary">${t("Consultar fontes oficiais")}</button>${sdrError}</form>
      ${contacts.map(row => `<div><p>${e(row.value)} · ${t("Publicado publicamente")} · ${e(date(row.listed_at.slice(0, 10)))}
        · <a href="${e(publicUrl(row.source_url))}" target="_blank" rel="noopener noreferrer">${t("Fonte")}</a></p>
        ${row.confirmed_at ? `<p>${t("Liberado para SDR")}</p>` : `<form data-form="sdr-contact" data-id="${id}" data-contact="${e(row.id)}">
          <button class="secondary">${t("Confirmar para uso no SDR")}</button>${sdrError}</form>`}</div>`).join('')}
    </section>` : ''}</div>`);
}

async function writeSdrClipboard(message) {
  try {
    await navigator.clipboard.writeText(message);
    return true;
  } catch { return false; }
}

async function writeApprovedSdrClipboard(message, approval) {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
  const content = approval.then(approved => {
    if (!approved) throw Error('Approval failed');
    return new Blob([message], { type: 'text/plain' });
  });
  content.catch(() => {});
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': content })]);
    return true;
  } catch { return false; }
}

async function copySdr(button, clipboard = writeSdrClipboard(button.dataset.message)) {
  const draft = button.closest('.document-item');
  const fallback = draft.querySelector('.sdr-copy-fallback');
  const status = draft.querySelector('.sdr-copy-status');
  const message = button.dataset.message;
  let copied = await clipboard;
  if (!copied) {
    fallback.value = message;
    fallback.hidden = false;
    fallback.focus();
    fallback.select();
    try { copied = document.execCommand('copy'); } catch {}
  }
  fallback.hidden = copied;
  if (copied) button.focus();
  const feedback = t(copied ? "Mensagem copiada" : "Não foi possível copiar automaticamente. Copie o texto selecionado.");
  status.textContent = feedback;
  toast(feedback);
}

const reportColumns = {
  funnel: [['stage', 'Etapa', 'stage'], ['entered', 'Entraram'], ['advanced', 'Avançaram'], ['conversion', 'Taxa de conversão', 'percent'], ['days', 'Dias médios na etapa', 'decimal']],
  partners: [['name', 'Partner'], ['leads', 'Leads'], ['contacts', 'Leads contatados'], ['overdue', 'Contatos atrasados'],
    ['conversion', 'Conversão em contrato', 'percent'], ['contracts', 'Contratos assinados'], ['recovered', 'Valor recuperado (US$)', 'money'],
    ['commission', 'Comissão (US$)', 'money'], ['days', 'Dias médios até assinatura', 'decimal'], ['approvalRate', 'Taxa de aprovação', 'percent'],
    ['approvalDays', 'Dias médios até aprovação', 'decimal']],
  leads: [['name', 'Nome completo'], ['artist', 'Nome artístico'], ['email', 'E-mail'], ['phone', 'Telefone'], ['country', 'País'],
    ['segment', 'Segmento'], ['business_type', 'Tipo de empresa'],
    ['ipi', 'IPI'], ['society', 'Sociedade de gestão coletiva'], ['stage', 'Etapa', 'stage'], ['tier', 'Tier'],
    ['spreadsheet_rank', 'Classificação na planilha'], ['rep', 'Responsável', 'owner'], ['estimate', 'Estimativa', 'money'],
    ['next_contact', 'Próximo contato', 'date'], ['source', 'Origem'], ['created', 'Cadastrado em', 'date']],
  recoveries: [['artist', 'Artista'], ['segment', 'Segmento'], ['rep', 'Comissão de', 'owner'], ['amount', 'Valor recuperado / previsto', 'money'],
    ['commission', 'Comissão (US$)', 'money'], ['status', 'Status', 'status'], ['recovered', 'Data em que a Handa recebeu', 'date'],
    ['due', 'Previsão de pagamento', 'date'], ['paid_on', 'Data do pagamento da comissão', 'date'], ['payment_reference', 'Referência da transação']],
};
const reportValue = (value, format) => value == null ? '' :
  format === 'money' ? amountFormat.format(value / 100) :
  format === 'percent' ? number.format(Math.round(value * 1000) / 10) + '%' :
  format === 'decimal' ? number.format(Math.round(value * 10) / 10) :
  format === 'stage' ? t(names[value]) : format === 'status' ? t(Object.fromEntries(statuses)[value]) :
  format === 'date' ? dateEntry(saoPauloDate(value)) : format === 'owner' ? repName(value) : value;

function reportRows(group) {
  if (group === 'funnel') return state.report.conversion;
  if (group !== 'partners') return state.report[group];
  const { key = 'contracts', direction = -1 } = state.reportSort ?? {};
  return [...state.report.partners].sort((left, right) => {
    const a = left[key], b = right[key];
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    return direction * (typeof a === 'string' ? a.localeCompare(b, locale) : a - b) || left.name.localeCompare(right.name, locale);
  });
}

function reportTable(group, label, caption) {
  const sort = state.reportSort ?? { key: 'contracts', direction: -1 };
  return `<section class="panel report-section"><div class="panel-heading"><div><h2>${label}</h2><p>${caption}</p></div>
    <button class="secondary" data-action="report-export" data-id="${group}">${t("Exportar CSV")}</button></div>
    <div class="table-wrap" tabindex="0" aria-label="${e(label)}"><table class="report-table"><thead><tr>
      ${reportColumns[group].map(([key, heading]) => group === 'partners'
        ? `<th scope="col"${sort.key === key ? ` aria-sort="${sort.direction === 1 ? 'ascending' : 'descending'}"` : ''}><button class="text-button" data-action="report-sort" data-id="${key}">${t(heading)}${sort.key === key ? sort.direction === 1 ? ' ↑' : ' ↓' : ''}</button></th>`
        : `<th scope="col">${t(heading)}</th>`).join('')}</tr></thead><tbody>
      ${reportRows(group).map(row => `<tr>${reportColumns[group].map(([key, , format]) => `<td>${e(reportValue(row[key], format) || (row[key] === 0 ? 0 : '—'))}</td>`).join('')}</tr>`).join('')}
    </tbody></table></div>${reportRows(group).length ? '' : empty(t("Nenhum dado para os filtros selecionados."))}</section>`;
}

function reports() {
  const f = state.reportFilters ?? {};
  return title(t("Gestão de direitos musicais"), t("Relatórios"), t("Acompanhe a conversão do funil e o desempenho dos Partners."),
    `<button class="secondary" data-action="report-print">${t("Imprimir / salvar PDF")}</button>`) +
    `<form data-form="report-filters" class="panel report-filters">
      ${dateField('from', t("Início do período"), f.from)}
      ${dateField('to', t("Fim do período"), f.to)}
      ${select('partner', t("Partner"), [['', t("Todos os Partners")], ...state.data.reps.filter(row => row.role !== 'team_lead').map(row => [row.id, row.name])], f.partner ?? '')}
      ${select('tier', t("Tier"), [['', t("Todos os tiers")], ...tiers], f.tier ?? '')}
      ${select('country', t("País"), [['', t("Todos os países")], ...countries()], f.country ?? '')}
      ${select('segment', t("Segmento"), segmentChoices(), f.segment ?? '')}
      <button class="primary">${t("Aplicar filtros")}</button><p class="form-error" role="alert"></p></form>
      <p class="report-period">${e([f.from && dateEntry(f.from), f.to && dateEntry(f.to), f.partner && repName(Number(f.partner)), f.tier && tierName(f.tier)].filter(Boolean).join(' · ') || t("Todo o período · Todos os Partners"))}</p>
      <div class="report-exports"><button class="secondary" data-action="report-export" data-id="leads">${t("Exportar leads")}</button>
      <button class="secondary" data-action="report-export" data-id="recoveries">${t("Exportar recebimentos")}</button></div>` +
    reportTable('funnel', t("Conversão por etapa"), t("Leads que entraram pela primeira vez no período. Avanços incluem etapas puladas; o tempo médio usa etapas concluídas.")) +
    reportTable('partners', t("Ranking de Partners"), t("Contratos, contatos e recebimentos no período; vencimentos consideram os lembretes atuais."));
}

async function loadReport(filters = {}) {
  state.report = await api('reports?' + new URLSearchParams(filters));
  state.reportFilters = filters;
}

const performanceMetrics = [['leads', 'Leads', 'number'], ['conversion', 'Conversão', 'percent'],
  ['contracts', 'Contratos assinados', 'number'], ['days', 'Dias até a assinatura', 'days'],
  ['overdue', 'Contatos atrasados', 'number'], ['recovered', 'Valor recuperado (US$)', 'money'],
  ['commission', 'Comissão (US$)', 'money'], ['icp', 'ICP médio dos leads próprios', 'days']];
const performanceValue = (value, format) => value == null ? '—' : format === 'percent'
  ? new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(value)
  : format === 'money' ? 'US$\u00a0' + amountFormat.format(value / 100) : new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);
function performanceColumns() {
  const { partners } = state.performance;
  const comparison = state.performanceComparison ?? partners.slice(0, 4).map(row => row.id);
  return { comparison, selected: partners.filter(row => comparison.includes(row.id)) };
}
function applyPerformance(result, filters = {}) {
  if (result.country !== state.performance?.country) state.performanceComparison = null;
  else if (state.performanceComparison) {
    const eligible = new Set(result.partners.map(row => row.id));
    const selected = state.performanceComparison.filter(id => eligible.has(id));
    state.performanceComparison = selected.length ? selected : null;
  }
  state.performance = result;
  const { from, to, segment } = filters;
  state.performanceFilters = Object.fromEntries(Object.entries({ from, to, segment, country: result.country }).filter(([, value]) => value));
}
function performance() {
  if (!isManager()) return partnerPerformance();
  const { country, partners } = state.performance;
  const f = state.performanceFilters ?? {};
  const { comparison, selected } = performanceColumns();
  const perfTable = (metrics, rows) => `<div class="table-wrap" tabindex="0"><table>
    <thead><tr><th scope="col">${t("Indicador")}</th>${rows.map(row => `<th scope="col">${e(row.name)}</th>`).join('')}</tr></thead>
    <tbody>${metrics.map(([key, label, format]) => `<tr><th scope="row">${t(label)}</th>${rows.map(row => `<td>${e(performanceValue(row?.[key], format))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  return title(t("Área de trabalho"), t("Performance"), t("Compare resultados dos Partners por país e período."),
    country ? `<button class="secondary" data-action="performance-export">${t("Exportar CSV")}</button>` : '') +
    (country ? `<form data-form="performance-filters" class="panel report-filters">
      ${dateField('from', t("Início do período"), f.from)}
      ${dateField('to', t("Fim do período"), f.to)}
      ${select('country', t("País"), countries(state.data.markets), country, 'required')}
      ${select('segment', t("Segmento"), segmentChoices(), f.segment ?? '')}
      <button class="primary">${t("Aplicar filtros")}</button><p class="form-error" role="alert"></p></form>` : '') +
    (partners.length > 1 ? `<form data-form="performance-compare" class="panel document-section">
      <h2>${t("Comparar de 2 a 4 Partners")}</h2><div class="form-grid">${partners.map(row =>
        `<label><input type="checkbox" name="partner" value="${row.id}" ${comparison.includes(row.id) ? 'checked' : ''}> ${e(row.name)}</label>`).join('')}</div>
      <button class="secondary">${t("Comparar")}</button><p class="form-error" role="alert"></p></form>` : '') +
    `<section class="panel document-section">${selected.length ? perfTable(performanceMetrics, selected) : empty(t("Nenhum registro."))}</section>
    <section class="panel document-section"><h2>${t("Conversão por etapa")}</h2>
      <div class="table-wrap" tabindex="0"><table><thead><tr><th>${t("Etapa")}</th>${selected.map(row => `<th>${e(row.name)}</th>`).join('')}</tr></thead>
      <tbody>${stages.map(([stage, label]) => `<tr><th scope="row">${t(label)}</th>${selected.map(row =>
        `<td>${e(performanceValue(row.stages.find(item => item.stage === stage)?.conversion, 'percent'))}</td>`).join('')}</tr>`).join('')}</tbody></table></div></section>
    <section class="panel document-section"><h2>${t("Tendência mensal")}</h2>
      <div class="table-wrap" tabindex="0"><table><thead><tr>${['Partner', 'Mês', 'Leads', 'Contratos assinados', 'Valor recuperado (US$)', 'Comissão (US$)'].map(label => `<th>${t(label)}</th>`).join('')}</tr></thead>
      <tbody>${selected.flatMap(row => row.months.map(month => `<tr><td>${e(row.name)}</td><td>${e(month.month)}</td>
        <td>${e(month.leads)}</td><td>${e(month.contracts)}</td><td>${money(month.recovered)}</td><td>${money(month.commission)}</td></tr>`)).join('')}</tbody></table></div></section>`;
}

function partnerPerformance() {
  const { conversion, closing, contacted, leads } = state.performance;
  const table = (heading, columns, rows) => `<section class="panel document-section"><h2>${t(heading)}</h2>
    <div class="table-wrap"><table><thead><tr>${columns.map(label => `<th scope="col">${t(label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([label, ...cells]) => `<tr><th scope="row">${e(label)}</th>${cells.map(cell => `<td>${e(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    ${rows.length ? '' : empty(t("Nenhum lead encontrado."))}</section>`;
  return title(t("Área de trabalho"), t("Performance"), t("Acompanhe a conversão e os contatos dos seus próprios leads.")) +
    `<section class="panel document-section"><h2>${t("Conversão em contrato")}</h2><p>${performanceValue(closing, 'percent')}</p></section>` +
    table("Conversão por etapa", ["Etapa", "Entraram", "Avançaram", "Conversão"], conversion.map(row =>
      [t(names[row.stage]), number.format(row.entered), number.format(row.advanced), performanceValue(row.conversion, 'percent')])) +
    table("Leads contatados", ["Período", "Leads"], [["Hoje", 'day'], ["Semana atual", 'week'], ["Mês atual", 'month'], ["Semestre atual", 'semester']]
      .map(([label, period]) => [t(label), number.format(contacted[period])])) +
    table("Contatos por lead", ["Lead", "Contatos registrados"], leads.map(lead => [lead.name, number.format(lead.contacts)]));
}

function downloadCsv(filename, rows) {
  const url = URL.createObjectURL(new Blob([csvText(rows, locale)], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function importPage() {
  const draft = state.importDraft;
  const preview = draft?.preview;
  const result = state.importResult;
  const columns = [['line', 'Linha'], ['artist', 'Artista'], ['status', 'Resultado'], ['error', 'Validação']];
  const statusLabels = { imported: 'Importado', updated: 'Atualizado', skipped: 'Ignorado', failed: 'Falhou' };
  const summary = sheet => `<div class="import-totals">${Object.entries(sheet.totals).map(([key, count]) => `<span>${t(statusLabels[key])}: <b>${count}</b></span>`).join('')}</div>`;
  const table = (sheet, raw = false) => `<div class="table-wrap" tabindex="0" aria-label="${t("Resultado")}"><table>
    <thead><tr>${columns.map(([, label]) => `<th scope="col">${t(label)}</th>`).join('')}
      ${raw ? sheet.headers.map(label => `<th scope="col">${e(label || '—')}</th>`).join('') : ''}</tr></thead>
    <tbody>${sheet.results.map(row => `<tr>${columns.map(([key]) => `<td>${key === 'status' ? t(statusLabels[row.status]) : e(row[key] || '—')}</td>`).join('')}
      ${raw ? sheet.headers.map((_, i) => `<td>${e(row.values?.[i] || '—')}</td>`).join('') : ''}</tr>`).join('')}</tbody></table></div>`;
  return title(t("Relacionamento"), t("Importar leads"), t("Importe uma planilha CSV ou Excel sem substituir o cadastro manual."),
    `<button class="secondary" data-action="import-template">${t("Baixar modelo CSV")}</button>`) +
    `<form class="panel import-form" data-form="import-file">
      ${field('file', t("Arquivo CSV ou XLSX"), '', 'file', 'accept=".csv,.xlsx" required')}
      <button class="primary">${t("Carregar arquivo")}</button><p class="form-error" role="alert"></p></form>` +
    (preview ? `<section class="panel import-panel"><div class="panel-heading"><div><h2>${t("Mapeamento de colunas")}</h2><p>${e(preview.name)}</p></div></div>
      <form data-form="import-preview" class="import-form">
        <div class="form-grid">
          ${select('rep', t("Partner padrão"), repOptions(), draft.rep)}
          ${select('tier', t("Tier padrão"), [['', '—'], ...tiers], draft.tier)}
          ${select('policy', t("Duplicatas"), [['skip', t("Ignorar duplicatas")], ['update', t("Atualizar duplicatas")]], draft.policy)}
        </div><details open><summary>${t("Colunas do arquivo")}</summary><div class="form-grid import-mapping">
        ${preview.fields.map(([key, label]) => select('map_' + key, t(label),
          [['', t("Não importar")], ...preview.headers.map((name, i) => [i, name || String(i + 1)])], preview.mapping[key] ?? '')).join('')}
        </div></details>
        <div class="lead-actions"><button class="secondary">${t("Atualizar prévia")}</button>
          <button class="primary" type="button" data-action="import-commit"${preview.totals.imported + preview.totals.updated ? '' : ' disabled'}>${t("Importar linhas válidas")}</button></div>
        <p class="form-error" role="alert"></p>
      </form></section>
      <section class="panel import-panel"><div class="panel-heading"><div><h2>${t("Prévia: primeiras 10 linhas")}</h2>
        <p>${t("A validação é feita em todo o arquivo. As alterações só são salvas após a confirmação.")}</p></div></div>
        ${summary(preview)}${table(preview, true)}</section>` : '') +
    (result ? `<section class="panel import-panel"><div class="panel-heading"><h2>${t("Resultado da importação")}</h2></div>
      ${summary(result)}${table(result)}</section>` : '');
}

const rateFields = [['crm_partner', 'Fechamento CRM: Partner (%)'], ['crm_team_override', 'Fechamento CRM por Partner: Team Lead (%)'],
  ['team_close', 'Fechamento CRM por Team Lead: Team Lead (%)'], ['sourced_partner', 'Lead próprio: Partner (%)'],
  ['sourced_team_override', 'Lead próprio: Team Lead (%)']];
const originOptions = () => [['handa', t("Indicado pela Handa")], ['partner', t("Trazido pelo Partner")]];
const usPotentialOptions = () => [['', t("Não definido")], ['low', t("Baixo")], ['medium', t("Médio")], ['high', t("Alto")]];
const publishingOptions = () => [['', t("Não definido")], ['self', t("Direitos do artista")],
  ['independent', t("Editora independente")], ['major', t("Grande editora")]];
const growthOptions = () => [['', t("Não definido")], ['declining', t("Em queda")], ['stable', t("Estável")], ['growing', t("Em crescimento")]];
const icpLabels = { usAudience: 'Público nos EUA', streaming: 'Audiência nas plataformas', catalog: 'Catálogo musical',
  roster: 'Artistas no catálogo', distribution: 'Mercados de distribuição', latam: 'Mercado na América Latina',
  ownership: 'Titularidade editorial', growth: 'Crescimento recente', tier: 'Tier', insufficient: 'Dados insuficientes',
  out_of_icp: 'Fora do ICP: nome na lista de bloqueio ou vínculo ativo com major' };
const icpReasonLabel = reason => Object.hasOwn(icpLabels, reason) ? t(icpLabels[reason]) : reason;
const icpReasonText = lead => (lead.localized?.locale === locale ? lead.localized.icp_reasons ?? icpReasons(lead) : icpReasons(lead))
  .map(icpReasonLabel).join(' · ');
const icpEvidenceFields = {
  youtubeViews: 'Visualizações no YouTube', spotifyMonthlyListeners: 'Ouvintes mensais no Spotify',
  usListeners: 'Ouvintes nos EUA', usShareBps: 'Parcela do público nos EUA (%)', usPotential: 'Potencial nos EUA',
  catalogTracks: 'Número de faixas no catálogo', catalogAgeYears: 'Ano do primeiro lançamento',
  publishingOwnership: 'Titularidade editorial', audienceGrowth: 'Crescimento recente', tier: 'Tier',
  spreadsheetRank: 'Classificação na planilha',
};
function icpEvidenceText(evidence, agent = false) {
  if (!evidence) return [];
  const confidence = t("Confiança") + ': ' + t(icpBands[evidence.confidence]) + ' (' + evidence.coverage + '%)';
  return [confidence, ...(evidence.missing.length ? [t(agent ? "Sem dados para pontuar" : "O que verificar") + ': ' +
    evidence.missing.map(key => t(icpEvidenceFields[key] ?? icpLabels[key])).join(', ')] : [])];
}

function icpBadge(lead) {
  const band = icpBand(lead);
  const score = lead.icp_pending_revision && lead.icp_pending_revision !== 'formula' && !insufficientIcp(lead)
    ? lead.icp_score : currentIcpScore(lead);
  const text = lead.icp_pending_revision ? (score != null ? `${score}/100` : t("Sem nota"))
    : (score != null ? `${score}/100 · ` : '') + t(icpBands[band]);
  const tooltip = [icpReasonText(lead), ...icpEvidenceText(JSON.parse(lead.icp_evidence ?? 'null'))].filter(Boolean).join(' · ');
  const label = [`${t("Pontuação ICP")}: ${text}`, tooltip].filter(Boolean).join(' · ');
  return `<span class="pill icp-${band}" role="group" tabindex="0"${tooltip ? ` title="${e(tooltip)}"` : ''} aria-label="${e(label)}">${e(text)}</span>` +
    (lead.icp_pending_revision ? `<small>${t("Pontuação desatualizada")}</small>` : '');
}

const prospectNumbers = ['youtube_views', 'spotify_monthly_listeners', 'us_listeners', 'us_share_bps', 'tracks', 'catalog_start_year'];
const verificationSources = { youtube: 'YouTube', spotify: 'Spotify', musicbrainz: 'MusicBrainz', wikidata: 'Wikidata', lastfm: 'Last.fm', bandsintown: 'Bandsintown', public_contacts: 'Contatos profissionais públicos' };
const verificationFields = { artist_country: 'País do artista', youtube_views: 'Visualizações no YouTube', youtube_subscribers: 'Inscritos no YouTube',
  spotify_followers: 'Seguidores no Spotify', spotify_popularity: 'Popularidade no Spotify', spotify_genres: 'Gêneros no Spotify',
  musicbrainz_releases: 'Lançamentos no MusicBrainz', musicbrainz_songwriting_credits: 'Créditos de composição no MusicBrainz',
  catalog_start_year: 'Ano do primeiro lançamento', lastfm_listeners: 'Ouvintes no Last.fm',
  company_country: 'Mercado na América Latina', catalog_release_count: 'Lançamentos no catálogo', official_website: 'Site oficial', genre: 'Gênero musical',
  publisher_youtube: 'Canal da editora no YouTube', publisher_work_count: 'Obras vinculadas à editora',
  us_events: 'Shows futuros nos EUA', us_potential: 'Potencial nos EUA' };
const verificationStates = { queued: 'Na fila', running: 'Em andamento', verified: 'Verificado pelo agente',
  not_applicable: 'Não se aplica (produtor)',
  ambiguous: 'Identidade ambígua', unavailable: 'Nenhum dado verificado', error: 'Erro na fonte', deferred: 'Limite diário atingido' };
function verificationView(data, history = false, producer = false) {
  const jobs = producer ? [{ source: 'youtube', status: 'not_applicable' }, ...(data?.jobs ?? []).filter(job => job.source !== 'youtube')] : data?.jobs;
  const rows = (data?.evidence ?? []).filter(row => row.field !== 'musicbrainz_rights' && !row.field.startsWith('artist_player_'));
  const latest = new Map();
  for (const row of rows) {
    const key = row.source + ':' + row.field;
    if (!latest.has(key)) latest.set(key, row);
  }
  const entries = signals => signals.map(row => {
    const url = publicUrl(row.url);
    const source = row.source === 'spreadsheet' ? t("Planilha de prospecção") :
      row.source === 'public_reference' ? t("Fonte pública") : verificationSources[row.source] ?? row.source;
    const label = Object.hasOwn(verificationFields, row.field) ? t(verificationFields[row.field]) : row.field;
    const value = row.value == null ? t("Não definido") : typeof row.value === 'number' ? number.format(row.value) :
      row.field === 'us_potential' ? Object.fromEntries(usPotentialOptions())[row.value] : row.value;
    const method = row.method === 'imported' ? t("Importado da planilha") : row.method === 'listed' ? t("Publicado publicamente") :
      row.method === 'estimated' ? t("Estimado pelo agente") : t("Verificado pelo agente");
    return `<li><strong>${e(label)}:</strong> ${e(value)} · ${method}
      · ${url ? `<a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(source)}</a>` : e(source)} · ${e(at(row.verified_at))}</li>`;
  }).join('');
  return `<section class="verification-signals"><h3>${t("Status da verificação")}</h3>
    ${jobs?.length ? `<ul>${jobs.map(job => `<li>${e(verificationSources[job.source])}: ${t(verificationStates[job.status])}</li>`).join('')}</ul>` : ''}
    ${rows.length ? `<ul>${entries([...latest.values()])}</ul>` : `<p>${t("Sem evidências verificadas")}</p>`}
    ${history && rows.length > latest.size ? `<details><summary>${t("Histórico de verificações")}</summary><ul>${entries(rows)}</ul></details>` : ''}
    </section>`;
}

function royaltySignals(subject, verification) {
  const record = verification?.evidence?.find(row => row.source === 'musicbrainz' && row.field === 'musicbrainz_rights');
  const { ipis, isnis, worksWithoutIswc } = record?.value ?? {};
  const manualIpis = new Set(String(subject.ipi ?? '').match(/\d{11}/g) ?? []);
  const flags = [];
  if (Array.isArray(ipis)) {
    if (!manualIpis.size && !subject.ipi && !ipis.length) flags.push(t("IPI não encontrado"));
    if (manualIpis.size && !ipis.some(value => manualIpis.has(value))) flags.push(t("IPI não vinculado no MusicBrainz"));
  }
  if (worksWithoutIswc > 0) flags.push(t("Obras sem ISWC no MusicBrainz: {count}", { count: number.format(worksWithoutIswc) }));
  const links = [
    ['ECADnet', 'https://ecadnet.ecad.org.br/'],
    ['ISWC-Net', 'https://iswcnet.cisac.org/'],
    ['The MLC Public Search', 'https://portal.themlc.com/search'],
  ];
  const source = publicUrl(record?.url);
  return `<section class="verification-signals"><h3>${t("Sinais de recuperação de royalties")}</h3>
    ${ipis?.length ? `<p><strong>IPI/CAE (MusicBrainz):</strong> ${e(ipis.join(', '))}</p>` : ''}
    ${isnis?.length ? `<p><strong>ISNI (MusicBrainz):</strong> ${e(isnis.join(', '))}</p>` : ''}
    ${flags.length ? `<ul>${flags.map(flag => `<li>${e(flag)}</li>`).join('')}</ul>` : ''}
    ${source ? `<p><a href="${e(source)}" target="_blank" rel="noopener noreferrer">MusicBrainz</a> · ${e(at(record.verified_at))}</p>` : ''}
    <p>${t("Lacunas no MusicBrainz não comprovam ausência de registro e não alteram a nota ICP.")}</p>
    <div class="lead-actions">${links.map(([label, href]) => `<a class="secondary" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`).join('')}</div></section>`;
}

function bdrChat() {
  const chat = state.bdrChat ?? { turns: [], candidates: [] };
  const result = chat.result;
  return `<section class="panel document-section verification-chat"><h2>${t("Chat com o agente BDR")}</h2>
    <p>${t("Digite o nome artístico público para verificar sinais e avaliar o potencial. Não informe dados pessoais.")}</p>
    <ol aria-live="polite">${chat.turns.map(turn => `<li><strong>${e(turn.name)}</strong> · ${e(countryName(turn.country))}
      <p>${e(t("Perfis encontrados: {count}", { count: turn.count }))}</p></li>`).join('')}</ol>
    ${!result && chat.candidates.length ? `<p>${t("Confirme qual perfil pertence ao artista antes da avaliação.")}</p>
      <div class="bdr-profile-cards">${chat.candidates.map((row, i) => {
        const thumbnail = publicUrl(row.thumbnail), link = publicUrl(row.url);
        return `<form class="bdr-profile-card" data-form="bdr-chat-select" data-id="${i}">
          ${thumbnail ? `<img src="${e(thumbnail)}" alt="" width="48" height="48" loading="lazy" referrerpolicy="no-referrer">` : ''}
          <div><strong>${e(row.name)}</strong>
            ${Number.isSafeInteger(row.subscribers) ? `<p>${e(t("{count} inscritos", { count: new Intl.NumberFormat(locale).format(row.subscribers) }))}</p>` : ''}
            ${row.detail ? `<p>${e(row.detail)}</p>` : ''}
            ${link ? `<a href="${e(link)}" target="_blank" rel="noopener noreferrer">${e(verificationSources[row.source])}</a>` : ''}
            <div><button class="primary">${t("É este artista")}</button></div><p class="form-error" role="alert"></p></div>
        </form>`;
      }).join('')}</div>
      <form data-form="bdr-chat-dismiss"><button class="secondary">${t("Nenhum destes")}</button><p class="form-error" role="alert"></p></form>` : ''}
    ${chat.dismissed ? `<p role="status">${t("Nenhum perfil confirmado. Tente outro nome artístico.")}</p>` : ''}
    ${chat.failedSources?.length ? `<p>${t("Fonte de verificação indisponível.")} ${e(chat.failedSources.map(source => verificationSources[source]).join(', '))}</p>` : ''}
    ${chat.quotaSources?.length ? `<p>${t("Cota diária esgotada.")} ${e(chat.quotaSources.map(source => verificationSources[source]).join(', '))}</p>` : ''}
    ${result ? `<article class="bdr-chat-result" aria-label="${t("Resposta do agente BDR")}"><h3>${t("Resposta do agente BDR")} · ${e(result.draft.artist)}</h3>${assessmentResult(result.evaluation, true)}
      ${verificationView({ evidence: result.evidence })}
      ${result.evidence?.some(row => row.source === 'musicbrainz' && row.field === 'musicbrainz_rights')
        ? royaltySignals(result.draft, { evidence: result.evidence }) :
          `<h4>${t("Sinais de recuperação de royalties")}</h4><p>${t("Sem evidências verificadas")}</p>`}
      <div class="detail-actions">${result.created ? `<p>${t("Lead salvo.")}</p>` :
        `<button class="primary" data-action="bdr-chat-create">${t("Adicionar ao pipeline")}</button>`}
      ${result.evaluation.reasons?.includes('out_of_icp') ? '' : result.suggested ? `<p>${t("Sugestão enviada para revisão.")}</p>` :
        `<button class="secondary" data-action="bdr-chat-suggest">${t("Enviar para Sugestões BDR")}</button>`}
      ${isManager() && !result.created ? `<button class="secondary" data-action="bdr-chat-exclude">${t("Excluir")}</button>` : ''}</div></article>` : ''}
    <form data-form="bdr-chat-search"><div class="form-grid">
      ${field('name', t("Nome artístico"), '', 'text', 'maxlength="100" required')}
      ${select('country', t("País"), [['', t("Selecione")], ...countries(state.data.markets)], chat.turns.at(-1)?.country ?? '', 'required')}
    </div><button class="primary">${t("Buscar artista")}</button><p class="form-error" role="alert"></p></form>
    ${chat.turns.length || chat.dismissed ? `<form data-form="bdr-chat-clear"><button class="secondary">${t("Limpar chat")}</button>
      <p class="form-error" role="alert"></p></form>` : ''}</section>`;
}
function prospecting() {
  const draft = state.prospectDraft ?? {};
  return title(t("Agentes"), t("Agente BDR"), t("Assistente de prospecção")) + bdrChat() +
    `<details class="panel document-section" ${state.prospectResult ? 'open' : ''}><summary>${t("Avaliação manual")}</summary>
    <p>${t("Avalie um artista por sinais públicos. Não informe nomes, contatos, links ou contratos.")}</p>
    <form data-form="prospect"><div class="form-grid">
      ${select('tier', t("Tier"), [['', t("Não definido")], ...tiers], draft.tier ?? '')}
      ${field('genre', t("Gênero musical"), draft.genre, 'text', 'maxlength="60"')}
      ${select('country', t("País"), [['', t("Selecione")], ...countries(state.data.markets)], draft.country ?? '', 'required')}
      ${audienceFields.map(([key, label]) => field(key, t(label), draft[key], 'number', key === 'us_share_bps' ? 'min="0" max="100" step="0.01"' : 'min="0" step="1"')).join('')}
      ${field('tracks', t("Número de faixas no catálogo"), draft.tracks, 'number', 'min="0" max="1000000" step="1"')}
      ${field('catalog_start_year', t("Ano do primeiro lançamento"), draft.catalog_start_year, 'number', 'min="1900" step="1"')}
      ${select('us_potential', t("Potencial nos EUA"), usPotentialOptions(), draft.us_potential ?? '')}
      ${select('publishing_ownership', t("Titularidade editorial"), publishingOptions(), draft.publishing_ownership ?? '')}
      ${select('audience_growth', t("Crescimento recente"), growthOptions(), draft.audience_growth ?? '')}
    </div><button class="primary">${t("Avaliar potencial")}</button><p class="form-error" role="alert"></p></form>
    ${state.prospectResult ? `<div role="status">${assessmentResult(state.prospectResult)}
      ${['low', 'insufficient'].includes(state.prospectResult.verdict) ? `<p>${t("Verifique os sinais antes do contato. Você ainda pode adicionar o artista.")}</p>` : ''}
      <button class="secondary" data-action="prospect-create">${t("Adicionar ao pipeline")}</button></div>` : ''}
  </details>` + (isManager() ? bdrQueue() : '');
}

function bdrQueue() {
  const rows = (state.bdr ?? []).filter(row => !state.bdrSegment || (row.payload.segment ?? 'b2c') === state.bdrSegment);
  const discarded = state.bdrStatus === 'dismissed';
  return `<section class="panel document-section"><h2>${t("Sugestões BDR")}</h2>
    ${isAdmin() ? `<details class="optional-fields"><summary>${t("Importar sugestões")} (JSON/CSV)</summary><form data-form="bdr-ingest" class="form-grid">
      <label class="field">${t("Arquivo JSON ou CSV")}<input type="file" name="file" accept=".json,.csv" required></label>
      <button class="primary">${t("Importar sugestões")}</button><p class="form-error" role="alert"></p>
    </form></details>` : ''}
    ${state.bdrSummary ? `<p role="status">${e(t("Importadas: {queued} · Duplicadas: {duplicate} · Inválidas: {invalid}", state.bdrSummary))} · <code>${e(state.bdrSummary.runId)}</code></p>
      ${state.bdrSummary.items.filter(row => row.reason).map(row => `<small>${e(t("Linha {line}: {reason}", { line: row.row, reason: t(row.reason) }))}</small>`).join(' ')}` : ''}
    <div class="form-grid">${select('bdr-country', t("País"), [['', t("Todos os países")], ...countries()], state.bdrCountry ?? '', 'id="bdr-country"')}</div>
    ${segmentSwitch(state.bdrSegment ?? '', 'filter-bdr-segment', [['', t("Todos")], ...segments])}
    ${segmentSwitch(discarded ? 'dismissed' : 'pending', 'filter-bdr-status', [['pending', t("Pendentes")], ['dismissed', t("Descartados")]])}
    ${rows.map(row => discarded ? `<article class="bdr-item"><h3>${e(row.payload.artist ?? row.payload.name)}</h3>
      <p>${e(countryName(row.country))} · ${e(t(row.decision_reason ?? ''))}</p>
      <form data-form="bdr-restore" data-id="${e(row.id)}"><button class="secondary">${t("Restaurar")}</button><p class="form-error" role="alert"></p></form>
    </article>` : `<article class="bdr-item"><h3>${e(row.payload.artist ?? row.payload.name)}</h3>${segmentBadge(row.payload)}
      ${row.payload.publisher_profile ? `<span class="pill">${e(t(publisherProfiles[row.payload.publisher_profile]))}</span>` : ''}
      ${row.payload.global_subpublishing === 'none' ? `<span class="pill">${t("Sem subedição global")}</span>` : ''}
      ${row.priority?.recovery ? `<span class="pill">${t("Prioridade: recuperação")}</span>` : ''}
      <p>${e([countryName(row.country), row.payload.city, row.payload.genre].filter(Boolean).join(' · '))}</p>
      ${assessmentResult(row.evaluation, true)}${verificationView(row.verification)}
      ${royaltySignals(row.payload, row.verification)}
      ${bdrSources(row.payload)}
      <form data-form="bdr-approve" data-id="${e(row.id)}" class="form-grid">
        ${row.referring_partner_active ?
          `<p>${t("Partner")}: ${e(state.data.reps.find(rep => rep.id === row.payload.referring_partner)?.name ?? '—')}</p>` :
          select('rep', t("Partner"), [['', t(row.payload.referring_partner == null ? "Sem Partner" : "Selecione")],
            ...state.data.reps.filter(rep => rep.role !== 'team_lead' && (row.payload.referring_partner == null ||
              (rep.active && rep.id !== row.payload.referring_partner))).map(rep => [rep.id, rep.name])],
            '', row.payload.referring_partner == null ? '' : 'required')}
        <button class="primary" ${row.explanation_pending ? 'disabled' : ''}>${t("Aprovar como lead")}</button>
        ${row.explanation_pending ? `<p role="status">${t("Explicação do ICP pendente.")}</p>` : ''}
        <p class="form-error" role="alert"></p>
      </form>
      <form data-form="bdr-dismiss" data-id="${e(row.id)}" class="form-grid">
        ${field('reason', t("Motivo"), '', 'text', 'required maxlength="2000"')}
        <button class="secondary">${t("Descartar")}</button><p class="form-error" role="alert"></p>
      </form>
    </article>`).join('') || empty(t(discarded ? "Nenhuma sugestão descartada." : "Nenhuma sugestão pendente."))}
  </section>`;
}
function bdrSources(payload) {
  const links = [...new Set(Object.entries(payload).flatMap(([key, value]) => key.endsWith('_url') && publicUrl(value) ? [publicUrl(value)] : []))];
  return links.length ? `<details><summary>${t("Fontes")}</summary><ul>${links.map(url =>
    `<li><a href="${e(url)}" target="_blank" rel="noopener noreferrer">${e(new URL(url).hostname)}</a></li>`).join('')}</ul></details>` : '';
}
let bdrRequest = 0;
async function loadBdr() {
  const request = ++bdrRequest;
  const rows = await api('bdr?' + new URLSearchParams({ country: state.bdrCountry ?? '', segment: state.bdrSegment ?? '',
    ...(state.bdrStatus === 'dismissed' && { status: 'dismissed' }) }));
  if (request === bdrRequest) state.bdr = rows;
}
function assessmentResult(result, agent = false) {
  if (result.unscored) return `<p>${t("Sem pontuação")}</p>`;
  const verdict = { high: 'Alta aderência', medium: 'Aderência moderada', low: 'Baixa aderência', insufficient: 'Evidência insuficiente' };
  return `<p><strong>${result.score == null ? '' : result.score + '/100 · '}${t(verdict[result.verdict])}</strong>
    ${result.stale ? `<small> · ${t("Pontuação desatualizada")}</small>` : ''}</p>
    <p>${e(result.reasons.map(icpReasonLabel).join(' · '))}</p>
    ${icpEvidenceText(result.evidence, agent).map(line => `<p>${e(line)}</p>`).join('')}`;
}

function prospectAssessment(lead) {
  if (!lead.icp_snapshot || lead.source === 'BDR') return '';
  const result = JSON.parse(lead.icp_snapshot);
  return `<section class="panel document-section"><h3>${t("Avaliação de prospecção")}</h3>
    ${assessmentResult(result, Boolean(result.verification))}
    <p><small>${e(t("Fórmula v{formula} · Pesos v{weights}", { formula: result.formulaVersion, weights: result.version }))}
      · ${e(at(result.at))}</small></p></section>`;
}

async function loadIcp() { state.icp = await api('icp'); }

function icpPage() {
  const { available, queued, failed, version, weights, proposals } = state.icp;
  const table = values => `<dl class="details">${Object.entries(icpLabels).filter(([key]) => key in values)
    .map(([key, label]) => `<div><dt>${t(label)}</dt><dd>${e(values[key])}%</dd></div>`).join('')}</dl>`;
  return title(t("Administração"), t("Aprendizado ICP"), t("Avalie o potencial para recuperação de royalties e revise sugestões de pesos.")) +
    `<section class="panel settings"><h2>${t("Pesos ativos")} · v${version}</h2>${table(weights)}
    ${!available ? `<p>${t("A pontuação ICP não está disponível.")}</p>` : ''}
    <p>${e(t("Na fila: {queued}. Falhas na fila atual: {failed}.", { queued, failed }))}</p>
    <div class="lead-actions">
      <button class="secondary" data-action="icp-refresh">${t("Atualizar")}</button>
      <button class="secondary" data-action="icp-score"${!available || queued ? ' disabled' : ''}>${t("Pontuar leads")}</button>
      <button class="primary" data-action="icp-suggest"${!available || proposals.some(row => row.status === 'pending') ? ' disabled' : ''}>${t("Sugerir novos pesos")}</button>
    </div></section>
    <section class="panel settings"><h2>${t("Histórico de propostas")}</h2>
    ${proposals.map(row => `<article><h3>#${row.id} · ${t(({ pending: 'Pendente', approved: 'Aprovada', rejected: 'Rejeitada' })[row.status])}</h3>
      <small>${at(row.requested_at)} · ${e(row.model)}${row.decided_at ? ' · ' + at(row.decided_at) : ''}</small>${table(row.weights)}
      <p>${e(row.rationale).replaceAll('\n', '<br>')}</p>${row.status === 'pending' ?
      `<div class="lead-actions"><button class="primary" data-action="icp-approve" data-id="${row.id}">${t("Aprovar pesos")}</button>
      <button class="secondary" data-action="icp-reject" data-id="${row.id}">${t("Rejeitar")}</button></div>` : ''}</article>`).join('') ||
      empty(t("Nenhuma proposta de pesos."))}</section>`;
}

function settings() {
  return title(t("Administração"), t("Configurações"), t("Gerencie o percentual aplicado às novas comissões.")) +
    `<section class="panel settings"><h2>${t("Comissão dos representantes")}</h2><p>${t("O percentual incide sobre o valor recuperado para o artista, não sobre a taxa da Handa. Alterações não afetam os recebimentos já registrados.")}</p>
      <p>${t("O Manager recebe o saldo dos 10% e acumula a parcela do Team Lead quando não há um Team Lead no país.")}</p>
      <form data-form="settings">${rateFields.map(([key, label]) => field(key, t(label), (state.data.latam_rates?.[key] ?? 0) / 100, 'number', 'min="0" max="10" step="0.01" required')).join('')}
      <button class="primary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p></form>
    </section>` + (isAdmin() ? `<section class="panel document-section"><h2>${t("Mercados ativos")}</h2>
    <form data-form="markets"><div class="form-grid">${countries().map(([code, name]) =>
      `<label class="check-line"><input type="checkbox" name="market" value="${code}" ${(state.data.markets ?? latamMarkets).includes(code) ? 'checked' : ''}> ${e(name)}</label>`).join('')}
    </div><button class="primary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p></form></section>` + agentSettings() + verificationSettings() : '');
}

function verificationSettings() {
  const status = state.verificationStatus ?? { sources: [], queue: [], errors: [] };
  return `<section class="panel document-section verification-chat"><h2>${t("Agente de verificação")}</h2>
    <p>${t(status.running ? "Em andamento" : "Agente ocioso")}</p>
    <ul>${status.queue.map(row => `<li>${t(verificationStates[row.status])}: ${e(row.count)}
      ${row.last_run ? ' · ' + e(at(row.last_run)) : ''}</li>`).join('')}</ul>
    ${status.sources.map(row => `<article><h3>${e(t(verificationSources[row.source]))}</h3><form data-form="verification-settings" data-id="${e(row.source)}">
      <p>${t(row.configured ? "Fonte configurada" : "Fonte não configurada")} · ${e(t("Consumo hoje: {count}", { count: row.used }))}</p>
      <label class="check-line"><input type="checkbox" name="enabled" ${row.enabled ? 'checked' : ''}> ${t("Fonte ativa")}</label>
      ${field('budget', t("Orçamento diário de unidades"), row.budget, 'number', `min="0" max="${e(row.maxBudget)}" step="1" required`)}
      <button class="secondary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p>
    </form></article>`).join('')}
    ${status.errors.length ? `<h3>${t("Falhas recentes")}</h3><ul>${status.errors.map(row => `<li>${e(verificationSources[row.source])}
      · ${t(verificationStates[row.error === 'budget' ? 'deferred' : 'error'])} · ${e(at(row.last_run))}</li>`).join('')}</ul>` : ''}
    ${status.discovery ? discoverySettings(status.discovery) : ''}
    </section>`;
}

function discoverySettings({ dailyCap, maxCap, runs }) {
  const statuses = { running: 'Em andamento', completed: 'Concluída', error: 'Interrompida', deferred: 'Limite diário atingido' };
  return `<article><h3>${t("Descoberta diária BDR")}</h3><form data-form="discovery-settings">
    ${field('dailyCap', t("Limite diário de sugestões"), dailyCap, 'number', `min="0" max="${e(maxCap)}" step="1" required`)}
    <p>${t("Defina 0 para pausar a descoberta.")}</p>
    <button class="secondary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p>
    </form><h4>${t("Histórico de descoberta")}</h4>
    ${runs.length ? `<ul>${runs.map(run => `<li><strong>${e(countryName(run.country))}</strong> · ${e(at(run.started))}
      · ${t(statuses[run.status])}<br>${e(t("Encontrados: {found} · Duplicados: {duplicate} · Sem qualificação: {below} · Na fila: {queued} · Ocorrências: {issues}",
      { found: run.found, duplicate: run.duplicate, below: run.below_threshold, queued: run.queued, issues: run.issues }))}
      <br>${e(t("Explicações pendentes: {count}", { count: run.explanation_pending }))}</li>`).join('')}</ul>`
      : `<p>${t("Nenhuma descoberta registrada.")}</p>`}</article>`;
}

const agentLabels = { icp: 'Avaliador ICP', meeting: 'Auditor de reuniões' };
function agentSettings() {
  const config = state.fireflies ?? {};
  const goals = state.data.agentGoals;
  return (goals ? `<section class="panel document-section"><h2>${t("Metas diárias dos agentes")}</h2>
    <form data-form="agent-goals">${field('bdrTarget', t("Meta diária do BDR"), goals.bdrTarget, 'number',
      `min="1" max="${e(state.verificationStatus?.discovery?.maxCap ?? goals.bdrTarget)}" step="1" required`)}
    ${field('sdrTarget', t("Meta diária do SDR"), goals.sdrTarget, 'number', 'min="1" max="2147483647" step="1" required')}
    <button class="secondary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p></form></section>` : '') +
    `<section class="panel document-section"><h2>${t("Agente SDR")}</h2>
    <form data-form="sdr-settings">${field('days', t("Dias até o acompanhamento SDR"), state.sdrSettings?.sdr_followup_days ?? 4, 'number', 'min="1" max="60" step="1" required')}
      <button class="secondary">${t("Salvar configuração")}</button>${sdrError}</form></section>
    <section class="panel document-section"><h2>Fireflies</h2>
    <p>${t(config.configured ? "Fireflies configurado." : "Fireflies não configurado.")}</p>
    ${config.encryptionReady ? '' : `<p>${t("Configure a criptografia do Fireflies no servidor.")}</p>`}
    <form data-form="fireflies">
      ${field('key', t("Nova chave Fireflies"), '', 'password', 'autocomplete="new-password" maxlength="500"')}
      <label class="contact-check"><input type="checkbox" name="clear"> ${t("Remover chave salva")}</label>
      <label class="contact-check"><input type="checkbox" name="deleteAfter" ${config.deleteAfter ? 'checked' : ''}> ${t("Apagar do Fireflies após importar")}</label>
      <button class="primary">${t("Salvar configuração")}</button><p class="form-error" role="alert"></p>
    </form></section>
    <section class="panel document-section"><h2>${t("Instruções dos agentes")}</h2>
    ${[...Object.entries(agentLabels), ...state.data.markets.map(code => ['sdr:' + code, 'Agente SDR'])].map(([agent, label]) => {
      const versions = (state.instructions ?? []).filter(row => row.agent === agent);
      return `<article class="document-item"><h3>${t(label)}${agent.startsWith('sdr:') ? ' · ' + e(countryName(agent.slice(4))) : ''}</h3>
        <form data-form="agent-instructions" data-id="${agent}">
        ${textarea('instruction', t("Instruções"), versions[0]?.instruction, 8000)}
        <button class="primary">${t("Salvar nova versão")}</button><p class="form-error" role="alert"></p></form>
        <details><summary>${t("Histórico de versões")}</summary><ul>${versions.map(row => `<li>v${e(row.version)} · ${at(row.created)}<p>${e(row.instruction)}</p></li>`).join('')}</ul></details>
      </article>`;
    }).join('')}</section>`;
}

function localizedAudit(value) { return value?.[locale] ?? value?.['pt-BR'] ?? ''; }
function alerts() {
  return title(t("Área de trabalho"), t("Alertas"), t("Revise possíveis violações do Playbook e falhas de exclusão.")) +
    `<section class="panel document-section">${(state.alerts ?? []).map(row => `<article class="document-item">
      <button class="text-button" data-action="meetings" data-id="${row.lead}">${e(row.artist)}</button>
      <p>${at(row.created)}</p><ul>${row.flags.map(flag => `<li>${e(localizedAudit(flag))}</li>`).join('')}</ul>
      ${row.cleanup ? `<p>${e(t("Exclusão no Fireflies falhou; transcrição preservada. Tentativas: {count}.", { count: row.attempts }))}</p><p>${at(row.lastAttempt)}</p>` : ''}
    </article>`).join('') || empty(t("Nenhum alerta."))}</section>`;
}

async function showMeetings(id) {
  const rows = await api('leads/' + id + '/meetings');
  const consent = `<label class="contact-check"><input type="checkbox" name="consent" required> ${t("Informei o artista que a reunião foi gravada")}</label>`;
  showDialog(t("Reuniões"), `<div class="form-content document-section">
    <p>${t("LGPD: informe o artista e obtenha consentimento antes de gravar a reunião.")}</p>
    <form data-form="meeting-manual" data-id="${id}">
      ${textarea('transcript', t("Cole a transcrição"), '', 100000)}
      <label class="field">${t("Ou anexe um arquivo TXT, VTT ou SRT")}<input type="file" name="file" accept=".txt,.vtt,.srt"></label>
      ${consent}<button class="primary">${t("Salvar e analisar")}</button><p class="form-error" role="alert"></p>
    </form>
    ${isManager() ? `<form data-form="meeting-fireflies" data-id="${id}">
      ${field('externalId', t("ID da reunião no Fireflies"), '', 'text', 'required maxlength="128"')}
      ${consent}<button class="secondary">${t("Importar do Fireflies")}</button><p class="form-error" role="alert"></p>
    </form>` : ''}
    ${rows.map(row => `<article class="document-item meeting-result"><h3>${at(row.created)} · ${t(row.source === 'fireflies' ? 'Fireflies' : 'Manual')}</h3>
      ${[['summary', 'Resumo'], ['critiques', 'Críticas de coaching'], ['suggestions', 'Sugestões']].map(([key, label]) =>
        `<h4>${t(label)}</h4><p>${e(localizedAudit(row.analysis[key]))}</p>`).join('')}
      ${row.analysis.flags.length ? `<h4>${t("Possíveis violações do Playbook")}</h4><ul>${row.analysis.flags.map(flag => `<li>${e(localizedAudit(flag))}</li>`).join('')}</ul>` : ''}
      <details><summary>${t("Transcrição")}</summary><p class="meeting-transcript">${e(row.transcript)}</p></details></article>`).join('') || empty(t("Nenhuma reunião."))}
  </div>`);
}

const documentKinds = { partner_agreement: 'Contrato do Partner', playbook: 'Playbook do Partner', artist_contract_template: 'Modelo de contrato do artista' };
const documentButton = (id, kind, label) => `<button type="button" class="secondary" data-action="document-download" data-kind="${kind}" data-id="${id}">${label}</button>`;
const documentList = (label, rows) => `<section class="panel document-section"><h2>${t(label)}</h2>${rows.join('') || empty(t("Nenhum registro."))}</section>`;
function documents() {
  const { versions, submissions, invites } = state.documents;
  return title(t("Área de trabalho"), t("Documentação"), t("Consulte os documentos e acompanhe as assinaturas.")) +
    (isManager() ? `<section class="panel document-section"><h2>${t("Nova versão")}</h2><form data-form="document-upload">
      ${select('kind', t("Tipo de documento"), Object.entries(documentKinds).map(([id, label]) => [id, t(label)]), 'partner_agreement')}
      ${field('label', t("Título"), '', 'text', 'required maxlength="160"')}
      ${field('pdf', 'PDF', '', 'file', 'required accept="application/pdf,.pdf"')}
      <button class="primary">${t("Enviar PDF")}</button><p class="form-error" role="alert"></p></form></section>` : '') +
    documentList("Versões dos documentos", versions.map(item => `<article><div><strong>${e(item.label)}</strong><p>${t(documentKinds[item.kind])} · v${item.id}</p>
      <small class="document-hash">SHA-256: ${e(item.sha256)}</small></div>${documentButton(item.id, 'versions', t("Baixar PDF"))}</article>`)) +
    (isManager() ? `<section class="panel document-section"><h2>${t("Convites de Partner")}</h2>
      <p><a href="/onboarding" target="_blank" rel="noopener noreferrer">${t("Abrir página de cadastro")}</a></p>
      <form data-form="document-invite">${field('days', t("Validade em dias (1–30)"), 7, 'number', 'required min="1" max="30"')}
      <button class="primary">${t("Gerar código")}</button><p class="form-error" role="alert"></p></form>
      ${invites.map(invite => `<article><div>#${invite.id} · ${t(invite.used_at ? "Usado" : invite.revoked_at ? "Revogado" :
        Date.parse(invite.expires_at) <= Date.now() ? "Expirado" : "Ativo")} · ${e(timestamp.format(new Date(invite.expires_at)))}</div>
        ${!invite.used_at && !invite.revoked_at ? `<button class="secondary" data-action="document-revoke" data-id="${invite.id}">${t("Revogar")}</button>` : ''}</article>`).join('')}
      </section>` : '') +
    documentList("Assinaturas do Partner", submissions.map(item => `<article><div><strong>${e(item.name)}</strong><p>${e(item.email)} · ${item.method === 'gov' ? 'Gov.br' : t("Assinatura no app")} ·
      ${t({ pending: 'Pendente', approved: 'Aprovada', rejected: 'Rejeitada' }[item.status])}</p>
      ${item.reason ? `<p>${e(item.reason)}</p>` : ''}</div><div class="lead-actions">
      ${documentButton(item.id, 'submissions', t("Baixar PDF assinado"))}
      ${documentButton(item.id, 'receipt', t("Baixar recibo"))}
      ${documentButton(item.agreement, 'versions', t("Contrato do Partner"))}
      ${documentButton(item.playbook, 'versions', t("Playbook do Partner"))}
      ${isManager() && item.status === 'pending' ? `<button class="primary" data-action="document-review" data-id="${item.id}">${t("Revisar assinatura")}</button>` : ''}
      ${isAdmin() && item.status === 'approved' && !item.account ? `<button class="primary" data-action="document-activate" data-id="${item.id}">${t("Ativar conta")}</button>` : ''}
      </div></article>`));
}
async function reloadDocuments() {
  state.documents = await api('documents');
  if (state.page === 'documents') render();
}
function downloadDocument(contents, mime, filename) {
  const url = URL.createObjectURL(new Blob([contents], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function readDocumentFile(file) {
  if (!file?.size || file.size > 5 * 1024 * 1024) throw new Error(t("Selecione um PDF de até 5 MB."));
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error(t("O arquivo não pôde ser lido.")));
    reader.readAsDataURL(file);
  });
}

function showAuth(user = null, message = '') {
  bdrRequest++;
  navigation++;
  if (dialog.open) dialog.close();
  Object.assign(state, { authUser: user, data: null, users: null, page: '', search: '', stage: '', rep: '', tier: '', genre: '', country: '', segment: '',
    report: null, reportFilters: null, reportSort: null, importDraft: null, importResult: null, icp: null, ...scoreFilters, documents: null,
    prospectDraft: null, prospectResult: null, bdr: null, bdrCountry: '', bdrSegment: '', bdrSummary: null, bdrChat: null, verificationStatus: null,
    performance: null, performanceComparison: null, performanceFilters: null, fireflies: null, instructions: null, alerts: null, sdrQueue: null, strategyIdeas: null });
  main.innerHTML = '';
  q('workspace').hidden = true;
  auth.hidden = false;
  auth.innerHTML = `<section class="panel auth-card"><div class="brand">${brandMark}<span><b>Handa<span class="brand-dot">.</span></b><small>${t("CRM · América Latina")}</small></span></div>
    <h1>${user ? t("Defina sua senha") : t("Entre no Handa CRM")}</h1>
    ${languagePicker()}
    <p>${user ? e(t("Olá, {name}. Troque a senha temporária para continuar.", { name: user.name })) : t("Use o e-mail e a senha da sua conta.")}</p>
    <form data-form="${user ? 'change-password' : 'login'}" novalidate>
    ${user ? field('password', t("Nova senha (12 caracteres ou mais)"), '', 'password', 'autocomplete="new-password"')
      : field('email', t("E-mail"), '', 'email', 'autocomplete="username"') + field('password', t("Senha"), '', 'password', 'autocomplete="current-password"')}
    <button class="primary">${user ? t("Salvar nova senha") : t("Entrar")}</button>
    ${user ? `<button type="button" class="secondary" data-action="logout">${t("Sair")}</button>` : ''}
    <p class="form-error" role="alert">${e(message)}</p></form></section>`;
}

async function enter(user) {
  if (user.locale) setLocale(user.locale);
  else if (locale !== defaultLocale) await api('locale', 'PATCH', { locale });
  if (user.must_change) return showAuth(user);
  const [data, queue, strategyIdeas] = await Promise.all([
    api('bootstrap'),
    canReview(user.role) ? api('sdr/queue').then(rows => ({ rows }), error => ({ error })) : null,
    canReview(user.role) ? api('strategy').catch(() => null) : null,
  ]);
  state.data = data;
  state.sdrQueue = queue?.rows;
  state.strategyIdeas = strategyIdeas;
  state.page = pages()[0][0];
  render();
  auth.hidden = true;
  auth.innerHTML = '';
  q('workspace').hidden = false;
  if (queue?.error) toast(queue.error.message);
}

async function loadUsers() {
  state.users = await api('users');
}

function orgChart() {
  showDialog(t("Organograma"), `<p>${t("Handa Global (Kosi e Matt) → LATAM Manager → Team Leads por país → Partners locais")}</p>
    <p>${t("O Team Lead lidera a performance dos Partners do seu país e cria playbooks e estratégias para desenvolver todos.")}</p>
    <p>${t("No Q1, o Partner de melhor desempenho pode evoluir para Team Lead. Liderar o desempenho da equipe e desenvolver os outros faz parte do papel.")}</p>
    <h3>${t("Pool de 10% da LatAm")}</h3>
    <p>${t("Nos contratos padrão, 80% ficam com o artista, 10% com Kosi e Matt e 10% compõem o pool LatAm. Recebimentos anteriores mantêm sua divisão original.")}</p>
    <ul>
      <li>${t("CRM fechado pelo Partner: 6% Partner, 1% Team Lead, 3% Manager.")}</li>
      <li>${t("CRM fechado pelo Team Lead: 7% Team Lead, 3% Manager.")}</li>
      <li>${t("Fechamento direto pelo Manager ou SDR: 10% Manager.")}</li>
      <li>${t("Lead próprio do Partner: 8% Partner, 0,5% Team Lead, 1,5% Manager.")}</li>
      <li>${t("Na Fase 1 do Brasil, João acumula as duas funções: 4% nos leads do CRM fechados por Partners e 2% nos leads próprios de Partners.")}</li>
    </ul>`);
}

function users() {
  const description = isAdmin() ? "Crie contas, desative acessos e gere senhas temporárias." :
    isTeamLead() ? "Acompanhe os Partners do seu país." : "Edite os dados dos perfis.";
  return title(t("Administração"), t("Equipe"), t(description),
    `<div class="lead-actions"><button class="secondary" data-action="org-chart">${t("Organograma")}</button>
    ${isAdmin() ? `<button class="primary" data-action="new-user">${t("Criar usuário")}</button>` : ''}</div>`) +
    `<section class="panel"><div class="table-wrap"><table class="users-table" role="table"><thead><tr><th>${t("Nome")}</th><th>${t("E-mail")}</th><th>${t("Perfil")}</th><th>${t("Acesso")}</th><th>${t("Ações")}</th></tr></thead>
    <tbody>${(state.users ?? []).map(user => `<tr><td><strong>${e(user.name)}</strong></td><td>${e(user.email || '—')}</td><td>${roleLabel(user.role)}${user.market ? ' · ' + e(countryName(user.market)) : ''}
      <small>${t("Remuneração padrão")}: ${e(rolePay(user.role))}</small></td>
    <td><small class="mobile-heading" aria-hidden="true">${t("Acesso")}</small>${user.active ? (user.must_change ? t("Senha temporária") : t("Ativo")) : t("Inativo")}</td><td>
      <div class="user-actions">${isManager() && (isAdmin() || user.role !== 'team_lead') ? `<button class="secondary" data-action="edit-user" data-id="${user.id}">${user.id === state.data.user.id ? t("Editar minha conta") : t("Editar perfil")}</button>` : ''}
        ${isAdmin() && user.id !== state.data.user.id ? `<button class="secondary" data-action="reset-user" data-id="${user.id}">${user.active ? t("Redefinir senha") : t("Ativar acesso")}</button>
        ${user.active ? `<button class="danger" data-action="disable-user" data-id="${user.id}">${t("Desativar")}</button>` : ''}` : ''}</div></td></tr>`).join('')}</tbody></table></div></section>`;
}

function editUserForm(user) {
  if (!user) return;
  const roles = isAdmin() ? ['partner', 'team_lead', 'gestor', 'admin'] :
    user.role === 'admin' || user.id === state.data.user.id ? [user.role] : ['partner', 'gestor'];
  showDialog(t("Editar perfil"), `<form class="dialog-form" data-form="edit-user" data-id="${user.id}" novalidate>
    <div class="form-content"><div class="form-grid">
    ${field('name', t("Nome completo *"), user.name, 'text', 'maxlength="250"')}
    ${field('email', t("E-mail da conta *"), user.email, 'email', 'maxlength="254"' + (!isAdmin() && user.role === 'admin' ? ' readonly' : ''))}
    ${select('role', t("Perfil"), roles.map(role => [role, roleLabel(role)]), user.role)}
    ${select('market', t("País ou mercado do perfil"), [['', t("Não definido")], ...countries([...new Set([...state.data.markets, ...(user.market ? [user.market] : [])])])], user.market ?? '')}
    </div><p>${t("Alterar o e-mail ou o perfil encerra as sessões dessa conta.")}</p></div>${actions(t("Salvar perfil"))}</form>`);
}

function userForm(user) {
  showDialog(user ? t("Gerar senha temporária") : t("Criar usuário"), `<form class="dialog-form" data-form="${user ? 'reset-user' : 'new-user'}" data-id="${user?.id ?? ''}" novalidate>
    <div class="form-content"><div class="form-grid">
    ${user ? '' : field('name', t("Nome completo *"), '', 'text', 'maxlength="250"')}
    ${field('email', t("E-mail da conta *"), user?.email, 'email', 'maxlength="254"')}
    ${user ? '' : select('role', t("Perfil"), ['partner', 'team_lead', 'gestor', 'admin'].map(role => [role, roleLabel(role)]), 'partner')}
    ${user ? '' : select('market', t("País ou mercado do perfil"), [['', t("Não definido")], ...countries(state.data.markets)], '')}
    </div></div>${actions(user ? t("Gerar senha") : t("Criar usuário"))}</form>`);
}

function temporaryPassword(result) {
  showDialog(t("Senha temporária gerada"), `<p>${e(t("Compartilhe esta senha por um canal privado com {email}. Ela não será exibida novamente e deve ser trocada no primeiro acesso.", { email: result.user.email }))}</p>
    ${field('temporary', t("Senha temporária"), result.temporaryPassword, 'text', 'readonly autocomplete="off"')}`);
}

function showDialog(label, content) {
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialog-title">${e(label)}</h2><button class="icon-button" aria-label="${t("Fechar")}" data-action="close">${icon('close')}</button></div><div class="dialog-body">${content}</div>`;
  dialog.classList.toggle('form-dialog', Boolean(dialog.querySelector('.dialog-form')));
  if (!dialog.open) dialog.showModal();
}

const field = (key, label, value, type = 'text', attributes = '') =>
  `<label class="field">${label}<input name="${key}" type="${type}" value="${e(value)}" ${attributes}></label>`;
const textarea = (key, label, value, max) => `<label class="field wide">${label}<textarea name="${key}" maxlength="${max}" rows="3">${e(value)}</textarea></label>`;
const select = (key, label, choices, current, attrs = '') =>
  `<label class="field">${label}<select name="${key}" ${attrs}>${options(choices, current)}</select></label>`;
const actions = label => `<div class="form-footer"><p class="form-error" role="alert"></p><div class="form-actions"><button type="button" class="secondary" data-action="close">${t("Cancelar")}</button><button class="primary">${label}</button></div></div>`;
const amountField = (key, label, value, required = '') => field(key, label, value == null ? '' : amountFormat.format(value / 100), 'text', `inputmode="decimal" placeholder="${t("Ex.: 1.234,56")}" maxlength="24" ` + required);
const dateField = (key, label, value) => field(key, label, dateEntry(value), 'text', `inputmode="numeric" placeholder="${t("dd/mm/aaaa")}" maxlength="10" data-date`);

function leadForm(lead = {}) {
  const country = marketCode(lead.country) ?? (isTeamLead() ? state.data.user.market : null);
  const legacyCountry = lead.id && lead.country && !country ? lead.country : null;
  const marketChoices = countries([...new Set([...(state.data.markets ?? latamMarkets), ...(country ? [country] : [])])]);
  showDialog(lead.id ? t("Editar artista") : t("Cadastrar artista"), `<form class="dialog-form" data-form="lead" data-id="${lead.id || ''}" novalidate><div class="form-content">
    <p class="form-hint">${isManager() ? t("Preencha o nome completo e selecione o responsável.") : t("Só o nome completo é obrigatório. Você pode preencher os outros dados depois.")}</p>
    <div class="form-grid">
    ${field('name', t("Nome do artista ou da empresa *"), lead.name, 'text', 'required maxlength="250" autocomplete="off"')}
    ${isManager() ? select('rep', t("Responsável *"), [['', t("Selecione")], ...repOptions()], lead.rep, 'required') : ''}
    ${select('segment', t("Segmento"), segments, lead.segment ?? 'b2c')}
    ${select('business_type', t("Tipo de empresa"), [['', t("Não definido")], ...translated(businessTypes)], lead.business_type ?? '')}
    </div>${isManager() && lead.commission_rep ? `<p class="form-hint">${e(t("A comissão continua com {name} (responsável na assinatura).", { name: repName(lead.commission_rep) }))}</p>` : ''}
    ${lead.evaluationId ? `<input type="hidden" name="evaluationId" value="${e(lead.evaluationId)}">` : ''}
    <details class="optional-fields" ${lead.id || lead.evaluationId ? 'open' : ''}><summary>${t("Dados opcionais")}</summary><div class="form-grid">
    ${field('artist', t("Nome artístico"), lead.artist, 'text', `placeholder="${t("Como aparece no Spotify, por exemplo")}" maxlength="250"`)}
    ${field('ipi', 'IPI', lead.ipi, 'text', 'inputmode="numeric" maxlength="250"')}
    ${field('society', t("Sociedade de gestão coletiva"), lead.society, 'text', `placeholder="${t("Ex.: UBC, ABRAMUS")}" maxlength="250"`)}
    ${field('email', t("E-mail"), lead.email, 'email', 'maxlength="250"')}
    ${field('phone', t("Telefone / WhatsApp"), lead.phone, 'tel', 'maxlength="250"')}
    <label class="field">${t("País")}<select name="country">
      ${legacyCountry ? `<option selected disabled>${e(legacyCountry)}</option>` : ''}
      ${options([['', t("Não definido")], ...marketChoices], legacyCountry ? null : country ?? '')}
    </select></label>
    ${field('genre', t("Gênero musical"), lead.genre, 'text', 'maxlength="250"')}
    ${field('distributor', t("Distribuidora"), lead.distributor, 'text', 'maxlength="250"')}
    ${field('publisher', t("Editora / publishing"), lead.publisher, 'text', 'maxlength="250"')}
    ${select('publisher_profile', t("Perfil editorial"), [['', t("Não definido")], ...translated(Object.entries(publisherProfiles))], lead.publisher_profile ?? '')}
    ${select('global_subpublishing', t("Subedição global"), [['', t("Não definido")], ...translated(Object.entries(subpublishingStatuses))], lead.global_subpublishing ?? '')}
    ${field('tracks', t("Número de faixas no catálogo"), lead.tracks, 'number', 'min="0" max="1000000" step="1"')}
    ${field('roster_size', t("Artistas no catálogo"), lead.roster_size, 'number', 'min="0" max="1000000" step="1"')}
    ${field('distribution_markets', t("Mercados de distribuição"), lead.distribution_markets, 'number', 'min="0" max="250" step="1"')}
    ${field('catalog_release_count', t("Lançamentos no catálogo"), lead.catalog_release_count, 'number', 'min="0" max="1000000" step="1"')}
    ${amountField('estimate', t("Estimativa da Handa (US$)"), lead.estimate)}
    ${field('source', t("Origem do lead"), lead.source, 'text', 'maxlength="250"')}
    ${canMove(lead) ? select('stage', t("Etapa"), stageOptions(lead), lead.stage || 'prospecting', `data-current-stage="${e(lead.stage || 'prospecting')}"`) : ''}
    ${select('tier', t("Tier"), [['', t("Não classificado")], ...tiers], lead.tier ?? '')}
    ${dateField('next_contact', t("Próximo contato"), lead.next_contact)}
    ${textarea('contact_note', t("Nota do próximo contato"), lead.contact_note, 5000)}
    ${textarea('links', t("Plataformas / links (Spotify, catálogo etc.)"), lead.links, 2000)}
    ${textarea('notes', t("Notas"), lead.notes, 5000)}
  </div></details>
  <details class="optional-fields"><summary>${t("Público e perfis públicos")}</summary><div class="form-grid">
    ${socialFields.map(([key, label]) => field(key, t(label), lead[key], 'url', 'maxlength="2000"')).join('')}
    ${audienceFields.map(([key, label]) => field(key, t(label), key === 'us_share_bps' && lead[key] != null ? lead[key] / 100 : lead[key], 'number',
      key === 'us_share_bps' ? 'min="0" max="100" step="0.01"' : 'min="0" step="1"')).join('')}
    ${select('us_potential', t("Potencial nos EUA"), usPotentialOptions(), lead.us_potential ?? '')}
    ${textarea('us_audience', t("Sinais de público nos EUA"), lead.us_audience, 2000)}
    ${textarea('enrichment_sources', t("Links das fontes"), lead.enrichment_sources, 10000)}
    ${field('catalog_start_year', t("Ano do primeiro lançamento"), lead.catalog_start_year, 'number', 'min="1900" step="1"')}
    ${select('publishing_ownership', t("Titularidade editorial"), publishingOptions(), lead.publishing_ownership ?? '')}
    ${select('audience_growth', t("Crescimento recente"), growthOptions(), lead.audience_growth ?? '')}
  </div></details></div>${actions(t("Salvar artista"))}</form>`);
}

function recoveryForm(leads, row = {}, selectedLead) {
  const choices = leads.filter(l => hasSignedContract(l.stage) || l.id === row.lead).map(l => [l.id, l.artist || l.name]);
  showDialog(row.id ? t("Editar recebimento") : t("Registrar recebimento"), `<form class="dialog-form" data-form="recovery" data-id="${row.id || ''}" novalidate>
    <div class="form-content"><div class="form-grid">
    ${select('lead', t("Artista com contrato assinado *"), [['', t("Selecione")], ...choices], row.lead || selectedLead, row.id ? 'disabled' : 'required')}
    ${amountField('amount', t("Valor recuperado ou previsto (US$) *"), row.amount, 'required')}
    ${dateField('recovered', t("Data em que a Handa recebeu"), row.recovered)}
    ${dateField('due', t("Previsão de pagamento"), row.due)}
    ${select('status', t("Status"), translated(statuses), row.status || 'expected')}
    </div><div class="form-grid payment-fields" ${row.status === 'paid' ? '' : 'hidden'}>
    ${dateField('paid_on', t("Data do pagamento da comissão"), row.paid_on)}
    ${field('payment_reference', t("Referência da transação (opcional)"), row.payment_reference, 'text', 'maxlength="250"')}
    </div><p class="muted">${t("Datas no formato {format}. Se não houver previsão confirmada, deixe a previsão de pagamento em branco.", { format: t("dd/mm/aaaa") })}</p></div>${actions(t("Salvar recebimento"))}</form>`);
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

const artistAgentFields = [['name', 'Nome profissional', 'text'], ['agency', 'Agência / Escritório', 'text'],
  ['email', 'E-mail', 'email'], ['phone', 'Telefone / WhatsApp', 'tel'], ['source', 'Fonte pública', 'url']];

function artistAgentBlock(id, agent = {}, researched) {
  const title = t("Agente / Empresário");
  const missing = !artistAgentFields.some(([key]) => agent[key])
    ? researched ? `<p>${e(researched.value)} · ${linkList(researched.url)}</p>`
      : `<p>${t("Nenhum contato de agente ou empresário cadastrado.")}</p>` : '';
  if (isManager()) return `<section class="document-item"><h3>${title}</h3>
    ${missing}
    <form data-form="artist-agent" data-id="${id}" class="form-grid">
      ${artistAgentFields.map(([key, label, type]) => field(key, t(label), agent[key], type, key === 'source' ? 'maxlength="2000"' : 'maxlength="250"')).join('')}
      <button class="secondary">${t("Salvar contato do agente")}</button>${sdrError}
    </form></section>`;
  return `<section class="document-item"><h3>${title}</h3>${missing}<dl class="details">
    ${artistAgentFields.map(([key, label]) => `<div><dt>${t(label)}</dt><dd>${(key === 'source' ? linkList(agent[key]) : e(agent[key])) || '—'}</dd></div>`).join('')}
    </dl></section>`;
}

const artistPlayerLabels = { role: 'Função musical', label: 'Gravadora', distributor: 'Distribuidora', publisher: 'Editora / publishing' };
function artistPlayersBlock(id, players = {}) {
  const fields = Object.entries(artistPlayerLabels);
  const roles = [['', t("Não definido")], ['artist', t("Artista")], ['producer', t("Produtor musical")]];
  const button = form => `<button class="secondary">${t(form)}</button>${sdrError}`;
  return `<section class="document-item"><h3>${t("Gravadora / Distribuidora / Editora")}</h3>
    ${players.possibleB2b ? `<p>${t("Possível candidato B2B · revisar")}</p>` : ''}
    ${isManager() ? `<form data-form="artist-players" data-id="${id}" class="form-grid">
      ${fields.map(([key, label]) => {
        const row = players[key];
        const value = row?.source === 'manual_artist' ? row.value : '';
        return `${key === 'role' ? select(key, t(label), roles, value) : field(key, t(label), value, 'text', 'maxlength="250"')}
          ${field(key + '_url', t("Fonte pública") + ' · ' + t(label), value ? row.url : '', 'url', 'maxlength="2000"')}`;
      }).join('')}${button("Salvar correções de pesquisa")}</form>
      <form data-form="artist-research" data-id="${id}">${button("Pesquisar equipe e direitos")}</form>` : ''}
    <dl class="details">${fields.map(([key, label]) => {
      const row = players[key];
      const value = key === 'role' ? Object.fromEntries(roles)[row?.value ?? (players.producer ? 'producer' : '')] : row?.value;
      return `<div><dt>${t(label)}</dt><dd>${e(value || '—')}${row?.url ? ' · ' + linkList(row.url) : ''}</dd></div>`;
    }).join('')}${players.copyright ? `<div><dt>${t("Créditos © / ℗")}</dt><dd>${e(players.copyright.value)} · ${linkList(players.copyright.url)}</dd></div>` : ''}
    ${players.spotify ? `<div><dt>${verificationSources.spotify}</dt><dd>${linkList(players.spotify.url)}</dd></div>` : ''}</dl></section>`;
}

function activityText(item) {
  if (item.event === 'signing_rejected') {
    return t("Assinatura rejeitada: {reason}", { reason: localized(item, 'reason') ?? item.body.replace(/^Assinatura rejeitada: /, '') });
  }
  if (['note', 'contact'].includes(item.event) && item.body !== 'Contato realizado.') return localized(item, 'body');
  if (item.to_stage && (item.event === 'stage' || item.event?.startsWith('bdr_discovery_approved:'))) {
    const to = t(names[item.to_stage]);
    if (!item.from_stage) return t("Lead cadastrado · {stage}", { stage: to });
    const from = t(names[item.from_stage]);
    const transition = from + ' → ' + to;
    return item.body.startsWith('Etapa atualizada automaticamente: ')
      ? t("Etapa atualizada automaticamente: {transition}", { transition })
      : item.body.includes(' (antes: ') ? t("{from} (antes: {previous}) → {to}", { from, previous: t(item.body.split(' (antes: ')[1].split(') → ')[0]), to }) : transition;
  }
  const scheduled = item.body.match(/^Próximo contato agendado para (\d{2})\/(\d{2})\/(\d{4})\.$/);
  return scheduled ? t("Próximo contato agendado para {date}.", { date: date([scheduled[3], scheduled[2], scheduled[1]].join('-')) }) : t(item.body);
}

const percent = rate => number.format(rate / 100) + '%';

function rolePay(role) {
  if (role === 'gestor') return t("Sem cota no pool LatAm padrão.");
  const rates = state.data.latam_rates;
  if (!rates) return t("A remuneração depende da divisão definida na assinatura do contrato.");
  if (role === 'partner') return t("Fechamento CRM: {crm} · Lead próprio: {sourced}",
    { crm: percent(rates.crm_partner), sourced: percent(rates.sourced_partner) });
  if (role === 'team_lead') return t("Fechamento próprio: {close} · Cota em fechamentos por Partners: {crm} (CRM) / {sourced} (lead próprio)",
    { close: percent(rates.team_close), crm: percent(rates.crm_team_override), sourced: percent(rates.sourced_team_override) });
  return t("Fechamento direto: {direct} · Fechamento por Team Lead: {team} · Fechamento por Partner: {crm} (CRM) / {sourced} (lead próprio)",
    { direct: percent(1000), team: percent(1000 - rates.team_close),
      crm: [1000 - rates.crm_partner - rates.crm_team_override, 1000 - rates.crm_partner].map(percent).join('–'),
      sourced: [1000 - rates.sourced_partner - rates.sourced_team_override, 1000 - rates.sourced_partner].map(percent).join('–') });
}

const signingTermsSelector = '[data-signing-terms]';
const signingTermForms = ['origin', 'handa-route', 'deal-split'];
let signingWritePending = false;

const signingTermPath = key => key === 'deal-split' ? 'split' : key;
const signingTermPayload = (key, data) => key === 'handa-route' ?
  { route: data.route, partner: Number(data.partner) || null } :
  key === 'deal-split' ? Object.fromEntries(['deal_fee_pct', 'deal_partner_pct']
    .map(field => [field, data[field] === '' ? null : Math.round(Number(data[field]) * 100)])) : data;
const signingDrafts = () => [...dialog.querySelectorAll(signingTermsSelector)].map(form => {
  const values = Object.fromEntries(new FormData(form));
  const saved = JSON.parse(form.dataset.signingTerms);
  const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== saved[key]));
  return { form, key: form.dataset.form, values, changed };
});

async function showSigning(id, mode = 'review', stage = '', drafts = {}) {
  const terms = await api('leads/' + id + '/signing');
  const params = `data-id="${e(id)}" data-mode="${e(mode)}" data-stage="${e(stage)}"`;
  const saved = values => `data-signing-terms="${e(JSON.stringify(values))}"`;
  const eligible = isManager() ? state.data.reps.filter(row => row.active) : [];
  const partner = eligible.some(row => row.id === terms.rep) ? String(terms.rep) : '';
  const fee = terms.deal_fee_pct == null ? '' : String(terms.deal_fee_pct / 100);
  const share = terms.deal_partner_pct == null ? '' : String(terms.deal_partner_pct / 100);
  const confirm = mode === 'move' ? t("Confirmar etapa") : mode === 'approve' ? t("Aprovar assinatura") :
    mode === 'request' ? t("Enviar para assinatura") : null;
  showDialog(mode === 'correct' ? t("Corrigir comissão") : t("Remuneração na assinatura"), `<div class="form-content">
    <h3>${e(terms.artist)}</h3>
    ${terms.hasCommission == null ? `<p>${t("Percentuais sobre os royalties recuperados. Recebimentos anteriores não mudam.")}</p>` : ''}
    ${terms.fee == null ? '' : `<p>${t("Taxa da Handa (%)")} · ${percent(terms.fee)}</p>`}
    ${terms.split.length ? `<ul>${terms.split.map(slice =>
      `<li>${e(roleLabel(slice.role))}${slice.user == null ? '' : ' · ' + e(repName(slice.user))} · ${percent(slice.rate)}</li>`).join('')}</ul>` :
      terms.hasCommission ? '' : `<p>${t("Nenhuma comissão para o seu perfil neste contrato.")}</p>`}
    ${isManager() && terms.origin === 'handa' ? `<form data-form="handa-route" ${params} ${saved({ route: terms.handa_route ?? '', partner })} class="form-grid">
      ${select('route', t("Canal Handa"), [...(!terms.handa_route ? [['', t("Taxa padrão anterior")]] : []),
        ['direct', t("Handa direto (0% Partner)")], ['handoff', t("Encaminhar ao Partner")]], terms.handa_route ?? '', 'required')}
      ${select('partner', t("Responsável"), [['', t("Selecione")], ...eligible.map(row => [row.id, row.name])], terms.rep)}
      <button class="secondary">${t("Salvar canal Handa")}</button>${sdrError}</form>` : ''}
    ${isManager() ? `<form data-form="origin" ${params} ${saved({ origin: terms.origin })} class="form-grid">${select('origin', t("Origem para comissão"), originOptions(), terms.origin)}
      <button class="secondary">${t("Salvar origem")}</button>${sdrError}</form>` : ''}
    ${isManager() && terms.segment === 'b2b' ? `<form data-form="deal-split" ${params} ${saved({ deal_fee_pct: fee, deal_partner_pct: share })} class="form-grid">
      ${field('deal_fee_pct', t("Taxa da Handa (%)"), fee, 'number', 'min="0" max="100" step="0.01"')}
      ${field('deal_partner_pct', t("Comissão do Partner (%)"), share, 'number', 'min="0" max="100" step="0.01"')}
      <p>${t("Em branco usa a taxa padrão. Só vale para novos recebimentos.")}</p>
      <button class="secondary">${t("Aprovar divisão comercial")}</button>${sdrError}</form>` : ''}
    </div>${confirm ? `<form data-form="signing-confirm" ${params}>${actions(confirm)}</form>` : ''}`);
  for (const form of dialog.querySelectorAll(signingTermsSelector)) {
    for (const [name, value] of Object.entries(drafts[form.dataset.form] ?? {})) {
      const control = form.elements.namedItem(name);
      if (control) control.value = value;
    }
  }
}

async function showDetail(id) {
  const { lead, activity, can_delete, verification, artist_agent, artist_players } = await api('leads/' + id);
  const pairs = [[t("Nome completo"), e(lead.name)], [t("Nome artístico"), e(lead.artist)], ['IPI', e(lead.ipi)], [t("Sociedade de gestão coletiva"), e(lead.society)],
    [t("E-mail"), e(lead.email)], [t("Telefone / WhatsApp"), e(lead.phone)],
    [t("País"), e(countryName(lead.country))], [t("Gênero musical"), e(lead.genre)], [t("Representante"), e(repName(lead.rep))],
    [t("Distribuidora"), e(lead.distributor)], [t("Editora / publishing"), e(lead.publisher)], [t("Faixas"), lead.tracks ?? '—'],
    [t("Estimativa da Handa"), money(lead.estimate)], [t("Origem"), e(lead.source)], [t("Cadastrado em"), at(lead.created)],
    [t("Atualizado em"), at(lead.updated)], [t("Plataformas / links"), linkList(lead.links)], [t("Notas"), e(localized(lead, 'notes'))]];
  if (lead.legacyStage) pairs.push([t("Etapa antes da migração"), e(lead.legacyStage)]);
  if (lead.tier) pairs.push([t("Tier"), tierBadge(lead.tier)]);
  if (lead.business_type) pairs.push([t("Tipo de empresa"), e(t(Object.fromEntries(businessTypes)[lead.business_type]))]);
  if (lead.publisher_profile) pairs.push([t("Perfil editorial"), e(t(publisherProfiles[lead.publisher_profile]))]);
  if (lead.global_subpublishing) pairs.push([t("Subedição global"), e(t(subpublishingStatuses[lead.global_subpublishing]))]);
  for (const [key, label] of socialFields) if (lead[key]) pairs.push([t(label), linkList(lead[key])]);
  for (const [key, label] of audienceFields) if (lead[key] != null) {
    pairs.push([t(label), number.format(key === 'us_share_bps' ? lead[key] / 100 : lead[key]) + (key === 'us_share_bps' ? '%' : '')]);
  }
  if (lead.us_potential) pairs.push([t("Potencial nos EUA"), e(Object.fromEntries(usPotentialOptions())[lead.us_potential])]);
  if (lead.us_audience) pairs.push([t("Sinais de público nos EUA"), e(lead.us_audience)]);
  if (lead.enrichment_sources) pairs.push([t("Links das fontes"), linkList(lead.enrichment_sources)]);
  const evidence = icpEvidenceText(JSON.parse(lead.icp_evidence ?? 'null'), true);
  pairs.push([t("Pontuação ICP"), [icpBadge(lead), e(icpReasonText(lead)), ...evidence.map(e),
    lead.icp_model ? `<small>${e(lead.icp_model)} · v${e(lead.icp_version)}</small>` : ''].filter(Boolean).join('<br>')]);
  if (lead.spreadsheet_rank) pairs.push([t("Classificação na planilha"), e(lead.spreadsheet_rank)]);
  pairs.push([t("Próximo contato"), date(lead.next_contact)], [t("Nota do próximo contato"), e(localized(lead, 'contact_note'))]);
  showDialog(lead.artist || lead.name, `${lead.segment === 'b2c' ? artistAgentBlock(id, artist_agent ?? {}, artist_players?.agent) +
    artistPlayersBlock(id, artist_players) : ''}<div class="detail-actions">
    ${segmentBadge(lead)} ${stageBadge(lead.stage)} ${signingBadge(lead)} ${canEdit(lead) ? `<button class="secondary" data-action="edit" data-id="${id}">${t("Editar lead")}</button>` : ''}
    ${isTeamLead() ? '' : `<button class="primary" data-action="sdr" data-id="${id}">${t("Agente SDR")}</button>`}
    ${signingButton(lead)}
    ${isManager() && lead.stage === 'splits_confirmed' ? `<button class="secondary" data-action="${lead.signing_status === 'pending' ? 'approve-signing' : 'review-signing'}" data-id="${id}">${t("Remuneração na assinatura")}</button>` : ''}
    <button class="secondary" data-action="meetings" data-id="${id}">${t("Reuniões")}</button>
    ${lead.icp_reasons ? `<button class="secondary" data-action="icp-explain" data-id="${id}">${t("Explicar esta nota")}</button>` : ''}
    ${isManager() ? `<button class="secondary" data-action="icp-score" data-id="${id}">${t("Pontuar lead")}</button>` : ''}
    ${isAdmin() && hasSignedContract(lead.stage) ? `<button class="primary" data-action="recovery" data-lead="${id}">${icon('plus')} ${t("Registrar recebimento")}</button>` : ''}
    ${can_delete ? `<button class="danger" data-action="delete" data-id="${id}">${t("Excluir lead")}</button>` : ''}
  </div>${lead.signing_status === 'rejected' ? `<p class="form-error">${e(t("Assinatura rejeitada: {reason}", { reason: localized(lead, 'signing_reason') }))}</p>` : ''}
  <dl class="details">${pairs.map(([label, value]) => `<div><dt>${label}</dt><dd>${value === '' ? '—' : value}</dd></div>`).join('')}</dl>
  ${isManager() && hasSignedContract(lead.stage) ? `<section class="document-item"><h3>${t("Contrato assinado")}</h3>
    <button class="secondary" data-action="correct-signing" data-id="${id}">${t("Corrigir comissão")}</button></section>` : ''}
  ${prospectAssessment(lead)}
  ${verificationView(verification, true, artist_players?.producer ?? isProducerLead(lead, verification?.evidence))}
  ${royaltySignals(lead, verification)}
  <section class="history"><h3>${t("Histórico de atividades")}</h3>${canEdit(lead) ? `<form data-form="note" data-id="${id}">
    ${textarea('note', t("Adicionar nota"), '', 5000)}<label class="contact-check"><input type="checkbox" name="contacted"> ${t("Registrar contato realizado")}</label>
    <button class="secondary">${t("Salvar nota")}</button><p class="form-error" role="alert"></p>
  </form>` : ''}<ul>${activity.map(item => `<li><b>${e(item.authorName)}</b><small>${at(item.at)}</small><p>${e(activityText(item))}</p></li>`).join('')}</ul></section>`);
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
  if (event.target.id === 'sdr-search') {
    const picker = event.target.form.elements.lead;
    picker.innerHTML = options(sdrLeadChoices(event.target.value), picker.value);
    return;
  }
  if (event.target.hasAttribute('data-date')) {
    event.target.value = formatDateEntry(event.target.value);
    const form = event.target.form;
    if (event.target.name === 'recovered' && event.target.value.length === 10 &&
      form?.dataset.form === 'recovery' && form.elements.status.value === 'expected') {
      form.elements.status.value = 'pending';
    }
    return;
  }
  if (event.target.id === 'search') state.search = event.target.value;
  else if (event.target.id === 'icp-minimum') state.icpMinimum = event.target.value;
  else return;
  refreshResults();
});

document.addEventListener('change', async event => {
  const target = event.target;
  if (target.dataset.locale !== undefined) {
    const previous = locale;
    try {
      if (state.data || state.authUser) await api('locale', 'PATCH', { locale: target.value });
      setLocale(target.value);
      if (state.data) {
        render();
        if (['strategy', 'approvals'].includes(state.page)) {
          const selected = locale;
          const ideas = await api('strategy');
          if (locale === selected && ['strategy', 'approvals'].includes(state.page)) {
            state.strategyIdeas = ideas;
            render();
          }
        }
      }
      else showAuth(state.authUser);
      document.querySelector?.('[data-locale]')?.focus();
    } catch (error) {
      target.value = previous;
      toast(error.message);
    }
    return;
  }
  if (['stage-filter', 'rep-filter', 'tier-filter', 'genre-filter', 'country-filter'].includes(target.id)) {
    state[target.id.split('-')[0]] = target.value;
    refreshResults();
  } else if (target.name === 'status' && target.form?.dataset.form === 'recovery') {
    target.form.querySelector('.payment-fields').hidden = target.value !== 'paid';
  } else if (target.dataset.move && target.value) {
    target.disabled = true;
    try {
      const lead = state.data.leads.find(lead => lead.id === Number(target.dataset.move));
      if (!hasSignedContract(lead?.stage) && hasSignedContract(target.value)) {
        await showSigning(target.dataset.move, 'move', target.value);
      } else {
        await api('leads/' + target.dataset.move, 'PATCH', { stage: target.value });
        await refresh();
        toast(t("Etapa atualizada."));
      }
    } catch (error) {
      toast(error.message);
    } finally {
      target.value = '';
      target.disabled = false;
    }
  }
  if (target.id === 'bdr-country') {
    state.bdrCountry = target.value;
    void loadBdr().then(() => { if (state.page === 'prospecting') render(); }).catch(error => toast(t(error.message)));
  }
  if (target.id === 'icp-filter') {
    state.icpFilter = target.value;
    refreshResults();
  }
});

document.addEventListener('click', async event => {
  const button = event.target.closest('button[data-action], button[data-page], .brand');
  if (!button) return;
  if (button.classList.contains('brand') || button.dataset.page) {
    event.preventDefault();
    if (!state.data) return;
    const page = button.dataset.page || pages()[0][0];
    if (!pages().some(([id]) => id === page)) return;
    const request = ++navigation;
    const scope = ['funnel', 'leads'].includes(page) ? 'pipeline'
      : ['dashboard', 'wallet', 'approvals', 'sdr', 'settings'].includes(page) ? page : 'workspace';
    try {
      const [data, users, report, icp, docs, perf, alertData, fireflies, instructions, verificationStatus, , sdrQueue, sdrSettings, strategyIdeas] = await Promise.all([
        api('bootstrap?scope=' + scope),
        page === 'users' ? api('users') : null,
        page === 'reports' ? api('reports?' + new URLSearchParams(state.reportFilters ?? {})) : null,
        page === 'icp' ? api('icp') : null,
        page === 'documents' ? api('documents') : null,
        page === 'performance' ? api(isManager() ? 'performance?' + new URLSearchParams(state.performanceFilters ?? {}) : 'partner/performance') : null,
        page === 'alerts' ? api('alerts') : null,
        page === 'settings' && isAdmin() ? api('fireflies/settings') : null,
        page === 'settings' && isAdmin() ? api('agent-instructions') : null,
        page === 'settings' && isAdmin() ? api('agent/settings') : null,
        page === 'prospecting' && isManager() ? loadBdr() : null,
        ['approvals', 'sdr'].includes(page) ? api('sdr/queue') : null,
        page === 'settings' && isAdmin() ? api('sdr/settings') : null,
        ['strategy', 'approvals'].includes(page) ? api('strategy') : null,
      ]);
      if (request !== navigation) return;
      if (data.user.id !== state.data.user.id || data.user.role !== state.data.user.role) {
        showAuth(null, t("Sua sessão expirou. Entre novamente."));
        return;
      }
      state.data = { ...state.data, ...data };
      if (users) state.users = users;
      if (report) state.report = report;
      if (icp) state.icp = icp;
      if (docs) state.documents = docs;
      if (perf) {
        if (isManager()) applyPerformance(perf, state.performanceFilters);
        else state.performance = perf;
      }
      if (alertData) state.alerts = alertData;
      if (fireflies) state.fireflies = fireflies;
      if (instructions) state.instructions = instructions;
      if (page === 'prospecting') state.bdrChat = null;
      if (verificationStatus) state.verificationStatus = verificationStatus;
      if (sdrQueue) state.sdrQueue = sdrQueue;
      if (sdrSettings) state.sdrSettings = sdrSettings;
      if (strategyIdeas) state.strategyIdeas = strategyIdeas;
      state.page = page;
      render();
      main.focus({ preventScroll: true });
    } catch (error) {
      if (request === navigation) toast(error.message);
    }
    return;
  }
  const { action, id, lead } = button.dataset;
  try {
    if (action === 'sdr') { await showSdr(id); return; }
    if (action === 'sdr-copy') { await copySdr(button); return; }
    if (action === 'filter-bdr-status') {
      state.bdrStatus = button.dataset.segment;
      await loadBdr();
      render();
      document.querySelector('[data-action="filter-bdr-status"][aria-pressed="true"]')?.focus();
      return;
    }
    if (action === 'filter-bdr-segment') {
      state.bdrSegment = button.dataset.segment;
      await loadBdr();
      if (state.page !== 'prospecting') return;
      render();
      document.querySelector(`[data-action="filter-bdr-segment"][aria-pressed="true"]`)?.focus();
      return;
    }
    if (action === 'filter-segment') {
      state.segment = button.dataset.segment;
      for (const option of button.parentElement.querySelectorAll('button')) {
        option.setAttribute('aria-pressed', String(option === button));
      }
      refreshResults();
      return;
    }
    if (action === 'meetings') {
      await showMeetings(id);
      return;
    }
    if (action === 'icp-explain') {
      const result = await api('icp/explain/' + id);
      showDialog(t("Explicar esta nota"), `<div class="form-content">${assessmentResult(result)}</div>`);
      return;
    }
    if (action === 'prospect-create') {
      const draft = { ...state.prospectDraft };
      draft.evaluationId = state.prospectResult.evaluationId;
      for (const key of prospectNumbers) draft[key] = draft[key] === '' ? null : Number(draft[key]);
      draft.us_share_bps = draft.us_share_bps == null ? null : Math.round(draft.us_share_bps * 100);
      leadForm(draft);
      return;
    }
    if (action === 'bdr-chat-create') {
      const { draft, evaluationId } = state.bdrChat.result;
      leadForm({ ...draft, evaluationId });
      return;
    }
    if (action === 'bdr-chat-suggest' || action === 'bdr-chat-exclude') {
      button.disabled = true;
      const request = navigation;
      try {
        const chat = await api('bdr/chat', 'POST', action === 'bdr-chat-exclude'
          ? { action: 'exclude', evaluationId: state.bdrChat.result.evaluationId } : { action: 'suggest' });
        if (request === navigation && state.page === 'prospecting') state.bdrChat = chat;
        if (isManager()) await loadBdr();
        if (request === navigation && state.page === 'prospecting') render();
      } finally { button.disabled = false; }
      return;
    }
    if (action === 'performance-export') {
      downloadCsv('handa-performance.csv', [[t("Partner"), t("Segmento"), ...performanceMetrics.map(([, label]) => t(label))],
        ...performanceColumns().selected.map(row => [row.name, state.performanceFilters?.segment?.toUpperCase() || t("Todos os segmentos"),
          ...performanceMetrics.map(([key, , format]) => performanceValue(row[key], format))])]);
      return;
    }
    if (action === 'document-download') {
      const { kind } = button.dataset;
      const file = await api(kind === 'prepared' ? `documents/submissions/${id}/prepared`
        : `documents/${kind === 'receipt' ? 'submissions' : kind}/${id}`);
      if (kind === 'receipt') downloadDocument(JSON.stringify({ ...file.receipt, pdfSha256: file.pdfSha256 }, null, 2), 'application/json', 'handa-receipt.json');
      else downloadDocument(Uint8Array.from(atob(file.pdf), c => c.charCodeAt(0)), 'application/pdf', 'handa-' + kind + '-' + id + '.pdf');
      return;
    }
    if (action === 'document-revoke') {
      if (confirm(t("Revogar este convite?"))) { await api('documents/invites/' + id, 'DELETE'); await reloadDocuments(); }
      return;
    }
    if (action === 'document-review') {
      const item = state.documents.submissions.find(row => row.id === Number(id));
      showDialog(t("Revisar assinatura"), `<form class="dialog-form" data-form="document-review" data-id="${id}"><div class="form-content">
        ${item.method === 'gov' ? `<p><a href="https://validar.iti.gov.br/" target="_blank" rel="noopener noreferrer">${t("Validar PDF no ITI")}</a></p>
          <p><strong>${t(!item.hasPrepared ? "PDF preparado original indisponível" : item.contentMatches
            ? "Base idêntica ao PDF preparado" : "Conteúdo diferente do PDF preparado")}</strong></p>
          ${item.hasTrailingBytes ? `<p>${t("Contém revisões posteriores.")}</p>` : ''}
          <p>${t("Confirme no validador do ITI que não há alterações após a assinatura.")}</p>
          <p>${documentButton(item.id, 'prepared', t(item.hasPrepared ? "Baixar PDF preparado" : "Baixar PDF reconstruído para comparação"))}</p>
          <label class="check-line"><input type="checkbox" name="verified"> ${t("Confirmei a assinatura e a identidade do Partner no ITI.")}</label>
          <label class="check-line"><input type="checkbox" name="confirmContent"> ${t("Comparei o conteúdo e confirmei no ITI que não há alterações após a assinatura.")}</label>` : ''}
        ${select('decision', t("Decisão"), [['approve', t("Aprovar")], ['reject', t("Rejeitar")]], 'approve')}
        ${textarea('reason', t("Motivo da rejeição"), '', 500)}</div>${actions(t("Salvar"))}</form>`);
      return;
    }
    if (action === 'document-activate') {
      const row = state.documents.submissions.find(item => item.id === Number(id));
      const result = await api('documents/submissions/' + id, 'PATCH', { decision: 'activate' });
      temporaryPassword({ ...result, user: { name: row.name, email: row.email } });
      await reloadDocuments();
      return;
    }
    if (action === 'logout') {
      await api('logout', 'POST', {});
      showAuth();
    }
    if (action === 'new-user') userForm();
    if (action === 'icp-sort') {
      state.icpSort = state.icpSort === -1 ? 1 : -1;
      refreshResults();
    }
    if (['icp-refresh', 'icp-score', 'icp-suggest', 'icp-approve', 'icp-reject'].includes(action)) {
      button.disabled = true;
      try {
        if (action === 'icp-score') {
          await api('icp/score', 'POST', id ? { id: Number(id) } : {});
          toast(t("Pontuação solicitada. Atualize para ver o resultado."));
        }
        if (action === 'icp-suggest') await api('icp/proposals', 'POST', {});
        if (action === 'icp-approve' || action === 'icp-reject') {
          await api('icp/proposals/' + id, 'PATCH', { decision: action.slice(4) });
        }
        if (state.page === 'icp') { await loadIcp(); render(); }
      } finally { button.disabled = false; }
    }
    if (action === 'edit-user') editUserForm(state.users?.find(user => user.id === Number(id)));
    if (action === 'org-chart') orgChart();
    if (action === 'reset-user') userForm(state.users.find(user => user.id === Number(id)));
    if (action === 'disable-user' && confirm(t("Desativar o acesso deste usuário?"))) {
      await api('users/' + id, 'PATCH', { active: false });
      await loadUsers();
      render();
      toast(t("Acesso desativado."));
    }
    if (action === 'close') dialog.close();
    if (action === 'new') leadForm();
    if (action === 'detail') await showDetail(id);
    if (action === 'report-print') window.print();
    if (action === 'import-template') {
      const headers = ['Nome completo', 'Nome artístico', 'E-mail', 'Telefone', 'País', 'Gênero', 'Distribuidora', 'Editora', 'Links', 'Faixas',
        'Estimativa', 'Tier', 'Segmento', 'Tipo de empresa', 'Artistas no catálogo', 'Mercados de distribuição', 'Lançamentos no catálogo',
        'Partner', 'IPI', 'Sociedade de gestão coletiva', 'Próximo contato', 'Nota do próximo contato', 'Notas'];
      downloadCsv('handa-leads-template.csv', [headers.map(label => t(label))]);
    }
    if (action === 'import-commit') {
      if (!confirm(t("Importar as linhas válidas com o mapeamento da prévia?"))) return;
      button.disabled = true;
      try {
        const { preview, ...draft } = state.importDraft;
        state.importResult = await api('leads/import', 'POST', { ...draft, mapping: preview.mapping, commit: true });
        state.importDraft = null;
        await refresh();
      } finally { button.disabled = false; }
    }
    if (action === 'report-sort') {
      const sort = state.reportSort ?? { key: 'contracts', direction: -1 };
      state.reportSort = { key: id, direction: sort.key === id ? -sort.direction : id === 'name' ? 1 : -1 };
      render();
    }
    if (action === 'report-export') {
      const sourceRows = reportRows(id);
      const splitRoles = id === 'recoveries' && sourceRows.some(row => row.split) ? ['partner', 'team_lead', 'manager'] : [];
      const columns = [...reportColumns[id], ...splitRoles.map(role => [role, roleLabel(role), 'money'])];
      const aggregate = id === 'partners' || id === 'funnel';
      const segment = state.reportFilters?.segment?.toUpperCase() || t("Todos os segmentos");
      const rows = sourceRows.map(row => [
        ...(aggregate ? [segment] : []),
        ...columns.map(([key, , format]) => splitRoles.includes(key) ?
          reportValue(row.split?.filter(slice => slice.role === key).reduce((sum, slice) => sum + slice.commission, 0), format) :
          id === 'recoveries' && row.split && key === 'rep' ? t("Pool LatAm") : key === 'segment' ? row.segment?.toUpperCase() :
          key === 'business_type' && row.business_type ? t(Object.fromEntries(businessTypes)[row.business_type]) :
            reportValue(row[key] || (key === 'artist' ? row.name : row[key]), format)),
      ]);
      downloadCsv(`handa-${id}.csv`, [[...(aggregate ? [t("Segmento")] : []), ...columns.map(([, label]) => t(label))], ...rows]);
    }
    if (['request-signing', 'approve-signing', 'review-signing'].includes(action) || (action === 'correct-signing' && isManager())) {
      await showSigning(id, action.replace('-signing', ''));
    }
    if (action === 'reject-signing') {
      showDialog(t("Rejeitar assinatura"), `<form class="dialog-form" data-form="reject-signing" data-id="${id}">
        <div class="form-content">${textarea('reason', t("Motivo da rejeição"), '', 500)}</div>${actions(t("Rejeitar"))}</form>`);
    }
    if (action === 'edit') {
      const [{ lead: freshLead }, data] = await Promise.all([api('leads/' + id), api('bootstrap')]);
      state.data = data;
      leadForm(freshLead);
    }
    if (action === 'recovery') {
      const data = state.page === 'wallet' ? state.data : await api('bootstrap?scope=wallet');
      recoveryForm(data.leads, data.recoveries.find(row => row.id === Number(id)), Number(lead));
    }
    if (action === 'delete' && confirm(t("Excluir este lead e o histórico de atividades?"))) {
      await api('leads/' + id, 'DELETE');
      dialog.close();
      await refresh();
      toast(t("Lead excluído."));
    }
  } catch (error) {
    toast(error.message);
  }
});

document.addEventListener('submit', async event => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const { form: key, id } = form.dataset;
  const signingWrite = key === 'signing-confirm' || signingTermForms.includes(key);
  if (signingWrite && signingWritePending) return;
  const errorBox = form.querySelector('.form-error');
  const button = form.querySelector('button:not([type="button"])');
  button.disabled = true;
  errorBox.textContent = '';
  const data = Object.fromEntries(new FormData(form));
  if (signingWrite) signingWritePending = true;
  try {
    if (signingTermForms.includes(key)) {
      if (!form.reportValidity()) return;
      const incomplete = [...dialog.querySelectorAll('[data-signing-terms] input[type="number"]:invalid')]
        .find(control => control.validity.badInput);
      if (incomplete) {
        incomplete.reportValidity();
        return;
      }
      const drafts = Object.fromEntries(signingDrafts().filter(draft => draft.key !== key).map(draft => [draft.key, draft.changed]));
      await api('leads/' + id + '/' + signingTermPath(key), 'PATCH', signingTermPayload(key, data));
      await refresh();
      await showSigning(id, form.dataset.mode, form.dataset.stage, drafts);
      return;
    }
    if (key === 'signing-confirm') {
      const { mode, stage } = form.dataset;
      const edits = isManager() ? signingDrafts().filter(({ form, changed }) =>
        Object.keys(changed).length || form.querySelector('input:invalid')) : [];
      if (edits.some(({ form }) => !form.reportValidity())) return;
      const terms = Object.fromEntries(edits.map(({ key, values }) => [signingTermPath(key), signingTermPayload(key, values)]));
      const hasEdits = edits.length > 0;
      if (mode === 'move') {
        if (hasEdits) await api('leads/' + id + '/signing', 'PATCH', terms);
        await api('leads/' + id, 'PATCH', { stage });
      } else {
        await api('leads/' + id + '/signing', 'POST', { decision: mode, ...(hasEdits ? { terms } : {}) });
      }
      dialog.close();
      await refresh();
      toast(t(mode === 'move' ? "Etapa atualizada." : mode === 'approve' ? "Assinatura aprovada." : "Contrato enviado para assinatura."));
      return;
    }
    if (key === 'sdr-settings') {
      state.sdrSettings = await api('sdr/settings', 'PATCH', { days: Number(data.days) });
      render();
      return;
    }
    if (key === 'agent-goals') {
      state.data.agentGoals = await api('agent/goals', 'PATCH', { bdrTarget: Number(data.bdrTarget), sdrTarget: Number(data.sdrTarget) });
      render();
      return;
    }
    if (['sdr-quick', 'sdr-generate', 'sdr-decision', 'sdr-public', 'sdr-contact'].includes(key)) {
      const lead = key === 'sdr-quick' ? data.lead : id;
      const base = sdrBase(lead);
      if (key === 'sdr-quick') await api(base + '/drafts', 'POST', { kind: 'first_contact' });
      const generated = key === 'sdr-generate' ? await api(base + '/drafts', 'POST', data) : null;
      const action = event.submitter?.value;
      const approving = key === 'sdr-decision' && action === 'approve';
      let settleApproval;
      const clipboard = approving ? writeApprovedSdrClipboard([data.subject.trim(), data.body.trim(),
        form.querySelector('[data-sdr-signature]').textContent].filter(Boolean).join('\n\n'),
      new Promise(resolve => { settleApproval = resolve; })) : null;
      if (key === 'sdr-decision') {
        try {
          await api(base + '/drafts/' + form.dataset.draft, 'PATCH',
            { ...data, action, ...(approving ? { channel: 'copy' } : {}) });
          settleApproval?.(true);
        } catch (error) {
          settleApproval?.(false);
          if (approving) toast(t(error.message));
          throw error;
        }
      }
      if (key === 'sdr-public') await api(base + '/contacts', 'POST', {});
      if (key === 'sdr-contact') await api(base + '/contacts/' + form.dataset.contact, 'PATCH', {});
      if (['approvals', 'sdr'].includes(state.page)) { state.sdrQueue = await api('sdr/queue'); render(); }
      await showSdr(lead);
      if (approving) {
        const copy = dialog.querySelector(`[data-sdr-draft="${CSS.escape(form.dataset.draft)}"] [data-action="sdr-copy"]`);
        if (copy) await copySdr(copy, clipboard);
      }
      if (generated?.quotaExhausted) toast(t("Resposta registrada. A cota diária acabou; nenhum rascunho foi gerado."));
      return;
    }
    if (key === 'login' || key === 'change-password') {
      const { user } = await api(key, 'POST', data);
      await enter(user);
      return;
    }
    if (key === 'document-upload') {
      await api('documents/versions', 'POST', { kind: data.kind, label: data.label, pdf: await readDocumentFile(data.pdf) });
      await reloadDocuments();
      return;
    }
    if (key === 'strategy-submit' || key === 'strategy-decision') {
      if (key === 'strategy-submit') await api('strategy', 'POST', data);
      else await api('strategy/' + id, 'PATCH', { ...data, status: event.submitter?.value });
      state.strategyIdeas = await api('strategy');
      if (['strategy', 'approvals'].includes(state.page)) render();
      return;
    }
    if (key === 'prospect') {
      const payload = { ...data };
      for (const key of prospectNumbers) if (key in payload) payload[key] = payload[key] === '' ? null : Number(payload[key]);
      if (payload.us_share_bps != null) payload.us_share_bps = Math.round(payload.us_share_bps * 100);
      state.prospectResult = await api('icp/assess', 'POST', payload);
      state.prospectDraft = data;
      if (state.page === 'prospecting') render();
      return;
    }
    if (['bdr-chat-search', 'bdr-chat-select', 'bdr-chat-dismiss', 'bdr-chat-clear'].includes(key)) {
      const request = navigation;
      const action = key.slice('bdr-chat-'.length);
      const chat = await api('bdr/chat', 'POST', action === 'search'
        ? { action, name: data.name, country: data.country, fresh: !state.bdrChat?.turns.length }
        : action === 'select' ? { action, indices: [Number(id)] } : { action });
      if (request === navigation && state.page === 'prospecting') { state.bdrChat = chat; render(); }
      return;
    }
    if (key === 'verification-settings') {
      state.verificationStatus = await api('agent/settings', 'PATCH', { source: id, enabled: data.enabled === 'on', budget: Number(data.budget) });
      if (state.page === 'settings') render();
      return;
    }
    if (key === 'discovery-settings') {
      state.verificationStatus = await api('agent/settings', 'PATCH', { dailyCap: Number(data.dailyCap) });
      if (state.page === 'settings') render();
      return;
    }
    if (key === 'markets') await api('markets', 'PATCH', { markets: new FormData(form).getAll('market') });
    if (key === 'fireflies') {
      state.fireflies = await api('fireflies/settings', 'PATCH', { key: data.key, clear: data.clear === 'on', deleteAfter: data.deleteAfter === 'on' });
      render();
      return;
    }
    if (key === 'agent-instructions') {
      await api('agent-instructions', 'POST', { agent: id, instruction: data.instruction });
      state.instructions = await api('agent-instructions');
      render();
      return;
    }
    if (key === 'meeting-manual' || key === 'meeting-fireflies') {
      const consent = data.consent === 'on';
      let transcript = data.transcript;
      if (data.file?.size) {
        if (data.file.size > 400000 || !/\.(?:txt|vtt|srt)$/i.test(data.file.name)) throw new Error(t("Arquivo de transcrição inválido."));
        transcript = await data.file.text();
      }
      await api('leads/' + id + '/meetings', 'POST', key === 'meeting-manual' ? { consent, transcript } :
        { consent, source: 'fireflies', externalId: data.externalId });
      await showMeetings(id);
      return;
    }
    if (key === 'performance-filters') {
      const { from, to, country, segment } = data;
      const filters = Object.fromEntries(Object.entries({ from: parseDate(from), to: parseDate(to), country, segment }).filter(([, value]) => value));
      applyPerformance(await api('performance?' + new URLSearchParams(filters)), filters);
      render();
      return;
    }
    if (key === 'performance-compare') {
      const ids = new FormData(form).getAll('partner').map(Number);
      if (ids.length < 2 || ids.length > 4) throw new Error(t("Comparar de 2 a 4 Partners"));
      state.performanceComparison = ids;
      render();
      return;
    }
    if (key === 'bdr-ingest') {
      if (data.file.size > 1024 * 1024) throw new Error(t("O tamanho da solicitação excede o limite permitido."));
      const text = await data.file.text();
      const csv = /\.csv$/i.test(data.file.name);
      let payload;
      try { payload = csv ? text : JSON.parse(text); }
      catch { throw new Error(t("Dados inválidos.")); }
      state.bdrSummary = await api('bdr/ingest', 'POST', payload, csv ? 'text/csv' : 'application/json');
      await loadBdr();
      render();
      return;
    }
    if (['bdr-approve', 'bdr-dismiss', 'bdr-restore'].includes(key)) {
      const decision = key.slice('bdr-'.length);
      try {
        await api('bdr/' + id + '/' + decision, 'POST', decision === 'approve' ? { rep: Number(data.rep) || null } :
          decision === 'dismiss' ? { reason: data.reason } : {});
      } catch (error) {
        if (!error.existing) throw error;
        await loadBdr();
        render();
        toast(error.message);
        return;
      }
      await loadBdr();
      await refresh();
      return;
    }
    if (key === 'document-invite') {
      const result = await api('documents/invites', 'POST', { days: Number(data.days) });
      showDialog(t("Código de convite"), `<div class="form-content"><p>${t("Copie o código agora. Ele não será exibido novamente.")}</p>
        <p><a href="/onboarding">${t("Abrir página de cadastro")}</a></p><code class="document-hash">${e(result.code)}</code></div>`);
      await reloadDocuments();
      return;
    }
    if (key === 'document-review') {
      await api('documents/submissions/' + id, 'PATCH', { ...data, verified: data.verified === 'on',
        confirmContent: data.confirmContent === 'on' });
      dialog.close();
      await reloadDocuments();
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
    if (key === 'edit-user') {
      const { sessionRevoked } = await api('users/' + id, 'PATCH', data);
      if (sessionRevoked && Number(id) === state.data.user.id) {
        showAuth(null, t("Perfil salvo. Entre novamente."));
        return;
      }
      dialog.close();
      await loadUsers();
      await refresh();
      return;
    }
    if (key === 'lead') {
      if (id) for (const field of ['youtube_views', 'catalog_start_year', 'us_potential', 'catalog_release_count']) {
        const control = form.elements[field];
        const initial = control?.options ? [...control.options].find(option => option.defaultSelected)?.value ?? '' : control?.defaultValue;
        if (data[field] === initial) delete data[field];
      }
      if (form.elements.tracks.validity.badInput) throw new Error(t("Informe um número inteiro de faixas."));
      if (data.segment === 'b2b') for (const field of ['roster_size', 'distribution_markets', 'catalog_release_count']) {
        if (!form.elements[field].checkValidity()) {
          form.elements[field].reportValidity();
          return;
        }
      }
      data.tracks = data.tracks === '' ? null : Number(data.tracks);
      data.estimate = parseUSD(data.estimate, locale);
      data.next_contact = parseDate(data.next_contact);
      for (const [field] of audienceFields) {
        if (form.elements[field]?.validity.badInput) throw new Error(t("Informe um valor de público válido."));
        if (field in data) data[field] = data[field] === '' ? null :
          field === 'us_share_bps' ? Math.round(Number(data[field]) * 100) : Number(data[field]);
      }
      if (form.elements.catalog_start_year?.validity.badInput) throw new Error(t("Informe um valor de público válido."));
      if ('catalog_start_year' in data) data.catalog_start_year = data.catalog_start_year === '' ? null : Number(data.catalog_start_year);
      if ('rep' in data) data.rep = Number(data.rep);
      const currentStage = form.elements.stage?.dataset?.currentStage;
      const signingStage = currentStage && !hasSignedContract(currentStage) && hasSignedContract(data.stage) ? data.stage : null;
      if (signingStage) delete data.stage;
      const save = payload => api(id ? 'leads/' + id : 'leads', id ? 'PATCH' : 'POST', payload);
      let saved;
      try {
        saved = await save(data);
      } catch (error) {
        if (!error.existing) throw error;
        if (!confirm(t("Já existe um artista parecido: {name}. Salvar mesmo assim?", { name: error.existing.name }))) return;
        saved = await save({ ...data, force: true });
      }
      if (state.bdrChat?.result?.evaluationId === data.evaluationId && data.evaluationId) {
        state.bdrChat.result.created = true;
      }
      if (signingStage) {
        await refresh();
        await showSigning(id || saved.id, 'move', signingStage);
        return;
      }
      dialog.close();
    }
    if (key === 'note') {
      data.contacted = data.contacted === 'on';
      await api('leads/' + id + '/activity', 'POST', data);
      await showDetail(id);
    }
    if (key === 'report-filters') {
      const filters = { ...data, from: parseDate(data.from), to: parseDate(data.to) };
      await loadReport(Object.fromEntries(Object.entries(filters).filter(([, value]) => value)));
      render();
      return;
    }
    if (key === 'import-file') {
      const file = data.file;
      if (!file?.size) throw new Error(t("Selecione um arquivo CSV ou XLSX."));
      if (file.size > 5 * 1024 * 1024) throw new Error(t("O tamanho da solicitação excede o limite permitido."));
      const fileData = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.onerror = () => reject(new Error(t("O arquivo não pôde ser lido.")));
        reader.readAsDataURL(file);
      });
      const draft = { filename: file.name, file: fileData, rep: state.data.user.id, tier: '', policy: 'skip' };
      state.importDraft = { ...draft, preview: await api('leads/import', 'POST', draft) };
      state.importResult = null;
      render();
      return;
    }
    if (key === 'import-preview') {
      const { filename, file } = state.importDraft;
      const draft = { filename, file, rep: data.rep, tier: data.tier, policy: data.policy };
      const mapping = Object.fromEntries(Object.entries(data).filter(([key, value]) => key.startsWith('map_') && value !== '')
        .map(([key, value]) => [key.slice(4), Number(value)]));
      state.importDraft = { ...draft, preview: await api('leads/import', 'POST', { ...draft, mapping }) };
      render();
      return;
    }
    if (key === 'reject-signing') {
      await api('leads/' + id + '/signing', 'POST', { decision: 'reject', reason: data.reason });
      dialog.close();
    }
    if (key === 'recovery') {
      if ('lead' in data) data.lead = Number(data.lead);
      data.amount = parseUSD(data.amount, locale);
      data.recovered = parseDate(data.recovered);
      data.due = parseDate(data.due);
      data.paid_on = data.status === 'paid' ? parseDate(data.paid_on) : null;
      const save = payload => api(id ? 'recoveries/' + id : 'recoveries', id ? 'PATCH' : 'POST', payload);
      try {
        await save(data);
      } catch (error) {
        if (!error.duplicateReceipt) throw error;
        if (!confirm(error.message + ' ' + t("Salvar mesmo assim?"))) return;
        await save({ ...data, force: true });
      }
      dialog.close();
    }
    if (key === 'settings') {
      if (rateFields.some(([key]) => data[key] === '' || !Number.isFinite(Number(data[key])))) throw new Error(t("Informe um percentual de 0 a 100."));
      await api('settings', 'PATCH', { latam_rates: Object.fromEntries(rateFields.map(([key]) => [key, Math.round(Number(data[key]) * 100)])) });
    }
    if (key === 'artist-agent') {
      if (!form.reportValidity()) return;
      await api('leads/' + id + '/artist-agent', 'PATCH', data);
      await showDetail(id);
      return;
    }
    if (key === 'artist-players' || key === 'artist-research') {
      if (!form.reportValidity()) return;
      const { status } = await api('leads/' + id + '/' + key, key === 'artist-players' ? 'PATCH' : 'POST', data);
      if (status === 'error' || status === 'disabled') throw new Error(t("Pesquisa indisponível."));
      await showDetail(id);
      if (status === 'cached' || status === 'not_found' || status === 'no_public_artist')
        toast(t("Nenhuma nova informação verificada."));
      if (status === 'deferred' || status === 'waiting_for_primary')
        toast(t("Pesquisa adiada. As fontes indisponíveis serão consultadas novamente."));
      return;
    }
    await refresh();
    toast(({ lead: t("Lead salvo."), note: t("Nota adicionada."), recovery: t("Recebimento salvo."), settings: t("Configuração salva."),
      'reject-signing': t("Assinatura rejeitada.") })[key]);
  } catch (error) {
    if (errorBox.isConnected && (!dialog.contains(form) || dialog.open)) errorBox.textContent = t(error.message);
    else toast(t(error.message));
  } finally {
    button.disabled = false;
    if (signingWrite) signingWritePending = false;
  }
});

try {
  const { user } = await api('session');
  await enter(user);
} catch (error) {
  showAuth(null, error.status === 401 ? '' : error.message);
}
