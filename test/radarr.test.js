import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from '../src/page.js';

let page, url, calls;

before(async () => {
  const config = { downloads: { pagePassword: 'secret', maxBytes: 120e9, dir: '/movies', profileLanguages: ['Spanish', 'Dual Audio'] } };
  page = createPage(config, {
    choices: { language: '', resolution: '', manual: {}, profiles: {} },
    setProfile: (...args) => calls.push(['setProfile', ...args]),
    remove: async (...args) => calls.push(['remove', ...args]),
  });
  await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${page.address().port}`;
});
after(() => page.close());
beforeEach(() => (calls = []));

// Seerr sends the key in the query of every call.
const seerr = (path, { method = 'GET', body, key = 'secret' } = {}) =>
  fetch(`${url}/api/v3${path}${path.includes('?') ? '&' : '?'}apikey=${key}`, { method, body: body && JSON.stringify(body) });
const json = async (...args) => (await seerr(...args)).json();
const profile = async (name) => (await json('/qualityProfile')).find((p) => p.name === name)?.id;

test('the Radarr calls need the password as API key', async () => {
  for (const res of [await seerr('/qualityProfile', { key: 'wrong' }), await fetch(`${url}/api/v3/qualityProfile`)]) assert.equal(res.status, 401);
  assert.equal((await seerr('/movie/9', { method: 'DELETE', key: '' })).status, 401);
  assert.deepEqual(calls, []);
});

test("Seerr's connection test gets the profiles, the folder and no tags", async () => {
  assert.equal((await json('/system/status')).urlBase, '');
  assert.deepEqual(
    (await json('/qualityProfile')).map((p) => p.name),
    ['', 'Spanish', 'Dual Audio'].flatMap((l) => ['any resolution', '2160p', '1080p', '720p'].map((r) => `${l || 'Any language'}, ${r}`))
  );
  assert.deepEqual((await json('/rootfolder')).map((f) => f.path), ['/movies']);
  assert.deepEqual(await json('/tag'), []);
});

test('the ids of the profiles are the ones Seerr stored', async () => {
  assert.deepEqual([await profile('Any language, any resolution'), await profile('Spanish, 1080p')], [1, 74]);
});

test('a request in Seerr sets the profile of the movie', async () => {
  const [movie] = await json('/movie/lookup?term=tmdb%3A9');
  // An id that is not monitored makes Seerr send the profile, also for a movie it requested before.
  assert.ok(movie.id && !movie.monitored && !movie.hasFile);
  const res = await json('/movie', { method: 'PUT', body: { ...movie, title: 'A', tmdbId: 9, qualityProfileId: await profile('Spanish, 1080p') } });
  assert.deepEqual([res.id, res.titleSlug, res.monitored], [9, '9', true]);
  assert.deepEqual(calls, [['setProfile', 9, { language: 'Spanish', resolution: '1080p' }]]);
});

test('a movie or profile that cannot exist is refused', async () => {
  const put = async (body) => (await seerr('/movie', { method: 'PUT', body })).status;
  for (const qualityProfileId of [0, 9, 9999, -3, 1.5, '74', undefined]) assert.equal(await put({ tmdbId: 9, qualityProfileId }), 400, String(qualityProfileId));
  for (const tmdbId of ['../x', 0, 1.5, undefined]) assert.equal(await put({ tmdbId, qualityProfileId: 1 }), 400, String(tmdbId));
  assert.equal(await put(null), 400);
  assert.equal(await put({ tmdbId: 9, qualityProfileId: 1, title: 'x'.repeat(20_000) }), 413);
  assert.deepEqual(calls, []);
});

test('removing a movie in Seerr removes that movie', async () => {
  assert.equal((await seerr('/movie/9?deleteFiles=true', { method: 'DELETE' })).status, 200);
  assert.deepEqual(calls, [['remove', 9]]);
});

test('the scan stays impossible, so Seerr never declines requests the bridge does not list', async () => {
  assert.equal((await seerr('/movie')).status, 404);
  assert.equal((await seerr('/movie/9')).status, 404);
});
