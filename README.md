# Handa CRM

Protótipo em português para acompanhar leads de direitos musicais na América Latina, da prospecção à assinatura do contrato e ao repasse de comissões.

## BDR Discovery and meeting imports

### Verification agent and BDR chat

In **Prospecção inicial**, search by public stage name, then select up to one
matching profile per provider for that artist. Only your account sees your chat.
You can add the assessment to the pipeline or send it to the staff review queue.
The agent does not contact artists or send outreach.

Render environment variables (configure only the providers you want to use):

| Variable | Purpose |
| --- | --- |
| `YOUTUBE_API_KEY` | YouTube Data API v3 channel views and subscribers |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | Spotify artist profile and release credits; does not require followers, popularity or genre and does not supply monthly listeners |
| `MUSICBRAINZ_USER_AGENT` | MusicBrainz application/version and operator contact, e.g. `HandaCRM/1.0 (ops@example.com)` |
| `LASTFM_API_KEY` | Optional Last.fm listener count |
| `BANDSINTOWN_APP_ID` | Optional upcoming U.S. shows; a proxy, not measured U.S. audience |
| `GEMINI_API_KEY`, `GEMINI_API_KEYS`, `GEMINI_API_KEY_2` | Primary key, optional comma-separated additional keys, then the optional legacy secondary key; duplicates are ignored |
| `GEMINI_MODELS` | Comma-separated model chain (default: `gemini-2.5-flash,gemini-2.5-flash-lite,gemini-2.0-flash`) |
| `GEMINI_GROUNDED_MODELS` | Optional model chain for Google Search; when neither model chain is configured, grounded research uses `gemini-3.5-flash,gemini-2.5-flash,gemini-2.5-flash-lite` |
| `GEMINI_REQUESTS_PER_MINUTE`, `GEMINI_REQUESTS_PER_DAY` | Persisted request caps per key/model, by UTC minute and day (defaults: 5 and 20) |
| `GROQ_API_KEY`, `GROQ_MODEL` | Optional structured ICP fallback (default: `llama-3.3-70b-versatile`) |
| `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` | Optional structured ICP fallback after Groq (default: `openrouter/free`); overrides must support JSON |
| `HANDA_AGENT_TOKEN` | Shared secret for scheduler requests; also set as a GitHub Actions repository secret |

Set the optional GitHub Actions repository variable `APP_URL` if targeting a
different deployment. The hourly workflow invokes `POST /api/agent/tick` using a
Bearer token; the in-app worker also runs while Render is awake. Admins can
disable sources and lower per-source daily unit budgets in **Configurações**.
Public sources do not supply every ICP field: unsupported metrics remain
unknown and never substitute for publishing ownership or measured U.S. listeners.
ICP explanations fall back from Gemini 3.5 Flash Lite to Gemini 3.1 Flash Lite
on quota or transient HTTP errors, then to OpenRouter if configured. Daily
Gemini quota errors respect the provider's reset delay without blocking the
fallback. Meeting audits continue to use the primary Gemini model and still
require the existing Fireflies encryption setting for Fireflies imports.

**Daily BDR discovery.** The app checks for unrun markets on startup and every
five minutes while awake. The same Actions workflow also calls
`POST /api/agent/discovery` daily at 06:43 UTC with `HANDA_AGENT_TOKEN`.
Runs are scoped to one attempt per enabled market per UTC day. The agent rotates
search seeds from high-scoring leads' genres, searches YouTube Music-category
videos and MusicBrainz artists, deduplicates against leads and suggestions,
and studies matched artist profiles across the enabled sources. YouTube and
MusicBrainz evidence is combined only when MusicBrainz links to that channel. Market labels
come from source profile data, not merely from the search region.
Discovery uses at most a quarter of each daily source budget, and discovery
plus chat together can use at most half, reserving the rest for verification.
Only verified Alta (70+) candidates with model-generated reasons enter
**Sugestões BDR**. If the model is unavailable, discovery stores the study for
the next run without using a suggestion slot. Admins can lower the overall cap (default 20 per UTC day, 0 pauses
discovery) and view market run history in **Configurações**. Admin/Gestor must
still approve each suggestion.

See the [BDR context](context.md) and [BDR playbook](skills/bdr/SKILL.md) for
the mandatory mainstream and major-label/publisher exclusions.
For release cleanup, run `DATABASE_URL=… node scripts/discard-bdr-outsiders.mjs`
to preview matching pending suggestions and flag existing leads using saved evidence only.
Only after backing up production, pass `--apply` to move the matching suggestions
to **Descartados** without deleting them or changing leads.

Discovery searches MusicBrainz's public publisher listings by country as well.
A publisher must have a corroborating website or YouTube link; the listing
alone does not confirm independence or the absence of global sub-publishing.
Record confirmed editorial status explicitly in the lead profile or BDR import.
`BDR_PUBLISHER_EXCLUSIONS` accepts additional comma- or newline-separated legal
names or public aliases, in addition to the built-in major-publisher exclusions.
Eligible high-fit candidates are ranked by publisher priority, then MusicBrainz
recovery signals, then numeric ICP. Recovery signals and publisher priority do
not alter the ICP score.

**Daily agent goals.** The Admin/Gestor dashboard shows today's autonomous BDR
suggestions queued against a default goal of 20, and distinct SDR contacts logged
as sent against a goal of 10. Approvals are shown separately and do not count as
sends. Both counters use UTC to match discovery runs. Admins can edit the targets
in **Configurações**; a target does not change the discovery cap, override quotas
or allow automatic sending.

**Render keep-awake.** The separate public GitHub Actions health check requests
`https://handa-crm.onrender.com/healthz` every ten minutes and can be run manually.
GitHub schedules can be delayed or dropped, so this does not guarantee uptime.

**B2B ICP (provisional).** B2C keeps its existing ICP v2 formula. B2B uses
fixed weights: roster size **25%** (50 artists), catalogue **25%** (500 tracks,
or 200 documented releases when track count is unknown), distribution reach
**20%** (10 markets), Latin American market **15%**, and U.S. presence **15%**
(100,000 U.S. listeners, 25% U.S. audience share, or the recorded U.S.
potential signal). Numeric factors use logarithmic scaling to those targets.
Missing signals are excluded from the score, not scored as zero. Confidence is
high from 65% evidence coverage, medium from 35%, and low below that; a market
alone cannot produce a score. The Alta threshold stays at **70**. A label-like
YouTube channel is only a discovery signal: automatic promotion also requires
a MusicBrainz label in that market which links to the same channel, a measured
catalogue release count, and model-generated reasons.

For a B2B deal, Admin/Gestor can approve a custom Handa fee or Partner
commission. Blank values use the standard rates; the Partner rate cannot exceed
the effective Handa fee. Approval is recorded, and only new receipts use the
new terms. Existing receipts retain their recorded rates.

**Human-approved SDR.** Admin and Gestor create first-contact, follow-up, or
reply drafts on a lead and review them in **Aprovações**. No message is sent by
the app. Approval unlocks copy, email, or WhatsApp; staff opens the external
client and records the send separately. The worker creates one follow-up
draft after four days by default, unless a reply has been logged. Staff selects
the reply classification; the inbound message is never requested or sent to
Gemini. The model receives only public prospect signals and the versioned
SDR instructions for the lead's market. The Gestor profile market defaults
their Performance view when it is enabled.

New Handa-sourced leads default to Handa direct (zero Partner commission
under the current Handa fee, 20% by default). Staff can explicitly hand them
off at the configured Handa-supplied rate (8% by default), subject to existing
signing ownership and approved B2B split terms. Legacy leads and receipts
keep their existing rates unless staff changes a lead's route for future
receipts.

Staff can check up to two already identified official homepage URLs per
lead per UTC day for explicitly listed professional contacts. Checks respect
robots.txt and a separate daily budget. Results retain their source and date
as publicly listed, never verified. Staff must confirm a result before SDR
use, and existing manual contacts take precedence.

**BDR batch ingest (Admin only).** Sign in with an Admin session, then send
`POST /api/bdr/ingest` or use **Prospecção inicial → Sugestões BDR → Importar sugestões**.
Admin/Gestor can use **Excluir** on a BDR chat result to clear the chat and
discard the artist. Discovery skips discarded artists. To return an eligible
artist to review, use **Sugestões BDR → Descartados → Restaurar**.
Send a JSON array (or an object with an `items` array), a raw UTF-8 CSV with
`Content-Type: text/csv`, or a JSON object with a `csv` string. Each request
accepts 1–100 records, up to 1 MiB. Required headers/keys: `name`, `country`
(LATAM ISO code such as `BR`, or a supported localized name).

```json
[
  {
    "name": "Example Artist",
    "country": "BR",
    "genre": "pop",
    "spotify_monthly_listeners": 360000,
    "us_potential": "medium",
    "spotify_url": "https://example.com/profile",
    "spotify_monthly_listeners_source_url": "https://example.com/profile"
  }
]
```

Optional keys include `artist`, `city`, `state`, `tracks`,
`catalog_start_year`, `spotify_monthly_listeners`, `youtube_total_views`
(or `youtube_views`), `youtube_subscribers`, `us_listeners`, `us_share_bps` (0–10000),
`us_potential` (`low`/`medium`/`high`), `publishing_ownership`
(`self`/`independent`/`major`), `label_distributor`, `publishing_situation`,
`audience_growth` (`declining`/`stable`/`growing`), `business_email`,
`public_email`, `booking_phone`, profile URLs, and `*_source_url` links.
Precomputed scores in the input are ignored. The response includes the run ID
and row-level `queued`, `duplicate`, or `invalid` results. The queue shows the
recalibrated deterministic score immediately; Gemini enriches reasons in the
background when configured, using only the allowlisted scoring signals.
Approval creates a Handa-supplied lead at the configured Handa-supplied
commission (8% by default); without a Partner the lead stays with Admin staff
until assigned.

**Meeting audits.** An active Playbook PDF with extractable text and a Gemini
key are required. Only the Playbook text and redacted transcript are used as
meeting evidence; an unredacted copy is stored in the CRM. Recording notice
must be attested for every attach, including Fireflies imports. Admin/Gestor
can pull a transcript by Fireflies meeting ID from the lead's **Reuniões**
dialog. Admins configure the Fireflies key in Settings after setting the
server environment variable `HANDA_FIREFLIES_ENCRYPTION_KEY` (a persistent
base64-encoded 32-byte random key). Back up the encryption key separately
from the database.

The default cleanup toggle deletes Fireflies transcripts only after the
transcript and audit commit in the CRM. Failures retain the CRM copy, are shown
in **Alertas** for Admins, and are retried with backoff. Turning off cleanup
pauses the queue. The manual paste or TXT/VTT/SRT attachment workflow does not
require Fireflies configuration.

## Como executar

Requisito: Node.js 24 LTS (inclui SQLite). O pacote `pg` dá suporte ao PostgreSQL.

```sh
npm ci
npm run build
npm test
npm run start
```

Acesse http://localhost:3000. Use `PORT` para alterar a porta e `HANDA_DB` para alterar o arquivo SQLite (padrão: `~/handa-data/handa.db`). Um banco novo começa apenas com a conta inicial do gerente. Use `HANDA_SEED_DEMO=1` somente em um banco novo e separado para testes com dados fictícios.

No primeiro início, o servidor gera as credenciais para João Bertoni em um arquivo privado ao lado do banco (por padrão, `~/handa-data/handa.db.initial-credentials.txt`). Entre com o e-mail e a senha temporária desse arquivo e escolha uma senha pessoal. Para definir outro e-mail inicial ou caminho para o arquivo, use `HANDA_MANAGER_EMAIL` e `HANDA_INITIAL_CREDENTIALS` antes do primeiro início. Se o arquivo já existir, as credenciais do novo banco vão para um arquivo com sufixo aleatório, sem sobrescrever o anterior. O servidor informa apenas o caminho. Não envie o arquivo por um canal público.

### Cloudflare Workers + D1 (local)

```sh
npm ci
npm run build
npm run cf:migrate:local
npm run cf:dev
```

Use `.dev.vars` (ignorado pelo Git) para `INITIAL_MANAGER_EMAIL` e `INITIAL_MANAGER_PASSWORD` no primeiro login de um banco novo; remova-os após trocar a senha. Configure as integrações com Worker secrets no ambiente remoto (`HANDA_AGENT_TOKEN`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `YOUTUBE_API_KEY`, `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `HANDA_FIREFLIES_ENCRYPTION_KEY`). O token do agente não dá acesso aos leads.

Veja `.env.example` para as variáveis disponíveis. Para guardar novos PDFs no R2, crie um bucket sem acesso público e ative o binding `DOCS_BUCKET` em `wrangler.jsonc`. Mantenha o binding enquanto existirem documentos no bucket. Sem binding, novos PDFs usam o D1; PDFs que já estão no D1 continuam legíveis.

Para ensaiar a migração, use credenciais de leitura fornecidas pelo ambiente, um destino novo e um diretório privado para o SQL:

```sh
npm run migrate:pg-to-d1 -- --dry-run
npm run migrate:pg-to-d1 -- --out /caminho/privado/handa-transfer.sql
npx wrangler d1 execute handa-crm --local --file=/caminho/privado/handa-transfer.sql
npx wrangler d1 export handa-crm --local --output=/caminho/privado/destino.sql
npm run migrate:pg-to-d1 -- --verify-dump /caminho/privado/destino.sql --manifest /caminho/privado/handa-transfer.sql.manifest.json
npm run cf:dry-run
```

Os arquivos são privados: o SQL e o dump contêm dados pessoais, PDFs e hashes de senha. Gere o dump em um diretório com acesso restrito (use `umask 077`) e nunca versione, compartilhe ou registre o conteúdo. O manifesto é gerado junto com o SQL, a partir do mesmo snapshot; a verificação confere contagens e SHA-256 por tabela, reconstruindo PDFs do D1. Mantenha o destino sem gravações entre a importação e a verificação. Em caso de falha, não reutilize um destino parcialmente importado. Não importa sessões ativas; os usuários devem entrar novamente. Antes do corte, interrompa gravações no banco de origem, gere e verifique um novo snapshot e valide documentos, login, permissões e os cron triggers em staging. Somente use um ID D1 real e a opção `--remote` após aprovação. Mantenha o Render até validar a operação.

## Como usar

- Entre como João Bertoni para ver toda a operação e abrir **Usuários**. Crie uma conta de representante com um e-mail próprio; o representante deve trocar a senha temporária no primeiro acesso.
- Cadastre um artista com nome completo e, se disponíveis, nome artístico, IPI, sociedade de gestão coletiva e estimativa da Handa. Filtre a lista, mude a etapa no funil e abra o histórico para registrar uma nota.
- No perfil de gerente, registre um recebimento para um lead com contrato assinado. A comissão padrão é de 10% sobre o valor recuperado para o artista: US$ 10.000 geram US$ 1.000 para o representante. A comissão permanece com quem era responsável na assinatura, mesmo que o acompanhamento passe para outra conta. O percentual é registrado ao criar o recebimento; alterar a configuração não muda repasses existentes.
- Entre na conta de representante e abra **Meus ganhos** para ver somente suas comissões previstas, a receber, pagas e seus vencimentos. As datas informadas no CRM não representam um calendário oficial da Handa. Em **Meus leads** e **Meu funil**, confira os próximos contatos agendados.

O funil segue as etapas da pesquisa, de **Prospecção** a **Comissão paga**. A opção **Perdido** continua disponível. Leads do funil antigo que ainda não tinham contrato aparecem em **Prospecção**, sem presumir que a verificação ou os splits foram confirmados. A etapa antiga fica visível no detalhe até a primeira mudança no novo funil, que a registra no histórico.

As permissões são verificadas no servidor. Use HTTPS fora do localhost para proteger as credenciais e a sessão. A interface pode ser instalada pelo navegador quando servida em HTTPS ou localhost; não funciona offline. Não há integração com a Handa ou com sistemas de pagamento.

O servidor escuta em `127.0.0.1` por padrão. Use `HOST=0.0.0.0` somente quando a infraestrutura exigir, atrás de um proxy HTTPS e sem acesso público direto à porta do Node.

Use `TRUST_PROXY=1` somente quando o acesso ao Node passar exclusivamente por um proxy confiável que acrescente o IP do cliente à direita em `X-Forwarded-For` e controle `X-Forwarded-Proto`. Caso contrário, o limite usa o IP da conexão e ignora esses cabeçalhos. O login limita a 5 tentativas por e-mail e IP e a 120 por IP em 15 minutos.

A API limita cada IP a 300 solicitações por janela de 5 minutos. Corpos JSON acima de 100 KiB são rejeitados; use `MAX_BODY_BYTES` para mudar esse limite em bytes. Os limites são locais ao processo. Em produção, use um volume persistente e privado para o SQLite e aplique limites adicionais no proxy conforme necessário.

## Consulta de IPI/CAE e ISNI

O agente BDR consulta IPI/CAE, ISNI e lacunas de ISWC pelo MusicBrainz quando `MUSICBRAINZ_USER_AGENT` está configurado. As evidências são separadas do IPI manual e não alteram a nota ICP. As consultas ao ECADnet, ISWC-Net e The MLC são links para uso manual.

Defina `MUSICBRAINZ_USER_AGENT` e `DATABASE_URL` ou `HANDA_DB` (apenas um). Execute `node scripts/backfill-musicbrainz-rights.mjs --preview` para consultar os leads reais sem alterar o banco. A prévia e a aplicação ignoram leads já verificados ou sem MBID salvo, nome de selo público ou nome artístico distinto do nome civil. Quando os dois nomes coincidem, só é permitido o nome público registrado na descoberta automática do BDR e aprovado para aquele lead. A prévia para no primeiro erro da fonte, informa o total de requisições e reserva cota para a aplicação. Ela não registra o consumo no banco: some o total da prévia (e de outras consultas não contabilizadas do mesmo dia) ao consumo do agente antes de aplicar.

Só após uma prévia completa e um novo backup privado com modo `600`, execute `node scripts/backfill-musicbrainz-rights.mjs --apply` para consultar os leads que ainda não têm essa evidência. O script não é executado no deploy e não edita os campos dos leads.

A exceção da descoberta exige um vínculo de aprovação no histórico do lead atual. Aprovações anteriores sem esse vínculo não autorizam a busca por nomes iguais.

No Render, use `POST /api/agent/rights-backfill/preview` e `POST /api/agent/rights-backfill/apply` com JSON e sessão de Admin. Envie `{}` à prévia para iniciar. Reenvie `{"runId":"…"}` até `done: true`; cada resposta traz o progresso acumulado. A prévia não altera leads nem evidências; só registra as requisições na mesma cota diária usada pelo verificador recorrente. Se houver HTTP 503 do MusicBrainz (`stopped: "musicbrainz_503"`) ou esgotamento da cota, pare sem aplicar. O verificador recorrente permanece ativo.

Só depois da prévia completa e de um novo backup privado com modo `600`, envie `{"runId":"…","backupConfirmed":true}` à aplicação em lotes até `done: true`. A aplicação salva os resultados da prévia sem consultar novamente o provedor ou consumir cota. Leads alterados ou já verificados desde a prévia não recebem evidência antiga. O progresso fica em memória: há uma prévia por processo e dia UTC, e a aplicação exige a mesma instância. O MusicBrainz recebe `HandaCRM/<versão do pacote> (<contato>)`, com o contato informado no `MUSICBRAINZ_USER_AGENT` ou a página pública de issues do projeto.

Para reverificar YouTube e MusicBrainz em todos os leads reais, use `DATABASE_URL` com
`node scripts/reverify-leads.mjs --preview` (somente leitura, sem chamadas externas).
Após um backup privado, configure também `YOUTUBE_API_KEY` e `MUSICBRAINZ_USER_AGENT` e execute
`node scripts/reverify-leads.mjs --apply <since>`, usando o `since` retornado na prévia.
O script usa a cota compartilhada do verificador e não chama Gemini ou SDR. Se a cota
acabar, aguarde a renovação diária em UTC e repita com o mesmo `since` para retomar.
Resultados sem correspondência ou com identidade ambígua ficam explícitos, sem atribuir dados a outro artista.

Para retomar apenas YouTube sem fazer outra varredura, acrescente `--youtube-gaps`
na prévia e na aplicação. Use `--bdr=<UUID>` junto dessa opção para incluir uma
sugestão pendente específica. Para retomar só MusicBrainz, use `--musicbrainz-only`.

Para pesquisar gravadoras, distribuidoras e editoras nos leads reais, rode
`node scripts/research-artist-players.mjs --preview --primary` com `DATABASE_URL`
e as credenciais das fontes. Após o backup, use `--apply --primary` para pesquisar
primeiro perfil, gravadora e créditos de lançamento no Spotify, depois
créditos públicos no YouTube, relacionamentos no MusicBrainz e gravadora, editora
e ocupação no Wikidata (com resolução de nomes pela Wikipedia quando necessário),
dentro da cota. Playlist Topic ausente (404) é registrada
sem resultados; MusicBrainz 429/503 adia o lead e o lote segue adiante.
O Spotify exige um perfil salvo ou confirmação do vínculo no perfil MusicBrainz
salvo, além de verificar a disponibilidade dos lançamentos no mercado pesquisado.
O limite diário de uma fonte adia a pesquisa para a próxima janela UTC.
Créditos de uma gravação não provam contrato ativo; titular de ©/℗ só é indicado
como distribuidora se o crédito identificar explicitamente a distribuição. Admin/Gestor podem revisar os
dados e cadastrar correções com fonte pública no detalhe do lead.

Com uma chave Gemini, rode `--preview --grounded` e depois `--apply --grounded`
para pesquisar somente onde faltam gravadora ou função após a etapa primária.
Resultados (inclusive sem dados) são cacheados por fonte e identidade; só campos
com fonte pública são armazenados e correções manuais têm prioridade. As consultas
ocorrem um lead por vez. Esta etapa não dispara SDR.

Gemini tenta a cadeia de modelos para cada chave antes de rotacionar. Em caso de
429/503, o cooldown por chave/modelo respeita `Retry-After` e `RetryInfo` (ou usa
backoff limitado). Se nenhuma combinação estiver disponível, pesquisas e pontuações
de fundo adiam o trabalho no banco para o próximo horário elegível. O verificador
retoma pesquisas vencidas uma por vez; o lote também pode ser retomado preservando
os resultados já concluídos. Chaves que compartilham o mesmo projeto Gemini ainda
compartilham a cota do provedor.

Groq e OpenRouter recebem apenas sinais estruturados de ICP ou resultados agregados
para ajuste de pesos, sem contatos ou instruções livres da equipe. Chaves ausentes
desabilitam o respectivo provedor. Pesquisa com Google Search, tradução, auditoria
de reuniões e rascunhos de SDR não migram para esses provedores. A aprovação de SDR
continua obrigatória; nenhum envio é automático.

Nomes artísticos explicitamente importados de uma planilha são registrados com a grafia da fonte. Para os dois lotes legados, use o backup SQLite privado feito logo após a importação, antes de qualquer edição:

```sh
node scripts/backfill-imported-artists.mjs /caminho/privado/original.sqlite3 --preview
node scripts/backfill-imported-artists.mjs /caminho/privado/original.sqlite3 --apply <plan-da-prévia>
```

Defina `DATABASE_URL`. Revise os totais da prévia e tire um novo backup privado (modo `600`) antes de aplicar. O comando só registra a grafia original quando o lead atual corresponde ao registro de importação e o nome artístico continua equivalente. Não altera o cadastro, IPI ou ICP e não faz solicitações ao MusicBrainz.

## Backup do banco

`node scripts/backup.mjs` copia o SQLite online, sem parar o servidor, para um arquivo privado em `BACKUP_DIR` (padrão: `~/handa-backups`). O script usa `HANDA_DB` para localizar o banco e conserva os últimos `BACKUP_RETENTION` arquivos (padrão: 7). Restrinja o acesso ao diretório, mantenha uma cópia fora do host e teste a restauração com o servidor apontado para uma cópia isolada do backup.

Exemplo de cron diário (ajuste os caminhos absolutos para o host):

```cron
0 3 * * * HANDA_DB=/srv/handa/data/handa.db BACKUP_DIR=/srv/handa/backups BACKUP_RETENTION=7 /usr/bin/node /srv/handa/app/scripts/backup.mjs
```

## Render e Supabase

1. Crie um projeto no plano Free do Supabase e guarde a URL PostgreSQL do **Session pooler** (modo sessão, IPv4) com a senha do banco e TLS. Essa URL é um segredo do servidor; não use a chave pública da API do Supabase. O CRM usa o schema privado `handa` e não precisa expô-lo na API do Supabase.
2. Antes do primeiro deploy, copie um SQLite privado, sem dados fictícios e com os leads iniciais classificados. Defina `DATABASE_URL` por um canal privado e rode `node scripts/migrate-sqlite-to-pg.mjs /caminho/privado/handa.db`. A cópia preserva IDs, hashes, leads, atividades, recebimentos e configurações, mas não sessões. O destino deve estar vazio; repetir o mesmo snapshot é seguro. Quem já tinha conta mantém a senha e precisa entrar de novo.
3. Crie uma conta Render e autorize o acesso ao repositório no GitHub. No Render, crie um Blueprint usando `render.yaml`, confirme o plano Free e preencha `DATABASE_URL` com o mesmo segredo. O Render fornece `PORT` e termina o HTTPS; deixe a porta do Node acessível somente por esse proxy. Abra a URL HTTPS fornecida pelo Render; `/healthz` verifica a conexão com o banco sem retornar dados.
4. Se for começar com PostgreSQL vazio **sem** migrar uma base real, defina `INITIAL_MANAGER_EMAIL` e `INITIAL_MANAGER_PASSWORD` (12–128 caracteres) no Render antes do primeiro deploy. Essas variáveis só são usadas se não houver usuários. A senha inicial deve ser trocada no primeiro login; depois, remova as duas variáveis do serviço.

Com `DATABASE_URL`, `node scripts/backup.mjs` exporta um snapshot JSON consistente do CRM. O arquivo inclui dados pessoais e hashes; guarde-o em um diretório privado fora do Render. Para testar uma restauração em outro banco PostgreSQL **vazio**, use `node scripts/migrate-sqlite-to-pg.mjs /caminho/privado/snapshot.json --restore-json`, com a URL desse banco.

O Render Free pode suspender o app quando ocioso; o primeiro acesso depois disso pode demorar. O workflow de ping usa `https://handa-crm.onrender.com` por padrão, ou a URL HTTPS definida na variável de repositório `APP_URL`, e não faz login. A agenda usa os runners padrão gratuitos do repositório público; desative a agenda se o repositório passar a ser privado, pois ela pode exceder a franquia. O cron do GitHub pode atrasar ou pular execuções e não garante que o Render permaneça ativo.

## Importação privada de planilhas

O importador usa Python e `pypdf`, além do Node.js 24. Execute apenas contra um banco privado autorizado:

```sh
python3 src/import-prospeccao.py --database /caminho/privado/handa.db brasil.pdf emergentes.pdf
```

As duas planilhas não fazem parte deste repositório. A importação é idempotente por nome; os artistas entram em **Prospecção**, com João como responsável. Estimativas de audiência e outros dados sem campo equivalente são guardados nas notas — não são estimativas financeiras da Handa.

Após um backup, para retirar a demonstração de um banco já importado e reclassificar os 100 leads iniciais, execute `node scripts/reset-prospection.mjs /caminho/privado/handa.db /caminho/privado/mapa-de-tiers.json`. O mapa precisa definir um TIER A/B confirmado para cada planilha ou grupo de origem. As chaves de origem são `50 Targets Brasil` (grupos `Tier 1` a `Tier 4`) e `50 Targets Emergentes Brasil` (grupos `G1` a `G4`); use os valores `A` ou `B`.

O mapa inicial usa `{"50 Targets Brasil":"A","50 Targets Emergentes Brasil":"B"}`. O filtro **Classificação na planilha** preserva o grupo original, separado do tier editável no CRM.
