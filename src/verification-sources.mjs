import { setTimeout as delay } from 'node:timers/promises';
import pkg from '../package.json' with { type: 'json' };
import { marketCode, normalizeSearch } from './domain.mjs';
import { isMajor } from './bdr-eligibility.mjs';
import { retryAfter } from './gemini-client.mjs';

export const verificationSources = {
  youtube: 9500, spotify: 1000, musicbrainz: 1500, lastfm: 500, bandsintown: 500, public_contacts: 40,
};
export const youtubeDetailUnits = 1;
const normalized = value => normalizeSearch(value ?? '').replace(/[\p{P}\s]+/gu, ' ').trim();
const topicSuffix = /\s+-\s+topic$/i;
const officialSuffix = /\s+(?:[-–—]\s*)?\(?(?:official(?: (?:artist )?channel)?|(?:canal )?oficial)\)?$/i;
const fanTitle = /(?:^|\s)(?:fa clube|fan club|fans)(?:\s|$)/;
const musicbrainzId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const spotifyId = /^[A-Za-z0-9]{22}$/;
const metric = (field, value, url, method = 'measured') => {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 || typeof value === 'string' && value.length > 0
    ? [{ field, value, url, method }] : [];
};
const numberMetric = (field, value, url) => /^\d+$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value))
  ? metric(field, Number(value), url) : [];
const relationshipDate = value => typeof value === 'string' && /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value) ? value : null;
const artistLabelEvidence = (artist, url, today) => (artist.relations ?? []).flatMap(row => {
  const end = relationshipDate(row.end), begin = relationshipDate(row.begin);
  const ended = end ? end < today.slice(0, end.length) || end === today : row.ended;
  if (ended || (begin && begin > today.slice(0, begin.length))) return [];
  const name = row.label?.name;
  const year = Number(today.slice(0, 4));
  const type = ['recording contract', 'recording'].includes(row.type) ? 'label' :
    ['publishing', 'publishing contract', 'publisher'].includes(row.type) ? 'publisher' : null;
  if (!type || !name) return [];
  return [...metric('artist_player_' + type, name, url, 'listed'),
    ...(isMajor(name, type, year) ? metric('artist_major_' + type, name, url) : [])];
});
function rightsEvidence(entity, url, workLinksRequested = false) {
  const identifiers = (rows, pattern) => Array.isArray(rows)
    ? [...new Set(rows.filter(value => typeof value === 'string' && pattern.test(value)))].sort() : null;
  const ipis = identifiers(entity.ipis, /^\d{11}$/);
  const isnis = identifiers(entity.isnis, /^\d{15}[\dX]$/i);
  const works = new Map();
  for (const { work } of entity.relations ?? []) {
    if (!work?.id || !Array.isArray(work.iswcs)) continue;
    works.set(work.id, Boolean(works.get(work.id) || work.iswcs.length));
  }
  if (ipis === null && isnis === null && !works.size) return [];
  const worksWithoutIswc = [...works.values()].filter(found => !found).length;
  const workLinks = workLinksRequested && Array.isArray(entity.relations)
    ? new Set(entity.relations.flatMap(row => row.work?.id ? [row.work.id] : [])).size : null;
  return [{ field: 'musicbrainz_rights', value: { ipis, isnis, worksWithoutIswc, ...(workLinks == null ? {} : { workLinks }) }, url, method: 'listed' }];
}
const officialWebsites = profile => (profile.relations ?? []).filter(row => row.type === 'official homepage').flatMap(row => {
  try {
    const url = new URL(row.url?.resource);
    return url.protocol === 'https:' && !url.username && !url.password ? metric('official_website', url.href, url.href, 'listed') : [];
  } catch { return []; }
}).slice(0, 2);
function inputUrl(input, hosts) {
  try {
    const url = new URL(input);
    return ['https:', 'http:'].includes(url.protocol) && hosts.includes(url.hostname) ? url : null;
  } catch { return null; }
}
export function youtubeChannel(input) {
  const url = inputUrl(input, ['www.youtube.com', 'youtube.com', 'm.youtube.com']);
  if (!url || url.username || url.password) return null;
  const id = url.pathname.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/)?.[1];
  const handle = url.pathname.match(/^\/(@[^/]+)(?:\/|$)/)?.[1];
  const path = id ? '/channel/' + id : handle ? '/' + handle : url.pathname.match(/^\/(?:c|user)\/[^/]+/)?.[0];
  return path ? { id, handle, href: 'https://www.youtube.com' + path } : null;
}
export function linkedMusicBrainz(subject, kind) {
  const candidates = [...(subject.links ?? '').split(/\s+/), ...(subject.enrichment_sources ?? '').split(/\s+/),
    subject[`musicbrainz_${kind}_source_url`]];
  for (const value of candidates) {
    const url = inputUrl(value?.trim(), ['musicbrainz.org', 'www.musicbrainz.org']);
    const parts = url?.pathname.split('/');
    if (parts?.[1]?.toLowerCase() === kind && musicbrainzId.test(parts[2]) &&
        (parts.length === 3 || parts.length === 4 && !parts[3])) return parts[2].toLowerCase();
  }
  return null;
}
export function musicBrainzRightsTarget(subject, { publicOnly = false } = {}) {
  const kind = subject.segment === 'b2b' ? 'label' : 'artist';
  if (kind === 'label' && subject.business_type !== 'label') return null;
  const id = linkedMusicBrainz(subject, kind);
  const stageName = subject.artist?.trim();
  const discovered = publicOnly && subject.discovery_payload ? JSON.parse(subject.discovery_payload) : null;
  const isPublicStageName = stageName && (!publicOnly || normalized(stageName) !== normalized(subject.name));
  let name = (isPublicStageName ? stageName : '') ||
    (kind === 'label' ? subject.name?.trim() : '');
  const spelling = value => normalizeSearch(value ?? '').replace(/\s+/g, ' ');
  if (discovered) {
    const publicName = discovered.artist ?? discovered.name;
    name = spelling(subject.artist) === spelling(publicName) && spelling(subject.name) === spelling(discovered.name)
      ? publicName : '';
  } else if (publicOnly && subject.imported_public_artist) {
    const current = stageName || (kind === 'label' ? subject.name : '');
    name = spelling(current) === spelling(subject.imported_public_artist) ? subject.imported_public_artist : '';
  }
  if (!id && (!name || !/^[A-Z]{2}$/.test(subject.country ?? ''))) return null;
  return { kind, id, name, country: subject.country };
}
const candidate = (source, id, name, url, detail = '') => typeof id === 'string' && id && typeof name === 'string' && name
  ? [{ source, id, name, url, detail: String(detail).slice(0, 160) }] : [];

const labelChannel = /\b(?:records?|music|musica|label|entertainment|producoes|producciones|distribuidora)\b/i;
const isBusinessChannel = title => labelChannel.test(normalized(title)) || /VEVO$/i.test(title);

function youtubeArtist({ channelTitle = '', title = '' }) {
  const topic = /\s+-\s+Topic$/i.test(channelTitle);
  const official = /\s+(?:[-–]\s*)?\(?(?:Official(?: Artist Channel)?|Oficial)\)?$/i;
  const name = channelTitle.replace(/\s+-\s+Topic$/i, '').replace(official, '').replace(/VEVO$/i, '').trim();
  if (!name) return null;
  const titleArtist = title.split(/\s+[-–—]\s+/, 2);
  const matches = titleArtist.length === 2 && normalized(titleArtist[0]) === normalized(name);
  const distributor = isBusinessChannel(name) || /VEVO$/i.test(channelTitle);
  if (matches) return name;
  if (!distributor && (topic || (official.test(channelTitle) && titleArtist.length === 1))) return name;
  return null;
}

export function createVerificationSources({ env = process.env, request = fetch, wait = delay, now = Date.now } = {}) {
  const contact = env.MUSICBRAINZ_USER_AGENT?.match(/\(\s*([^()\s]+)\s*\)\s*$/)?.[1];
  const operator = /^(https?:\/\/[^\s]+|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(contact ?? '') ? contact
    : 'https://github.com/donbertoni/handa-crm/issues';
  let mbLast = 0, mbQueue = Promise.resolve(), spotifyToken, tokenUntil = 0, spotifyCooldown = 0, tokenRequest;
  const read = async (source, url, spend, units = 1, options = {}) => {
    const run = async () => {
      if (!await spend(source, units)) throw new Error('budget');
      if (source === 'musicbrainz') {
        const pause = mbLast + 1100 - now();
        if (pause > 0) await wait(pause);
        mbLast = now();
      }
      const response = await request(url, { ...options, signal: AbortSignal.timeout(12000) });
      if (!response.ok) {
        const error = new Error('HTTP ' + response.status);
        if (source === 'spotify' && response.status === 429)
          error.nextAttempt = spotifyCooldown = now() + Math.max(1000, retryAfter(response, now()) || 60000);
        if (source === 'musicbrainz' && [429, 503].includes(response.status))
          error.nextAttempt = now() + Math.max(300000, retryAfter(response, now()));
        throw error;
      }
      return response.json();
    };
    if (source !== 'musicbrainz') return run();
    const pending = mbQueue.then(run);
    mbQueue = pending.catch(() => {});
    return pending;
  };
  const api = (source, base, params, spend, units, options) => read(source, base + '?' + new URLSearchParams(params), spend, units, options);
  const youtube = (path, params, spend, units) => api('youtube', 'https://www.googleapis.com/youtube/v3/' + path, { ...params, key: env.YOUTUBE_API_KEY }, spend, units);
  const ytLink = id => 'https://www.youtube.com/channel/' + encodeURIComponent(id);
  const spLink = id => 'https://open.spotify.com/artist/' + encodeURIComponent(id);
  const mbLink = id => 'https://musicbrainz.org/artist/' + encodeURIComponent(id);
  const lastLink = name => 'https://www.last.fm/music/' + encodeURIComponent(name);
  const bandsLink = name => 'https://www.bandsintown.com/a/' + encodeURIComponent(name);
  const spotify = async (path, params, spend) => {
    if (spotifyCooldown > now()) throw Object.assign(new Error('HTTP 429'), { nextAttempt: spotifyCooldown });
    if (tokenUntil <= now()) {
      tokenRequest ??= read('spotify', 'https://accounts.spotify.com/api/token', spend, 1, {
        method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(env.SPOTIFY_CLIENT_ID + ':' + env.SPOTIFY_CLIENT_SECRET).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials',
      }).then(token => {
        if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('token');
        spotifyToken = token.access_token;
        tokenUntil = now() + Math.max(0, Number(token.expires_in ?? 3600) - 30) * 1000;
      }).finally(() => { tokenRequest = null; });
      await tokenRequest;
    }
    return api('spotify', 'https://api.spotify.com/v1/' + path, params, spend, 1, { headers: { Authorization: 'Bearer ' + spotifyToken } });
  };
  const musicbrainz = (path, params, spend) => api('musicbrainz', 'https://musicbrainz.org/ws/2/' + path, { ...params, fmt: 'json' }, spend, 1, {
    headers: { 'User-Agent': `HandaCRM/${pkg.version} (${operator})` },
  });
  const lastfm = (params, spend) => api('lastfm', 'https://ws.audioscrobbler.com/2.0/', { ...params, api_key: env.LASTFM_API_KEY, format: 'json' }, spend);
  const bands = (artist, path, params, spend) => api('bandsintown', 'https://rest.bandsintown.com/artists/' + encodeURIComponent(artist) + path,
    { ...params, app_id: env.BANDSINTOWN_APP_ID }, spend);
  const youtubeMetrics = (identity, { statistics: stats, snippet } = {}) => !stats ? [] : [
    ...numberMetric('youtube_views', stats.viewCount, identity.url),
    ...(/^[A-Z]{2}$/.test(snippet?.country ?? '') ? metric('artist_country', snippet.country, identity.url) : []),
    ...(stats.hiddenSubscriberCount ? [] : numberMetric('youtube_subscribers', stats.subscriberCount, identity.url)),
  ];
  const adapters = {
    youtube: {
      available: Boolean(env.YOUTUBE_API_KEY),
      async discover({ country, term, market, includeBusinesses }, spend) {
        const result = await youtube('search', { part: 'snippet', type: 'video', videoCategoryId: '10', maxResults: 10,
          q: [term || (country === 'BR' ? 'música independente' : 'música independiente'), market].join(' '), regionCode: country }, spend, 100);
        return (result.items ?? []).flatMap(({ snippet }) => {
          if (!snippet) return [];
          const artist = youtubeArtist(snippet);
          if (artist || !includeBusinesses || !isBusinessChannel(snippet.channelTitle ?? '')) {
            return candidate('youtube', snippet.channelId, artist, ytLink(snippet.channelId));
          }
          const name = snippet.channelTitle.replace(/\s+-\s+Topic$/i, '').trim();
          return candidate('youtube', snippet.channelId, name, ytLink(snippet.channelId)).map(profile => ({
            ...profile, segment: 'b2b', business_type: /\bdistribuidora\b/i.test(name) ? 'distributor' : 'label',
          }));
        });
      },
      async search(name, spend, { preview = false } = {}) {
        const result = await youtube('search', { part: 'snippet', type: 'channel', maxResults: 5, q: name }, spend, 100);
        const profiles = (result.items ?? []).flatMap(row => candidate('youtube', row.id?.channelId, row.snippet?.title, ytLink(row.id?.channelId))
          .map(profile => preview ? { ...profile, thumbnail: inputUrl(row.snippet?.thumbnails?.default?.url, ['yt3.ggpht.com', 'yt3.googleusercontent.com'])?.href } : profile));
        if (!preview || !profiles.length) return profiles;
        try {
          const channels = await youtube('channels', { part: 'statistics', id: profiles.map(row => row.id).join(',') }, spend);
          const stats = new Map((channels.items ?? []).map(row => [row.id, row.statistics]));
          return profiles.map(profile => ({ ...profile, subscribers: stats.get(profile.id)?.hiddenSubscriberCount ? null :
            numberMetric('youtube_subscribers', stats.get(profile.id)?.subscriberCount, profile.url)[0]?.value ?? null }));
        } catch { return profiles; }
      },
      async resolve(name, spend, subjectCountry) {
        const wanted = normalized(name);
        const matches = [...new Map((await this.search(name, spend)).filter(profile => {
          const title = profile.name;
          return !fanTitle.test(normalized(title)) && normalized(title.replace(topicSuffix, '').replace(officialSuffix, '')) === wanted;
        }).map(profile => [profile.id, profile])).values()];
        if (!matches.length) return { status: 'unavailable' };
        const result = await youtube('channels', { part: 'statistics,snippet,topicDetails', id: matches.map(row => row.id).join(',') }, spend, youtubeDetailUnits);
        const details = new Map((result.items ?? []).map(row => [row.id, row]));
        let countryMismatch = false;
        const ranked = matches.flatMap(identity => {
          const channel = details.get(identity.id);
          const categories = channel?.topicDetails?.topicCategories ?? [];
          if (!channel || channel.statistics?.videoCount === '0' ||
              (categories.length && !categories.some(link => /[\/_]Music(?:$|[_#])/i.test(link)))) return [];
          const metrics = youtubeMetrics(identity, channel);
          const country = metrics.find(item => item.field === 'artist_country')?.value;
          if (subjectCountry && country && country !== subjectCountry) {
            countryMismatch = true;
            return [];
          }
          const subscribers = metrics.find(item => item.field === 'youtube_subscribers')?.value ?? -1;
          const views = metrics.find(item => item.field === 'youtube_views')?.value ?? -1;
          return [{ identity, metrics, subscribers, views, topic: topicSuffix.test(identity.name) }];
        }).sort((a, b) => Number(a.topic) - Number(b.topic) || b.subscribers - a.subscribers ||
          Number(officialSuffix.test(b.identity.name)) - Number(officialSuffix.test(a.identity.name)) ||
          b.views - a.views || a.identity.id.localeCompare(b.identity.id));
        if (!ranked.length) return { status: countryMismatch ? 'ambiguous' : 'unavailable' };
        const [winner] = ranked;
        return { identity: winner.identity, metrics: winner.metrics };
      },
      async topicCredits(name, spend, youtube_url) {
        let result;
        try {
          const topics = [...new Set((await this.search(name, spend)).filter(({ name: title }) => topicSuffix.test(title) &&
            normalized(title.replace(topicSuffix, '')) === normalized(name)).map(({ id }) => id))];
          if (topics.length !== 1 || !/^UC[A-Za-z0-9_-]{22}$/.test(topics[0])) return [];
          if (youtube_url && (await this.linked({ artist: name, youtube_url }, spend))?.id !== topics[0]) return [];
          result = await youtube('playlistItems', { part: 'snippet', playlistId: 'UU' + topics[0].slice(2), maxResults: 10 }, spend);
        } catch (error) {
          if (error.message === 'HTTP 404') return [];
          throw error;
        }
        for (const { snippet } of result.items ?? []) {
          const description = snippet?.description;
          const id = snippet?.resourceId?.videoId;
          if (typeof description !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id ?? '')) continue;
          const distributor = description.match(/^Provided to YouTube by\s+([^\r\n]+)$/im)?.[1].trim().slice(0, 250);
          const label = description.match(/^℗[ \t]*(?:19|20)\d{2}[ \t]+([^\r\n]+)$/im)?.[1].trim().slice(0, 250);
          const url = 'https://www.youtube.com/watch?v=' + id;
          if (label || distributor) return [...metric('artist_player_label', label, url, 'listed'),
            ...metric('artist_player_distributor', distributor, url, 'listed')];
        }
        return [];
      },
      async linked(subject, spend) {
        const { id, handle } = youtubeChannel(subject.youtube_url) ?? {};
        if (id) return candidate('youtube', id, subject.artist || subject.name, ytLink(id))[0];
        if (!handle) return null;
        const result = await youtube('channels', { part: 'snippet', forHandle: handle }, spend);
        const item = result.items?.[0];
        return item && candidate('youtube', item.id, item.snippet?.title, ytLink(item.id))[0];
      },
      async artistAgentBio(subject, spend) {
        const { id, handle } = youtubeChannel(subject.youtube_url) ?? {};
        if (!id && !handle) return null;
        const result = await youtube('channels', { part: 'snippet', ...(id ? { id } : { forHandle: handle }) }, spend, youtubeDetailUnits);
        const item = result.items?.[0];
        return item?.id && item.snippet?.description ? { text: item.snippet.description, url: ytLink(item.id) + '/about' } : null;
      },
      async fetch(identity, spend) {
        const result = await youtube('channels', { part: 'statistics,snippet', id: identity.id }, spend, youtubeDetailUnits);
        return youtubeMetrics(identity, result.items?.[0]);
      },
    },
    spotify: {
      available: Boolean(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET),
      async search(name, spend) {
        const result = await spotify('search', { q: name, type: 'artist', limit: 5 }, spend);
        return (result.artists?.items ?? []).flatMap(row => candidate('spotify', row.id, row.name, spLink(row.id), row.genres?.slice(0, 2).join(', ')));
      },
      linked(subject) {
        const url = inputUrl(subject.spotify_url, ['open.spotify.com']);
        const id = url?.pathname.match(/\/(?:intl-[a-z]+\/)?artist\/([A-Za-z0-9]{22})(?:\/|$)/)?.[1];
        return id && candidate('spotify', id, subject.artist || subject.name, spLink(id))[0];
      },
      async resolveSubject(subject, spend, { useMusicBrainz = false } = {}) {
        const identity = this.linked(subject);
        if (identity) return { identity };
        const market = marketCode(subject.country);
        const name = (subject.artist || subject.name)?.trim();
        if (!market || !name) return { status: 'unavailable' };
        const data = await spotify('search', { q: name, type: 'artist', market, limit: 10 }, spend);
        const matches = new Map((data.artists?.items ?? []).filter(row => spotifyId.test(row.id) &&
          normalized(row.name) === normalized(name)).map(row => [row.id, row]));
        if (!matches.size) return { status: 'unavailable' };
        const ambiguous = { status: 'ambiguous' };
        if (!useMusicBrainz) return ambiguous;
        let mbid = linkedMusicBrainz(subject, 'artist');
        const channel = youtubeChannel(subject.youtube_url);
        const linkedCatalog = Boolean(mbid);
        if (!mbid && channel) {
          const { artists } = await musicbrainz('artist', { query: 'artist:"' + name.replace(/["\\]/g, ' ') + '" AND country:' + market, limit: 6 }, spend);
          const catalogs = (artists ?? []).filter(row => row.country === market && normalized(row.name) === normalized(name) && musicbrainzId.test(row.id));
          if (catalogs.length === 1) mbid = catalogs[0].id;
        }
        if (!mbid) return ambiguous;
        const profile = await musicbrainz('artist/' + mbid, { inc: 'url-rels' }, spend).catch(error => {
          if (error.message !== 'HTTP 404') throw error;
          return null;
        });
        if (!profile || profile.id !== mbid || normalized(profile.name) !== normalized(name) ||
            profile.country && profile.country !== market) return ambiguous;
        const links = (profile.relations ?? []).filter(row => !row.ended).map(row => row.url?.resource);
        if (!linkedCatalog && !links.some(url => youtubeChannel(url)?.href === channel.href)) return ambiguous;
        const corroborated = [...new Set(links.map(url => this.linked({ artist: name, spotify_url: url })?.id))]
          .map(id => matches.get(id)).filter(Boolean);
        const audience = row => Number.isSafeInteger(row.followers?.total) ? row.followers.total : null;
        corroborated.sort((a, b) => (audience(b) ?? -1) - (audience(a) ?? -1));
        const [first, second] = corroborated;
        const dominant = second && corroborated.every(row => audience(row) !== null) &&
          audience(first) > 0 && audience(first) >= 10 * audience(second);
        if (!first || (second && !dominant)) return ambiguous;
        return { identity: candidate('spotify', first.id, first.name, spLink(first.id))[0] };
      },
      async artistLabelCredits(subject, spend, { useMusicBrainz = false } = {}) {
        const market = marketCode(subject.country);
        if (!market) return [];
        const linkedId = this.linked(subject)?.id;
        const { identity, status } = await this.resolveSubject(subject, spend, { useMusicBrainz });
        if (!identity) return status === 'ambiguous' ? null : [];
        const { id } = identity;
        const url = spLink(id);
        const items = metric('artist_player_spotify', url, url, 'listed');
        const matchesArtist = album => album.artists?.some(artist => artist.id === id);
        const inMarket = album => album.is_playable !== false && (!album.available_markets?.length || album.available_markets.includes(market));
        const { items: albums } = await spotify('artists/' + id + '/albums', { market, include_groups: 'album,single', limit: 10 }, spend);
        const recent = (albums ?? []).filter(row => spotifyId.test(row.id) && matchesArtist(row) && inMarket(row))
          .sort((a, b) => String(b.release_date ?? '').localeCompare(String(a.release_date ?? '')));
        for (const release of recent.slice(0, 2)) {
          const album = await spotify('albums/' + release.id, { market }, spend);
          if (album.id !== release.id || !matchesArtist(album) || !inMarket(album)) continue;
          const albumUrl = 'https://open.spotify.com/album/' + release.id;
          const credit = value => typeof value === 'string' ? value.trim().slice(0, 250) : '';
          const copyrights = (Array.isArray(album.copyrights) ? album.copyrights : []).filter(row => ['C', 'P'].includes(row.type) && credit(row.text));
          const copyright = [...new Set(copyrights.map(row => (row.type === 'P' ? '℗ ' : '© ') + credit(row.text).replace(/^[©℗]\s*/, '')))]
            .join(' · ').slice(0, 500);
          const distributors = [...new Set(copyrights.map(row => credit(row.text.match(/\b(?:distributed by|distribu[ií]d[oa] por)\s+([^;©℗]+)/iu)?.[1])).filter(Boolean))];
          const credits = [...metric('artist_player_label', credit(album.label), albumUrl, 'listed'),
            ...metric('artist_player_copyright', copyright, albumUrl, 'listed'),
            ...metric('artist_player_distributor', distributors.length === 1 ? distributors[0] : '', albumUrl, 'listed')];
          if (credits.length) return [...items, ...credits];
        }
        return linkedId || recent.length ? items : null;
      },
      async fetch(identity, spend) {
        const result = await spotify('artists/' + encodeURIComponent(identity.id), {}, spend);
        const genres = result.genres?.filter(value => typeof value === 'string').slice(0, 5).join(', ');
        return [...numberMetric('spotify_followers', result.followers?.total, identity.url),
          ...numberMetric('spotify_popularity', result.popularity, identity.url), ...metric('spotify_genres', genres, identity.url)];
      },
    },
    musicbrainz: {
      available: Boolean(env.MUSICBRAINZ_USER_AGENT),
      async discover({ country, term }, spend) {
        const tag = term.replace(/[^\p{L}\p{N} -]/gu, ' ').trim();
        const result = await musicbrainz('artist', { query: 'country:' + country + (tag ? ' AND tag:"' + tag + '"' : ''), limit: 6 }, spend);
        return (result.artists ?? []).filter(row => row.country === country).flatMap(row => candidate('musicbrainz', row.id, row.name, mbLink(row.id))
          .map(identity => ({ ...identity, country })));
      },
      async discoverPublishers({ country }, spend) {
        const params = { query: 'type:publisher AND country:' + country, limit: 6 };
        const first = await musicbrainz('label', params, spend);
        const labels = [...(first.labels ?? [])];
        const additionalPages = Math.ceil(first.count / params.limit) - 1;
        if (additionalPages > 0) {
          const page = 1 + Math.floor(now() / 86400000) % additionalPages;
          try {
            const next = await musicbrainz('label', { ...params, offset: page * params.limit }, spend);
            labels.push(...(next.labels ?? []));
          } catch (error) {
            if (error.message !== 'budget') throw error;
          }
        }
        return labels.filter(row => row.country === country && normalized(row.type) === 'publisher' && musicbrainzId.test(row.id))
          .flatMap(row => candidate('musicbrainz', row.id, row.name, 'https://musicbrainz.org/label/' + row.id))
          .map(identity => ({ ...identity, segment: 'b2b', business_type: 'catalog_owner', publisher_profile: 'publisher' }));
      },
      async publisherEvidence(identity, country, spend) {
        if (!musicbrainzId.test(identity.id)) return [];
        const label = await musicbrainz('label/' + identity.id, { inc: 'url-rels work-rels' }, spend);
        if (label.country !== country || normalized(label.type) !== 'publisher' || normalized(label.name) !== normalized(identity.name)) return [];
        const sites = officialWebsites(label);
        const channels = (label.relations ?? []).flatMap(row => {
          const channel = youtubeChannel(row.url?.resource);
          return channel ? metric('publisher_youtube', channel.href, channel.href, 'listed') : [];
        });
        const url = 'https://musicbrainz.org/label/' + identity.id;
        const works = new Set((label.relations ?? []).filter(row => row.type === 'publisher' && row.work?.id).map(row => row.work.id));
        const workCount = { field: 'publisher_work_count', value: works.size || null, url, method: 'measured' };
        const rights = rightsEvidence(label, url, true);
        if (!sites.length && !channels.length) return works.size ? [] : [workCount, ...rights];
        return [...metric('company_country', country, url), workCount, ...sites, ...channels.slice(0, 1), ...rights];
      },
      async search(name, spend) {
        const result = await musicbrainz('artist', { query: 'artist:"' + name.replace(/["\\]/g, ' ') + '"', limit: 6 }, spend);
        return (result.artists ?? []).flatMap(row => candidate('musicbrainz', row.id, row.name, mbLink(row.id),
          [row.country, row.disambiguation].filter(Boolean).join(' · ')).map(identity => ({ ...identity, country: row.country })));
      },
      async linked(subject) {
        const id = linkedMusicBrainz(subject, 'artist');
        return id ? candidate('musicbrainz', id, subject.artist || subject.name, mbLink(id))[0] : null;
      },
      async rightsLookup(subject, spend, options) {
        const target = musicBrainzRightsTarget(subject, options);
        if (!target) return [];
        let { id } = target;
        const { kind, name, country } = target;
        if (!id) {
          const query = kind + ':"' + name.replace(/["\\]/g, ' ') + '" AND country:' + country;
          const found = await musicbrainz(kind, { query, limit: 6 }, spend);
          const matches = (found[kind + 's'] ?? []).filter(row => row.country === country && normalized(row.name) === normalized(name));
          if (matches.length !== 1 || !musicbrainzId.test(matches[0].id)) return [];
          id = matches[0].id;
        }
        const profile = await musicbrainz(kind + '/' + id, kind === 'artist' ? { inc: 'work-rels' } : {}, spend);
        return rightsEvidence(profile, 'https://musicbrainz.org/' + kind + '/' + id, kind === 'artist');
      },
      async artistProfile(identity, spend) {
        const profile = await musicbrainz('artist/' + encodeURIComponent(identity.id), { inc: 'work-rels url-rels label-rels' }, spend);
        return { ...profile, youtube: (profile.relations ?? []).flatMap(row => {
          const url = inputUrl(row.url?.resource, ['www.youtube.com', 'youtube.com', 'm.youtube.com']);
          return url ? [url.href] : [];
        }) };
      },
      async artistLabelCredits(subject, spend, { releaseCredits = false, onReleaseError } = {}) {
        const linked = await this.linked(subject);
        const identity = linked ?? await (async () => {
          if (!subject.country || !subject.artist) return null;
          const rows = (await this.search(subject.artist, spend)).filter(row =>
            row.country === subject.country && normalized(row.name) === normalized(subject.artist));
          return rows.length === 1 ? rows[0] : null;
        })();
        if (!identity) return [];
        try {
          const channel = !linked && releaseCredits && youtubeChannel(subject.youtube_url);
          const artist = await musicbrainz('artist/' + encodeURIComponent(identity.id), { inc: channel ? 'label-rels url-rels' : 'label-rels' }, spend);
          if (channel && !(artist.relations ?? []).some(row => !row.ended && youtubeChannel(row.url?.resource)?.href === channel.href)) return [];
          const evidence = artistLabelEvidence(artist, identity.url, new Date(now()).toISOString().slice(0, 10));
          if (!releaseCredits || evidence.some(item => ['artist_major_label', 'artist_major_publisher'].includes(item.field))) return evidence;
          const { releases } = await musicbrainz('release', { artist: identity.id, inc: 'labels artist-credits', limit: 5 }, spend)
            .catch(error => {
              if (error.message !== 'HTTP 404') onReleaseError?.(error);
              return {};
            });
          const major = (releases ?? []).filter(row => musicbrainzId.test(row.id) &&
            row['artist-credit']?.[0]?.artist?.id === identity.id).flatMap(row =>
            (row['label-info'] ?? []).map(info => ({ value: info.label?.name, url: 'https://musicbrainz.org/release/' + row.id })))
            .find(info => isMajor(info.value, 'label'));
          return [...evidence, ...(major ? metric('artist_player_release_label', major.value, major.url, 'listed') : [])];
        } catch (error) {
          if (error.message === 'HTTP 404') return [];
          throw error;
        }
      },
      async companyEvidence(channel, country, youtubeAdapter, spend, labelId) {
        const name = channel.name.replace(/["\\]/g, ' ');
        const found = labelId ? { labels: [{ id: labelId, name: channel.name, country }] } :
          await musicbrainz('label', { query: 'label:"' + name + '" AND country:' + country, limit: 5 }, spend);
        for (const company of (found.labels ?? []).filter(row => row.country === country && normalized(row.name) === normalized(channel.name))) {
          if (!/^[a-f\d-]{36}$/i.test(company.id)) continue;
          const label = await musicbrainz('label/' + company.id, { inc: 'url-rels' }, spend);
          if (labelId && label.country !== country) continue;
          for (const relation of label.relations ?? []) {
            const linked = await youtubeAdapter.linked({ name: company.name, youtube_url: relation.url?.resource }, spend);
            if (linked?.id !== channel.id) continue;
            const url = 'https://musicbrainz.org/label/' + company.id;
            const catalogue = await musicbrainz('release', { label: company.id, limit: 1 }, spend);
            return [...metric('company_country', country, url), ...numberMetric('catalog_release_count', catalogue['release-count'], url),
              ...officialWebsites(label), ...rightsEvidence(label, url)];
          }
        }
        return [];
      },
      async fetch(identity, spend, profile) {
        const first = await musicbrainz('release-group', { artist: identity.id, limit: 100 }, spend);
        const count = first['release-group-count'];
        const groups = [...(first['release-groups'] ?? [])];
        for (let offset = 100; offset < Math.min(count, 300); offset += 100) {
          const page = await musicbrainz('release-group', { artist: identity.id, limit: 100, offset }, spend);
          groups.push(...(page['release-groups'] ?? []));
        }
        const years = groups.map(row => Number(row['first-release-date']?.slice(0, 4))).filter(year => year >= 1900 && year <= new Date(now()).getUTCFullYear());
        const artist = profile ?? await musicbrainz('artist/' + encodeURIComponent(identity.id), { inc: 'work-rels url-rels label-rels' }, spend);
        const credits = new Set((artist.relations ?? []).filter(row => ['composer', 'lyricist', 'writer'].includes(row.type) && row.work?.id).map(row => row.work.id));
        return [...numberMetric('musicbrainz_releases', count, identity.url),
          ...(groups.length === count && years.length ? numberMetric('catalog_start_year', Math.min(...years), identity.url) : []),
          ...numberMetric('musicbrainz_songwriting_credits', credits.size, identity.url), ...officialWebsites(artist),
          ...rightsEvidence(artist, identity.url, true), ...artistLabelEvidence(artist, identity.url, new Date(now()).toISOString().slice(0, 10))];
      },
    },
    lastfm: {
      available: Boolean(env.LASTFM_API_KEY),
      async search(name, spend) {
        const result = await lastfm({ method: 'artist.search', artist: name, limit: 5 }, spend);
        return (result.results?.artistmatches?.artist ?? []).flatMap(row => candidate('lastfm', row.name, row.name, lastLink(row.name)));
      },
      async fetch(identity, spend) {
        const result = await lastfm({ method: 'artist.getinfo', artist: identity.id, autocorrect: 0 }, spend);
        if (result.error) throw new Error('provider');
        return numberMetric('lastfm_listeners', result.artist?.stats?.listeners, identity.url);
      },
    },
    bandsintown: {
      available: Boolean(env.BANDSINTOWN_APP_ID),
      async search(name, spend) {
        const result = await bands(name, '', {}, spend);
        return candidate('bandsintown', result.name, result.name, bandsLink(result.name));
      },
      async fetch(identity, spend) {
        const result = await bands(identity.id, '/events', { date: 'upcoming' }, spend);
        if (!Array.isArray(result)) throw new Error('provider');
        const events = result.filter(row => ['united states', 'united states of america', 'us', 'usa'].includes(normalized(row.venue?.country)));
        return [...numberMetric('us_events', events.length, identity.url),
          { field: 'us_potential', value: events.length ? (events.length >= 3 ? 'high' : 'medium') : null,
            url: identity.url, method: 'estimated' }];
      },
    },
  };
  return adapters;
}

export async function resolveVerification(adapter, subject, spend, options) {
  if (adapter.resolveSubject) return adapter.resolveSubject(subject, spend, options);
  const linked = await adapter.linked?.(subject, spend);
  if (linked) return { identity: linked };
  const name = subject.artist || subject.name;
  if (!name) return { status: 'unavailable' };
  if (adapter.resolve) return adapter.resolve(name, spend, subject.country);
  const wanted = normalized(name);
  const profiles = await adapter.search(name, spend);
  const matches = profiles.filter(row => normalized(row.name) === wanted);
  const unique = [...new Map(matches.map(row => [row.id, row])).values()];
  if (unique.length === 1) return { identity: unique[0] };
  return { status: unique.length ? 'ambiguous' : 'unavailable' };
}
