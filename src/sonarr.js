import { answerSetup } from './radarr.js';

/**
 * The calls Seerr makes to a Sonarr server. Seasons and profile are not taken from them: Seerr sends
 * no profile for a series the server knows, so the bridge reads both from the list of requests. Every
 * series is known here, because Seerr only removes those.
 */
export async function answerSonarr(method, path, term, body, { seriesDir, profileLanguages }, downloader) {
  const setup = answerSetup(method, path, { version: '4.0.0', urlBase: '/series', dir: seriesDir, profileLanguages });
  if (setup) return setup;
  const series = (tvdbId, monitored) => ({ id: tvdbId, tvdbId, titleSlug: String(tvdbId), monitored, tags: [], seasons: [] });
  switch (`${method} ${path}`) {
    case 'GET /series/lookup': {
      const tvdbId = Number(/^tvdb:(\d+)$/.exec(term)?.[1]);
      return [200, tvdbId ? [series(tvdbId, false)] : []];
    }
    case 'PUT /series': {
      const { tvdbId } = JSON.parse(body || null) ?? {};
      if (!Number.isInteger(tvdbId) || tvdbId <= 0) return [400, { message: 'Unknown series' }];
      downloader.requested(tvdbId);
      return [200, series(tvdbId, true)];
    }
    case 'GET /episode':
      return [200, []];
    case 'POST /command': // "search now": the bridge always does
      return [201, {}];
  }
  const removed = method === 'DELETE' && /^\/series\/(\d+)$/.exec(path)?.[1];
  if (!removed) return [404, { message: 'Not supported' }];
  await downloader.remove(`tv${removed}`);
  return [200, {}];
}
