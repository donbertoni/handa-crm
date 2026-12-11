const version = 2;
const url = 'https://handa.app/#check';
const locales = {
  'pt-BR': {
    brief: 'A Handa recupera royalties autorais não reclamados de execução pública e direitos mecânicos, não royalties do fonograma. A consulta gratuita usa nome e IPI para identificar possíveis lacunas nos EUA. A Handa registra obras, vincula gravações às composições e solicita valores retidos junto a sociedades arrecadadoras, respeitando os prazos e direitos de cada titular. Também oferece auditoria de catálogo e administração autoral internacional. Não oferece distribuição musical, marketing, promoção nem garantia de recuperação.',
    cta: 'Descubra gratuitamente se você tem royalties a receber',
    close: 'Att,',
    team: 'Equipe Handa',
    manager: market => market ? `Gerência da Handa — ${market}` : 'Gerência da Handa',
    partner: market => `Representante da Handa — ${market}`,
    catalog: 'A Handa ajuda a identificar e recuperar royalties autorais de execução pública e direitos mecânicos não reclamados, auditando as obras do catálogo e dos compositores que vocês representam.',
    publisher: 'A Handa oferece auditoria e administração autoral internacional para identificar e recuperar royalties de execução pública e direitos mecânicos não reclamados no catálogo que vocês administram.',
    writer: 'A Handa ajuda a identificar e recuperar royalties autorais de execução pública e direitos mecânicos não reclamados pelas suas composições.',
    artistAgent: artist => 'A Handa ajuda a identificar e recuperar royalties autorais de execução pública e direitos mecânicos não reclamados ' +
      (artist ? 'pelas composições do catálogo de ' + artist + '.' : 'pelas composições do catálogo do artista que vocês representam.'),
    process: 'Quando há lacunas, a Handa registra as obras, vincula as gravações às composições e solicita os valores retidos junto às sociedades arrecadadoras.',
    subject: 'Royalties autorais',
    openings: ['Tudo bem?', 'Gostaria de conversar sobre royalties autorais.', 'Retomo meu contato sobre royalties autorais.',
      'Obrigado pelo interesse.', 'Obrigado pela resposta. Podemos retomar em outro momento.', 'Obrigado pelo retorno. Respeitamos sua decisão.'],
  },
  es: {
    brief: 'Handa recupera regalías de autor no reclamadas de ejecución pública y derechos mecánicos, no regalías de las grabaciones. La consulta gratuita utiliza el nombre y el IPI para identificar posibles faltantes en EE. UU. Handa registra obras, vincula grabaciones con composiciones y reclama importes retenidos ante entidades de gestión, respetando plazos y derechos. También ofrece auditorías de catálogo y administración editorial internacional. No ofrece distribución musical, marketing, promoción ni garantía de recuperación.',
    cta: 'Descubre gratis si tienes regalías por cobrar',
    close: 'Atentamente,',
    team: 'Equipo Handa',
    manager: market => market ? `Gerencia de Handa — ${market}` : 'Gerencia de Handa',
    partner: market => `Representante de Handa — ${market}`,
    catalog: 'Handa ayuda a identificar y recuperar regalías de autor no reclamadas de ejecución pública y derechos mecánicos mediante auditorías de las obras del catálogo y de las personas compositoras que representan.',
    publisher: 'Handa ofrece auditoría y administración editorial internacional para identificar y recuperar regalías de ejecución pública y derechos mecánicos no reclamadas en el catálogo que administran.',
    writer: 'Handa ayuda a identificar y recuperar regalías de autor no reclamadas de ejecución pública y derechos mecánicos por tus composiciones.',
    artistAgent: artist => 'Handa ayuda a identificar y recuperar regalías de autor no reclamadas de ejecución pública y derechos mecánicos ' +
      (artist ? 'por las composiciones del catálogo de ' + artist + '.' : 'por las composiciones del catálogo del artista que representan.'),
    process: 'Cuando faltan registros o datos, Handa registra las obras, vincula las grabaciones con las composiciones y reclama los importes retenidos ante las entidades de gestión.',
    subject: 'Regalías de autor',
    openings: ['¿Qué tal?', 'Me gustaría conversar sobre regalías de autor.', 'Retomo mi mensaje sobre regalías de autor.',
      'Gracias por el interés.', 'Gracias por responder. Podemos retomarlo más adelante.', 'Gracias por responder. Respetamos tu decisión.'],
  },
  en: {
    brief: 'Handa recovers unclaimed songwriting royalties for public performance and mechanical rights, not master-recording royalties. The free check uses name and IPI to find potential US gaps. Handa registers songs, matches recordings to compositions and claims held royalties with collecting societies, subject to their deadlines and the rightsholder’s rights. Handa also offers catalogue audits and worldwide publishing administration. No music distribution, marketing, promotion or guaranteed recovery.',
    cta: 'Find my missing royalties',
    close: 'Best regards,',
    team: 'The Handa team',
    manager: market => market ? `${market} Manager of Handa` : 'Manager of Handa',
    partner: market => `${market} Partner of Handa`,
    catalog: 'Handa helps identify and recover unclaimed songwriting royalties for public performance and mechanical rights by auditing the compositions in your catalogue and those of the writers you represent.',
    publisher: 'Handa offers catalogue audits and international publishing administration to help identify and recover unclaimed public-performance and mechanical royalties for the works you administer.',
    writer: 'Handa helps identify and recover unclaimed songwriting royalties for public performance and mechanical rights earned by your compositions.',
    artistAgent: artist => 'Handa helps identify and recover unclaimed songwriting royalties for public performance and mechanical rights ' +
      (artist ? 'for the compositions in the catalogue of ' + artist + '.' : 'for the compositions in the catalogue of the artist you represent.'),
    process: 'Where there are gaps, Handa registers songs, matches recordings to compositions and claims held royalties with collecting societies.',
    subject: 'Songwriting royalties',
    openings: ['I hope you’re doing well.', 'I’d like to discuss songwriting royalties.', 'I’m following up about songwriting royalties.',
      'Thank you for your interest.', 'Thanks for getting back to me. We can revisit this later.', 'Thanks for getting back to me. We respect your decision.'],
  },
};

const englishAdjectives = { AR: 'Argentine', BO: 'Bolivian', BR: 'Brazilian', CL: 'Chilean', CO: 'Colombian',
  CR: 'Costa Rican', CU: 'Cuban', DO: 'Dominican', EC: 'Ecuadorian', SV: 'Salvadoran', GT: 'Guatemalan',
  HT: 'Haitian', HN: 'Honduran', MX: 'Mexican', NI: 'Nicaraguan', PA: 'Panamanian', PY: 'Paraguayan',
  PE: 'Peruvian', PR: 'Puerto Rican', UY: 'Uruguayan', VE: 'Venezuelan' };

export function handaKnowledge(language) {
  const { brief, cta } = locales[language];
  return `Handa official knowledge v${version} (https://handa.app/what-we-do, https://handa.app/faq): ${brief} Official CTA: ${cta} — ${url}. The supported offer is limited to songwriting rights. Distribution, marketing, promotion, release campaigns, playlist pitching and master-recording services are never part of the offer, even for labels and distributors.`;
}

export const handaKnowledgeVersion = version;

export function handaOpenings(language, kind, classification) {
  const openings = locales[language].openings;
  if (kind === 'follow_up') return [openings[2]];
  if (kind === 'reply') return [openings[{ interested: 3, not_now: 4, no: 5 }[classification]]];
  return openings.slice(0, 2);
}

export function handaSignature(language, sender, country) {
  const copy = locales[language];
  const marketCode = sender?.role === 'gestor' ? sender.market : country;
  const market = marketCode && (language === 'en' ? englishAdjectives[marketCode] :
    new Intl.DisplayNames([language], { type: 'region' }).of(marketCode));
  const title = sender?.role === 'admin' ? 'LATAM Manager of Handa' :
    sender?.role === 'gestor' ? copy.manager(market) : copy.partner(market);
  const signature = sender?.name ? `${sender.name} - ${title}` : copy.team;
  return `${copy.close}\n${signature}`;
}

export function handaDraft({ body, kind, classification, language, segment, businessType, agentRecipient, artist }) {
  const copy = locales[language];
  const openings = handaOpenings(language, kind, classification);
  const introduction = body ?? openings[0];
  if (kind === 'reply' && classification !== 'interested') {
    return { subject: copy.subject, body: introduction };
  }
  const offer = segment === 'b2b' ? businessType === 'catalog_owner' ? copy.publisher : copy.catalog :
    agentRecipient ? copy.artistAgent(artist) : copy.writer;
  const rights = segment === 'b2b' && businessType !== 'label' ? {
    'pt-BR': 'A análise abrange apenas direitos autorais que sua empresa administra ou está autorizada a reclamar.',
    es: 'La revisión cubre solo los derechos de autor que su empresa administra o está autorizada a reclamar.',
    en: 'The review covers only songwriting rights your company administers or is authorized to claim.',
  }[language] : '';
  return {
    subject: copy.subject,
    body: [introduction, [offer, rights, copy.process].filter(Boolean).join(' '),
      `${copy.cta}: ${url}`].filter(Boolean).join('\n\n'),
  };
}
