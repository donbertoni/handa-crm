# Handa CRM

Protótipo em português para acompanhar leads de direitos musicais na América Latina, da prospecção à assinatura do contrato e ao repasse de comissões.

## Como executar

Requisito: Node.js 24 LTS (inclui SQLite). Não há dependências externas.

```sh
npm run build
npm test
npm run start
```

Acesse http://localhost:3000. Use `PORT` para alterar a porta e `HANDA_DB` para alterar o arquivo SQLite (padrão: `~/handa-data/handa.db`). Os dados fictícios são inseridos automaticamente na primeira execução.

## Como testar a demonstração

- Use o seletor de perfil para alternar entre João Bertoni (gerente) e três representantes. O gerente enxerga toda a operação; cada perfil de representante enxerga seus próprios leads e comissões.
- Crie um lead, filtre a lista, mude a etapa no funil e abra o histórico para registrar uma nota.
- No perfil de gerente, registre um recebimento para um lead com contrato assinado. A comissão padrão é de 10% sobre o valor recuperado para o artista: US$ 10.000 geram US$ 1.000 para o representante. O percentual e o representante são registrados na criação de cada recebimento. Mudanças posteriores nas configurações ou no lead não alteram o repasse existente.
- Troque para o perfil do representante e abra **Meus ganhos** para ver comissões previstas, a receber, pagas e seus vencimentos. As datas informadas no CRM não representam um calendário oficial da Handa.

O protótipo não possui autenticação: o seletor simula perfis e não protege informações confidenciais. Não inclua dados reais. A demonstração usa um banco compartilhado por instância. A interface pode ser instalada pelo navegador quando servida em HTTPS ou localhost; não funciona offline. Não há integração com a Handa ou com sistemas de pagamento.
