import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { LANGUAGES } from './choices.js';
import { pickEpisode } from './series.js';

const UPSTREAM_TIMEOUT_MS = 8000;
// TorrServer itself waits 1 min + its disconnect timeout for a torrent's metadata.
const METADATA_TIMEOUT_MS = 60000;
const FORWARDED_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

const MANIFEST = {
  id: 'community.aiostreams-p2p-bridge',
  version: '0.1.0',
  name: 'P2P Bridge',
  description: 'Torrent results from upstream addons, streamed over HTTP by TorrServer',
  resources: ['stream'],
  types: ['movie', 'series'],
  catalogs: [],
};

/** The base URL of a Stremio addon, from the manifest URL people copy. */
function addonBase(url) {
  // An addon's Install button links to stremio://, which is the same addon over https.
  return url.trim().replace(/^stremio:\/\//, 'https://').replace(/\/manifest\.json$/, '');
}

export function readConfig(env) {
  const upstreams = (env.UPSTREAM_ADDONS ?? '').split(',').map(addonBase).filter(Boolean);
  if (!upstreams.length) throw new Error('UPSTREAM_ADDONS is not set: give one or more addon manifest URLs, comma-separated');
  if (!env.PUBLIC_URL) throw new Error('PUBLIC_URL is not set: give the URL Jellyfin reaches this bridge on');
  for (const url of [...upstreams, env.PUBLIC_URL]) {
    if (!/^https?:\/\/[^/]/.test(url)) throw new Error(`${url} is not an http(s) URL`);
  }
  const positive = (name, fallback) => {
    const value = Number(env[name] || fallback);
    if (!(value > 0)) throw new Error(`${name} must be a positive number`);
    return value;
  };
  const downloads = readDownloads(env, positive);
  return {
    upstreams,
    publicUrl: env.PUBLIC_URL.replace(/\/+$/, ''),
    torrServerUrl: (env.TORRSERVER_URL ?? 'http://torrserver:8090').replace(/\/+$/, ''),
    port: positive('PORT', 8099),
    host: env.HOST || undefined, // all interfaces; 127.0.0.1 when Jellyfin runs on the same machine
    torrServerSettings: {
      CacheSize: positive('CACHE_SIZE_MB', 256) * 1024 * 1024,
      ConnectionsLimit: positive('CONNECTIONS_LIMIT', 50),
      TorrentDisconnectTimeout: positive('DISCONNECT_TIMEOUT', 60),
      // Responsive reads can return data TorrServer has not verified: fine to watch, not to keep.
      ResponsiveMode: !downloads,
    },
    downloads,
  };
}

/** The settings for downloading requested movies; null when it is not set up. */
function readDownloads(env, positive) {
  const required = ['SEERR_URL', 'SEERR_API_KEY', 'AIOSTREAMS_URL'];
  if (!required.some((name) => env[name])) return null;
  for (const name of [...required, 'DOWNLOAD_DIR']) {
    if (!env[name]) throw new Error(`${name} is not set: downloading requests needs ${required.join(', ')} and DOWNLOAD_DIR`);
  }
  const seerrUrl = env.SEERR_URL.replace(/\/+$/, '');
  // The search API takes the user and the password that are in the manifest URL.
  const [, aiostreams, user, password] = /^(https?:\/\/.+)\/stremio\/([0-9a-f-]{36})\/([^/]+)$/i.exec(addonBase(env.AIOSTREAMS_URL)) ?? [];
  if (!/^https?:\/\/[^/]/.test(seerrUrl)) throw new Error('SEERR_URL is not an http(s) URL');
  // Without the value: it carries the password.
  if (!password) throw new Error('AIOSTREAMS_URL is not the manifest URL of a saved AIOStreams configuration (http://…/stremio/<id>/<password>/manifest.json)');
  const profileLanguages = [...new Set((env.PROFILE_LANGUAGES || 'Spanish,Latino,English').split(',').map((l) => l.trim()).filter(Boolean))];
  const unknown = profileLanguages.find((l) => !LANGUAGES.includes(l));
  if (unknown) throw new Error(`PROFILE_LANGUAGES: AIOStreams has no language ${unknown}. It has ${LANGUAGES.join(', ')}`);
  return {
    seerrUrl,
    seerrApiKey: env.SEERR_API_KEY,
    searchUrl: `${aiostreams}/api/v1/search`,
    searchLogin: `Basic ${Buffer.from(`${user}:${decodeURIComponent(password)}`).toString('base64')}`,
    dir: env.DOWNLOAD_DIR,
    seriesDir: env.SERIES_DIR || null, // series requests are ignored without it
    maxBytes: positive('MAX_MOVIE_GB', 120) * 1e9,
    maxEpisodeBytes: positive('MAX_EPISODE_GB', 20) * 1e9,
    minFreeBytes: positive('MIN_FREE_GB', 20) * 1e9,
    pagePort: positive('PAGE_PORT', 8098),
    pagePassword: env.PAGE_PASSWORD,
    profileLanguages,
  };
}

/** A Stremio torrent stream as an HTTP stream through this bridge; null for anything else. */
export function toHttpStream(stream, publicUrl) {
  const { infoHash, fileIdx, sources, ...rest } = stream;
  if (rest.url || !/^[0-9a-f]{40}$/i.test(infoHash ?? '')) return null;
  const filename = rest.behaviorHints?.filename;
  // The torrent's own trackers find far more peers than DHT and TorrServer's default list alone.
  const trackers = (Array.isArray(sources) ? sources : [])
    .filter((s) => typeof s === 'string' && s.startsWith('tracker:'))
    .map((s) => s.slice('tracker:'.length))
    .filter(isTracker);
  const query = trackerQuery(trackers);
  const url = `${publicUrl}/play/${infoHash.toLowerCase()}/${fileIdx ?? -1}${filename ? `/${encodeURIComponent(filename)}` : ''}${query ? `?${query}` : ''}`;
  return { ...rest, url };
}

/** Only real tracker URLs go to TorrServer, whoever wrote the /play URL. */
function isTracker(url) {
  return /^(udp|https?|wss?):\/\/[^/\s]/i.test(url);
}

function trackerQuery(trackers) {
  return new URLSearchParams(trackers.map((t) => ['tr', t])).toString();
}

/**
 * The TorrServer file to play. TorrServer numbers files from 1 in path order, while Stremio's
 * fileIdx counts in the torrent's own order, so the file name decides first. fileIdx + 1 is right
 * whenever the torrent lists its files sorted, which is usual; Stremio plays the largest file when
 * there is no fileIdx.
 */
export function pickFile(files, fileIdx, filename) {
  const base = (p) => p.split('/').pop();
  const byName = filename ? files.filter((f) => base(f.path) === base(filename)) : [];
  if (byName.length === 1) return byName[0];
  return (
    files.find((f) => f.id === fileIdx + 1) ??
    files.reduce((big, f) => (f.length > big.length ? f : big), files[0])
  );
}

export async function applyTorrServerSettings(torrServerUrl, overrides) {
  const post = async (body) => {
    const res = await fetch(`${torrServerUrl}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`TorrServer settings: HTTP ${res.status}`);
    return res;
  };
  // "set" replaces every setting, so the current ones go back with ours on top.
  const current = await (await post({ action: 'get' })).json();
  await post({ action: 'set', sets: { ...current, ...overrides } });
}

async function upstreamStreams(base, type, id) {
  try {
    const res = await fetch(`${base}/stream/${type}/${id}.json`, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { streams } = await res.json();
    return Array.isArray(streams) ? streams : [];
  } catch (err) {
    // Only the host: an addon URL can carry its configuration.
    console.warn(`upstream ${new URL(base).host} failed for ${type}/${id}: ${err.message}`);
    return [];
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
}

async function play(req, res, ts, hash, fileIdx, filename, trackers, episode) {
  const aborted = new AbortController();
  res.on('close', () => aborted.abort());
  const link = encodeURIComponent(
    trackers.length ? `magnet:?xt=urn:btih:${hash}&${trackerQuery(trackers)}` : hash
  );

  // Adds the torrent to TorrServer and waits for its metadata (file list).
  const stat = await fetch(`${ts}/stream?link=${link}&stat`, {
    signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]),
  }).catch((err) => err);
  if (aborted.signal.aborted) return; // the client left while the torrent was loading
  if (stat instanceof Error && stat.name !== 'TimeoutError') {
    console.error(`TorrServer unreachable: ${stat.cause?.message ?? stat.message}`);
    return sendJson(res, 502, { error: 'TorrServer unreachable' });
  }
  if (stat instanceof Error || !stat.ok) {
    console.warn(`no metadata for ${hash}: ${stat.message ?? `TorrServer HTTP ${stat.status}`}`);
    return sendJson(res, 504, { error: 'torrent metadata not found in time (no peers?)' });
  }
  const files = (await stat.json()).file_stats ?? [];
  const file = episode ? pickEpisode(files, episode, fileIdx, filename) : pickFile(files, fileIdx, filename);
  if (!file) return sendJson(res, 404, { error: 'the torrent does not have this video' });

  const name = encodeURIComponent(file.path.split('/').pop());
  const upstream = await fetch(`${ts}/stream/${name}?link=${link}&index=${file.id}&play`, {
    method: req.method,
    headers: req.headers.range ? { range: req.headers.range } : {},
    signal: aborted.signal,
  });
  const headers = {};
  for (const h of FORWARDED_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) headers[h] = v;
  }
  res.writeHead(upstream.status, headers);
  if (!upstream.body || req.method === 'HEAD') return res.end();
  // A seek closes the connection mid-body: that ends the pipeline, nothing to report.
  await pipeline(Readable.fromWeb(upstream.body), res).catch(() => {});
}

export function createBridge({ upstreams, publicUrl, torrServerUrl }) {
  return http.createServer(async (req, res) => {
    try {
      const { pathname: path, searchParams } = new URL(req.url, 'http://bridge');
      let m;
      if (req.method === 'GET' && path === '/manifest.json') return sendJson(res, 200, MANIFEST);
      if (req.method === 'GET' && (m = /^\/stream\/([a-z]+)\/([^/]+)\.json$/.exec(path))) {
        const results = await Promise.all(upstreams.map((u) => upstreamStreams(u, m[1], m[2])));
        const streams = results.flat().map((s) => toHttpStream(s, publicUrl)).filter(Boolean);
        return sendJson(res, 200, { streams });
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/play\/([0-9a-f]{40})\/(-?\d+)(?:\/([^/]+))?$/.exec(path))) {
        const trackers = searchParams.getAll('tr').filter(isTracker);
        // Only downloads name the episode, as 1x2: what they save has to be the right one.
        const [, season, number] = /^(\d+)x(\d+)$/.exec(searchParams.get('episode')) ?? [];
        const episode = season && { season: Number(season), episode: Number(number) };
        return await play(req, res, torrServerUrl, m[1], Number(m[2]), m[3] && decodeURIComponent(m[3]), trackers, episode);
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      if (res.destroyed) return; // the client left (a seek or a cancelled probe)
      console.error(`${req.method} ${req.url.split('?')[0]}: ${err.message}`);
      if (!res.headersSent) sendJson(res, 502, { error: 'bridge error' });
      else res.destroy();
    }
  });
}
