import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { toHttpStream } from './bridge.js';

const POLL_MS = 60_000;
// A movie without a working torrent is searched again after this.
const RETRY_MS = 60 * 60_000;
const API_TIMEOUT_MS = 60_000;

async function getJson(name, url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  // Only the name: the AIOStreams URL carries its password.
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

/** The torrents in AIOStreams' results as bridge URLs, in AIOStreams' order, each torrent once. */
export function toCandidates(streams, publicUrl) {
  const byHash = new Map();
  for (const stream of streams) {
    const url = stream.url ?? toHttpStream(stream, publicUrl)?.url;
    const hash = url?.startsWith(`${publicUrl}/play/`) && url.slice(`${publicUrl}/play/`.length).split('/')[0];
    if (!hash || byHash.has(hash)) continue;
    byHash.set(hash, { hash, url, filename: stream.behaviorHints?.filename, size: stream.behaviorHints?.videoSize });
  }
  return [...byHash.values()];
}

/** The folder and file name Jellyfin identifies a movie by. */
export function movieName({ title, releaseDate, imdbId }) {
  const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/^[. ]+|[. ]+$/g, '');
  return `${safe}${releaseDate ? ` (${releaseDate.slice(0, 4)})` : ''} [imdbid-${imdbId}]`;
}

/** The partial file of a /play URL. One torrent can hold several videos, so the hash is not enough. */
export function partName(tmdbId, url) {
  return `${tmdbId}-${createHash('sha1').update(new URL(url).pathname).digest('hex')}.part`;
}

async function download(url, part, { maxBytes, minFreeBytes }) {
  const have = (await stat(part).catch(() => null))?.size ?? 0;
  // One byte back, so a file that is already complete is still a valid range.
  const start = Math.max(have - 1, 0);
  const res = await fetch(url, { headers: { range: `bytes=${start}-` } });
  try {
    if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
    if (!res.headers.get('content-type')?.startsWith('video/')) throw new Error('not a video file');
    const total = Number(res.headers.get('content-range').split('/')[1]);
    if (total > maxBytes) throw new Error('larger than MAX_MOVIE_GB');
    const { bavail, bsize } = await statfs(join(part, '..'));
    if (bavail * bsize - (total - start) < minFreeBytes) throw new Error('would leave less than MIN_FREE_GB on the disk');
    // fetch gives up after 5 minutes without data, which ends a stalled torrent here.
    await pipeline(Readable.fromWeb(res.body), createWriteStream(part, { flags: have ? 'r+' : 'w', start }));
    if ((await stat(part)).size !== total) throw new Error('incomplete');
  } finally {
    if (!res.body?.locked) await res.body?.cancel();
  }
}

async function fetchMovie(config, tmdbId) {
  const { seerrUrl, seerrApiKey, aiostreamsUrl, dir } = config.downloads;
  const movie = await getJson('Seerr', `${seerrUrl}/api/v1/movie/${tmdbId}`, { 'x-api-key': seerrApiKey });
  if (!/^tt\d+$/.test(movie.imdbId ?? '')) {
    console.warn(`${movie.title}: no IMDb id yet, next try in an hour`);
    return;
  }
  const name = movieName(movie);
  if ((await readdir(join(dir, name)).catch(() => [])).length) return;

  const { streams } = await getJson('AIOStreams', `${aiostreamsUrl}/stream/movie/${movie.imdbId}.json`);
  const incomplete = join(dir, '.incomplete');
  // This movie's partial files, the one with the most data first.
  const partials = async () => {
    const names = (await readdir(incomplete)).filter((f) => f.startsWith(`${tmdbId}-`));
    const sizes = await Promise.all(names.map(async (f) => ({ f, size: (await stat(join(incomplete, f))).size })));
    return sizes.sort((a, b) => b.size - a.size).map(({ f }) => f);
  };
  const found = toCandidates(streams ?? [], config.publicUrl)
    .filter((c) => !(c.size > config.downloads.maxBytes))
    .map((c) => ({ ...c, part: partName(tmdbId, c.url) }));
  // Continue the torrents that already have data before starting another one.
  const started = (await partials()).flatMap((f) => found.filter((c) => c.part === f));
  const candidates = [...started, ...found.filter((c) => !started.includes(c))];
  console.log(`${name}: ${candidates.length} torrent(s) to try`);

  for (const candidate of candidates) {
    const part = join(incomplete, candidate.part);
    console.log(`${name}: trying ${candidate.filename ?? candidate.hash}`);
    try {
      await download(candidate.url, part, config.downloads);
    } catch (err) {
      console.warn(`${name}: ${candidate.hash} failed: ${err.cause?.message ?? err.message}`);
      // Keep only the one with the most data, so failed torrents don't pile up on the disk.
      for (const f of (await partials()).slice(1)) await rm(join(incomplete, f));
      continue;
    }
    const extension = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|wmv)$/i.exec(candidate.filename ?? '')?.[0] ?? '.mkv';
    await mkdir(join(dir, name), { recursive: true });
    await rename(part, join(dir, name, `${name}${extension}`));
    for (const f of await partials()) await rm(join(incomplete, f));
    console.log(`${name}: done`);
    return;
  }
  console.warn(`${name}: nothing downloaded, next try in an hour`);
}

/** Downloads the approved movie requests that are not available yet, one at a time. */
export async function checkRequests(config, nextTry) {
  const { seerrUrl, seerrApiKey, dir } = config.downloads;
  const { results } = await getJson(
    'Seerr',
    `${seerrUrl}/api/v1/request?filter=processing&take=1000&sortDirection=asc`,
    { 'x-api-key': seerrApiKey }
  );
  const requests = results.filter((r) => r.type === 'movie');

  const incomplete = join(dir, '.incomplete');
  await mkdir(incomplete, { recursive: true });
  const wanted = new Set(requests.map((r) => String(r.media.tmdbId)));
  for (const f of await readdir(incomplete)) {
    if (!wanted.has(f.split('-')[0])) await rm(join(incomplete, f)); // the request was withdrawn
  }

  for (const { id, media } of requests) {
    if (nextTry.get(id) > Date.now()) continue;
    try {
      await fetchMovie(config, media.tmdbId);
      nextTry.set(id, Date.now() + RETRY_MS);
    } catch (err) {
      // Seerr or AIOStreams is down or still starting: the next poll tries again.
      console.warn(`request ${id}: ${err.cause?.message ?? err.message}`);
    }
  }
}

export async function watchRequests(config) {
  const nextTry = new Map();
  for (;;) {
    await checkRequests(config, nextTry).catch((err) => console.warn(`requests: ${err.cause?.message ?? err.message}`));
    await sleep(POLL_MS);
  }
}
