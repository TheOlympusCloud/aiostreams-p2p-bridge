import { basename } from 'node:path/posix';

/**
 * Queue, choices and partial files know a movie by its TMDB number and an episode by a key such as
 * tv121361s1e2, made of the TVDB number, season and episode. tv121361s1 is the season.
 */
export const seasonKey = (tvdbId, season) => `tv${tvdbId}s${season}`;
export const seasonOf = (key) => String(key).split('e')[0]; // a movie's key stays as it is
export const seriesOf = (key) => String(key).split('s')[0];

/** The numbers in the key of a season or an episode; null for a movie. */
export function parseKey(key) {
  const [, tvdbId, season, episode] = /^tv(\d+)s(\d+)(?:e(\d+))?$/.exec(key) ?? [];
  return tvdbId ? { tvdbId: Number(tvdbId), season: Number(season), episode: episode && Number(episode) } : null;
}

export const VIDEO = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|wmv)$/i;

const two = (n) => String(n).padStart(2, '0');
export const episodeCode = ({ season, episode }) => `S${two(season)}E${two(episode)}`;
export const seasonFolder = ({ season }) => `Season ${two(season)}`;

/** Whether a file name says it is this episode; null when it names no episode at all. */
export function namesEpisode(name, { season, episode }) {
  // S01E02, S01E01E02, S01E01-E02, S01E01-02 and 1x02, but not S01E01-1080p or 1920x1080.
  const long = name.matchAll(/s(\d{1,2})[ ._-]*e(\d{1,3})(?:[ ._-]*e(\d{1,3})|-(\d{2,3})(?![\da-z]))?/gi);
  const short = name.matchAll(/(?<![a-z\d])(\d{1,2})x(\d{2,3})(?!\d)/gi);
  const found = [...long, ...short];
  if (!found.length) return null;
  return found.some(([, s, first, last, end]) => Number(s) === season && Number(first) <= episode && episode <= Number(last ?? end ?? first));
}

/** The file of an episode in a torrent. Another episode is worse than none, so this can be undefined. */
export function pickEpisode(files, wanted, fileIdx, filename) {
  const videos = files.filter((f) => VIDEO.test(f.path));
  const named = videos.filter((f) => namesEpisode(basename(f.path), wanted));
  if (named.length) return named.reduce((big, f) => (f.length > big.length ? f : big)); // not the sample
  // Names without an episode: only the addon can know, unless there is nothing to choose.
  const unnamed = videos.filter((f) => namesEpisode(basename(f.path), wanted) === null);
  return (
    unnamed.find((f) => filename && basename(f.path) === basename(filename)) ??
    unnamed.find((f) => f.id === fileIdx + 1) ??
    (videos.length === 1 ? unnamed[0] : undefined)
  );
}
