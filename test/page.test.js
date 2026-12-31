import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPage } from '../src/page.js';

const EVIL = '<script>alert(1)</script>.mkv';
const TORRENT = { part: '9-abc.part', filename: EVIL, languages: ['Spanish'], resolution: '1080p', size: 100e9, seeders: 4, speed: 8e6 };
const HUGE = { ...TORRENT, part: '9-huge.part', filename: 'huge.mkv', size: 200e9 };
let page, url, calls, downloader;

before(async () => {
  page = createPage({ downloads: { pagePassword: 'secret', maxBytes: 120e9 } }, {
    choices: { language: 'Spanish', resolution: '1080p', manual: {}, profiles: { 8: { language: 'Latino', resolution: '' } } },
    list: (...args) => downloader.list(...args),
    torrents: (...args) => downloader.torrents(...args),
    choose: (...args) => calls.push(['choose', ...args]),
    setPreferences: (...args) => calls.push(['setPreferences', ...args]),
  });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${page.address().port}`;
});
after(() => page.close());
beforeEach(() => {
  calls = [];
  downloader = { list: async () => [{ tmdbId: 9, title: 'A & B (2010)', status: 'Waiting', downloaded: false }], torrents: async () => [TORRENT, HUGE] };
});

const login = (password) => ({ authorization: `Basic ${Buffer.from(`me:${password}`).toString('base64')}` });
const get = (path, headers = login('secret')) => fetch(url + path, { headers });
const post = (path, body, headers = {}) =>
  fetch(url + path, { method: 'POST', redirect: 'manual', headers: { ...login('secret'), origin: url, ...headers }, body: new URLSearchParams(body) });

test('the page needs the password', async () => {
  for (const headers of [{}, login('wrong'), login(''), { authorization: 'Bearer secret' }]) {
    const res = await get('/', headers);
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /^Basic/);
    assert.doesNotMatch(await res.text(), /A &amp; B/);
  }
  assert.equal((await post('/movie/9', { torrent: TORRENT.part }, login('wrong'))).status, 401);
  assert.deepEqual(calls, []);
  assert.equal((await get('/')).status, 200);
});

test('the start page has the preferences and the requested movies', async () => {
  const res = await get('/');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await res.text();
  assert.match(html, /<option selected>Spanish<\/option>/);
  assert.match(html, /<option selected>1080p<\/option>/);
  assert.match(html, /<a href="\/movie\/9">A &amp; B \(2010\)<\/a>/);
});

test('the start page shows what decides the torrent of each movie', async () => {
  downloader.list = async () => [8, 9].map((tmdbId) => ({ tmdbId, title: `M${tmdbId}`, status: 'Waiting', downloaded: false }));
  const html = await (await get('/')).text();
  assert.match(html, /M8<\/a><\/td><td>Latino, any resolution<\/td>/);
  assert.match(html, /M9<\/a><\/td><td>Automatic<\/td>/);
});

test('a movie lists its torrents, escaped, and offers only those within the size limit', async () => {
  const html = await (await get('/movie/9')).text();
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;/);
  for (const text of ['Spanish', '1080p', '100.0 GB', '8.0 MB/s']) assert.ok(html.includes(text), text);
  assert.ok(html.includes('value="9-abc.part"'));
  assert.ok(!html.includes('value="9-huge.part"'));
});

test('choosing a torrent takes it from the list of that movie only', async () => {
  const res = await post('/movie/9', { torrent: TORRENT.part });
  assert.equal(res.status, 303);
  assert.deepEqual(calls, [['choose', 9, TORRENT]]);
  calls = [];
  assert.equal((await post('/movie/9', { torrent: '9-other.part' })).status, 400);
  assert.equal((await post('/movie/9', { torrent: HUGE.part })).status, 400);
  assert.equal((await post('/movie/8', { torrent: TORRENT.part })).status, 404);
  assert.deepEqual(calls, []);
  await post('/movie/9', { torrent: '' });
  assert.deepEqual(calls, [['choose', 9, null]]);
});

test('preferences accept only known values', async () => {
  await post('/', { language: 'Latino', resolution: '' });
  assert.deepEqual(calls, [['setPreferences', { language: 'Latino', resolution: '' }]]);
  assert.equal((await post('/', { language: 'Klingon', resolution: '1080p' })).status, 400);
  assert.equal((await post('/', {})).status, 400);
  assert.equal(calls.length, 1);
});

test('another website cannot change anything', async () => {
  for (const origin of ['https://evil.example', 'null']) {
    assert.equal((await post('/movie/9', { torrent: TORRENT.part }, { origin })).status, 403);
  }
  const { port } = page.address();
  const status = await new Promise((resolve) =>
    http.request({ port, host: '127.0.0.1', method: 'POST', path: '/', headers: login('secret') }, (res) => resolve(res.resume().statusCode)).end()
  );
  assert.equal(status, 403, 'no Origin at all');
  assert.deepEqual(calls, []);
});

test('a downloaded movie has nothing to choose', async () => {
  downloader.list = async () => [{ tmdbId: 9, title: 'A', status: 'Downloaded', downloaded: true }];
  assert.ok(!(await (await get('/movie/9')).text()).includes('<button'));
  assert.equal((await post('/movie/9', { torrent: TORRENT.part })).status, 400);
  assert.deepEqual(calls, []);
});

test('the page opens and says what is wrong when Seerr or AIOStreams is down', async () => {
  downloader.torrents = async () => { throw new Error('AIOStreams: HTTP 503'); };
  assert.match(await (await get('/movie/9')).text(), /AIOStreams: HTTP 503/);
  downloader.list = async () => { throw new Error('Seerr: HTTP 500'); };
  const html = await (await get('/')).text();
  assert.match(html, /Seerr: HTTP 500/);
  assert.match(html, /<select/);
});

test('unknown paths are 404 and a huge form is refused', async () => {
  assert.equal((await get('/movie/x')).status, 404);
  assert.equal((await post('/', { language: 'x'.repeat(20_000) })).status, 413);
});
