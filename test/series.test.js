import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namesEpisode, parseKey, pickEpisode, seasonOf, seriesOf } from '../src/series.js';

const E2 = { season: 1, episode: 2 };
const file = (id, path, length = 100) => ({ id, path, length });

test('keys give back their numbers, and a movie has none', () => {
  assert.deepEqual(parseKey('tv121361s1e2'), { tvdbId: 121361, season: 1, episode: 2 });
  assert.deepEqual(parseKey('tv121361s1'), { tvdbId: 121361, season: 1, episode: undefined });
  assert.equal(parseKey(45745), null);
  assert.deepEqual([seasonOf('tv5s1e12'), seriesOf('tv5s1e12'), seasonOf(45745), seriesOf(45745)], ['tv5s1', 'tv5', '45745', '45745']);
});

test('namesEpisode reads the usual ways to number an episode', () => {
  for (const name of ['Show.S01E02.1080p.mkv', 'show s1e2.mkv', 'Show.S01.E02.mkv', 'Show 1x02.avi', 'Show.S01E01E02.mkv', 'Show.S01E01-E03.mkv', 'Show.S01E01-02.mkv']) {
    assert.equal(namesEpisode(name, E2), true, name);
  }
  for (const name of ['Show.S01E12.mkv', 'Show.S02E02.mkv', 'Show.S01E020.mkv', 'Show 2x02.avi', 'Show.S01E01-1080p.mkv', 'Show.S01E01-10bit.mkv']) {
    assert.equal(namesEpisode(name, E2), false, name);
  }
  for (const name of ['02.mkv', 'Show.1920x1080.mkv', 'Pilot.mkv']) assert.equal(namesEpisode(name, E2), null, name);
});

test('pickEpisode finds the episode in a season pack by its name, whatever the addon says', () => {
  const pack = [file(1, 'Show/S01E01.mkv', 900), file(2, 'Show/S01E02.mkv'), file(3, 'Show/Sample/S01E02.sample.mkv', 5), file(4, 'Show/S01E02.srt', 1)];
  assert.equal(pickEpisode(pack, E2, 0, 'Show.S01').id, 2);
  assert.equal(pickEpisode(pack, E2, -1, undefined).id, 2);
});

test('pickEpisode gives nothing rather than another episode', () => {
  const others = [file(1, 'Show/S01E01.mkv'), file(2, 'Show/S01E03.mkv')];
  assert.equal(pickEpisode(others, E2, 0, 'S01E01.mkv'), undefined);
  assert.equal(pickEpisode([file(1, 'S01E03.mkv')], E2, 0, 'S01E03.mkv'), undefined);
  assert.equal(pickEpisode([file(1, 'a.mkv'), file(2, 'b.mkv')], E2, -1, 'Show.S01'), undefined);
  assert.equal(pickEpisode([], E2, 0, 'x.mkv'), undefined);
});

test('pickEpisode trusts the addon when the names have no episode', () => {
  const pack = [file(1, 'Show/01 Pilot.mkv'), file(2, 'Show/02 Second.mkv')];
  assert.equal(pickEpisode(pack, E2, 1, undefined).id, 2);
  assert.equal(pickEpisode(pack, E2, 0, '02 Second.mkv').id, 2);
  assert.equal(pickEpisode([file(1, 'Second.mkv'), file(2, 'cover.jpg')], E2, -1, undefined).id, 1);
});
