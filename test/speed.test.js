import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

test('rankBySpeed tests the most seeded first and puts the fastest first, without the dead ones', async () => {
  const speeds = { a: 1, b: 0, c: 9 };
  const order = [];
  const ranked = await rankBySpeed([{ name: 'a', seeders: 50 }, { name: 'b' }, { name: 'c', seeders: 60 }], async (c) => {
    order.push(c.name);
    return { speed: speeds[c.name], total: 100, have: 0 };
  });
  assert.deepEqual(order, ['c', 'a', 'b']);
  assert.deepEqual(ranked.map((c) => c.name), ['c', 'a']);
});

test('rankBySpeed continues a partial file when that finishes sooner than the fastest torrent', async () => {
  const results = { a: { speed: 2, total: 100, have: 90 }, b: { speed: 9, total: 100, have: 0 } };
  const rank = () => rankBySpeed([{ name: 'a' }, { name: 'b' }], async (c) => results[c.name]);
  assert.deepEqual((await rank()).map((c) => c.name), ['a', 'b']);
  results.a.have = 10;
  assert.deepEqual((await rank()).map((c) => c.name), ['b', 'a']);
  assert.equal(secondsLeft(results.a), 45);
});
