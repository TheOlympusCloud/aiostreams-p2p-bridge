import { createHash } from 'node:crypto';
import { createWriteStream, statSync, statfsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { toHttpStream } from './bridge.js';
import { loadChoices, saveChoices } from './choices.js';
import { getJson, Seerr } from './seerr.js';
import { VIDEO, episodeCode, parseKey, seasonFolder, seasonOf, seriesOf } from './series.js';
import { measureSpeed, rankBySpeed, secondsLeft, videoSize } from './speed.js';

const POLL_MS = 60_000;
// A movie without a working torrent is searched again after this.
const RETRY_MS = 60 * 60_000;
// A download is slow when it averages under a quarter of its measured speed for this long.
const SLOW_MS = 10 * 60_000;
// Other torrents are tested again for a slow download at most this often.
const RETEST_MS = 60 * 60_000;
// A download that takes longer than this looks for a faster torrent among the untested ones.
const LONG_S = 30 * 60;
// Next to the finished files, so that a finished one only has to be renamed.
const INCOMPLETE = '.incomplete';
// Movies and episodes downloaded at the same time: one torrent alone rarely fills the line.
const AT_ONCE = 4;

/** The folder and file name Jellyfin identifies a movie by. */
export function movieName(movie) {
  return `${withYear(movie)} [imdbid-${movie.imdbId}]`;
}

const safeName = (title) => title.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').slice(0, 60).replace(/^[. ]+|[. ]+$/g, '');
const withYear = ({ title, releaseDate }) => `${safeName(title)}${releaseDate ? ` (${releaseDate.slice(0, 4)})` : ''}`;
const seriesTag = (tvdbId) => ` [tvdbid-${tvdbId}]`;

const isImdbId = (id) => /^tt\d+$/.test(id ?? '');

/** The partial file of a /play URL. One torrent can hold several videos, so the hash is not enough. */
export function partName(key, url) {
  return `${key}-${createHash('sha1').update(new URL(url).pathname).digest('hex')}.part`;
}

/** Whether a torrent has the chosen language and resolution. An empty preference matches everything. */
export function matches({ languages, resolution }, wanted) {
  return (!wanted.language || languages.includes(wanted.language)) && (!wanted.resolution || resolution === wanted.resolution);
}

const sizeOf = async (path) => (await stat(path).catch(() => null))?.size ?? 0;
export const reason = (err) => err.cause?.message ?? err.message;

const listTitle = ({ title, releaseDate }) => `${title} (${releaseDate?.slice(0, 4) || 'no date'})`;
// Seerr gives a day; an episode without one may well be an old one.
const isAired = ({ airDate }) => !airDate || new Date(airDate) <= new Date();

/** Downloads the approved requests of Seerr, a few movies and episodes at the same time. */
export class Downloader {
  titles = new Map(); // for the log, by key
  status = new Map(); // what to show for a movie, season or episode, by key
  speeds = new Map(); // measured speeds by partial file name
  nextTry = new Map(); // by request id: a movie requested again starts at once
  queue = []; // the movies and episodes waiting for a free place
  running = new Map(); // the downloads by key
  picks = new Map(); // the torrent used last, by season: the next episodes are often in it too
  seasonProfiles = new Map(); // what each season was requested with
  removed = new Set(); // removed in Seerr, which may still list their requests
  outdated = false; // a choice was made since the queue was read
  wake = () => {};

  constructor(config, { test, slowMs = SLOW_MS, longS = LONG_S, atOnce = AT_ONCE } = {}) {
    this.config = config;
    this.test = test;
    this.slowMs = slowMs;
    this.longS = longS;
    this.atOnce = atOnce;
    this.seerr = new Seerr(config.downloads);
    this.choices = loadChoices(config.downloads.dir);
  }

  /** The requested movies with what is happening to them. */
  async list() {
    const movies = (await this.requests()).filter(({ key }) => !parseKey(key));
    return Promise.all(
      movies.map(async ({ key: tmdbId }) => {
        try {
          const title = listTitle(await this.seerr.details(tmdbId));
          const downloaded = await this.isDownloaded(tmdbId);
          return { tmdbId, title, downloaded, status: downloaded ? 'Downloaded' : await this.describe(tmdbId) };
        } catch (err) {
          return { tmdbId, title: `TMDB ${tmdbId}`, downloaded: false, status: reason(err) };
        }
      })
    );
  }

  /** The requested series with their requested seasons and every episode of those. */
  async series() {
    const byId = new Map();
    for (const request of await this.requests()) {
      const { tvdbId, season } = parseKey(request.key) ?? {};
      if (!tvdbId) continue;
      if (!byId.has(tvdbId)) {
        const title = await this.seerr.details(request.key).then(listTitle, () => `TVDB ${tvdbId}`);
        byId.set(tvdbId, { tvdbId, title, seasons: [] });
      }
      const entry = { season, episodes: [] };
      byId.get(tvdbId).seasons.push(entry);
      try {
        entry.profile = await this.seerr.profile(request);
        const episodes = await this.seerr.episodes(request.key);
        entry.episodes = await Promise.all(
          episodes.map(async (e) => {
            const downloaded = await this.isDownloaded(e.key);
            return { ...e, downloaded, status: downloaded ? 'Downloaded' : await this.describeEpisode(e) };
          })
        );
      } catch (err) {
        entry.error = reason(err);
      }
    }
    return [...byId.values()];
  }

  describeEpisode(episode) {
    if (this.choices.finished[episode.key]) return 'Deleted after the download';
    return this.isDue(episode) ? this.describe(episode.key) : `Airs on ${episode.airDate}`;
  }

  isDue(episode) {
    return isAired(episode) || episode.key in this.choices.manual;
  }

  /** The torrents AIOStreams finds for a movie or episode, with the speeds measured so far. */
  async torrents(key) {
    const found = await this.search(key);
    return found.map((c) => ({ ...c, speed: this.speeds.get(c.part) }));
  }

  /**
   * The torrent chosen by hand. One chosen for an episode is also for the later episodes of the
   * season, up to the next choice; `from` tells which episode it comes from.
   */
  chosen(key) {
    const { manual } = this.choices;
    const { episode } = parseKey(key) ?? {};
    for (let e = episode ?? 0; e >= 0; e--) {
      const from = episode === undefined ? key : `${seasonOf(key)}e${e}`;
      if (manual[from]) return { ...manual[from], from };
    }
    return undefined;
  }

  /** Downloads this torrent for a movie or episode, whatever the preferences say; null goes back to automatic. */
  choose(key, candidate) {
    const before = new Map([...this.running.keys()].map((k) => [k, this.chosen(k)?.part]));
    const manual = { ...this.choices.manual, [key]: candidate };
    const finished = { ...this.choices.finished };
    if (candidate) delete finished[key];
    else delete manual[key];
    this.save({ ...this.choices, manual, finished });
    this.picks.delete(seasonOf(key));
    for (const [k, { changed }] of this.running) if (k === key || this.chosen(k)?.part !== before.get(k)) changed.abort();
    this.retry();
  }

  setPreferences({ language, resolution }) {
    if (language === this.choices.language && resolution === this.choices.resolution) return;
    this.save({ ...this.choices, language, resolution });
    for (const [key, { changed, manual }] of this.running) if (!manual && !this.profile(key)) changed.abort();
    this.retry();
  }

  /** The language and resolution a movie was requested with in Seerr. They go before the preferences. */
  setProfile(tmdbId, profile) {
    this.removed.delete(String(tmdbId));
    // Kept when the request is gone: Seerr sends the profile just before it lists the request.
    this.save({ ...this.choices, profiles: { ...this.choices.profiles, [tmdbId]: profile } });
    if (!this.choices.manual[tmdbId]) this.running.get(tmdbId)?.changed.abort();
    this.retry();
  }

  /** Seerr sends this series, just before or after it lists the request. */
  requested(tvdbId) {
    this.removed.delete(`tv${tvdbId}`);
    this.retry();
  }

  profile(key) {
    return parseKey(key) ? this.seasonProfiles.get(seasonOf(key)) : this.choices.profiles[key];
  }

  wanted(key) {
    return this.profile(key) ?? this.choices;
  }

  /** Deletes what was downloaded of a movie, by its key, or of a whole series, by a key such as tv121361. */
  async remove(key) {
    const target = String(key);
    const { dir, seriesDir } = this.config.downloads;
    const tvdbId = /^tv(\d+)$/.exec(target)?.[1];
    const folders = tvdbId ? (await readdir(seriesDir)).filter((f) => f.endsWith(seriesTag(tvdbId))) : [movieName(await this.seerr.details(key))];
    this.removed.add(target);
    for (const [k, { changed }] of this.running) if (seriesOf(k) === target) changed.abort();
    if (tvdbId) {
      const others = (choices) => Object.fromEntries(Object.entries(choices).filter(([k]) => seriesOf(k) !== target));
      this.save({ ...this.choices, manual: others(this.choices.manual), finished: others(this.choices.finished) });
      for (const season of this.picks.keys()) if (seriesOf(season) === target) this.picks.delete(season);
    }
    const root = tvdbId ? seriesDir : dir;
    for (const part of await this.partialFiles(root)) if (seriesOf(part.split('-')[0]) === target) await rm(join(root, INCOMPLETE, part), { force: true });
    for (const folder of folders) await rm(join(root, folder), { recursive: true, force: true });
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

  async describe(key) {
    const { part, total, name, since, before } = this.running.get(key)?.download ?? {};
    if (!part) return this.status.get(key) ?? 'Waiting';
    const have = await sizeOf(part);
    const speed = (have - before) / Math.max((Date.now() - since) / 1000, 1);
    return `Downloading ${name}: ${Math.floor((have / total) * 100)} % of ${(total / 1e9).toFixed(1)} GB, ${(speed / 1e6).toFixed(1)} MB/s on average`;
  }

  /** The requested movies and seasons that are not available yet. */
  async requests() {
    const { seriesDir } = this.config.downloads;
    return (await this.seerr.requests()).filter(({ key }) => seriesDir || !parseKey(key));
  }

  async search(key, signal) {
    const { searchUrl, searchLogin } = this.config.downloads;
    const { publicUrl } = this.config;
    const episode = parseKey(key);
    const { imdbId } = await this.seerr.details(key);
    if (!isImdbId(imdbId)) throw new Error('no IMDb id yet');
    const query = episode ? `type=series&id=${imdbId}:${episode.season}:${episode.episode}` : `type=movie&id=${imdbId}`;
    const { data } = await getJson('AIOStreams', `${searchUrl}?${query}`, { authorization: searchLogin }, signal);
    const byPart = new Map();
    for (const { url: link, infoHash, fileIdx, sources, filename, size, folderSize, seeders, parsedFile } of data.results) {
      let url = link ?? toHttpStream({ infoHash, fileIdx, sources, behaviorHints: { filename } }, publicUrl)?.url;
      if (!url?.startsWith(`${publicUrl}/play/`)) continue;
      const part = partName(key, url);
      if (byPart.has(part)) continue;
      const hash = url.slice(`${publicUrl}/play/`.length).split('/')[0];
      if (episode) url += `${url.includes('?') ? '&' : '?'}episode=${episode.season}x${episode.episode}`;
      // An addon that knows no file gives the size of the whole pack.
      const isPack = episode && !folderSize && parsedFile?.seasonPack && !parsedFile.episodes?.length;
      byPart.set(part, { url, part, hash, filename, size: isPack ? null : size, seeders, languages: parsedFile?.languages ?? [], resolution: parsedFile?.resolution ?? null });
    }
    return [...byPart.values()];
  }

  rootOf(key) {
    const { dir, seriesDir } = this.config.downloads;
    return parseKey(key) ? seriesDir : dir;
  }

  incomplete(key) {
    return join(this.rootOf(key), INCOMPLETE);
  }

  /** Where the finished file goes: its folder, and its name without the extension. */
  async place(key) {
    const title = await this.seerr.details(key);
    const episode = parseKey(key);
    if (!episode) return { folder: join(this.rootOf(key), movieName(title)), name: movieName(title) };
    const folder = join(this.rootOf(key), `${withYear(title)}${seriesTag(episode.tvdbId)}`, seasonFolder(episode));
    return { folder, name: `${safeName(title.title)} ${episodeCode(episode)}` };
  }

  async isDownloaded(key) {
    const { folder, name } = await this.place(key);
    const files = await readdir(folder).catch(() => []);
    return parseKey(key) ? files.some((f) => f.startsWith(`${name}.`) && VIDEO.test(f)) : files.length > 0;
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
    const wanted = new Set(requests.flatMap(({ key }) => [String(key), seriesOf(key)]));
    const isWanted = (key) => wanted.has(seasonOf(key));
    // What is gone from the list was withdrawn.
    for (const [key, { changed }] of this.running) if (!isWanted(key)) changed.abort();
    const { dir, seriesDir } = this.config.downloads;
    for (const root of seriesDir ? [dir, seriesDir] : [dir]) {
      for (const f of await this.partialFiles(root)) {
        if (!isWanted(f.split('-')[0])) await rm(join(root, INCOMPLETE, f), { force: true });
      }
    }
    for (const key of this.removed) if (!wanted.has(key)) this.removed.delete(key);
    const kept = (choices) => Object.fromEntries(Object.entries(choices).filter(([key]) => isWanted(key)));
    const [manual, finished] = [kept(this.choices.manual), kept(this.choices.finished)];
    const gone = (name, left) => Object.keys(left).length < Object.keys(this.choices[name]).length;
    if (gone('manual', manual) || gone('finished', finished)) this.save({ ...this.choices, manual, finished });

    const movies = requests.filter(({ key }) => !parseKey(key));
    const episodes = await this.episodes(requests.filter(({ key }) => parseKey(key)));
    const byHand = ({ key }) => Number(key in this.choices.manual);
    // Movies go first, or a long season would hold them up.
    this.queue = [...movies, ...episodes].sort((a, b) => byHand(b) - byHand(a));
    this.startWaiting();
  }

  /** The episodes of the requested seasons that can be downloaded by now. */
  async episodes(seasons) {
    const found = [];
    for (const season of seasons) {
      try {
        this.setSeasonProfile(season.key, await this.seerr.profile(season));
        for (const e of await this.seerr.episodes(season.key)) {
          if (this.isDue(e) && !this.choices.finished[e.key]) found.push({ id: `${season.id}/${e.key}`, key: e.key });
        }
      } catch (err) {
        console.warn(`${season.key}: ${reason(err)}`); // the others go on, and the page shows it
      }
    }
    return found;
  }

  /** A season requested again with another language or resolution starts over, like a movie does. */
  setSeasonProfile(season, profile) {
    if (isDeepStrictEqual(profile, this.seasonProfiles.get(season))) return;
    this.seasonProfiles.set(season, profile);
    this.picks.delete(season);
    for (const [key, { changed, manual }] of this.running) if (seasonOf(key) === season && !manual) changed.abort();
  }

  startWaiting() {
    for (const item of [...this.queue]) {
      if (this.running.size >= this.atOnce) return;
      const { id, key } = item;
      if (this.isChoosing(seasonOf(key))) continue;
      this.queue = this.queue.filter((other) => other !== item);
      if (this.running.has(key) || this.nextTry.get(id) > Date.now() || this.removed.has(seriesOf(key))) continue;
      this.run(id, key);
    }
  }

  /** Whether an episode of this season is still looking for a torrent: the others can use the same one. */
  isChoosing(season) {
    return !this.picks.has(season) && [...this.running].some(([key, { download }]) => !download && parseKey(key) && seasonOf(key) === season);
  }

  async run(id, key) {
    const job = { changed: new AbortController() };
    const { signal } = job.changed;
    this.running.set(key, job);
    try {
      await this.fetchVideo(key, job);
      if (!signal.aborted) this.nextTry.set(id, Date.now() + RETRY_MS);
    } catch (err) {
      // Seerr or AIOStreams is down or still starting: the next poll tries again.
      if (!signal.aborted) this.report(key, reason(err));
    }
    this.running.delete(key);
    if (!signal.aborted) return this.startWaiting();
    this.outdated = true; // a new poll decides what takes its place
    this.wake();
  }

  report(key, text) {
    this.status.set(key, text);
    console.log(`${this.titles.get(key) ?? key}: ${text}`);
  }

  async partialFiles(root) {
    return (await readdir(join(root, INCOMPLETE)).catch(() => [])).filter((f) => f.endsWith('.part'));
  }

  /** The partial files of a movie or episode, the one with the most data first. */
  async partials(key) {
    const names = (await this.partialFiles(this.rootOf(key))).filter((f) => f.startsWith(`${key}-`));
    const sizes = await Promise.all(names.map(async (part) => ({ part, size: await sizeOf(join(this.incomplete(key), part)) })));
    return sizes.sort((a, b) => b.size - a.size).map(({ part }) => part);
  }

  async removePartials(key, parts) {
    for (const part of parts) await rm(join(this.incomplete(key), part), { force: true });
  }

  async fetchVideo(key, job) {
    const changed = job.changed.signal;
    const episode = parseKey(key);
    const { title, imdbId } = await this.seerr.details(key);
    this.titles.set(key, episode ? `${title} ${episodeCode(episode)}` : title);
    if (!isImdbId(imdbId)) {
      this.report(key, 'No IMDb id yet, next try in an hour');
      this.seerr.forget(key); // it may have one by then
      return;
    }
    if (await this.isDownloaded(key)) return;
    await mkdir(this.incomplete(key), { recursive: true });

    const { pool, bySpeed, first } = await this.candidates(key, job);
    if (!pool.length) return;
    let queue = first;
    let failure;
    for (;;) {
      if (!queue.length && bySpeed) queue = await this.rank(key, this.untested(pool), changed, (n) => this.report(key, `Testing the speed of torrent ${n} of ${pool.length}`));
      if (!queue.length) break;
      const [candidate, ...others] = queue;
      try {
        const faster = await this.download(key, candidate, pool, job);
        if (faster) {
          queue = [...faster, candidate, ...others.filter((c) => !faster.some((f) => f.part === c.part))];
          continue;
        }
      } catch (err) {
        changed.throwIfAborted();
        failure = `${candidate.filename ?? candidate.hash}: ${reason(err)}`;
        console.warn(`${this.titles.get(key)}: ${failure}`);
        // Keep only the one with the most data, so failed torrents don't pile up on the disk.
        await this.removePartials(key, (await this.partials(key)).slice(1));
        queue = others;
        continue;
      } finally {
        job.download = null;
      }
      const { folder, name } = await this.place(key);
      changed.throwIfAborted(); // removed just now
      const extension = VIDEO.exec(candidate.filename ?? '')?.[0] ?? '.mkv';
      await mkdir(folder, { recursive: true });
      await rename(join(this.incomplete(key), candidate.part), join(folder, `${name}${extension}`));
      await this.removePartials(key, await this.partials(key));
      // A season stays requested until it is complete, and a watched episode may be deleted before that.
      if (episode) this.save({ ...this.choices, finished: { ...this.choices.finished, [key]: true } });
      return this.report(key, 'Downloaded');
    }
    this.report(key, failure ? `Nothing downloaded, next try in an hour. ${failure}` : `None of the ${pool.length} matching torrents works, next try in an hour`);
  }

  /** The torrents to choose from, and those to start with. Without any, the others are tested `bySpeed`. */
  async candidates(key, job) {
    const { signal } = job.changed;
    let manual = this.chosen(key);
    // Another episode's choice: the same torrent, if it has this one too.
    if (manual && manual.from !== key) manual = (await this.search(key, signal)).find((c) => c.hash === manual.hash);
    job.manual = Boolean(manual);
    if (manual) {
      await this.removePartials(key, (await this.partials(key)).filter((part) => part !== manual.part));
      return { pool: [manual], bySpeed: false, first: [manual] };
    }
    const pool = await this.automatic(key, signal);
    const { language, resolution } = this.wanted(key);
    const bySpeed = Boolean(language || resolution);
    if (bySpeed) for (const { part } of pool) this.speeds.delete(part);
    const first = bySpeed ? [] : pool;
    const pick = this.picks.get(seasonOf(key));
    const same = pick && pool.find((c) => c.hash === pick.hash);
    // The torrent of the last episode needs no test, unless this episode was started with another one.
    if (!same || (same !== pool[0] && (await this.partials(key)).includes(pool[0].part))) return { pool, bySpeed, first };
    if (bySpeed) this.speeds.set(same.part, pick.speed);
    return { pool, bySpeed, first: [{ ...same, speed: pick.speed, reused: true }, ...first.filter((c) => c !== same)] };
  }

  limit(key) {
    const { maxBytes, maxEpisodeBytes } = this.config.downloads;
    return parseKey(key) ? { bytes: maxEpisodeBytes, setting: 'MAX_EPISODE_GB' } : { bytes: maxBytes, setting: 'MAX_MOVIE_GB' };
  }

  /** The torrents to try without a manual choice: those that match, started ones first. */
  async automatic(key, signal) {
    const { bytes } = this.limit(key);
    const preferences = this.wanted(key);
    const { language, resolution } = preferences;
    const found = await this.search(key, signal);
    const wanted = found.filter((c) => matches(c, preferences));
    // A partial file that is not in the results stays: an addon may have failed to answer.
    await this.removePartials(key, found.filter((c) => !wanted.includes(c)).map((c) => c.part));
    const pool = wanted.filter((c) => !(c.size > bytes));
    if (!pool.length) {
      const kind = [language, resolution].filter(Boolean).join(', ');
      this.report(key, `No torrent${kind && ` in ${kind}`} up to ${bytes / 1e9} GB, next try in an hour`);
    }
    const started = (await this.partials(key)).flatMap((part) => pool.filter((c) => c.part === part));
    return [...started, ...pool.filter((c) => !started.includes(c))];
  }

  untested(pool) {
    return pool.filter((c) => !this.speeds.has(c.part));
  }

  async rank(key, candidates, signal, onTest = () => {}) {
    let n = 0;
    const withSize = await Promise.all(candidates.map(async (c) => ({ ...c, have: await sizeOf(join(this.incomplete(key), c.part)) })));
    return rankBySpeed(withSize, async (candidate, late) => {
      onTest(++n);
      const result = await measureSpeed(candidate, this.config.torrServerUrl, { ...this.test, signal: AbortSignal.any([signal, late]) });
      this.speeds.set(candidate.part, result.speed);
      return result;
    });
  }

  /** The bytes the running downloads still need on a disk. */
  stillToWrite(disk) {
    const left = ({ part, total }) => total - (statSync(part, { throwIfNoEntry: false })?.size ?? 0);
    return [...this.running.values()].reduce((sum, { download }) => sum + (download?.disk === disk ? left(download) : 0), 0);
  }

  /** Completes the partial file of a torrent. Gives other torrents instead when they are faster by now. */
  async download(key, candidate, pool, job) {
    const { minFreeBytes } = this.config.downloads;
    const { bytes, setting } = this.limit(key);
    const part = join(this.incomplete(key), candidate.part);
    const have = await sizeOf(part);
    // One byte back, so a file that is already complete is still a valid range.
    const start = Math.max(have - 1, 0);
    const stop = new AbortController();
    const res = await fetch(candidate.url, { headers: { range: `bytes=${start}-` }, signal: AbortSignal.any([job.changed.signal, stop.signal]) });
    let faster;
    try {
      const total = videoSize(res);
      if (total > bytes) throw new Error(`larger than ${setting}`);
      // Nothing awaits from here until job.download is set, or two downloads could take the same space.
      const { bavail, bsize } = statfsSync(this.incomplete(key));
      const disk = statSync(this.incomplete(key)).dev;
      if (bavail * bsize - this.stillToWrite(disk) - (total - start) < minFreeBytes) throw new Error('would leave less than MIN_FREE_GB on the disk');
      this.report(key, `Downloading ${candidate.filename ?? candidate.hash}`);
      job.download = { part, disk, total, name: candidate.filename ?? candidate.hash, since: Date.now(), before: have };
      if (parseKey(key)) {
        this.picks.set(seasonOf(key), { hash: candidate.hash, speed: candidate.speed });
        this.startWaiting();
      }
      if (candidate.speed) {
        this.findFaster(key, { ...candidate, total }, pool, job, stop.signal).then(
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
  async findFaster(key, candidate, pool, job, signal) {
    const part = join(this.incomplete(key), candidate.part);
    const [since, had] = [Date.now(), await sizeOf(part)];
    const left = async () => {
      const have = await sizeOf(part);
      // Torrents tested together share the line, so the download can be much faster than its test.
      const average = ((have - had) * 1000) / (Date.now() - since || 1);
      return secondsLeft({ ...candidate, have, speed: Math.max(candidate.speed, average) });
    };
    while (!candidate.reused && this.untested(pool).length && (await left()) > this.longS) {
      const found = await this.rank(key, this.untested(pool), signal);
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
      const others = await this.rank(key, pool.filter((c) => c.part !== candidate.part), signal);
      if (others.length && secondsLeft(others[0]) < secondsLeft({ ...candidate, have, speed })) return others;
    }
  }
}
