import { bdrExclusion } from './bdr.mjs';

export async function bdrArtistCredits(artist, { adapters, sources, spend, at, checkMusicBrainz = true }) {
  const evidence = [], failed = [];
  let affiliationLookupFailed = false;
  const useMusicBrainz = sources.includes('musicbrainz');
  const checks = [
    ['musicbrainz', useMusicBrainz && checkMusicBrainz && adapters.musicbrainz.artistLabelCredits &&
      (() => adapters.musicbrainz.artistLabelCredits(artist, spend, {
        releaseCredits: true, onReleaseError: () => failed.push('musicbrainz'),
      }))],
    ['wikidata', adapters.wikidataArtist && (() => adapters.wikidataArtist(artist.artist, artist.country))],
    ['spotify', sources.includes('spotify') && adapters.spotify.artistLabelCredits &&
      (() => adapters.spotify.artistLabelCredits(artist, spend, { useMusicBrainz }))],
  ];
  for (const [source, lookup] of checks) {
    if (!lookup) continue;
    try {
      const items = await lookup();
      evidence.push(...(items ?? []).map(item => ({ ...item, source, verified_at: at })));
    } catch {
      failed.push(source);
      if (source === 'musicbrainz' || source === 'wikidata') affiliationLookupFailed = true;
    }
    if (bdrExclusion(artist, evidence)) break;
  }
  return { evidence, failed, affiliationLookupFailed };
}
