import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/** The size of the whole file, from the answer to a range request for a video. */
export function videoSize(res) {
  if (res.status !== 206) throw new Error(`HTTP ${res.status}`);
  if (!res.headers.get('content-type')?.startsWith('video/')) throw new Error('not a video file');
  return Number(res.headers.get('content-range').split('/')[1]);
}

/**
 * Downloads a torrent for a short time and throws the data away. The speed (bytes per second) is
 * that of the second half, when the peers are connected; 0 when it does not work.
 */
export async function measureSpeed({ url, hash }, torrServerUrl, { ms = 20_000, maxBytes = 200e6, every = 1000, signal } = {}) {
  const stop = new AbortController();
  const signals = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
  // TorrServer's own count: it hands out whole pieces only, and one can take longer than the test.
  const downloaded = async () => {
    const res = await fetch(`${torrServerUrl}/torrents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'get', hash }),
      signal: signals,
    });
    if (!res.ok) throw new Error(`TorrServer: HTTP ${res.status}`);
    return { at: performance.now(), bytes: (await res.json()).bytes_read_useful_data ?? 0 };
  };
  try {
    const res = await fetch(url, { headers: { range: 'bytes=0-' }, signal: signals });
    const total = videoSize(res);
    const start = performance.now();
    let complete = false;
    pipeline(res.body, new Writable({ write: (chunk, encoding, done) => done() })).then(() => (complete = true), () => {});

    const samples = [await downloaded()];
    while (performance.now() - start < ms && samples.at(-1).bytes - samples[0].bytes < maxBytes) {
      await sleep(every, null, { signal: signals });
      if (complete) return { total, speed: (total * 1000) / (performance.now() - start) };
      samples.push(await downloaded());
    }
    const last = samples.at(-1);
    const middle = samples.findLast((s) => s.at <= (samples[0].at + last.at) / 2);
    return { total, speed: ((last.bytes - middle.bytes) * 1000) / (last.at - middle.at) };
  } catch {
    signal?.throwIfAborted();
    return { total: 0, speed: 0 };
  } finally {
    stop.abort();
  }
}

export function secondsLeft({ total, have, speed }) {
  return (total - have) / speed;
}

/** The torrents that work, fastest first. `measure` gives a torrent's { speed, total, have }. */
export async function rankBySpeed(candidates, measure) {
  const working = [];
  // One at a time: they would share the line and slow each other down.
  for (const candidate of candidates.toSorted((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0))) {
    const result = await measure(candidate);
    if (result.speed > 0) working.push({ ...candidate, ...result });
  }
  working.sort((a, b) => b.speed - a.speed);
  // A partial file goes first when finishing it takes less time than the fastest torrent.
  const [partial] = working.filter((c) => c.have).sort((a, b) => secondsLeft(a) - secondsLeft(b));
  if (!partial || secondsLeft(partial) > secondsLeft(working[0])) return working;
  return [partial, ...working.filter((c) => c !== partial)];
}
