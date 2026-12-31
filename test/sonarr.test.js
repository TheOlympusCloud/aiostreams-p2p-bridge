import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../src/page.js';

let page, url, calls;
const downloads = { pagePassword: 'secret', dir: '/movies', seriesDir: '/series', profileLanguages: ['Spanish'] };

before(async () => {
  page = createPage({ downloads }, {
    requested: (...args) => calls.push(['requested', ...args]),
    remove: async (...args) => calls.push(['remove', ...args]),
  });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${page.address().port}`;
});
after(() => page.close());
beforeEach(() => (calls = []));

const seerr = (path, { method = 'GET', body, key = 'secret' } = {}) =>
  fetch(`${url}/series/api/v3${path}${path.includes('?') ? '&' : '?'}apikey=${key}`, { method, body: body && JSON.stringify(body) });
const json = async (...args) => (await seerr(...args)).json();

test('the Sonarr calls need the password as API key', async () => {
  assert.equal((await seerr('/series/121', { method: 'DELETE', key: 'wrong' })).status, 401);
  assert.deepEqual(calls, []);
});

test("Seerr's connection test gets version 4, the URL Base, the profiles and the series folder", async () => {
  assert.deepEqual(await json('/system/status'), { version: '4.0.0', urlBase: '/series' });
  assert.equal((await json('/qualityProfile')).length, 8);
  assert.deepEqual((await json('/rootfolder')).map((f) => f.path), ['/series']);
  assert.deepEqual(await json('/tag'), []);
});

test('a request in Seerr finds the series, updates it and starts the queue', async () => {
  const [found] = await json('/series/lookup?term=tvdb%3A121');
  assert.deepEqual([found.id, found.tvdbId, found.tags, found.seasons], [121, 121, [], []]);
  const updated = await json('/series', { method: 'PUT', body: { ...found, monitored: true } });
  assert.deepEqual([updated.id, updated.titleSlug], [121, '121']);
  assert.deepEqual(await json('/episode?seriesId=121'), []);
  assert.equal((await seerr('/command', { method: 'POST', body: { name: 'MissingEpisodeSearch' } })).status, 201);
  assert.deepEqual(calls, [['requested', 121]]);
});

test('a series that cannot exist is refused', async () => {
  for (const tvdbId of ['../x', 0, 1.5, undefined]) assert.equal((await seerr('/series', { method: 'PUT', body: { tvdbId } })).status, 400, String(tvdbId));
  assert.deepEqual(await json('/series/lookup?term=tvdb%3Ax'), []);
  assert.equal((await seerr('/series/..%2Fx', { method: 'DELETE' })).status, 404);
  assert.deepEqual(calls, []);
});

test('removing a series in Seerr removes that series, and the scan stays impossible', async () => {
  assert.equal((await seerr('/series/121?deleteFiles=true', { method: 'DELETE' })).status, 200);
  assert.deepEqual(calls, [['remove', 'tv121']]);
  assert.equal((await seerr('/series')).status, 404);
});

test('without a series folder there is no Sonarr', async () => {
  downloads.seriesDir = null;
  assert.equal((await seerr('/system/status')).status, 401);
  downloads.seriesDir = '/series';
});
