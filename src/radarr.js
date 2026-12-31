import { profileOf, profiles } from './choices.js';

const isId = (n) => Number.isInteger(n) && n > 0;

/** What Seerr asks when a server is added, the same for Radarr and Sonarr. */
export function answerSetup(method, path, { version, urlBase, dir, profileLanguages }) {
  switch (`${method} ${path}`) {
    case 'GET /system/status':
      return [200, { version, urlBase }];
    case 'GET /qualityProfile':
      return [200, profiles(profileLanguages)];
    case 'GET /rootfolder':
      return [200, [{ id: 1, path: dir }]];
    case 'GET /tag':
      return [200, []];
  }
  return null;
}

/**
 * The calls Seerr makes to a Radarr server, so its request window offers languages and resolutions.
 * Gives [status, body]. GET /movie is missing on purpose: Seerr's scan declines requests that the
 * list leaves out, and stops without it.
 */
export async function answerRadarr(method, path, term, body, { dir, profileLanguages }, downloader) {
  const setup = answerSetup(method, path, { version: '5.0.0', urlBase: '', dir, profileLanguages });
  if (setup) return setup;
  switch (`${method} ${path}`) {
    case 'GET /movie/lookup': {
      const tmdbId = Number(/^tmdb:(\d+)$/.exec(term)?.[1]);
      // Seerr only sends the profile of a movie that is not monitored yet.
      return [200, isId(tmdbId) ? [{ id: tmdbId, tmdbId, titleSlug: String(tmdbId), monitored: false, hasFile: false, tags: [] }] : []];
    }
    case 'PUT /movie': {
      const { tmdbId, qualityProfileId } = JSON.parse(body || null) ?? {};
      const profile = profileOf(qualityProfileId);
      if (!isId(tmdbId) || !profile) return [400, { message: 'Unknown movie or quality profile' }];
      downloader.setProfile(tmdbId, profile);
      // The slug makes Seerr's "Open in Radarr" lead to the movie on the page.
      return [200, { id: tmdbId, tmdbId, titleSlug: String(tmdbId), monitored: true, isAvailable: false, hasFile: false }];
    }
  }
  const removed = method === 'DELETE' && Number(/^\/movie\/(\d+)$/.exec(path)?.[1]);
  if (!removed) return [404, { message: 'Not supported' }];
  await downloader.remove(removed);
  return [200, {}];
}
