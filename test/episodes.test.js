import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/bridge.js';
import { profiles } from '../src/choices.js';
import { Downloader } from '../src/downloads.js';

const PACK = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const SINGLE = 'c'.repeat(40);
const SIZE = 4096;
const SPANISH = profiles(['Spanish']).find((p) => p.name === 'Spanish, 1080p').id;
const video = (hash, episode) => Buffer.alloc(SIZE, `${hash[0]}${episode}`);

// One server plays Seerr, AIOStreams and the bridge's own /play.
let server, url, config, requests, episodes, results, plays, hang, sonarr, broken, tooMany, retryAfter;

const season = (id, seasonNumber, extra = {}) => ({ id, type: 'tv', profileId: SPANISH, media: { tmdbId: 1399, tvdbId: 121 }, seasons: [{ seasonNumber, status: 2 }], ...extra });
const torrent = (hash, extra = {}) => ({
  infoHash: hash,
  filename: 'x.mkv',
  seeders: 5,
  parsedFile: { languages: ['Spanish'], resolution: '1080p' },
  ...extra,
});
const downloader = (extra) => new Downloader(config, { test: { ms: 60, every: 10 }, slowMs: 60_000, ...extra });
const idle = async (d) => {
  while (d.running.size) await new Promise((resolve) => setTimeout(resolve, 5));
};
const check = async (d) => {
  await d.checkRequests();
  await idle(d);
};
const until = async (condition) => {
  for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), String(condition));
};
const seriesDir = () => config.downloads.seriesDir;
const file = (code) => join(seriesDir(), 'Show (2011) [tvdbid-121]', `Season ${code.slice(1, 3)}`, `Show ${code}.mkv`);
const have = () => readdirSync(seriesDir(), { recursive: true }).filter((f) => f.endsWith('.mkv')).map((f) => /S\d+E\d+/.exec(f)[0]).sort();

beforeEach(async () => {
  requests = [season(7, 1)];
  episodes = { 1: [1, 2, 3].map((n) => ({ episodeNumber: n, name: `Part ${n}`, airDate: '2011-04-17' })) };
  results = () => [torrent(PACK)];
  plays = [];
  hang = () => false;
  sonarr = [];
  broken = () => false;
  tooMany = () => false;
  retryAfter = '0.02';
  server = http.createServer((req, res) => {
    const json = (body) => res.end(JSON.stringify(body));
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (broken(pathname)) return res.writeHead(500).end();
    if (pathname === '/api/v1/request') return json({ results: requests });
    if (pathname === '/api/v1/tv/1399') return json({ name: 'Show', firstAirDate: '2011-04-17', externalIds: { imdbId: 'tt0944947', tvdbId: 121 } });
    if (pathname === '/api/v1/movie/9') return json({ title: 'Movie', releaseDate: '2020-01-01', imdbId: 'tt9' });
    if (pathname === '/api/v1/settings/sonarr') return json(sonarr);
    const number = /^\/api\/v1\/tv\/1399\/season\/(\d+)$/.exec(pathname)?.[1];
    if (number) return json({ episodes: episodes[number] });
    if (pathname === '/api/v1/search' && tooMany()) return res.writeHead(429, { 'retry-after': retryAfter }).end();
    if (pathname === '/api/v1/search') return json({ data: { results: results(searchParams.get('id'), searchParams.get('type')) } });
    if (pathname === '/torrents') return json({ bytes_read_useful_data: Date.now() });
    const [, hash] = /^\/play\/([0-9a-f]{40})\//.exec(pathname) ?? [];
    if (!hash) return res.writeHead(404).end();
    const episode = searchParams.get('episode');
    plays.push(`${hash[0]}${episode}`);
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': SIZE - start, 'content-range': `bytes ${start}-${SIZE - 1}/${SIZE}` });
    if (hang(hash, episode)) return res.write(video(hash, episode).subarray(start, 100));
    res.end(video(hash, episode).subarray(start));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  config = readConfig({
    UPSTREAM_ADDONS: 'https://a.example',
    PUBLIC_URL: url,
    SEERR_URL: url,
    SEERR_API_KEY: 'key',
    AIOSTREAMS_URL: `${url}/stremio/01234567-89ab-cdef-0123-456789abcdef/x/manifest.json`,
    TORRSERVER_URL: url,
    DOWNLOAD_DIR: mkdtempSync(join(tmpdir(), 'movies-test-')),
    SERIES_DIR: mkdtempSync(join(tmpdir(), 'series-test-')),
    MIN_FREE_GB: '0.001',
  });
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  for (const dir of [config.downloads.dir, config.downloads.seriesDir]) rmSync(dir ?? '/nonexistent', { recursive: true, force: true });
});

test('a requested season is downloaded into the folders Jellyfin expects, from one tested torrent', async () => {
  const asked = [];
  results = (id, type) => {
    asked.push(`${type} ${id}`);
    return [torrent(PACK), torrent(OTHER, { seeders: 1 })];
  };
  await check(downloader());
  assert.deepEqual(asked.sort(), [1, 2, 3].map((n) => `series tt0944947:1:${n}`));
  for (const n of [1, 2, 3]) {
    const [first] = readFileSync(file(`S01E0${n}`)).toString();
    assert.deepEqual(readFileSync(file(`S01E0${n}`)), video(first === 'a' ? PACK : OTHER, `1x${n}`));
  }
  assert.equal(plays.length, 5, 'two tests for the first episode and one download each');
  assert.deepEqual(readdirSync(join(seriesDir(), '.incomplete')), []);
  assert.deepEqual(readdirSync(config.downloads.dir), ['.bridge.json']);
});

test('the other episodes start as soon as the first one has its torrent', async () => {
  hang = (hash, episode) => plays.filter((p) => p === `${hash[0]}${episode}`).length === (episode === '1x1' ? 2 : 1);
  const d = downloader();
  await d.checkRequests();
  assert.equal(d.running.size, 1);
  await until(() => d.running.size === 3 && [...d.running.values()].every((job) => job.download));
  assert.deepEqual(plays.toSorted(), ['a1x1', 'a1x1', 'a1x2', 'a1x3'], 'one test');
  server.closeAllConnections();
  await idle(d);
});

test('an episode that is not in the torrent gets its own', async () => {
  results = (id) => (id.endsWith(':2') ? [torrent(SINGLE)] : [torrent(PACK)]);
  await check(downloader());
  assert.deepEqual(readFileSync(file('S01E02')), video(SINGLE, '1x2'));
  assert.deepEqual(readFileSync(file('S01E03')), video(PACK, '1x3'));
});

test('episodes that have not aired wait, and come when they have', async () => {
  episodes[1][2].airDate = '2999-01-01';
  const d = downloader();
  await check(d);
  assert.deepEqual(have(), ['S01E01', 'S01E02']);
  assert.equal((await d.series())[0].seasons[0].episodes[2].status, 'Airs on 2999-01-01');
  episodes[1][2].airDate = null; // Seerr has no date for some old ones
  await check(downloader());
  assert.deepEqual(have(), ['S01E01', 'S01E02', 'S01E03']);
});

test('only the requested seasons are downloaded, without specials and those already in Jellyfin', async () => {
  episodes[2] = [{ episodeNumber: 1, airDate: '2012-04-01' }];
  requests = [season(7, 1, { seasons: [{ seasonNumber: 0, status: 2 }, { seasonNumber: 1, status: 5 }, { seasonNumber: 2, status: 2 }] })];
  await check(downloader());
  assert.deepEqual(have(), ['S02E01']);
});

test('an episode deleted after watching is not downloaded again while the season is still requested', async () => {
  await check(downloader());
  rmSync(file('S01E01'));
  const d = downloader();
  await check(d);
  assert.deepEqual(have(), ['S01E02', 'S01E03']);
  assert.match((await d.series())[0].seasons[0].episodes[0].status, /^Deleted/);
  d.choose('tv121s1e1', (await d.torrents('tv121s1e1'))[0]);
  await check(d);
  assert.deepEqual(have(), ['S01E01', 'S01E02', 'S01E03']);
});

test('a season follows the profile of its request, or the default of the server in Seerr', async () => {
  results = () => [torrent(PACK), torrent(OTHER, { parsedFile: { languages: ['Latino'], resolution: '720p' } })];
  episodes[1].length = 1;
  sonarr = [{ id: 0, isDefault: true, is4k: false, activeProfileId: profiles(['Latino']).find((p) => p.name === 'Latino, 720p').id }];
  requests = [season(7, 1, { profileId: null })];
  await check(downloader());
  assert.deepEqual(readFileSync(file('S01E01')), video(OTHER, '1x1'));
});

test('a new request with another language replaces the running downloads, except those chosen by hand', async () => {
  const latino = profiles(['Latino']).find((p) => p.name === 'Latino, 1080p').id;
  // The torrent chosen for the first episode has only that one, so the second one is automatic.
  results = (id) => [
    torrent(PACK),
    torrent(OTHER, { parsedFile: { languages: ['Latino'], resolution: '1080p' } }),
    ...(id.endsWith(':1') ? [torrent(SINGLE)] : []),
  ];
  hang = (hash) => hash !== OTHER;
  const d = downloader();
  const byHand = async (key, hash) => d.choose(key, (await d.torrents(key)).find((t) => t.hash === hash));
  await d.checkRequests();
  await byHand('tv121s1e1', SINGLE);
  await byHand('tv121s1e3', PACK);
  await idle(d);
  await d.checkRequests();
  await until(() => d.running.size === 3 && [...d.running.values()].every((job) => job.download));
  const before = new Map(d.running);
  requests = [season(8, 1, { profileId: latino })]; // Seerr no longer lists the old one
  d.requested(121);
  await d.checkRequests();
  assert.deepEqual([1, 2, 3].map((n) => before.get(`tv121s1e${n}`).changed.signal.aborted), [false, true, false]);
  assert.ok(!d.picks.has('tv121s1'), 'the old torrent is not reused');
  await until(() => !d.running.has('tv121s1e2'));
  await d.checkRequests();
  await until(() => existsSync(file('S01E02')));
  assert.deepEqual(readFileSync(file('S01E02')), video(OTHER, '1x2'));
  assert.deepEqual([...d.running.keys()].sort(), ['tv121s1e1', 'tv121s1e3']);
  server.closeAllConnections();
  await idle(d);
});

test('movies go before waiting episodes', async () => {
  requests.push({ id: 8, type: 'movie', media: { tmdbId: 9 } });
  const d = downloader({ atOnce: 1 });
  const order = [];
  d.fetchVideo = async (key) => order.push(key);
  await check(d);
  assert.deepEqual(order, [9, 'tv121s1e1', 'tv121s1e2', 'tv121s1e3']);
});

test('a torrent chosen by hand for an episode is also for the later ones that are in it', async () => {
  episodes[1].push({ episodeNumber: 4, airDate: '2011-05-01' });
  const other = torrent(OTHER, { parsedFile: { languages: [], resolution: '720p' } });
  results = (id) => (id.endsWith(':3') ? [torrent(PACK)] : [torrent(PACK), other]);
  hang = (hash) => hash === PACK && !d.choices.manual.tv121s1e2;
  const d = downloader();
  await d.checkRequests();
  await until(() => d.running.size === 4 && [...d.running.values()].every((job) => job.download));
  d.choose('tv121s1e2', (await d.torrents('tv121s1e2')).find((t) => t.hash === OTHER));
  assert.deepEqual([...d.running].filter(([, job]) => job.changed.signal.aborted).map(([key]) => key).sort(), ['tv121s1e2', 'tv121s1e3', 'tv121s1e4']);
  assert.equal(d.chosen('tv121s1e4').from, 'tv121s1e2');
  assert.equal(d.chosen('tv121s1e1'), undefined);
  await until(() => d.running.size === 1);
  await d.checkRequests();
  await until(() => d.running.size === 1);
  assert.deepEqual(have(), ['S01E02', 'S01E03', 'S01E04']);
  assert.deepEqual(['S01E02', 'S01E03', 'S01E04'].map((code) => readFileSync(file(code)).toString()[0]), ['b', 'a', 'b']);
  server.closeAllConnections();
  await idle(d);
});

test('an episode too large for MAX_EPISODE_GB is skipped, but not for the size of its whole pack', async () => {
  config.downloads.maxEpisodeBytes = 5000;
  results = (id) => [
    torrent(OTHER, { size: 6000, seeders: 9 }),
    ...(id.endsWith(':1') ? [torrent(PACK, { size: 9000, parsedFile: { languages: ['Spanish'], resolution: '1080p', seasonPack: true } })] : []),
  ];
  const d = downloader();
  await check(d);
  assert.deepEqual(have(), ['S01E01']);
  assert.match((await d.series())[0].seasons[0].episodes[1].status, /^No torrent in Spanish, 1080p/);
});

test('removing a series deletes its files, stops its downloads and leaves other series alone', async () => {
  hang = (hash, episode) => episode === '1x3';
  mkdirSync(join(seriesDir(), 'Other (2011) [tvdbid-1210]'));
  const d = downloader();
  await d.checkRequests();
  await until(() => have().length === 2 && d.running.get('tv121s1e3')?.download);
  d.save({ ...d.choices, finished: { ...d.choices.finished, tv1210s1e1: true } });
  await d.remove('tv121');
  assert.deepEqual(d.choices.finished, { tv1210s1e1: true });
  await idle(d);
  assert.deepEqual(readdirSync(seriesDir()).sort(), ['.incomplete', 'Other (2011) [tvdbid-1210]']);
  assert.deepEqual(readdirSync(join(seriesDir(), '.incomplete')), []);
  hang = () => false;
  await check(d); // Seerr may still list the request
  assert.deepEqual(have(), []);
  d.requested(121);
  await check(d);
  assert.deepEqual(have(), ['S01E01', 'S01E02', 'S01E03']);
});

test('a season Seerr cannot look up holds up nothing and keeps its partial files', async () => {
  requests.push({ id: 8, type: 'movie', media: { tmdbId: 9 } });
  mkdirSync(join(seriesDir(), '.incomplete'));
  writeFileSync(join(seriesDir(), '.incomplete', 'tv121s1e2-x.part'), 'x');
  writeFileSync(join(seriesDir(), '.incomplete', 'tv121s2e2-x.part'), 'x');
  broken = (path) => path.includes('/season/');
  const d = downloader();
  await check(d);
  assert.ok(existsSync(join(config.downloads.dir, 'Movie (2020) [imdbid-tt9]')));
  assert.deepEqual(readdirSync(join(seriesDir(), '.incomplete')), ['tv121s1e2-x.part'], 'season 2 is not requested');
  assert.match((await d.series())[0].seasons[0].error, /HTTP 500/);
});

test('only downloads to the same disk count for its free space', () => {
  const d = downloader();
  const download = (disk) => ({ download: { disk, part: join(seriesDir(), 'none'), total: 100 } });
  d.running = new Map([[1, download(5)], [2, download(5)], [3, download(6)], [4, {}]]);
  assert.deepEqual([d.stillToWrite(5), d.stillToWrite(6)], [200, 100]);
});

test('series requests are ignored without a folder for them', async () => {
  const { seriesDir: dir } = config.downloads;
  config.downloads.seriesDir = null;
  const d = downloader();
  await check(d);
  assert.deepEqual(await d.series(), []);
  assert.deepEqual(readdirSync(dir), []);
  config.downloads.seriesDir = dir;
});

test('a search waits when AIOStreams gets too many', async () => {
  let searches = 0;
  tooMany = () => ++searches % 2 === 1;
  await check(downloader());
  assert.deepEqual(have(), ['S01E01', 'S01E02', 'S01E03']);
});

test('a withdrawn request does not keep waiting for AIOStreams', async () => {
  let searches = 0;
  tooMany = () => ++searches > 0;
  retryAfter = '60';
  const d = downloader();
  await d.checkRequests();
  await until(() => searches === 1);
  requests = [];
  await d.checkRequests();
  await until(() => !d.running.size);
});
