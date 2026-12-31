import { createHash } from 'node:crypto';
import { createWriteStream, statSync, statfsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { toHttpStream } from './bridge.js';
import { loadChoices, saveChoices } from './choices.js';
import { measureSpeed, rankBySpeed, secondsLeft, videoSize } from './speed.js';

const POLL_MS = 60_000;
// A movie without a working torrent is searched again after this.
const RETRY_MS = 60 * 60_000;
const API_TIMEOUT_MS = 60_000;
// A download is slow when it averages under a quarter of its measured speed for this long.
const SLOW_MS = 10 * 60_000;
// Other torrents are tested again for a slow download at most this often.
const RETEST_MS = 60 * 60_000;
// A download that takes longer than this looks for a faster torrent among the untested ones.
const LONG_S = 30 * 60;
// Movies downloaded at the same time: one torrent alone rarely fills the line.
const AT_ONCE = 4;

async function getJson(name, url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return res.json();
}

/** The folder and file name Jellyfin identifies a movie by. */
export function movieName({ title, releaseDate, imdbId }) {
  const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/^[. ]+|[. ]+$/g, '');
  return `${safe}${releaseDate ? ` (${releaseDate.slice(0, 4)})` : ''} [imdbid-${imdbId}]`;
}

const isImdbId = (id) => /^tt\d+$/.test(id ?? '');

/** The partial file of a /play URL. One torrent can hold several videos, so the hash is not enough. */
export function partName(tmdbId, url) {
  return `${tmdbId}-${createHash('sha1').update(new URL(url).pathname).digest('hex')}.part`;
}

/** Whether a torrent has the chosen language and resolution. An empty preference matches everything. */
export function matches({ languages, resolution }, wanted) {
  return (!wanted.language || languages.includes(wanted.language)) && (!wanted.resolution || resolution === wanted.resolution);
}

const sizeOf = async (path) => (await stat(path).catch(() => null))?.size ?? 0;
export const reason = (err) => err.cause?.message ?? err.message;

/** Downloads the approved movie requests of Seerr, a few at the same time. */
export class Downloader {
  movies = new Map(); // Seerr's details by TMDB id
  status = new Map(); // what to show for a movie, by TMDB id
  speeds = new Map(); // measured speeds by partial file name
  nextTry = new Map(); // by request id: a movie requested again starts at once
  queue = []; // the requests waiting for a free place
  running = new Map(); // the downloads by TMDB id
  removed = new Set(); // TMDB ids removed in Seerr, which may still list their requests
  outdated = false; // a choice was made since the queue was read
  wake = () => {};

  constructor(config, { test, slowMs = SLOW_MS, longS = LONG_S, atOnce = AT_ONCE } = {}) {
    this.config = config;
    this.test = test;
    this.slowMs = slowMs;
    this.longS = longS;
    this.atOnce = atOnce;
    this.incomplete = join(config.downloads.dir, '.incomplete');
    this.choices = loadChoices(config.downloads.dir);
  }

  /** The requested movies with what is happening to them. */
  async list() {
    const requests = await this.requests();
    return Promise.all(
      requests.map(async ({ tmdbId }) => {
        try {
          const movie = await this.details(tmdbId);
          const title = `${movie.title} (${movie.releaseDate?.slice(0, 4) || 'no date'})`;
          const downloaded = await this.isDownloaded(movie);
          return { tmdbId, title, downloaded, status: downloaded ? 'Downloaded' : await this.describe(tmdbId) };
        } catch (err) {
          return { tmdbId, title: `TMDB ${tmdbId}`, downloaded: false, status: reason(err) };
        }
      })
    );
  }

  /** The torrents AIOStreams finds for a requested movie, with the speeds measured so far. */
  async torrents(tmdbId) {
    const found = await this.search(tmdbId);
    return found.map((c) => ({ ...c, speed: this.speeds.get(c.part) }));
  }

  /** Downloads this torrent for a movie, whatever the preferences say; null goes back to automatic. */
  choose(tmdbId, candidate) {
    const manual = { ...this.choices.manual, [tmdbId]: candidate };
    if (!candidate) delete manual[tmdbId];
    this.save({ ...this.choices, manual });
    this.running.get(tmdbId)?.changed.abort();
    this.retry();
  }

  setPreferences({ language, resolution }) {
    if (language === this.choices.language && resolution === this.choices.resolution) return;
    this.save({ ...this.choices, language, resolution });
    const { manual, profiles } = this.choices;
    for (const [tmdbId, { changed }] of this.running) if (!manual[tmdbId] && !profiles[tmdbId]) changed.abort();
    this.retry();
  }

  /** The language and resolution a movie was requested with in Seerr. They go before the preferences. */
  setProfile(tmdbId, profile) {
    this.removed.delete(tmdbId);
    // Kept when the request is gone: Seerr sends the profile just before it lists the request.
    this.save({ ...this.choices, profiles: { ...this.choices.profiles, [tmdbId]: profile } });
    if (!this.choices.manual[tmdbId]) this.running.get(tmdbId)?.changed.abort();
    this.retry();
  }

  wanted(tmdbId) {
    return this.choices.profiles[tmdbId] ?? this.choices;
  }

  /** Deletes what was downloaded of a movie. */
  async remove(tmdbId) {
    const movie = await this.details(tmdbId);
    this.removed.add(tmdbId);
    this.running.get(tmdbId)?.changed.abort();
    await mkdir(this.incomplete, { recursive: true });
    await this.removePartials(await this.partials(tmdbId));
    await rm(join(this.config.downloads.dir, movieName(movie)), { recursive: true, force: true });
  }

  save(choices) {
    saveChoices(this.config.downloads.dir, choices);
    this.choices = choices;
  }

  retry() {
    this.nextTry.clear();
    this.queue = []; // in the old order
    this.outdated = true;
    this.wake();
  }

  async describe(tmdbId) {
    const { part, total, name, since, before } = this.running.get(tmdbId)?.download ?? {};
    if (!part) return this.status.get(tmdbId) ?? 'Waiting';
    const have = await sizeOf(part);
    const speed = (have - before) / Math.max((Date.now() - since) / 1000, 1);
    return `Downloading ${name}: ${Math.floor((have / total) * 100)} % of ${(total / 1e9).toFixed(1)} GB, ${(speed / 1e6).toFixed(1)} MB/s on average`;
  }

  /** The approved movie requests that are not available yet, oldest first, each movie once. */
  async requests() {
    const { seerrUrl, seerrApiKey } = this.config.downloads;
    const url = `${seerrUrl}/api/v1/request?filter=processing&take=1000&sortDirection=asc`;
    const { results } = await getJson('Seerr', url, { 'x-api-key': seerrApiKey });
    const byMovie = new Map(results.filter((r) => r.type === 'movie').map((r) => [r.media.tmdbId, { id: r.id, tmdbId: r.media.tmdbId }]));
    return [...byMovie.values()];
  }

  async details(tmdbId) {
    const { seerrUrl, seerrApiKey } = this.config.downloads;
    if (!this.movies.has(tmdbId)) {
      this.movies.set(tmdbId, await getJson('Seerr', `${seerrUrl}/api/v1/movie/${tmdbId}`, { 'x-api-key': seerrApiKey }));
    }
    return this.movies.get(tmdbId);
  }

  async search(tmdbId) {
    const { searchUrl, searchLogin } = this.config.downloads;
    const { publicUrl } = this.config;
    const { imdbId } = await this.details(tmdbId);
    if (!isImdbId(imdbId)) throw new Error('no IMDb id yet');
    const { data } = await getJson('AIOStreams', `${searchUrl}?type=movie&id=${imdbId}`, { authorization: searchLogin });
    const byPart = new Map();
    for (const { url: link, infoHash, fileIdx, sources, filename, size, seeders, parsedFile } of data.results) {
      const url = link ?? toHttpStream({ infoHash, fileIdx, sources, behaviorHints: { filename } }, publicUrl)?.url;
      if (!url?.startsWith(`${publicUrl}/play/`)) continue;
      const part = partName(tmdbId, url);
      if (byPart.has(part)) continue;
      const hash = url.slice(`${publicUrl}/play/`.length).split('/')[0];
      byPart.set(part, { url, part, hash, filename, size, seeders, languages: parsedFile?.languages ?? [], resolution: parsedFile?.resolution ?? null });
    }
    return [...byPart.values()];
  }

  async isDownloaded(movie) {
    return (await readdir(join(this.config.downloads.dir, movieName(movie))).catch(() => [])).length > 0;
  }

  async watch() {
    for (;;) {
      await this.checkRequests().catch((err) => console.warn(`requests: ${reason(err)}`));
      if (this.outdated) continue;
      await new Promise((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, POLL_MS);
      });
    }
  }

  async checkRequests() {
    this.outdated = false;
    const requests = await this.requests();
    const wanted = new Set(requests.map((r) => String(r.tmdbId)));
    await mkdir(this.incomplete, { recursive: true });
    // What is gone from the list was withdrawn.
    for (const [tmdbId, { changed }] of this.running) if (!wanted.has(String(tmdbId))) changed.abort();
    for (const f of await readdir(this.incomplete)) {
      if (!wanted.has(f.split('-')[0])) await rm(join(this.incomplete, f), { force: true });
    }
    for (const tmdbId of this.removed) if (!wanted.has(String(tmdbId))) this.removed.delete(tmdbId);
    const manual = Object.entries(this.choices.manual);
    const kept = manual.filter(([tmdbId]) => wanted.has(tmdbId));
    if (kept.length < manual.length) this.save({ ...this.choices, manual: Object.fromEntries(kept) });

    const byHand = ({ tmdbId }) => Number(tmdbId in this.choices.manual);
    this.queue = requests.sort((a, b) => byHand(b) - byHand(a));
    this.startWaiting();
  }

  startWaiting() {
    while (this.queue.length && this.running.size < this.atOnce) {
      const { id, tmdbId } = this.queue.shift();
      if (this.running.has(tmdbId) || this.nextTry.get(id) > Date.now() || this.removed.has(tmdbId)) continue;
      this.run(id, tmdbId);
    }
  }

  async run(id, tmdbId) {
    const job = { changed: new AbortController() };
    const { signal } = job.changed;
    this.running.set(tmdbId, job);
    try {
      await this.fetchMovie(tmdbId, job);
      if (!signal.aborted) this.nextTry.set(id, Date.now() + RETRY_MS);
    } catch (err) {
      // Seerr or AIOStreams is down or still starting: the next poll tries again.
      if (!signal.aborted) this.report(tmdbId, reason(err));
    }
    this.running.delete(tmdbId);
    if (!signal.aborted) return this.startWaiting();
    this.outdated = true; // a new poll decides what takes its place
    this.wake();
  }

  report(tmdbId, text) {
    this.status.set(tmdbId, text);
    console.log(`${this.movies.get(tmdbId)?.title ?? tmdbId}: ${text}`);
  }

  /** This movie's partial files, the one with the most data first. */
  async partials(tmdbId) {
    const names = (await readdir(this.incomplete)).filter((f) => f.startsWith(`${tmdbId}-`));
    const sizes = await Promise.all(names.map(async (part) => ({ part, size: await sizeOf(join(this.incomplete, part)) })));
    return sizes.sort((a, b) => b.size - a.size).map(({ part }) => part);
  }

  async removePartials(parts) {
    for (const part of parts) await rm(join(this.incomplete, part), { force: true });
  }

  async fetchMovie(tmdbId, job) {
    const changed = job.changed.signal;
    const movie = await this.details(tmdbId);
    if (!isImdbId(movie.imdbId)) {
      this.report(tmdbId, 'No IMDb id yet, next try in an hour');
      this.movies.delete(tmdbId); // it may have one by then
      return;
    }
    if (await this.isDownloaded(movie)) return;

    const manual = this.choices.manual[tmdbId];
    const pool = manual ? [manual] : await this.automatic(tmdbId);
    if (!pool.length) return;
    const { language, resolution } = this.wanted(tmdbId);
    const bySpeed = !manual && Boolean(language || resolution);
    if (bySpeed) for (const { part } of pool) this.speeds.delete(part);
    let queue = bySpeed ? [] : pool;
    if (manual) await this.removePartials((await this.partials(tmdbId)).filter((part) => part !== manual.part));

    let failure;
    for (;;) {
      if (!queue.length && bySpeed) queue = await this.rank(this.untested(pool), changed, (n) => this.report(tmdbId, `Testing the speed of torrent ${n} of ${pool.length}`));
      if (!queue.length) break;
      const [candidate, ...others] = queue;
      try {
        const faster = await this.download(tmdbId, candidate, pool, job);
        if (faster) {
          queue = [...faster, candidate, ...others.filter((c) => !faster.some((f) => f.part === c.part))];
          continue;
        }
      } catch (err) {
        changed.throwIfAborted();
        failure = `${candidate.filename ?? candidate.hash}: ${reason(err)}`;
        console.warn(`${movie.title}: ${failure}`);
        // Keep only the one with the most data, so failed torrents don't pile up on the disk.
        await this.removePartials((await this.partials(tmdbId)).slice(1));
        queue = others;
        continue;
      } finally {
        job.download = null;
      }
      const name = movieName(movie);
      const { dir } = this.config.downloads;
      const extension = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|wmv)$/i.exec(candidate.filename ?? '')?.[0] ?? '.mkv';
      await mkdir(join(dir, name), { recursive: true });
      await rename(join(this.incomplete, candidate.part), join(dir, name, `${name}${extension}`));
      await this.removePartials(await this.partials(tmdbId));
      return this.report(tmdbId, 'Downloaded');
    }
    this.report(tmdbId, failure ? `Nothing downloaded, next try in an hour. ${failure}` : `None of the ${pool.length} matching torrents works, next try in an hour`);
  }

  /** The torrents to try without a manual choice: those that match, started ones first. */
  async automatic(tmdbId) {
    const { maxBytes } = this.config.downloads;
    const preferences = this.wanted(tmdbId);
    const { language, resolution } = preferences;
    const found = await this.search(tmdbId);
    const wanted = found.filter((c) => matches(c, preferences));
    // A partial file that is not in the results stays: an addon may have failed to answer.
    await this.removePartials(found.filter((c) => !wanted.includes(c)).map((c) => c.part));
    const pool = wanted.filter((c) => !(c.size > maxBytes));
    if (!pool.length) {
      const kind = [language, resolution].filter(Boolean).join(', ');
      this.report(tmdbId, `No torrent${kind && ` in ${kind}`} up to ${maxBytes / 1e9} GB, next try in an hour`);
    }
    const started = (await this.partials(tmdbId)).flatMap((part) => pool.filter((c) => c.part === part));
    return [...started, ...pool.filter((c) => !started.includes(c))];
  }

  untested(pool) {
    return pool.filter((c) => !this.speeds.has(c.part));
  }

  async rank(candidates, signal, onTest = () => {}) {
    let n = 0;
    const withSize = await Promise.all(candidates.map(async (c) => ({ ...c, have: await sizeOf(join(this.incomplete, c.part)) })));
    return rankBySpeed(withSize, async (candidate, late) => {
      onTest(++n);
      const result = await measureSpeed(candidate, this.config.torrServerUrl, { ...this.test, signal: AbortSignal.any([signal, late]) });
      this.speeds.set(candidate.part, result.speed);
      return result;
    });
  }

  /** The bytes the running downloads still need on the disk. */
  stillToWrite() {
    const left = ({ part, total }) => total - (statSync(part, { throwIfNoEntry: false })?.size ?? 0);
    return [...this.running.values()].reduce((sum, { download }) => sum + (download ? left(download) : 0), 0);
  }

  /** Completes the partial file of a torrent. Gives other torrents instead when they are faster by now. */
  async download(tmdbId, candidate, pool, job) {
    const { maxBytes, minFreeBytes } = this.config.downloads;
    const part = join(this.incomplete, candidate.part);
    const have = await sizeOf(part);
    // One byte back, so a file that is already complete is still a valid range.
    const start = Math.max(have - 1, 0);
    const stop = new AbortController();
    const res = await fetch(candidate.url, { headers: { range: `bytes=${start}-` }, signal: AbortSignal.any([job.changed.signal, stop.signal]) });
    let faster;
    try {
      const total = videoSize(res);
      if (total > maxBytes) throw new Error('larger than MAX_MOVIE_GB');
      // Nothing awaits from here until job.download is set, or two downloads could take the same space.
      const { bavail, bsize } = statfsSync(this.incomplete);
      if (bavail * bsize - this.stillToWrite() - (total - start) < minFreeBytes) throw new Error('would leave less than MIN_FREE_GB on the disk');
      this.report(tmdbId, `Downloading ${candidate.filename ?? candidate.hash}`);
      job.download = { part, total, name: candidate.filename ?? candidate.hash, since: Date.now(), before: have };
      if (candidate.speed) {
        this.findFaster({ ...candidate, total }, pool, job, stop.signal).then(
          (found) => {
            faster = found;
            stop.abort();
          },
          () => {} // the download ended first
        );
      }
      // fetch gives up after 5 minutes without data, which ends a stalled torrent here.
      await pipeline(Readable.fromWeb(res.body), createWriteStream(part, { flags: have ? 'r+' : 'w', start }));
      if ((await sizeOf(part)) !== total) throw new Error('incomplete');
    } catch (err) {
      if (!faster) throw err;
      return faster;
    } finally {
      stop.abort();
    }
  }

  /** Waits until another torrent would finish sooner than this download; gives those, fastest first. */
  async findFaster(candidate, pool, job, signal) {
    const part = join(this.incomplete, candidate.part);
    const [since, had] = [Date.now(), await sizeOf(part)];
    const left = async () => {
      const have = await sizeOf(part);
      // Torrents tested together share the line, so the download can be much faster than its test.
      const average = ((have - had) * 1000) / (Date.now() - since || 1);
      return secondsLeft({ ...candidate, have, speed: Math.max(candidate.speed, average) });
    };
    while (this.untested(pool).length && (await left()) > this.longS) {
      const found = await this.rank(this.untested(pool), signal);
      if (found.length && secondsLeft(found[0]) < (await left())) return found;
    }
    for (let before = await sizeOf(part); ; ) {
      await sleep(this.slowMs, null, { signal });
      const have = await sizeOf(part);
      const speed = ((have - before) * 1000) / this.slowMs;
      before = have;
      // Next to others a download only gets its share of the line.
      if (speed * this.running.size >= candidate.speed / 4 || Date.now() < job.retestAt) continue;
      job.retestAt = Date.now() + RETEST_MS;
      console.log(`${candidate.filename ?? candidate.hash} became slow, testing the other torrents`);
      const others = await this.rank(pool.filter((c) => c.part !== candidate.part), signal);
      if (others.length && secondsLeft(others[0]) < secondsLeft({ ...candidate, have, speed })) return others;
    }
  }
}
