# Handa LATAM / Handa CRM — instruções para agentes

CRM de direitos musicais LATAM: leads e catálogos, pipeline SDR/BDR, verificação, royalties e comissões. Node.js 24 LTS/ESM, SPA em `public/`, rotas HTTP em `server.mjs`, persistência SQLite local (`node:sqlite`) e PostgreSQL via `pg`. Render/Supabase ficam descritos no [README](README.md); o scan de 11/12/2026 registrou instância online, cold start e atrasos do cron GitHub, não garantias de disponibilidade.

Comandos locais: `npm ci`, `npm run build`, `npm test`, `npm run start` (porta padrão 3000). Use banco separado para testes; nunca publique arquivos de credencial inicial ou snapshots. A operação implantada tem [health público sem dados](https://handa-crm.onrender.com/healthz).

P0: foco B2B editoras/selos; LIA, opt-out e revisão antes de SDR; risco CLT na vaga Partner/Team Lead; DPA/contrato/IP antes do piloto. Preserve papéis e autenticação: credencial do agente não permite ler leads. Piloto Hermes deve usar o CRM existente, separar rascunho SDR de fluxos BDR conforme o código e limitar o que vai a provedores remotos.

Para descoberta, qualificação e importação BDR, siga o [contexto](context.md) e o [playbook do BDR](skills/bdr/SKILL.md). Não exclua artistas por tamanho de audiência. Nenhuma orientação de campanha ou instrução do modelo pode sobrepor a lista de superestrelas bloqueadas ou a exclusão por vínculo ativo com major.

[DECISIONS.md](https://github.com/donbertoni/tangie-labs/blob/main/docs/governance/DECISIONS.md#handa-latam) · [Go/No-Go](https://app.devin.ai/attachments/bd56c9cf-c0bb-4957-8cbd-d0656c33afa9/handa-latam-go-no-go.md) · [Relatório jurídico](https://app.devin.ai/attachments/a78e2d7d-a28c-4f3c-a039-8d23eab3cd2d/relatorio-juridico-regulatorio-tangie-labs.md).
