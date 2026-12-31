import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = new URL('..', import.meta.url).pathname;

// install.sh as root on a systemd machine, with id, useradd and systemctl stubbed and every
// path in a temporary directory.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'install-test-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('id', '[ "$1" = -u ] && echo 0 || exit 1');
  stub('useradd', `echo "useradd $*" >> ${dir}/calls`);
  stub('getent', 'exit 0');
  stub('install', `echo "install $*" >> ${dir}/calls`);
  stub('systemctl', `echo "systemctl $*" >> ${dir}/calls`);
  // The layout of GitHub's archive of a branch: everything under one top folder.
  const source = join(dir, 'main.tar.gz');
  execFileSync('tar', ['-czf', source, '--transform', 's,^,aiostreams-p2p-bridge-main/,', 'package.json', 'src'], { cwd: repo });
  const app = join(dir, 'opt');
  mkdirSync(app);
  writeFileSync(join(app, 'torrserver.version'), 'MatriX.152\n'); // skips the TorrServer download
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    SOURCE: `file://${source}`,
    APP: app,
    ENV_FILE: join(dir, 'bridge.env'),
    UNIT_DIR: dir,
    NODE: process.execPath,
  };
  const run = () => execFileSync('bash', [join(repo, 'install.sh')], { env, encoding: 'utf8' });
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  return { dir, app, env, run, read };
}

test('install.sh installs the bridge and both services, listening on localhost only', () => {
  const { dir, app, run, read } = setup();
  run();
  assert.ok(existsSync(join(app, 'src', 'bridge.js')));
  assert.ok(existsSync(join(app, 'package.json')));

  const settings = read('bridge.env');
  assert.match(settings, /^UPSTREAM_ADDONS=https:\/\/torrentio\.strem\.fun\/manifest\.json$/m);
  assert.match(settings, /^PUBLIC_URL=http:\/\/127\.0\.0\.1:8099$/m);
  assert.match(settings, /^HOST=127\.0\.0\.1$/m);
  assert.match(settings, /^TORRSERVER_URL=http:\/\/127\.0\.0\.1:8090$/m);

  assert.match(settings, /^SEERR_URL=$/m);
  assert.match(settings, /^MAX_MOVIE_GB=120$/m);
  assert.match(settings, /^PAGE_PORT=8098$/m);
  assert.match(settings, /^PAGE_PASSWORD=[0-9a-f]{24}$/m);
  assert.match(settings, /^PROFILE_LANGUAGES=Spanish,Latino,English$/m);
  assert.match(settings, /^MAX_EPISODE_GB=20$/m);
  assert.equal(statSync(join(dir, 'bridge.env')).mode & 0o777, 0o600);

  const ts = read('aiostreams-p2p-torrserver.service');
  assert.match(ts, new RegExp(`^ExecStart=${app}/torrserver --ip 127\\.0\\.0\\.1 --port 8090 --path /var/lib/aiostreams-p2p-torrserver$`, 'm'));
  assert.match(ts, /^User=aiostreams-p2p$/m);
  const bridge = read('aiostreams-p2p-bridge.service');
  assert.match(bridge, new RegExp(`^ExecStart=${process.execPath} ${app}/src/index\\.js$`, 'm'));
  assert.match(bridge, /^EnvironmentFile=.*bridge\.env$/m);
  assert.match(bridge, /^User=aiostreams-p2p$/m);

  const calls = read('calls');
  assert.match(calls, /^useradd --system .*aiostreams-p2p$/m);
  assert.match(calls, /^install -d -o aiostreams-p2p -g jellyfin -m 2775 \/var\/lib\/aiostreams-p2p-movies$/m);
  assert.match(calls, /^install -d -o aiostreams-p2p -g jellyfin -m 2775 \/var\/lib\/aiostreams-p2p-series$/m);
  assert.match(calls, /^systemctl enable aiostreams-p2p-torrserver aiostreams-p2p-bridge$/m);
  assert.match(calls, /^systemctl restart aiostreams-p2p-torrserver aiostreams-p2p-bridge$/m);
});

test('install.sh run again updates the code and keeps the settings', () => {
  const { dir, app, run, read } = setup();
  run();
  writeFileSync(join(dir, 'bridge.env'), 'UPSTREAM_ADDONS=https://mine.example/manifest.json\n');
  writeFileSync(join(app, 'src', 'stale.js'), '');
  run();
  const settings = read('bridge.env');
  assert.match(settings, /^UPSTREAM_ADDONS=https:\/\/mine\.example\/manifest\.json\n/);
  assert.match(settings, /^DOWNLOAD_DIR=/m, 'settings added since are appended');
  assert.match(settings, /^SERIES_DIR=\/var\/lib\/aiostreams-p2p-series$/m);
  run();
  assert.equal(read('bridge.env'), settings);
  assert.ok(!existsSync(join(app, 'src', 'stale.js')), 'old sources are replaced, not merged');
});

test('install.sh adds the page to settings that already have the downloads and shows its password', () => {
  const { dir, run, read } = setup();
  writeFileSync(join(dir, 'bridge.env'), 'PUBLIC_URL=http://127.0.0.1:8099\nDOWNLOAD_DIR=\nMAX_MOVIE_GB=15\n');
  const output = run();
  const settings = read('bridge.env');
  assert.match(settings, /^MAX_MOVIE_GB=15$/m, 'a chosen limit stays');
  const [, password] = /^PAGE_PASSWORD=(.+)$/m.exec(settings);
  assert.ok(output.includes(password));
});

test('install.sh leaves the code readable by the service user under a strict root umask', () => {
  const { app, env } = setup();
  execFileSync('bash', ['-c', 'umask 077 && exec bash "$0"', join(repo, 'install.sh')], { env, stdio: 'pipe' });
  for (const path of ['src', 'src/bridge.js', 'package.json']) {
    assert.equal(statSync(join(app, path)).mode & 0o004, 0o004, `${path} is readable by others`);
  }
});

test('install.sh refuses to run without root or without Node.js 22+', () => {
  const { env } = setup();
  const fails = (extra, message) =>
    assert.throws(
      () => execFileSync('bash', [join(repo, 'install.sh')], { env: { ...env, ...extra }, stdio: 'pipe' }),
      (err) => message.test(err.stderr)
    );
  fails({ PATH: process.env.PATH }, /run this as root/); // the real id: not root
  fails({ NODE: '/nonexistent/node' }, /Node\.js 22 or newer not found/);
  fails({ NODE: join(repo, 'test', 'fixtures', 'node18') }, /Node\.js 22 or newer needed/);
});
