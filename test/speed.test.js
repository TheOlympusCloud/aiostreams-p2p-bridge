import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { measureSpeed, rankBySpeed, secondsLeft } from '../src/speed.js';

const HASH = 'a'.repeat(40);

// A bridge and TorrServer whose torrent downloads `rate` bytes per second, up to `size`.
async function withTorrent({ rate, size = 1e9, contentType = 'video/mp4', whole = false }, run) {
  let started;
  const server = http.createServer((req, res) => {
    if (req.url === '/torrents') {
      const seconds = (Date.now() - started) / 1000;
      return res.end(JSON.stringify({ bytes_read_useful_data: Math.min(size, seconds * rate) || undefined }));
    }
    started = Date.now();
    if (rate === null) return res.writeHead(504).end();
    res.writeHead(206, { 'content-type': contentType, 'content-length': size, 'content-range': `bytes 0-${size - 1}/${size}` });
    if (whole) return setTimeout(() => res.end(Buffer.alloc(size)), 100);
    res.flushHeaders(); // TorrServer sends whole pieces only: nothing yet for a big one
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run({ url: `${url}/play/${HASH}/0/a.mp4`, hash: HASH }, url);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const quick = { ms: 400, every: 40 };

test('measureSpeed counts what TorrServer downloads, also before the first piece is complete', async () => {
  const result = await withTorrent({ rate: 5e6 }, (c, ts) => measureSpeed(c, ts, quick));
  assert.ok(result.speed > 3.5e6 && result.speed < 6.5e6, `${result.speed}`);
  assert.equal(result.total, 1e9);
});

test('measureSpeed stops at the data limit', async () => {
  const start = Date.now();
  await withTorrent({ rate: 1e8 }, (c, ts) => measureSpeed(c, ts, { ms: 5000, every: 40, maxBytes: 1e7 }));
  assert.ok(Date.now() - start < 2000);
});

test('measureSpeed handles a file that is complete before the time is up', async () => {
  const { speed } = await withTorrent({ rate: 0, size: 50_000, whole: true }, (c, ts) => measureSpeed(c, ts, { ms: 5000, every: 40 }));
  assert.ok(speed > 0);
});

test('measureSpeed gives 0 for a dead torrent, a stalled one and a file that is not a video', async () => {
  for (const torrent of [{ rate: null }, { rate: 0 }, { rate: 5e6, contentType: 'application/x-rar' }]) {
    assert.equal((await withTorrent(torrent, (c, ts) => measureSpeed(c, ts, quick))).speed, 0);
  }
});

test('measureSpeed ends at once when it is cancelled', async () => {
  const signal = AbortSignal.timeout(100);
  await assert.rejects(withTorrent({ rate: 5e6 }, (c, ts) => measureSpeed(c, ts, { ms: 5000, signal })));
});

const measureFrom = (results, order = []) => async ({ name }, late) => {
  order.push(name);
  const { ms = 0, ...result } = results[name];
  await sleep(ms, null, { signal: late });
  return { total: 100, ...result };
};
const names = (list) => list.map((c) => c.name);

test('rankBySpeed tests the most seeded together and puts the fastest first, without the dead ones', async () => {
  const order = [];
  const candidates = [{ name: 'a', seeders: 50 }, { name: 'b' }, { name: 'c', seeders: 60 }, { name: 'd', seeders: 55 }];
  const start = Date.now();
  const results = { a: { speed: 9, ms: 200 }, b: { speed: 99, ms: 200 }, c: { speed: 0, ms: 200 }, d: { speed: 1, ms: 200 } };
  assert.deepEqual(names(await rankBySpeed(candidates, measureFrom(results, order), { atOnce: 3 })), ['a', 'd']);
  assert.deepEqual(order, ['c', 'd', 'a'], 'the others stay untested when one of these works');
  assert.ok(Date.now() - start < 390, 'at the same time');
});

test('rankBySpeed goes on with the next torrents when the first ones are dead', async () => {
  const results = { a: { speed: 0 }, b: { speed: 0 }, c: { speed: 3 } };
  const rank = (list) => rankBySpeed(list.map((name) => ({ name })), measureFrom(results), { atOnce: 2 });
  assert.deepEqual(names(await rank(['a', 'b', 'c'])), ['c']);
  assert.deepEqual(names(await rank(['a', 'b'])), []);
});

test('rankBySpeed does not wait for a dead torrent once another one works', async () => {
  const start = Date.now();
  const results = { a: { speed: 3 }, b: { speed: 5, ms: 40 }, c: { speed: 0, ms: 5000 } };
  const ranked = await rankBySpeed([{ name: 'a' }, { name: 'b' }, { name: 'c' }], measureFrom(results), { graceMs: 150 });
  assert.deepEqual(names(ranked), ['b', 'a']);
  assert.ok(Date.now() - start < 1000);
});

test('rankBySpeed always tests a partial file and continues it when that finishes sooner than the fastest torrent', async () => {
  const results = { a: { speed: 2 }, b: { speed: 9 } };
  const rank = (have) => rankBySpeed([{ name: 'b', seeders: 9, have: 0 }, { name: 'c', seeders: 5, have: 0 }, { name: 'a', have }], measureFrom({ ...results, c: { speed: 1 } }), { atOnce: 2 });
  assert.deepEqual(names(await rank(90)), ['a', 'b']);
  assert.deepEqual(names(await rank(10)), ['b', 'a']);
  assert.equal(secondsLeft({ total: 100, have: 10, speed: 2 }), 45);
});
