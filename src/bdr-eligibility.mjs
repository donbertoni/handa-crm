import { normalizeSearch } from './domain.mjs';

const normalize = value => typeof value === 'string' ? normalizeSearch(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';
const artistNames = value => {
  const name = normalize(value);
  return [name, name.replace(/(?:(?: (?:topic|official artist channel|official channel|official|canal oficial|oficial|vevo))|vevo)+$/, '')];
};
const mainstream = new Set([
  'Shakira', 'Shakira Isabel Mebarak Ripoll', 'Don Omar', 'William Omar Landrón Rivera',
  'Bad Bunny', 'Benito Antonio Martínez Ocasio', 'Karol G', 'Carolina Giraldo Navarro', 'Anitta', 'Larissa de Macedo Machado',
  'J Balvin', 'Chayanne', 'Juanes', 'Vicente Fernández', 'Ricky Martin', 'Rubén Blades', 'El Gran Combo de Puerto Rico', 'Silvio Rodríguez',
  'Caetano Veloso', 'Caetano Emanuel Viana Teles Veloso', 'Gilberto Gil', 'Gilberto Passos Gil Moreira',
  'Chico Buarque', 'Chico Buarque de Hollanda', 'Francisco Buarque de Hollanda', 'Milton Nascimento',
  'Roberto Carlos', 'Roberto Carlos Braga', 'Ivete Sangalo', 'Ivete Maria Dias de Sangalo', 'Marisa Monte',
  'Maria Bethânia', 'Maria Bethânia Viana Teles Veloso', 'Gal Costa', 'Maria da Graça Costa Penna Burgos',
  'Djavan', 'Djavan Caetano Viana', 'Jorge Ben', 'Jorge Ben Jor', 'Jorge Duilio Lima Menezes',
  'Rita Lee', 'Rita Lee Jones', 'Rita Lee Jones de Carvalho', 'Seu Jorge', 'Jorge Mário da Silva',
  'Alcione', 'Alcione Nazareth', 'Zeca Pagodinho', 'Jessé Gomes da Silva Filho', 'Ney Matogrosso', 'Nei de Souza Pereira',
  'Juan Gabriel', 'Alberto Aguilera Valadez', 'Luis Miguel', 'Luis Miguel Gallego Basteri', 'Mercedes Sosa', 'Gustavo Cerati',
].map(normalize));
export const majorPublishers = ['Sony Music Publishing', 'Sony ATV', 'Sony/ATV Music Publishing', 'EMI Music Publishing',
  'Universal Music Publishing', 'Universal Music Publishing Group', 'UMPG', 'Warner Chappell', 'Warner/Chappell Music', 'WCM',
  'Chappell & Co', 'BMG Rights Management', 'BMG', 'RCA Music Publishing', 'Famous Music', 'PolyGram Music Publishing'];
const majorLabels = ['Sony Music', 'Sony Music Entertainment', 'Sony Music Latin', 'Universal Music', 'Universal Music Group', 'UMG',
  'Universal Music Latino', 'Universal Music Latin Entertainment', 'Warner Music', 'Warner Music Group', 'Warner Music Latina', 'WMG',
  'Atlantic Records', 'Columbia Records', 'RCA Records', 'Epic Records', 'Island Records', 'Republic Records', 'Interscope Records',
  'Def Jam Recordings', 'Capitol Records', 'Virgin Records', 'EMI Records', 'Som Livre',
  'Universal Music Ltda', 'Universal Music Brasil', 'WM Brazil', 'WM Brasil', 'Warner Music Brasil', 'Sony Music Entertainment Brasil', 'Sony BMG',
  'Sony', 'Warner', 'Interscope', 'Republic', 'Columbia', 'RCA', 'Atlantic', 'Def Jam', 'Capitol', 'EMI',
  'PolyGram', 'PolyGram Records', 'Philips', 'Philips Records', 'Phonogram', 'Phonogram Records'];
const legalSuffix = /(?: (?:ltda|limitada|inc|llc|s a|sa))+$/;
const regionalSuffix = / (?:brasil|brazil|latam|latin america)$/;
const representation = /^(?:signed (?:to|with)|represented by|exclusive deal with|contrato com|assinou com|representad[oa] por|firmad[oa] con|firmo con|contrato con) /;
const formerDeal = /^(?:former|previous|ex|antig[oa]|anterior|(?:formerly|previously|anteriormente|antes) (?:signed|represented|assinou|representad[oa]|firmad[oa]|firmo))(?: |$)/;
const formerListHeading = /^\s*(?:former|previous) (?:labels|publishers|deals)\s*:/i;
const dealEndYear = /(?:^| )(?:until|through|ate|hasta) ((?:19|20)\d{2})$/;
const nameSets = {
  label: new Set(majorLabels.map(normalize)),
  publisher: new Set(majorPublishers.map(normalize)),
};
function majorAffiliationStatus(value, type, year) {
  const matches = name => {
    const key = normalize(name).replace(representation, '');
    const brand = key.replace(legalSuffix, '');
    return [key, brand, brand.replace(regionalSuffix, '')].some(alias => nameSets[type].has(alias));
  };
  const qualified = value.trim().match(/^([^()]+?)\s*\(([^()]+)\)$/);
  const name = normalize(qualified ? qualified[1] : value);
  const qualifiers = qualified ? qualified[2].split(/[,;]/).map(normalize) : [];
  if (formerDeal.test(name) || qualifiers.some(part => formerDeal.test(part))) return 'former';
  const endYear = part => Number(part.match(dealEndYear)?.[1] ?? Infinity);
  if ([name, ...qualifiers].some(part => endYear(part) < year)) return 'former';
  return matches(name.replace(dealEndYear, '').trim()) || qualifiers.some(matches) ? 'major' : 'unmatched';
}

export function isMajor(value, type, year = new Date().getUTCFullYear()) {
  if (typeof value !== 'string' || formerListHeading.test(value)) return false;
  const status = part => majorAffiliationStatus(part, type, year);
  return value.split(/[,;|·•](?![^()]*\))/u).some(group => {
    const grouped = status(group);
    if (grouped !== 'unmatched') return grouped === 'major';
    return group.split(/(?:\s+\/\s*|\s*\/\s+)(?![^()]*\))/u).some(part => {
      const spaced = status(part);
      if (spaced !== 'unmatched') return spaced === 'major';
      return part.split(/\/(?![^()]*\))/u).some((piece, index, pieces) => status(piece) === 'major' ||
        (index > 0 && status(pieces[index - 1] + '/' + piece) === 'major'));
    });
  });
}

function majorAffiliation(evidence, type) {
  const explicit = evidence.filter(item => item.field === 'artist_major_' + type && item.method === 'measured');
  return explicit.some(item => item.value != null) || evidence.some(item =>
    item.field === 'artist_player_' + type && isMajor(item.value, type) &&
    (item.source === 'manual_artist' || item.method === 'listed' &&
      ['musicbrainz', 'wikidata'].includes(item.source) && !explicit.some(row => row.source === item.source)));
}

export function excludedArtist(candidate, evidence = []) {
  if ([candidate.name, candidate.artist].flatMap(artistNames).some(name => mainstream.has(name))) return 'mainstream_artist';
  if (candidate.segment === 'b2b') return null;
  if (candidate.publishing_ownership === 'major' ||
      [candidate.publishing_situation, candidate.publisher].some(value => isMajor(value, 'publisher')) ||
      majorAffiliation(evidence, 'publisher')) return 'major_publisher';
  if ([candidate.label_distributor, candidate.label, candidate.distributor].some(value => isMajor(value, 'label')) ||
      majorAffiliation(evidence, 'label')) return 'major_label';
  return null;
}

export const artistExclusionMessage = 'Artista fora do ICP: nome na lista de bloqueio ou vínculo ativo com gravadora/editora major.';
