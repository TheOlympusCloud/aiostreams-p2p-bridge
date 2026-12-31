import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/bridge.js';
import { checkRequests, movieName, partName, toCandidates } from '../src/downloads.js';

const GOOD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const BAD = 'd'.repeat(40);
const NAME = 'Sintel (2010) [imdbid-tt1727587]';
const VIDEO = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
const VIDEO2 = Buffer.alloc(4096, 255);
const REQUEST = { id: 7, type: 'movie', media: { tmdbId: 45745 } };

// One server plays Seerr, AIOStreams and the bridge's own /play.
let server, url, config, requests, streams, ranges, contentType, cutAt, noData, imdbId, lookups;

const play = (hash, extra = {}) => ({ url: `${url}/play/${hash}/0/Sintel.mp4`, behaviorHints: { filename: 'Sintel.mp4', ...extra } });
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
  server = http.createServer((req, res) => {
    const json = (body) => res.end(JSON.stringify(body));
    if (req.url.startsWith('/api/')) {
      if (req.headers['x-api-key'] !== 'key') return res.writeHead(403).end();
      if (req.url.startsWith('/api/v1/request?filter=processing&')) return json({ results: requests });
      if (req.url === '/api/v1/movie/45745') {
        lookups++;
        return json({ title: 'Sintel', releaseDate: '2010-09-27', imdbId });
      }
    }
    if (req.url === '/user/stream/movie/tt1727587.json') return json({ streams });
    const [, hash, fileIdx] = /^\/play\/([0-9a-f]{40})\/(\d+)\//.exec(req.url) ?? [];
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
    AIOSTREAMS_URL: `${url}/user/manifest.json`,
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
    () => readConfig({ ...env, SEERR_API_KEY: 'k', DOWNLOAD_DIR: '/x', AIOSTREAMS_URL: 'host/secret/manifest.json' }),
    (err) => /AIOSTREAMS_URL/.test(err.message) && !/secret/.test(err.message)
  );
  assert.equal(config.torrServerSettings.ResponsiveMode, false);
});

test('toCandidates takes bridge links and plain torrents, each torrent once and in order', () => {
  const bridge = 'http://b.example';
  const found = toCandidates(
    [
      { url: 'https://cdn.example/a.mkv' },
      { externalUrl: 'https://help.example' },
      { url: `${bridge}/play/${OTHER}/0/a.mkv` },
      { infoHash: GOOD, fileIdx: 1, behaviorHints: { filename: 'b.mkv', videoSize: 5 } },
      { infoHash: OTHER, fileIdx: 0 },
    ],
    bridge
  );
  assert.deepEqual(found.map((c) => c.url), [`${bridge}/play/${OTHER}/0/a.mkv`, `${bridge}/play/${GOOD}/1/b.mkv`]);
  assert.equal(found[1].size, 5);
});

test('movieName cannot leave the download folder', () => {
  assert.equal(movieName({ title: '../../etc: "x"', releaseDate: '', imdbId: 'tt1' }), 'etc x [imdbid-tt1]');
  assert.equal(movieName({ title: 'Face/Off', releaseDate: '1997-06-27', imdbId: 'tt0119094' }), 'Face Off (1997) [imdbid-tt0119094]');
});

test('a requested movie is downloaded in full, once', async () => {
  requests = [{ id: 1, type: 'tv', media: { tmdbId: 1 } }, REQUEST];
  streams = [play(BAD), play(GOOD)];
  await checkRequests(config, new Map());
  assert.deepEqual(readFileSync(file()), VIDEO);
  assert.deepEqual(readdirSync(partial('')), []);
  await checkRequests(config, new Map());
  assert.equal(ranges.length, 1);
});

test('an interrupted download is not shown to Jellyfin and continues where it stopped', async () => {
  cutAt = 1000;
  const nextTry = new Map();
  await checkRequests(config, nextTry);
  assert.ok(!existsSync(join(config.downloads.dir, NAME)));
  await checkRequests(config, nextTry);
  assert.equal(ranges.length, 1, 'waits before the next try');
  cutAt = null;
  streams = [play(OTHER), play(GOOD)];
  await checkRequests(config, new Map());
  assert.deepEqual(ranges.at(-1), [GOOD, 'bytes=999-']);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a partial file is not continued with another file of the same torrent', async () => {
  cutAt = 1000;
  await checkRequests(config, new Map());
  cutAt = null;
  streams = [{ url: `${url}/play/${GOOD}/1/Sintel.4K.mp4`, behaviorHints: { filename: 'Sintel.4K.mp4' } }];
  await checkRequests(config, new Map());
  assert.deepEqual(readFileSync(file()), VIDEO2);
});

test('a stalled download survives another torrent that sends less, and is continued first', async () => {
  cutAt = 3600;
  noData = OTHER;
  streams = [play(GOOD), play(OTHER)];
  await checkRequests(config, new Map());
  assert.deepEqual(ranges.map(([hash]) => hash), [GOOD, OTHER]);
  assert.deepEqual(readdirSync(partial('')), [partOf(play(GOOD))]);
  assert.equal(statSync(partial(partOf(play(GOOD)))).size, 3600);
  cutAt = null;
  streams = [play(OTHER), play(GOOD)];
  await checkRequests(config, new Map());
  assert.deepEqual(ranges.at(-1), [GOOD, 'bytes=3599-']);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a complete partial file is finished without starting over', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(GOOD))), VIDEO);
  await checkRequests(config, new Map());
  assert.deepEqual(ranges, [[GOOD, `bytes=${VIDEO.length - 1}-`]]);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('partial files of another torrent or a withdrawn request are removed', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(BAD))), 'x');
  writeFileSync(partial(`99-${GOOD}.part`), 'x');
  await checkRequests(config, new Map());
  assert.deepEqual(readdirSync(partial('')), []);
});

test('too large, too little disk space or not a video: nothing is written', async () => {
  const nothing = async () => {
    await checkRequests(config, new Map());
    assert.deepEqual(readdirSync(config.downloads.dir), ['.incomplete']);
    assert.deepEqual(readdirSync(partial('')), []);
  };
  config.downloads.maxBytes = 1000;
  await nothing();
  assert.equal(ranges.length, 1);
  streams = [play(GOOD, { videoSize: 4096 })];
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
  const nextTry = new Map();
  const { aiostreamsUrl } = config.downloads;
  config.downloads.aiostreamsUrl = `${url}/down`;
  await checkRequests(config, nextTry);
  config.downloads.aiostreamsUrl = aiostreamsUrl;
  await checkRequests(config, nextTry);
  assert.deepEqual(readFileSync(file()), VIDEO);
});

test('a movie without an IMDb id is not looked up again at every poll', async () => {
  imdbId = null;
  const nextTry = new Map();
  await checkRequests(config, nextTry);
  await checkRequests(config, nextTry);
  assert.equal(lookups, 1);
});

test('a refusing Seerr changes nothing on the disk', async () => {
  mkdirSync(partial(''), { recursive: true });
  writeFileSync(partial(partOf(play(GOOD))), 'x');
  config.downloads.seerrApiKey = 'wrong';
  await assert.rejects(checkRequests(config, new Map()), /Seerr: HTTP 403/);
  assert.deepEqual(readdirSync(partial('')), [partOf(play(GOOD))]);
});
