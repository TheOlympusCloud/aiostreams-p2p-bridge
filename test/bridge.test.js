import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  toHttpStream,
  pickFile,
  readConfig,
  createBridge,
  applyTorrServerSettings,
} from '../src/bridge.js';

const HASH = '08ada5a7a6183aae1e09d831df6748d566095a10';
const DEAD = 'dddddddddddddddddddddddddddddddddddddddd';
const SLOW = '5555555555555555555555555555555555555555';
const PUBLIC = 'http://192.168.1.10:8099';

test('toHttpStream turns a torrent into a bridge URL and keeps what AIOStreams sorts on', () => {
  const out = toHttpStream(
    {
      name: 'Torrentio\n1080p',
      title: 'Sintel.2010.1080p.mkv\n👤 12 💾 1.2 GB',
      infoHash: HASH.toUpperCase(),
      fileIdx: 5,
      sources: ['tracker:udp://tracker.example:1337', `dht:${HASH}`],
      behaviorHints: { bingeGroup: 'torrentio|1080p', filename: 'Sintel 2010 [1080p].mkv', videoSize: 123 },
    },
    PUBLIC
  );
  assert.deepEqual(out, {
    name: 'Torrentio\n1080p',
    title: 'Sintel.2010.1080p.mkv\n👤 12 💾 1.2 GB',
    url: `${PUBLIC}/play/${HASH}/5/Sintel%202010%20%5B1080p%5D.mkv?tr=udp%3A%2F%2Ftracker.example%3A1337`,
    behaviorHints: { bingeGroup: 'torrentio|1080p', filename: 'Sintel 2010 [1080p].mkv', videoSize: 123 },
  });
});

test('toHttpStream marks a missing fileIdx and filename', () => {
  assert.equal(toHttpStream({ infoHash: HASH }, PUBLIC).url, `${PUBLIC}/play/${HASH}/-1`);
});

test('toHttpStream passes on only the http, udp and ws trackers of a stream', () => {
  const sources = [
    'tracker:udp://a.example:80/announce',
    'tracker:http://b.example/ann?magnet',
    'tracker:wss://c.example',
    'tracker:file:///etc/passwd',
    'tracker:javascript:alert(1)',
    `dht:${HASH}`,
    42,
  ];
  const { searchParams } = new URL(toHttpStream({ infoHash: HASH, sources }, PUBLIC).url);
  assert.deepEqual(searchParams.getAll('tr'), ['udp://a.example:80/announce', 'http://b.example/ann?magnet', 'wss://c.example']);
  assert.equal(toHttpStream({ infoHash: HASH, sources: 'tracker:udp://a.example' }, PUBLIC).url, `${PUBLIC}/play/${HASH}/-1`);
});

test('toHttpStream skips streams that are not plain torrents', () => {
  assert.equal(toHttpStream({ url: 'https://example.com/a.mkv' }, PUBLIC), null);
  assert.equal(toHttpStream({ url: 'https://example.com/a.mkv', infoHash: HASH }, PUBLIC), null);
  assert.equal(toHttpStream({ infoHash: 'not-a-hash' }, PUBLIC), null);
  assert.equal(toHttpStream({ name: 'info message only' }, PUBLIC), null);
});

// TorrServer numbers files 1.. in path order, which is not the torrent's own order.
const FILES = [
  { id: 1, path: 'Show S01/Show.S01E01.mkv', length: 500 },
  { id: 2, path: 'Show S01/Show.S01E02.mkv', length: 700 },
  { id: 3, path: 'Show S01/extras/sample.mkv', length: 10 },
  { id: 4, path: 'Show S01/zz-Show.S01E03.mkv', length: 600 },
];

test('pickFile finds the file by name first', () => {
  assert.equal(pickFile(FILES, 0, 'zz-Show.S01E03.mkv').id, 4);
});

test('pickFile falls back to fileIdx + 1, then to the largest file', () => {
  assert.equal(pickFile(FILES, 0, 'renamed.mkv').id, 1);
  assert.equal(pickFile(FILES, 0, undefined).id, 1);
  assert.equal(pickFile(FILES, -1, undefined).id, 2);
  assert.equal(pickFile(FILES, 42, undefined).id, 2);
  assert.equal(pickFile([], 0, 'x.mkv'), undefined);
});

test('readConfig needs the upstream addons and the public URL', () => {
  assert.throws(() => readConfig({}), /UPSTREAM_ADDONS/);
  assert.throws(() => readConfig({ UPSTREAM_ADDONS: 'https://a.example/manifest.json' }), /PUBLIC_URL/);
  const cfg = readConfig({
    UPSTREAM_ADDONS: ' https://a.example/x=1|y=2/manifest.json , https://b.example/manifest.json ',
    PUBLIC_URL: `${PUBLIC}/`,
    CACHE_SIZE_MB: '512',
  });
  assert.deepEqual(cfg.upstreams, ['https://a.example/x=1|y=2', 'https://b.example']);
  assert.equal(cfg.publicUrl, PUBLIC);
  assert.equal(cfg.torrServerUrl, 'http://torrserver:8090');
  assert.equal(cfg.port, 8099);
  assert.equal(cfg.host, undefined, 'all interfaces unless HOST is set');
  assert.equal(readConfig({ UPSTREAM_ADDONS: 'https://a.example', PUBLIC_URL: PUBLIC, HOST: '127.0.0.1' }).host, '127.0.0.1');
  assert.deepEqual(cfg.torrServerSettings, {
    CacheSize: 512 * 1024 * 1024,
    ConnectionsLimit: 50,
    TorrentDisconnectTimeout: 60,
    ResponsiveMode: true,
  });
  assert.equal(cfg.downloads, null);
});

test('readConfig takes the stremio:// link an Install button gives and rejects other non-URLs', () => {
  const base = { PUBLIC_URL: PUBLIC };
  assert.deepEqual(
    readConfig({ ...base, UPSTREAM_ADDONS: 'stremio://torrentio.strem.fun/x=1/manifest.json' }).upstreams,
    ['https://torrentio.strem.fun/x=1']
  );
  assert.throws(() => readConfig({ ...base, UPSTREAM_ADDONS: 'torrentio.strem.fun/manifest.json' }), /not an http/);
  assert.throws(() => readConfig({ UPSTREAM_ADDONS: 'https://a.example', PUBLIC_URL: '192.168.1.10:8099' }), /not an http/);
});

test('readConfig uses the default for an empty setting and rejects a non-number', () => {
  const base = { UPSTREAM_ADDONS: 'https://a.example', PUBLIC_URL: PUBLIC };
  assert.equal(readConfig({ ...base, CACHE_SIZE_MB: '' }).torrServerSettings.CacheSize, 256 * 1024 * 1024);
  assert.throws(() => readConfig({ ...base, CONNECTIONS_LIMIT: 'abc' }), /CONNECTIONS_LIMIT/);
  assert.throws(() => readConfig({ ...base, DISCONNECT_TIMEOUT: '0' }), /DISCONNECT_TIMEOUT/);
});

// --- against fake upstream addons and a fake TorrServer ---

const VIDEO = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
const seen = { plays: [], stats: [], settings: null, slowClosed: false };
let upstream, upstreamDown, torrServer, bridge, bridgeUrl;

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
  );
}

before(async () => {
  upstream = http.createServer((req, res) => {
    assert.equal(req.url, '/conf=1/stream/series/tt1234567%3A1%3A2.json');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        streams: [
          { name: 'T', title: 'Show.S01E03.mkv', infoHash: HASH, fileIdx: 3, behaviorHints: { filename: 'zz-Show.S01E03.mkv' } },
          { name: 'Already HTTP', url: 'https://cdn.example/a.mkv' },
        ],
      })
    );
  });
  upstreamDown = http.createServer((req, res) => {
    res.statusCode = 500;
    res.end('boom');
  });
  torrServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://ts');
    if (req.method === 'POST' && u.pathname === '/settings') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { action, sets } = JSON.parse(body);
        if (action === 'get') return res.end(JSON.stringify({ CacheSize: 1, ConnectionsLimit: 25, UseDisk: false, TorrentDisconnectTimeout: 30 }));
        seen.settings = sets;
        res.end();
      });
      return;
    }
    if (u.searchParams.get('link') === DEAD) {
      res.statusCode = 500;
      return res.end('{"error":"torrent connection timeout"}');
    }
    if (u.searchParams.has('stat')) {
      seen.stats.push(u.searchParams.get('link'));
      return res.end(JSON.stringify({ file_stats: FILES }));
    }
    if (u.searchParams.get('link') === SLOW) {
      // A long file still downloading: the body never ends on its own.
      res.on('close', () => (seen.slowClosed = true));
      res.writeHead(200, { 'content-length': 1e9 });
      return res.write(Buffer.alloc(65536));
    }
    if (u.searchParams.has('play')) {
      seen.plays.push({ method: req.method, path: u.pathname, link: u.searchParams.get('link'), index: u.searchParams.get('index'), range: req.headers.range });
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : VIDEO.length - 1;
      res.writeHead(m ? 206 : 200, {
        'content-type': 'video/x-matroska',
        'content-length': end - start + 1,
        'accept-ranges': 'bytes',
        ...(m && { 'content-range': `bytes ${start}-${end}/${VIDEO.length}` }),
        'x-not-forwarded': 'yes',
      });
      return res.end(req.method === 'HEAD' ? undefined : VIDEO.subarray(start, end + 1));
    }
    res.statusCode = 404;
    res.end();
  });
  const up = await listen(upstream);
  const down = await listen(upstreamDown);
  const ts = await listen(torrServer);
  bridge = createBridge({ upstreams: [`${up}/conf=1`, down], publicUrl: 'http://bridge.lan:8099', torrServerUrl: ts });
  bridgeUrl = await listen(bridge);
});

after(() => {
  for (const s of [upstream, upstreamDown, torrServer, bridge]) s.closeAllConnections?.(), s.close();
});

test('manifest offers streams for movies and series', async () => {
  const res = await fetch(`${bridgeUrl}/manifest.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const m = await res.json();
  assert.deepEqual(m.resources, ['stream']);
  assert.deepEqual(m.types, ['movie', 'series']);
  assert.equal(m.idPrefixes, undefined);
});

test('stream request asks every upstream and returns only rewritten torrents', async () => {
  const res = await fetch(`${bridgeUrl}/stream/series/tt1234567%3A1%3A2.json`);
  assert.equal(res.status, 200);
  const { streams } = await res.json();
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, `http://bridge.lan:8099/play/${HASH}/3/zz-Show.S01E03.mkv`);
  assert.equal(streams[0].infoHash, undefined);
});

test('unknown paths are 404', async () => {
  assert.equal((await fetch(`${bridgeUrl}/stream/series/a/b.json`)).status, 404);
  assert.equal((await fetch(`${bridgeUrl}/play/${HASH}`)).status, 404);
});

test('play streams the named file from TorrServer and passes Range through', async () => {
  seen.plays.length = 0;
  const res = await fetch(`${bridgeUrl}/play/${HASH}/3/zz-Show.S01E03.mkv`, { headers: { range: 'bytes=100-199' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 100-199/${VIDEO.length}`);
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('content-type'), 'video/x-matroska');
  assert.equal(res.headers.get('x-not-forwarded'), null);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), VIDEO.subarray(100, 200));
  assert.deepEqual(seen.plays, [
    { method: 'GET', path: '/stream/zz-Show.S01E03.mkv', link: HASH, index: '4', range: 'bytes=100-199' },
  ]);
});

test('play gives the named episode of a torrent, and never another one', async () => {
  seen.plays.length = 0;
  const get = async (episode) => {
    const res = await fetch(`${bridgeUrl}/play/${HASH}/0/Show.S01?episode=${episode}`);
    await res.arrayBuffer();
    return res.status;
  };
  assert.deepEqual([await get('1x3'), await get('1x9')], [200, 404]);
  assert.deepEqual(seen.plays.map((p) => p.index), ['4']);
});

test('play hands TorrServer the trackers from the URL as a magnet link', async () => {
  seen.plays.length = 0;
  seen.stats.length = 0;
  const tr = ['udp://a.example:80/announce', 'http://b.example/ann?magnet'];
  const query = [...tr, 'file:///etc/passwd'].map((t) => `tr=${encodeURIComponent(t)}`).join('&');
  const res = await fetch(`${bridgeUrl}/play/${HASH}/3/zz-Show.S01E03.mkv?${query}`);
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  const magnet = `magnet:?xt=urn:btih:${HASH}&tr=${encodeURIComponent(tr[0])}&tr=${encodeURIComponent(tr[1])}`;
  assert.deepEqual(seen.stats, [magnet]);
  assert.equal(seen.plays[0].link, magnet);
  assert.equal(seen.plays[0].index, '4');
});

test('play answers HEAD with the headers only', async () => {
  const res = await fetch(`${bridgeUrl}/play/${HASH}/-1`, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(VIDEO.length));
  assert.equal(seen.plays.at(-1).method, 'HEAD');
  assert.equal(seen.plays.at(-1).index, '2');
});

test('play reports a torrent without peers as a gateway timeout', async () => {
  const res = await fetch(`${bridgeUrl}/play/${DEAD}/0/x.mkv`);
  assert.equal(res.status, 504);
});

test('play stops reading from TorrServer when the client goes away', async () => {
  const client = new AbortController();
  const res = await fetch(`${bridgeUrl}/play/${SLOW}/0`, { signal: client.signal });
  await res.body.getReader().read();
  client.abort();
  for (let i = 0; i < 100 && !seen.slowClosed; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.slowClosed, true);
});

test('play tells an unreachable TorrServer apart from a torrent without peers', async () => {
  const lonely = createBridge({ upstreams: [], publicUrl: PUBLIC, torrServerUrl: 'http://127.0.0.1:1' });
  const url = await listen(lonely);
  try {
    const res = await fetch(`${url}/play/${HASH}/0`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /TorrServer/);
  } finally {
    lonely.close();
  }
});

test('applyTorrServerSettings changes only the given settings', async () => {
  await applyTorrServerSettings(`http://127.0.0.1:${torrServer.address().port}`, { CacheSize: 7, TorrentDisconnectTimeout: 60 });
  assert.deepEqual(seen.settings, { CacheSize: 7, ConnectionsLimit: 25, UseDisk: false, TorrentDisconnectTimeout: 60 });
});

test('readConfig takes the languages of the profiles and refuses one AIOStreams does not use', () => {
  const env = {
    UPSTREAM_ADDONS: 'https://a.example',
    PUBLIC_URL: PUBLIC,
    SEERR_URL: 'http://s.example',
    SEERR_API_KEY: 'k',
    AIOSTREAMS_URL: 'http://a.example/stremio/01234567-89ab-cdef-0123-456789abcdef/x/manifest.json',
    DOWNLOAD_DIR: '/x',
  };
  const languages = (value) => readConfig({ ...env, PROFILE_LANGUAGES: value }).downloads.profileLanguages;
  assert.deepEqual(languages(''), ['Spanish', 'Latino', 'English']);
  assert.deepEqual(languages('French, Dual Audio,French,'), ['French', 'Dual Audio']);
  assert.throws(() => languages('Spanish,Klingon'), /PROFILE_LANGUAGES: .*Klingon/);
});
