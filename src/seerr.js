import { setTimeout as sleep } from 'node:timers/promises';
import { profileOf } from './choices.js';
import { parseKey, seasonKey } from './series.js';

const API_TIMEOUT_MS = 60_000;
const SETTINGS_MS = 60_000;
// New episodes and air dates of a season show up after this.
const SEASON_MS = 60 * 60_000;
// Seerr's MediaRequestStatus for a season that is in Jellyfin.
const COMPLETED = 5;

export async function getJson(name, url, headers, signal) {
  const signals = () => AbortSignal.any([AbortSignal.timeout(API_TIMEOUT_MS), ...(signal ? [signal] : [])]);
  const get = () => fetch(url, { headers, signal: signals() });
  let res = await get();
  // AIOStreams allows 5 searches in 10 seconds, and a season needs one for each episode.
  for (let tries = 0; res.status === 429 && tries < 10; tries++) {
    await sleep((Number(res.headers.get('retry-after')) || 10) * 1000, null, { signal });
    res = await get();
  }
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

/** What the bridge reads from Seerr. */
export class Seerr {
  answers = new Map(); // by path
  tmdbIds = new Map(); // of the requested series, by TVDB id

  constructor({ seerrUrl, seerrApiKey }) {
    this.url = `${seerrUrl}/api/v1`;
    this.headers = { 'x-api-key': seerrApiKey };
  }

  async get(path, maxAge = Infinity) {
    const known = this.answers.get(path);
    if (known && Date.now() - known.at < maxAge) return known.body;
    const body = await getJson('Seerr', `${this.url}/${path}`, this.headers);
    this.answers.set(path, { at: Date.now(), body });
    return body;
  }

  /** The approved requests that are not available yet, oldest first: each movie and each season once. */
  async requests() {
    const { results } = await this.get('request?filter=processing&take=1000&sortDirection=asc', 0);
    const found = new Map();
    for (const { id, type, media, seasons = [], profileId, serverId } of results) {
      if (type === 'movie') found.set(media.tmdbId, { id, key: media.tmdbId });
      if (type !== 'tv' || !media.tvdbId) continue;
      this.tmdbIds.set(media.tvdbId, media.tmdbId);
      for (const { seasonNumber, status } of seasons) {
        const key = seasonKey(media.tvdbId, seasonNumber);
        if (seasonNumber > 0 && status !== COMPLETED) found.set(key, { id, key, profileId, serverId });
      }
    }
    return [...found.values()];
  }

  /** The language and resolution a season was requested with; undefined when it has no profile of the bridge. */
  async profile({ profileId, serverId }) {
    if (profileId) return profileOf(profileId);
    // Seerr leaves it out of the request when it is the default.
    const servers = await this.get('settings/sonarr', SETTINGS_MS);
    const server = servers.find((s) => (serverId == null ? s.isDefault && !s.is4k : s.id === serverId));
    return profileOf(server?.activeProfileId);
  }

  async episodes(key) {
    const { tvdbId, season } = parseKey(key);
    const { episodes } = await this.get(`tv/${this.tmdbIds.get(tvdbId)}/season/${season}`, SEASON_MS);
    return episodes.map(({ episodeNumber, name, airDate }) => ({ key: `${key}e${episodeNumber}`, episode: episodeNumber, name, airDate }));
  }

  titlePath(key) {
    const numbers = parseKey(key);
    return numbers ? `tv/${this.tmdbIds.get(numbers.tvdbId)}` : `movie/${key}`;
  }

  /** The movie, or the series of an episode or season. */
  async details(key) {
    const { title, releaseDate, imdbId, name, firstAirDate, externalIds } = await this.get(this.titlePath(key));
    return parseKey(key) ? { title: name, releaseDate: firstAirDate, imdbId: externalIds?.imdbId } : { title, releaseDate, imdbId };
  }

  forget(key) {
    this.answers.delete(this.titlePath(key));
  }
}
