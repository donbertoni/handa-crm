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
].map(normalize));
export const majorPublishers = ['Sony Music Publishing', 'Sony ATV', 'Sony/ATV Music Publishing', 'EMI Music Publishing',
  'Universal Music Publishing', 'Universal Music Publishing Group', 'UMPG', 'Warner Chappell', 'Warner/Chappell Music', 'WCM',
  'Chappell & Co', 'BMG Rights Management', 'RCA Music Publishing', 'Famous Music', 'PolyGram Music Publishing'];
const majorLabels = ['Sony Music', 'Sony Music Entertainment', 'Sony Music Latin', 'Universal Music', 'Universal Music Group', 'UMG',
  'Universal Music Latino', 'Universal Music Latin Entertainment', 'Warner Music', 'Warner Music Group', 'Warner Music Latina', 'WMG',
  'Atlantic Records', 'Columbia Records', 'RCA Records', 'Epic Records', 'Island Records', 'Republic Records', 'Interscope Records',
  'Def Jam Recordings', 'Capitol Records', 'Virgin Records', 'EMI Records', 'Som Livre'];
const representation = /^(?:signed (?:to|with)|represented by|exclusive deal with|contrato com|assinou com|representad[oa] por|firmad[oa] con|firmo con|contrato con) /;
const former = /(?:^| )(?:former(?:ly)?|previous(?:ly)?|ex|antig[oa]s?|anterior(?:es|mente)?|antes|pasad[oa]s?)(?: |$)|(?:^| )(?:until|through|ate|hasta) (?:19|20)\d{2}(?: |$)/;
const nameSets = {
  label: new Set(majorLabels.map(normalize)),
  publisher: new Set(majorPublishers.map(normalize)),
};
export function isMajor(value, type) {
  if (typeof value !== 'string') return false;
  if (former.test(normalize(value))) return false;
  const matches = name => nameSets[type].has(normalize(name).replace(representation, ''));
  if (matches(value)) return true;
  const qualified = value.trim().match(/^([^()]+?)\s*\(([^()]+)\)$/);
  return Boolean(qualified && (matches(qualified[1]) || matches(qualified[2])));
}
const limits = { youtube_views: 5_000_000_000, youtube_subscribers: 5_000_000, spotify_monthly_listeners: 10_000_000 };
const reaches = (value, limit) => (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
  Number.isSafeInteger(Number(value)) && Number(value) >= limit;

export function excludedArtist(candidate, evidence = []) {
  if ([candidate.name, candidate.artist].flatMap(artistNames).some(name => mainstream.has(name))) return 'mainstream_artist';
  if (candidate.segment === 'b2b') return null;
  if (candidate.publishing_ownership === 'major' ||
      [candidate.publishing_situation, candidate.publisher].some(value => isMajor(value, 'publisher')) ||
      evidence.some(item => item.value != null && item.method === 'measured' && item.field === 'artist_major_publisher')) return 'major_publisher';
  if ([candidate.label_distributor, candidate.distributor].some(value => isMajor(value, 'label')) ||
      evidence.some(item => item.value != null && item.method === 'measured' && item.field === 'artist_major_label')) return 'major_label';
  for (const [field, limit] of Object.entries(limits)) {
    if (reaches(candidate[field] ?? (field === 'youtube_views' ? candidate.youtube_total_views : null), limit) ||
        evidence.some(item => item.field === field && item.method === 'measured' && reaches(item.value, limit))) return field;
  }
  return null;
}

export const artistExclusionMessage = 'Artista fora do ICP: escala mainstream ou vínculo com gravadora/editora major.';
