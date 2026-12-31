import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/bridge.js';
import { loadChoices } from '../src/choices.js';
import { Downloader, matches, movieName, partName } from '../src/downloads.js';

const GOOD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BAD = 'd'.repeat(40);
const NAME = 'Sintel (2010) [imdbid-tt1727587]';
const VIDEO = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
const VIDEO2 = Buffer.alloc(4096, 255);
const USER = '01234567-89ab-cdef-0123-456789abcdef';
const REQUEST = { id: 7, type: 'movie', media: { tmdbId: 45745 } };

// One server plays Seerr, AIOStreams and the bridge's own /play.
let server, url, config, requests, streams, ranges, contentType, cutAt, noData, imdbId, lookups, speeds, onPlay, status, authorization, others;

// A result of AIOStreams' search API.
const play = (hash, extra = {}) => ({
  url: `${url}/play/${hash}/0/Sintel.mp4`,
  filename: 'Sintel.mp4',
  parsedFile: { languages: ['Spanish'], resolution: '1080p' },
  ...extra,
});
// The shortest tests and waits that still measure something.
const quick = { test: { ms: 60, every: 10 }, slowMs: 150 };
const downloader = () => new Downloader(config, quick);
const check = async (d = downloader()) => {
  await d.checkRequests();
  while (d.running.size) await new Promise((resolve) => setTimeout(resolve, 5));
};
const file = () => join(config.downloads.dir, NAME, `${NAME}.mp4`);
const partial = (name) => join(config.downloads.dir, '.incomplete', name);
const partOf = (stream) => partName(45745, stream.url);

beforeEach(async () => {
  requests = [REQUEST];
  ranges = [];
  contentType = 'video/mp4';
  cutAt = null;
  noData = null;
  imdbId = 'tt1727587';
  lookups = 0;
  speeds = {};
  others = {};
  onPlay = null;
  status = 200;
  const started = {};
  server = http.createServer((req, res) => {
    const json = (body) => res.end(JSON.stringify(body));
    if (req.url === '/api/v1/search?type=movie&id=tt1727587') {
      authorization = req.headers.authorization;
      return status === 200 ? json({ data: { results: streams } }) : res.writeHead(status).end();
    }
    if (req.url.startsWith('/api/')) {
      if (!req.url.startsWith('/api/v1/search') && req.headers['x-api-key'] !== 'key') return res.writeHead(403).end();
      if (req.url.startsWith('/api/v1/request?filter=processing&')) return json({ results: requests });
      if (req.url === '/api/v1/movie/45745') {
        lookups++;
        return json({ title: 'Sintel', releaseDate: '2010-09-27', imdbId });
      }
      const id = /^\/api\/v1\/movie\/(\d+)$/.exec(req.url)?.[1];
      if (others[id]) return json({ title: `Movie ${id}`, releaseDate: '2020-01-01', imdbId: `tt${id}` });
      const found = others[/^\/api\/v1\/search\?type=movie&id=tt(\d+)$/.exec(req.url)?.[1]];
      if (found) return json({ data: { results: found } });
      return res.writeHead(404).end();
    }
    if (req.url === '/torrents') {
      let body = '';
      req.on('data', (c) => (body += c));
      return req.on('end', () => {
        const { hash } = JSON.parse(body);
        json({ bytes_read_useful_data: (Date.now() - started[hash]) * (speeds[hash] ?? 1000) });
      });
    }
    const [, hash, fileIdx] = /^\/play\/([0-9a-f]{40})\/(\d+)\//.exec(req.url) ?? [];
    if (hash) started[hash] ??= Date.now();
    if (hash && onPlay?.(hash, req, res)) return;
    if (!hash || hash === BAD) return res.writeHead(504).end();
    ranges.push([hash, req.headers.range]);
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range)[1]);
    res.writeHead(206, {
      'content-type': contentType,
      'content-length': VIDEO.length - start,
      'content-range': `bytes ${start}-${VIDEO.length - 1}/${VIDEO.length}`,
    });
    const video = fileIdx === '0' ? VIDEO : VIDEO2;
    if (hash === noData) {
      res.flushHeaders();
      return setTimeout(() => res.destroy(), 50);
    }
    if (cutAt) return res.write(video.subarray(start, cutAt), () => setTimeout(() => res.destroy(), 50));
    res.end(video.subarray(start));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  config = readConfig({
    UPSTREAM_ADDONS: 'https://a.example',
    PUBLIC_URL: url,
    SEERR_URL: `${url}/`,
    SEERR_API_KEY: 'key',
    AIOSTREAMS_URL: `${url}/stremio/${USER}/pass%2Fword/manifest.json`,
    TORRSERVER_URL: url,
    DOWNLOAD_DIR: mkdtempSync(join(tmpdir(), 'downloads-test-')),
    MIN_FREE_GB: '0.001',
  });
  streams = [play(GOOD)];
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

test('downloads need all their settings, keep the password out of errors and turn responsive reads off', () => {
  const env = { UPSTREAM_ADDONS: 'https://a.example', PUBLIC_URL: 'http://b.example', SEERR_URL: 'http://s.example' };
  assert.throws(() => readConfig(env), /SEERR_API_KEY is not set/);
  assert.throws(
    () => readConfig({ ...env, SEERR_API_KEY: 'k', DOWNLOAD_DIR: '/x', AIOSTREAMS_URL: 'http://host/stremio/secret/manifest.json' }),
    (err) => /AIOSTREAMS_URL/.test(err.message) && !/secret/.test(err.message)
  );
  assert.equal(config.torrServerSettings.ResponsiveMode, false);
});

test('a search logs in with the details in the manifest URL and lists every file of a torrent once', async () => {
  streams = [
    { url: 'https://cdn.example/a.mkv' },
    { externalUrl: 'https://help.example', url: null, infoHash: null },
    play(OTHER, { size: 5, seeders: 3 }),
    play(OTHER),
    play(OTHER, { url: `${url}/play/${OTHER}/1/b.mkv`, filename: 'b.mkv', parsedFile: { languages: [] } }),
    { url: null, infoHash: GOOD, fileIdx: 1, filename: 'c.mkv', sources: null },
  ];
  const found = await downloader().torrents(45745);
  assert.equal(authorization, `Basic ${Buffer.from(`${USER}:pass/word`).toString('base64')}`);
  assert.deepEqual(found.map((c) => c.url), [
    `${url}/play/${OTHER}/0/Sintel.mp4`,
    `${url}/play/${OTHER}/1/b.mkv`,
    `${url}/play/${GOOD}/1/c.mkv`,
  ]);
  const { languages, resolution, size, seeders } = found[0];
  assert.deepEqual({ languages, resolution, size, seeders }, { languages: ['Spanish'], resolution: '1080p', size: 5, seeders: 3 });
  assert.deepEqual([found[1].languages, found[1].resolution], [[], null]);
});

test('matches needs the language and the resolution; an unknown one does not match', () => {
  const torrent = { languages: ['English', 'Spanish'], resolution: '1080p' };
  assert.ok(matches(torrent, { language: 'Spanish', resolution: '1080p' }));
  assert.ok(matches(torrent, { language: '', resolution: '1080p' }));
  assert.ok(!matches(torrent, { language: 'Latino', resolution: '1080p' }));
  assert.ok(!matches(torrent, { language: 'Spanish', resolution: '2160p' }));
  assert.ok(!matches({ languages: [], resolution: '1080p' }, { language: 'English', resolution: '1080p' }));
  assert.ok(!matches({ languages: ['English'], resolution: null }, { language: 'English', resolution: '1080p' }));
});

test('movieName cannot leave the download folder', () => {
  assert.equal(movieName({ title: '../../etc: "x"', releaseDate: '', imdbId: 'tt1' }), 'etc x [imdbid-tt1]');
  assert.equal(movieName({ title: 'Face/Off', releaseDate: '1997-06-27', imdbId: 'tt0119094' }), 'Face Off (1997) [imdbid-tt0119094]');
});

test('a requested movie is downloaded in full, once', async () => {
  requests = [{ id: 1, type: 'tv', media: { tmdbId: 1 } }, REQUEST];
  streams = [play(BAD), play(GOOD)];
  await check();
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), []);
  await check();
  assert.equal(ranges.length, 1);
});

test('an interrupted download is not shown to Jellyfin and continues where it stopped', async () => {
  cutAt = 1000;
  const d = downloader();
  await check(d);
  assert.ok(!existsSync(join(config.downloads.dir, NAME)));
  await check(d);
  assert.equal(ranges.length, 1, 'waits before the next try');
  cutAt = null;
  streams = [play(OTHER), play(GOOD)];
  await check();
  assert.deepEqual(ranges.at(-1), [GOOD, 'bytes=999-']);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a partial file is not continued with another file of the same torrent', async () => {
  cutAt = 1000;
  await check();
  cutAt = null;
  streams = [play(GOOD, { url: `${url}/play/${GOOD}/1/Sintel.4K.mp4`, filename: 'Sintel.4K.mp4' })];
  await check();
  assert.deepEqual(readFileSync(file()), VIDEO2);
});

test('a stalled download survives another torrent that sends less, and is continued first', async () => {
  cutAt = 3600;
  noData = OTHER;
  streams = [play(GOOD), play(OTHER)];
  await check();
  assert.deepEqual(ranges.map(([hash]) => hash), [GOOD, OTHER]);
  assert.deepEqual(readdirSync(partial('')), [partOf(play(GOOD))]);
  assert.equal(statSync(partial(partOf(play(GOOD)))).size, 3600);
  cutAt = null;
  streams = [play(OTHER), play(GOOD)];
  await check();
  assert.deepEqual(ranges.at(-1), [GOOD, 'bytes=3599-']);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a complete partial file is finished without starting over', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(GOOD))), VIDEO);
  await check();
  assert.deepEqual(ranges, [[GOOD, `bytes=${VIDEO.length - 1}-`]]);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('partial files of another torrent or a withdrawn request are removed', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(BAD))), 'x');
  writeFileSync(partial(`99-${GOOD}.part`), 'x');
  await check();
  assert.deepEqual(readdirSync(partial('')), []);
});

test('too large, too little disk space or not a video: nothing is written', async () => {
  const nothing = async () => {
    await check();
    assert.deepEqual(readdirSync(config.downloads.dir), ['.incomplete']);
    assert.deepEqual(readdirSync(partial('')), []);
  };
  config.downloads.maxBytes = 1000;
  await nothing();
  assert.equal(ranges.length, 1);
  streams = [play(GOOD, { size: 4096 })];
  await nothing();
  assert.equal(ranges.length, 1, 'a size AIOStreams knows is not even tried');
  config.downloads.maxBytes = 1e9;
  config.downloads.minFreeBytes = 1e18;
  await nothing();
  config.downloads.minFreeBytes = 1;
  contentType = 'application/x-rar';
  await nothing();
});

test('a failing AIOStreams is asked again at the next poll', async () => {
  const d = downloader();
  status = 503;
  await check(d);
  status = 200;
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a movie without an IMDb id is not looked up again at every poll', async () => {
  imdbId = null;
  const d = downloader();
  await check(d);
  await check(d);
  assert.equal(lookups, 1);
});

test('a movie Seerr cannot look up does not hold up the others or lose its partial file', async () => {
  requests = [{ id: 1, type: 'movie', media: { tmdbId: 404 } }, REQUEST];
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial('404-x.part'), 'x');
  const d = downloader();
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), ['404-x.part']);
  const list = await d.list();
  assert.deepEqual(list.map((m) => m.downloaded), [false, true]);
  assert.match(list[0].status, /HTTP 404/);
});

test('a movie chosen by hand goes before older requests', async () => {
  requests = [{ id: 1, type: 'movie', media: { tmdbId: 404 } }, REQUEST];
  const d = downloader();
  d.choose(45745, (await d.torrents(45745))[0]);
  const order = [];
  d.fetchMovie = async (tmdbId) => order.push(tmdbId);
  await check(d);
  assert.deepEqual(order, [45745, 404]);
});

test('a choice made during another download comes before the other waiting requests', async () => {
  const movie = (id) => ({ id, type: 'movie', media: { tmdbId: id } });
  requests = [movie(1), movie(2), movie(3)];
  const d = new Downloader(config, { ...quick, atOnce: 1 });
  const order = [];
  d.fetchMovie = async (tmdbId) => {
    order.push(tmdbId);
    if (order.length === 1) d.choose(3, { part: '3-x.part' });
  };
  await check(d);
  await check(d);
  assert.deepEqual(order.slice(0, 2), [1, 3]);
});

test('a refusing Seerr changes nothing on the disk', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(GOOD))), 'x');
  config.downloads.seerrApiKey = 'wrong';
  await assert.rejects(check(), /Seerr: HTTP 403/);
  assert.deepEqual(readdirSync(partial('')), [partOf(play(GOOD))]);
});

const SPANISH = { language: 'Spanish', resolution: '1080p' };
const until = async (condition) => {
  for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition(), String(condition));
};
/** Lets the speed test of these torrents through, then keeps their download open without an end. */
const hang = (...hashes) => {
  const plays = {};
  onPlay = (hash, req, res) => {
    plays[hash] = (plays[hash] ?? 0) + 1;
    if (!hashes.includes(hash)) return false;
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes 0-4095/4096`, 'content-length': 4096 });
    res.write(VIDEO.subarray(0, 100));
    return true;
  };
  return plays;
};

test('automatic downloads the fastest torrent with the language and resolution, not the most seeded', async () => {
  const d = downloader();
  d.setPreferences(SPANISH);
  streams = [
    play(BAD, { seeders: 90 }),
    play(OTHER, { seeders: 50, url: `${url}/play/${OTHER}/1/Sintel.mp4` }),
    play(GOOD, { seeders: 5 }),
    play('c'.repeat(40), { parsedFile: { languages: ['Spanish'], resolution: '2160p' } }),
    play('e'.repeat(40), { parsedFile: { languages: [], resolution: '1080p' } }),
  ];
  // Big enough that the test ends by time, as with a real movie.
  const tested = [];
  onPlay = (hash, req, res) => {
    if (tested.includes(hash)) return false;
    tested.push(hash);
    if (hash === BAD) return false;
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-4095/4096', 'content-length': 4096 }).flushHeaders();
    return true;
  };
  speeds = { [OTHER]: 100, [GOOD]: 5000 };
  await check(d);
  assert.deepEqual(tested.sort(), [GOOD, OTHER, BAD]);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('automatic downloads nothing when no torrent matches, and says so', async () => {
  const d = downloader();
  d.setPreferences({ language: 'German', resolution: '1080p' });
  await check(d);
  assert.deepEqual(ranges, []);
  assert.match((await d.list())[0].status, /No torrent in German, 1080p/);
});

test('a download that becomes slow is replaced by one that finishes sooner', async () => {
  const d = downloader();
  d.setPreferences(SPANISH);
  streams = [play(OTHER, { seeders: 9 }), play(GOOD)];
  speeds = { [OTHER]: 9000, [GOOD]: 5000 };
  hang(OTHER);
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), []);
});

// Torrents that work but are slow, more seeded than GOOD and as many as are tested together.
const SLOW = ['1', '2', '3', '4'].map((c) => c.repeat(40));

test('a long download starts before all torrents are tested, and moves to a faster one found meanwhile', async () => {
  const d = new Downloader(config, { ...quick, longS: 0 });
  d.setPreferences(SPANISH);
  streams = [...SLOW.map((hash) => play(hash, { seeders: 9 })), play(GOOD)];
  speeds = Object.fromEntries([...SLOW.map((hash) => [hash, 100]), [GOOD, 9000]]);
  const plays = hang(...SLOW);
  await check(d);
  assert.equal(SLOW.filter((hash) => plays[hash] === 2).length, 1, 'one of them had started');
  assert.deepEqual(readFileSync(file()), VIDEO);
});

// Answers a speed test: the headers of a video, and no data that would complete it.
const testOnly = (res) => {
  res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-4095/4096', 'content-length': 4096 }).flushHeaders();
  return true;
};

test('a download that is faster than its test is kept when another torrent only beats the test', { timeout: 5000 }, async () => {
  const d = new Downloader(config, { ...quick, longS: 0, slowMs: 60_000 });
  d.setPreferences(SPANISH);
  const dead = ['1', '2', '3'].map((c) => c.repeat(40));
  streams = [...[GOOD, ...dead].map((hash) => play(hash, { seeders: 9 })), play(OTHER)];
  speeds = { [GOOD]: 0.1, [OTHER]: 1 }; // bytes per millisecond
  const plays = {};
  onPlay = (hash, req, res) => {
    plays[hash] = (plays[hash] ?? 0) + 1;
    if (dead.includes(hash)) return res.writeHead(504).end();
    testOnly(res);
    if (hash === GOOD && plays[hash] === 2) {
      res.write(VIDEO.subarray(0, 3000));
      setTimeout(() => res.end(VIDEO.subarray(3000)), 400);
    }
    return true;
  };
  await check(d);
  assert.deepEqual([plays[GOOD], plays[OTHER]], [2, 1]);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('the other tested torrents are still tried when the ones of a switch both fail', { timeout: 5000 }, async () => {
  const d = new Downloader(config, { ...quick, longS: 0 });
  d.setPreferences(SPANISH);
  streams = [...SLOW.map((hash) => play(hash, { seeders: 9 })), play(GOOD)];
  speeds = Object.fromEntries([...SLOW.map((hash) => [hash, 100]), [SLOW[0], 500], [GOOD, 9000]]);
  const plays = {};
  onPlay = (hash, req, res) => {
    plays[hash] = (plays[hash] ?? 0) + 1;
    if (plays[hash] === 1) return testOnly(res);
    if (hash === SLOW[0] && plays[hash] === 2) return testOnly(res); // the download that is left for GOOD
    if (hash === SLOW[0] || hash === GOOD) return res.writeHead(504).end();
    return false;
  };
  await check(d);
  assert.deepEqual([plays[SLOW[0]], plays[GOOD]], [3, 2]);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a short download leaves the other torrents untested', async () => {
  const d = downloader();
  d.setPreferences(SPANISH);
  streams = [...SLOW.map((hash) => play(hash, { seeders: 9 })), play(GOOD)];
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.ok(!ranges.some(([hash]) => hash === GOOD));
});

test('torrents that were not tested get their turn when the tested ones fail to download', async () => {
  const d = downloader();
  d.setPreferences(SPANISH);
  streams = [...SLOW.map((hash) => play(hash, { seeders: 9 })), play(GOOD)];
  const plays = {};
  onPlay = (hash, req, res) => {
    plays[hash] = (plays[hash] ?? 0) + 1;
    if (hash === GOOD || plays[hash] === 1) return false;
    return res.writeHead(504).end();
  };
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a slow download goes on when no other torrent is better', async () => {
  const d = downloader();
  d.setPreferences(SPANISH);
  streams = [play(OTHER), play(BAD)];
  const plays = hang(OTHER);
  const running = check(d);
  await until(() => plays[BAD] === 2); // tested at the start and again when it became slow
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual([plays[OTHER], plays[BAD]], [2, 2], 'still the same download, and no third test within the hour');
  onPlay = null;
  server.closeAllConnections();
  await running;
});

test('a manual choice stops the running download, removes its partial file and is downloaded', async () => {
  const d = downloader();
  streams = [play(OTHER), play(GOOD)];
  hang(OTHER);
  const running = check(d);
  await until(() => existsSync(partial(partOf(play(OTHER)))));
  const picked = (await d.torrents(45745)).find((c) => c.hash === GOOD);
  d.choose(45745, picked);
  await running;
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), []);
});

test('a torrent chosen while a search ends without a match is downloaded at the next poll', async () => {
  streams = [play(GOOD, { parsedFile: { languages: ['English'], resolution: '1080p' } })];
  const d = downloader();
  d.setPreferences(SPANISH);
  const [torrent] = await d.torrents(45745);
  d.search = async (tmdbId) => {
    delete d.search; // only the first search
    const found = await d.search(tmdbId);
    d.choose(45745, torrent);
    return found;
  };
  await check(d);
  assert.ok(!existsSync(file()));
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a manual choice survives a restart, wins over a bigger partial file and is never swapped', async () => {
  const first = downloader();
  first.setPreferences(SPANISH);
  streams = [play(OTHER), play(BAD, { parsedFile: { languages: [], resolution: null } })];
  const picked = (await first.torrents(45745)).find((c) => c.hash === BAD);
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(OTHER))), VIDEO.subarray(0, 4000));
  first.choose(45745, picked);

  const d = downloader();
  await check(d);
  assert.deepEqual(ranges, [], 'the other torrent is not downloaded when the chosen one fails');
  assert.ok(!existsSync(join(config.downloads.dir, NAME)));
  assert.match((await d.list())[0].status, /HTTP 504/);
  d.choose(45745, null);
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO, 'back to automatic');
});

test('other preferences drop a partial file that no longer matches, but not one that is missing from the results', async () => {
  const d = downloader();
  mkdirSync(partial(''), { recursive: true });
  const [listed, missing] = [play(OTHER, { parsedFile: { languages: ['English'], resolution: '720p' } }), play(GOOD)].map(partOf);
  writeFileSync(partial(listed), 'xx');
  writeFileSync(partial(missing), 'x');
  streams = [play(OTHER, { parsedFile: { languages: ['English'], resolution: '720p' } })];
  d.setPreferences(SPANISH);
  await check(d);
  assert.deepEqual(readdirSync(partial('')), [missing]);
});

test('the choice for a movie is forgotten when its request is gone', async () => {
  const d = downloader();
  d.choose(45745, (await d.torrents(45745))[0]);
  requests = [];
  await check(d);
  assert.deepEqual(loadChoices(config.downloads.dir).manual, {});
});

test('a damaged choices file is reported and left as it is', () => {
  const path = join(config.downloads.dir, '.bridge.json');
  writeFileSync(path, '{"manual":');
  assert.throws(downloader, /\.bridge\.json/);
  assert.equal(readFileSync(path, 'utf8'), '{"manual":');
});

test('each movie follows its own profile, and the preferences are for the others', async () => {
  const d = downloader();
  d.setPreferences({ language: 'German', resolution: '' });
  d.setProfile(45745, SPANISH);
  streams = [play(OTHER, { parsedFile: { languages: ['German'], resolution: '1080p' } }), play(GOOD)];
  await check(downloader()); // also after a restart
  assert.ok(ranges.length);
  assert.ok(ranges.every(([hash]) => hash === GOOD));
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('another profile stops the running download and drops its partial file', async () => {
  const d = downloader();
  streams = [play(OTHER, { parsedFile: { languages: ['English'], resolution: '720p' } }), play(GOOD)];
  hang(OTHER);
  const running = check(d);
  await until(() => existsSync(partial(partOf(play(OTHER)))));
  d.setPreferences({ language: 'English', resolution: '' });
  d.setProfile(45745, SPANISH);
  await running;
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), []);
});

test('the preferences do not touch the running download of a movie with a profile, nor a profile one chosen by hand', async () => {
  const d = downloader();
  const changed = new AbortController();
  d.setProfile(45745, SPANISH);
  d.running.set(45745, { changed });
  d.setPreferences({ language: 'German', resolution: '' });
  assert.ok(!changed.signal.aborted);
  d.choices.manual[45745] = { part: 'x' };
  d.setProfile(45745, { language: 'German', resolution: '' });
  assert.ok(!changed.signal.aborted);
});

test('a removed movie is deleted with its partial files, and stays away until it is requested again', async () => {
  const d = downloader();
  await check(d);
  mkdirSync(join(config.downloads.dir, 'Other movie'));
  writeFileSync(partial('45745-x.part'), 'x');
  writeFileSync(partial('4574-x.part'), 'x');
  await d.remove(45745);
  assert.deepEqual(readdirSync(config.downloads.dir).filter((f) => !f.startsWith('.')), ['Other movie']);
  assert.deepEqual(readdirSync(partial('')), ['4574-x.part']);
  d.nextTry.clear();
  await check(d); // Seerr may still list the request
  assert.ok(!existsSync(file()));
  d.setProfile(45745, { language: '', resolution: '' });
  await check(d);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('removing a movie stops its running download', async () => {
  const d = downloader();
  streams = [play(OTHER)];
  hang(OTHER);
  const running = check(d);
  await until(() => existsSync(partial(partOf(play(OTHER)))));
  await d.remove(45745);
  await running;
  await check(d);
  assert.deepEqual(readdirSync(partial('')), []);
  assert.ok(!existsSync(file()));
});

// Another requested movie, with one torrent of its own.
const another = (tmdbId, hash, extra) => {
  others[tmdbId] = [play(hash, extra)];
  return { id: tmdbId, type: 'movie', media: { tmdbId } };
};
const partOfAnother = (tmdbId) => partial(partName(tmdbId, others[tmdbId][0].url));
const stopAll = async (d) => {
  for (const { changed } of d.running.values()) changed.abort();
  await until(() => !d.running.size);
};

test('several movies download at once, and the next one starts when one is done', async () => {
  requests = [another(1, SLOW[0]), another(2, SLOW[1]), another(3, SLOW[2])];
  const d = new Downloader(config, { ...quick, atOnce: 2 });
  hang(SLOW[0], SLOW[2]);
  await d.checkRequests();
  await until(() => existsSync(partOfAnother(1)) && existsSync(partOfAnother(3)));
  assert.deepEqual((await d.list()).map((m) => m.status.split(' ')[0]), ['Downloading', 'Downloaded', 'Downloading']);
  await stopAll(d);
});

test('a new request starts next to a running download, and a withdrawn one stops', async () => {
  requests = [another(1, SLOW[0])];
  const d = downloader();
  hang(SLOW[0]);
  await d.checkRequests();
  await until(() => existsSync(partOfAnother(1)));
  requests = [REQUEST];
  await d.checkRequests();
  await until(() => !d.running.size);
  assert.deepEqual(readFileSync(file()), VIDEO);
  await check(d);
  assert.deepEqual(readdirSync(partial('')), []);
});

test('the torrent chosen by hand gets the next free place', async () => {
  requests = [another(1, SLOW[0]), another(2, SLOW[1]), REQUEST];
  const d = new Downloader(config, { ...quick, atOnce: 1 });
  let finish;
  const order = [];
  d.fetchMovie = (tmdbId) => {
    order.push(tmdbId);
    return new Promise((resolve) => (finish = resolve));
  };
  await d.checkRequests();
  d.choose(45745, { part: 'x' });
  finish();
  await until(() => !d.running.size);
  await d.checkRequests();
  assert.deepEqual(order, [1, 45745]);
  finish();
});

test('the free space counts what the running downloads still have to write', async () => {
  requests = [another(1, SLOW[0]), REQUEST];
  const d = downloader();
  const { bavail, bsize } = statfsSync(config.downloads.dir);
  // Room for either movie, and other programs may write a little meanwhile.
  const huge = Math.floor((bavail * bsize) / 2);
  config.downloads.maxBytes = Infinity;
  config.downloads.minFreeBytes = huge / 2;
  onPlay = (hash, req, res) => {
    res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes 0-${huge - 1}/${huge}`, 'content-length': huge });
    return res.write(VIDEO);
  };
  await d.checkRequests();
  await until(() => d.running.size === 1);
  const states = (await d.list()).map((m) => m.status);
  assert.equal(states.filter((s) => s.startsWith('Downloading')).length, 1);
  assert.equal(states.filter((s) => /MIN_FREE_GB/.test(s)).length, 1);
  await stopAll(d);
});

test('sharing the line with other downloads does not make a download slow', async () => {
  requests = [REQUEST];
  streams = [play(GOOD, { seeders: 9 }), play(OTHER)];
  const d = downloader();
  d.setPreferences(SPANISH);
  speeds = { [GOOD]: 60, [OTHER]: 30 };
  const plays = {};
  onPlay = (hash, req, res) => {
    plays[hash] = (plays[hash] ?? 0) + 1;
    testOnly(res);
    if (plays[hash] === 2) {
      // A fifth of its test: slow alone, a fair share next to three others.
      const timer = setInterval(() => res.write(VIDEO.subarray(0, 120)), 10);
      res.on('close', () => clearInterval(timer));
    }
    return true;
  };
  for (const id of [1, 2, 3]) d.running.set(id, { changed: new AbortController() });
  await d.checkRequests();
  await until(() => plays[GOOD] === 2);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(plays[OTHER], 1, 'not tested again');
  d.running.get(45745).changed.abort();
  await until(() => !d.running.has(45745));
});
