#!/usr/bin/env bash
# Installs or updates the P2P bridge and TorrServer as systemd services, without Docker.
# Run it as root on the machine (or LXC container) that runs Jellyfin and AIOStreams:
#
#   curl -fsSL https://raw.githubusercontent.com/TheOlympusCloud/aiostreams-p2p-bridge/main/install.sh | sudo bash
#
# Running it again updates both and keeps your settings.
set -euo pipefail
# The service user reads what root installs, whatever umask root's shell has.
umask 022

SOURCE="${SOURCE:-https://github.com/TheOlympusCloud/aiostreams-p2p-bridge/archive/refs/heads/main.tar.gz}"
APP="${APP:-/opt/aiostreams-p2p-bridge}"
ENV_FILE="${ENV_FILE:-/etc/aiostreams-p2p-bridge.env}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
SERVICE_USER=aiostreams-p2p
TS_VERSION=MatriX.152
TS_STATE=/var/lib/aiostreams-p2p-torrserver

# The value of a setting in the settings file.
setting() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}

fail() {
  echo "error: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || fail "run this as root, e.g. with sudo"
command -v systemctl >/dev/null || fail "this needs a machine with systemd"
NODE="${NODE:-$(command -v node || true)}"
[ -x "$NODE" ] || fail "Node.js 22 or newer not found. Install it, or give its path: NODE=/path/to/node"
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ] || fail "Node.js 22 or newer needed, $NODE is $("$NODE" --version)"

case "$(uname -m)" in
  x86_64) ts_arch=amd64 ts_sha256=0bb8209079ce8a4babe0ff07f3b92cea01bfe93c8741ecdc1b62d6e250e457bb ;;
  aarch64) ts_arch=arm64 ts_sha256=4c4de4e0a3f3ecf7ad1efe233cf0287043e35381f1caa8a225dfa89a46c4b7d9 ;;
  *) fail "unsupported CPU: $(uname -m)" ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Installing the bridge in $APP"
curl -fsSL "$SOURCE" | tar -xz -C "$tmp" --strip-components=1
mkdir -p "$APP"
rm -rf "$APP/src"
cp -r "$tmp/src" "$tmp/package.json" "$APP/"

if [ "$(cat "$APP/torrserver.version" 2>/dev/null)" != "$TS_VERSION" ]; then
  echo "Downloading TorrServer $TS_VERSION"
  curl -fsSL -o "$tmp/torrserver" "https://github.com/YouROK/TorrServer/releases/download/$TS_VERSION/TorrServer-linux-$ts_arch"
  echo "$ts_sha256  $tmp/torrserver" | sha256sum -c --quiet || fail "the TorrServer download does not match its checksum"
  chmod 755 "$tmp/torrserver"
  # A rename, so a running TorrServer keeps its old file until the restart below.
  mv -f "$tmp/torrserver" "$APP/torrserver"
  echo "$TS_VERSION" >"$APP/torrserver.version"
fi

id "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"

if [ ! -f "$ENV_FILE" ]; then
  cat >"$ENV_FILE" <<'EOF'
# Settings of the AIOStreams P2P bridge. After a change: systemctl restart aiostreams-p2p-bridge

# Torrent addons the bridge asks, comma-separated manifest URLs, without debrid. To pick
# Torrentio's providers and languages: https://torrentio.strem.fun/configure, copy the URL.
UPSTREAM_ADDONS=https://torrentio.strem.fun/manifest.json

# Jellyfin and AIOStreams run on this machine, so the bridge only listens on localhost.
# If Jellyfin runs on another machine: HOST=0.0.0.0 and PUBLIC_URL=http://<this machine's IP>:8099
PUBLIC_URL=http://127.0.0.1:8099
HOST=127.0.0.1
PORT=8099
TORRSERVER_URL=http://127.0.0.1:8090

# Applied to TorrServer every time the bridge starts (see the README).
CACHE_SIZE_MB=256
CONNECTIONS_LIMIT=50
DISCONNECT_TIMEOUT=60
EOF
  echo "Wrote the settings to $ENV_FILE"
fi

# Settings files from before the downloads get them on an update.
if ! grep -q '^DOWNLOAD_DIR=' "$ENV_FILE"; then
  cat >>"$ENV_FILE" <<'EOF'

# Downloads the movies requested in Seerr (Jellyseerr, Overseerr) in full, with the torrents
# AIOStreams finds. Fill in the first three to turn it on (see the README).
SEERR_URL=
SEERR_API_KEY=
AIOSTREAMS_URL=
DOWNLOAD_DIR=/var/lib/aiostreams-p2p-movies
# Skip larger torrents, and downloads that would leave less free disk space than this.
MAX_MOVIE_GB=120
MIN_FREE_GB=20
EOF
fi
if ! grep -q '^PAGE_PASSWORD=' "$ENV_FILE"; then
  cat >>"$ENV_FILE" <<EOF

# The page to choose torrents, languages and resolutions on, open to your network. Any user name
# works with this password. Without a password the page is off.
PAGE_PORT=8098
PAGE_PASSWORD=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')
EOF
fi
if ! grep -q '^PROFILE_LANGUAGES=' "$ENV_FILE"; then
  cat >>"$ENV_FILE" <<'EOF'

# The languages Seerr offers as quality profiles, by the names on the page, comma-separated.
PROFILE_LANGUAGES=Spanish,Latino,English
EOF
fi
if ! grep -q '^SERIES_DIR=' "$ENV_FILE"; then
  cat >>"$ENV_FILE" <<'EOF'

# Where the series requested in Seerr go. Empty ignores series. Larger episodes are skipped.
SERIES_DIR=/var/lib/aiostreams-p2p-series
MAX_EPISODE_GB=20
EOF
fi
# It holds the Seerr API key and the AIOStreams URL with its password; systemd reads it as root.
chmod 600 "$ENV_FILE"

# Files in these folders get Jellyfin's group, so movies and episodes can be deleted from Jellyfin.
group="$SERVICE_USER"
if getent group jellyfin >/dev/null; then group=jellyfin; fi
for dir in "$(setting DOWNLOAD_DIR)" "$(setting SERIES_DIR)"; do
  if [ -n "$dir" ] && [ ! -d "$dir" ]; then install -d -o "$SERVICE_USER" -g "$group" -m 2775 "$dir"; fi
done

cat >"$UNIT_DIR/aiostreams-p2p-torrserver.service" <<EOF
[Unit]
Description=TorrServer for the AIOStreams P2P bridge
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
StateDirectory=${TS_STATE##*/}
ExecStart=$APP/torrserver --ip 127.0.0.1 --port 8090 --path $TS_STATE
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

cat >"$UNIT_DIR/aiostreams-p2p-bridge.service" <<EOF
[Unit]
Description=AIOStreams P2P bridge
After=network-online.target aiostreams-p2p-torrserver.service
Wants=network-online.target aiostreams-p2p-torrserver.service

[Service]
User=$SERVICE_USER
EnvironmentFile=$ENV_FILE
UMask=0002
ExecStart=$NODE $APP/src/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable aiostreams-p2p-torrserver aiostreams-p2p-bridge
systemctl restart aiostreams-p2p-torrserver aiostreams-p2p-bridge

sleep 2
if systemctl is-active --quiet aiostreams-p2p-bridge; then
  echo "Done. In AIOStreams, add $(setting PUBLIC_URL)/manifest.json as a custom addon."
  echo "Downloads of requested movies and series start once SEERR_URL, SEERR_API_KEY and AIOSTREAMS_URL are set in $ENV_FILE."
  echo "Then choose torrents on http://<this machine's IP>:$(setting PAGE_PORT) with the password $(setting PAGE_PASSWORD)"
else
  echo "The bridge did not start; see: journalctl -u aiostreams-p2p-bridge -n 50" >&2
  exit 1
fi
