export const stages = [
  ['new', 'Novo lead'],
  ['contacted', 'Contato feito'],
  ['qualified', 'Qualificado'],
  ['diagnosis', 'Diagnóstico / levantamento'],
  ['proposal', 'Proposta enviada'],
  ['negotiation', 'Negociação'],
  ['signed', 'Contrato assinado'],
  ['lost', 'Perdido'],
];

export const statuses = [['expected', 'Previsto'], ['pending', 'Pendente'], ['paid', 'Pago']];
export const commission = (cents, basisPoints = 1000) =>
  Number((BigInt(cents) * BigInt(basisPoints) + 5000n) / 10000n);
