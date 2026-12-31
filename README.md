# aiostreams-p2p-bridge

Plays torrent results from AIOStreams in Jellyfin (Gelato plugin) without a debrid service.

Gelato only plays streams with an HTTP link, and Stremio torrent addons only return an info hash.
This bridge is a small Stremio addon that asks your torrent addons (Torrentio, …) for results and
gives each torrent back as an HTTP link. When Jellyfin opens that link, the bridge has
[TorrServer](https://github.com/YouROK/TorrServer) download the file on demand and streams it,
with seeking (HTTP Range).

```
Jellyfin + Gelato ──▶ AIOStreams ──▶ P2P bridge ──▶ Torrentio (torrent results)
        │                                ▲
        └── plays http://<server>:8099/play/<hash>/… ──▶ bridge ──▶ TorrServer ──▶ peers
```

Clients never see these links: Gelato always streams through the Jellyfin server.

It can also download the movies and series you request in Seerr, so they play from disk: see
[Download requested movies and series](#5-download-requested-movies-and-series-optional).

## Deploy (about 15 minutes)

You need Jellyfin 12 with Gelato and AIOStreams already working (searching and opening titles in
Jellyfin works; only playback of torrents fails).

### 1a. Install without Docker (one command)

On the machine or LXC container that runs Jellyfin and AIOStreams, which needs systemd and
Node.js 22 or newer (AIOStreams already needs Node.js 24), run as root:

```sh
curl -fsSL https://raw.githubusercontent.com/TheOlympusCloud/aiostreams-p2p-bridge/main/install.sh | sudo bash
```

Already in a root shell (usual in an LXC container, which often has no `sudo`)? Leave out `sudo`.

It installs the bridge and TorrServer in `/opt/aiostreams-p2p-bridge` as two systemd services
(`aiostreams-p2p-bridge`, `aiostreams-p2p-torrserver`). Both start at boot, restart if they crash,
run as their own `aiostreams-p2p` user, and listen on `127.0.0.1` only, since Jellyfin and AIOStreams
are on the same machine. It ends with `Done. In AIOStreams, add http://127.0.0.1:8099/manifest.json
as a custom addon.`

The settings are in `/etc/aiostreams-p2p-bridge.env`. They work as they are, with Torrentio's
default providers. To choose Torrentio's providers, languages and qualities, open
<https://torrentio.strem.fun/configure> (**no debrid service**), copy the manifest URL into
`UPSTREAM_ADDONS` and run `systemctl restart aiostreams-p2p-bridge`.

Check it with Sintel (a Creative Commons film) as the test title; the list depends on your addon:

```sh
curl http://127.0.0.1:8099/stream/movie/tt1727587.json   # streams with "url": "http://127.0.0.1:8099/play/…"
```

- **Update:** run the same command again. It keeps your settings.
- **Logs:** `journalctl -u aiostreams-p2p-bridge -u aiostreams-p2p-torrserver -f`
- **Uninstall:**
  ```sh
  systemctl disable --now aiostreams-p2p-bridge aiostreams-p2p-torrserver
  # Downloads stay in /var/lib/aiostreams-p2p-movies and -series (DOWNLOAD_DIR, SERIES_DIR); delete them yourself.
  rm -r /opt/aiostreams-p2p-bridge /etc/aiostreams-p2p-bridge.env /etc/systemd/system/aiostreams-p2p-*.service /var/lib/aiostreams-p2p-torrserver
  systemctl daemon-reload && userdel aiostreams-p2p
  ```

Then continue with step 2.

### 1b. Or run it with Docker Compose

```sh
git clone https://github.com/TheOlympusCloud/aiostreams-p2p-bridge.git
cd aiostreams-p2p-bridge
cp .env.example .env
```

Edit `.env`:

- `UPSTREAM_ADDONS`: the manifest URL of your torrent addon. For Torrentio, open
  <https://torrentio.strem.fun/configure>, pick providers, languages and qualities, **no debrid
  service**, and copy the manifest URL (ends in `/manifest.json`; the `stremio://` link behind **Install** works too). Several
  addons: separate the URLs with commas.
- `PUBLIC_URL`: `http://<server LAN IP>:8099`, e.g. `http://192.168.1.10:8099`. Jellyfin and
  AIOStreams must both reach this address, so don't use `localhost` unless both run with host
  networking.
- Leave the TorrServer settings at their defaults for now (see [TorrServer settings](#torrserver-settings)).

```sh
docker compose up -d --build
docker compose logs bridge     # expect "TorrServer settings applied"
```

Check it from the server, with Sintel (a Creative Commons film) as the test title:

```sh
curl http://192.168.1.10:8099/manifest.json
curl http://192.168.1.10:8099/stream/movie/tt1727587.json   # a list of streams with "url": "http://…/play/…"
```

The list depends on your addon; an empty `{"streams":[]}` means the addon had nothing (check
`docker compose logs bridge`). Then check that Jellyfin can reach the bridge
(`jellyfin` is your Jellyfin container's name):

```sh
docker exec jellyfin curl -sI http://192.168.1.10:8099/manifest.json   # HTTP/1.1 200 OK
```

### 2. Add the bridge to AIOStreams

1. Open your AIOStreams web UI and sign in to your config.
2. **Addons → Marketplace**: find **Custom** and add it with
   - Name: `P2P Bridge`
   - Manifest URL: `http://127.0.0.1:8099/manifest.json` with the installer; with Docker, your
     `PUBLIC_URL` + `/manifest.json`, e.g. `http://192.168.1.10:8099/manifest.json`
   - Timeout: `10000` ms (the bridge waits up to 8 s for its upstream addons)
3. In **My Addons**, move `P2P Bridge` above your torrent addons (Torrentio, …).
4. Keep your torrent addons if Stremio still uses this config: Gelato ignores their torrent results and
   AIOStreams deduplicates HTTP and torrent results separately, so they don't push the bridge's
   streams out. If nothing else uses them, remove them.
5. If the **Proxy** menu is enabled, leave `P2P Bridge` out of **Proxied Addons**. In
   **Filters → Stream Types**, make sure HTTP isn't excluded.
6. **Save**.

### 3. Gelato settings

Jellyfin **Dashboard → Plugins → Gelato → Playback → Streams**:

- **Allow streams from the local network**: on (the default). The bridge's links point at this
  machine or your LAN, and Gelato drops them when this is off.
- **Try the next stream when one doesn't start**: **off**. It gives a stream 5 seconds to send its
  first bytes; a torrent that is still finding peers misses that, and Gelato then skips it.
- **Probe streams before playback**: on. Opening a title's page then already starts its torrent.

Gelato keeps a title's stream list for an hour. To pick up the bridge's streams now, run
**Dashboard → Scheduled Tasks → Gelato Maintenance → Purge streams** once: it removes the cached stream
versions (not your titles or watch history), and each title gets a fresh list the next time you
open it.

### 4. Play

Open a movie or episode page in Jellyfin, wait a few seconds for the versions to appear, then play.
The first start of a torrent takes from a few seconds to about a minute (see limitations).

### 5. Download requested movies and series (optional)

Request a movie or seasons of a series in Seerr (or Jellyseerr or Overseerr, which have the same API)
and the bridge downloads the whole file, from the torrents AIOStreams finds. You choose the torrent
yourself, or set a language and a resolution and get the fastest one. It needs no Radarr or Sonarr and
no other torrent client: TorrServer does the download. With four movies at once, TorrServer used up to
1.5 GB of memory in tests, so keep about 2 GB free.

1. Fill in these lines in `/etc/aiostreams-p2p-bridge.env` (Docker: `.env`):
   - `SEERR_URL`: e.g. `http://127.0.0.1:5055` (Docker: the server's LAN IP instead of `127.0.0.1`)
   - `SEERR_API_KEY`: in Seerr, **Settings → General → API Key**
   - `AIOSTREAMS_URL`: the manifest URL of your AIOStreams config
     (`http://…/stremio/<id>/<password>/manifest.json`). It contains your password, so keep it private.
     The bridge only sees torrents that this config's filters and limits let through, so a second
     config without filters gives you the most choice.
   - `PAGE_PASSWORD`: with the installer it is already there; with Docker, make one up.
2. `systemctl restart aiostreams-p2p-bridge`. The log says `Downloading requested movies to …`.
   With Docker, run `mkdir movies series && chown 1000:1000 movies series` first, then `docker compose up -d --build`.
3. In Jellyfin, add a separate **Movies** library with the folder `/var/lib/aiostreams-p2p-movies`
   (Docker: `./movies`) and a **Shows** library with `/var/lib/aiostreams-p2p-series` (Docker: `./series`).
4. In Seerr, **Settings → Jellyfin**, enable those libraries and not the ones with Gelato's titles. Seerr
   takes every title in an enabled library as available, and you couldn't request it. If you set up
   Gelato's own Seerr webhook, turn it off.

#### Choose the torrents

Open `http://<server IP>:8098`. The browser asks for a user name (anything) and `PAGE_PASSWORD`.

- **Automatic:** set a language and a resolution. For each request the bridge takes the torrents that
  have both, tests the four with the most seeders at the same time for 10 seconds (at most about 100 MB
  each), and downloads the fastest. If that would take more than half an hour, it tests the others
  meanwhile and switches when one would finish sooner. When a download drops under a quarter of its
  measured speed for 10 minutes (less when it shares the line with others), it tests again. If no torrent
  matches, it downloads nothing and the page says so. With "Any" for both, it takes AIOStreams' order
  without a test.
- **By hand:** open a movie and press **Download this** next to a torrent. That stops a running download
  of the movie, removes its partial file and goes before other waiting movies. The bridge never swaps a
  torrent you chose; **Back to automatic** undoes it.
- **Series:** open a series and then an episode. A torrent you choose there is also used for the later
  episodes of that season that are in it.

#### Choose the language and resolution in Seerr

Seerr's request window can show a list such as "Spanish, 1080p". The bridge plays the part of a Radarr
server for this; you need no Radarr. In Seerr, **Settings → Services → Add Radarr Server**:

1. Turn on **Default Server** and give it any name.
2. **Hostname** `127.0.0.1` when Seerr runs on the same machine, otherwise the bridge's IP. **Port** `8098`,
   no SSL. **API Key**: your `PAGE_PASSWORD`.
3. Press **Test**. Then choose the **Quality Profile** that is selected when you don't pick one, the only
   **Root Folder**, and any **Minimum Availability**.
4. **External URL**: `http://<server IP>:8098`, so links from Seerr open in your browser.
5. Leave **Enable Scan** and **Tag Requests** off: the bridge supports neither, and with Tag Requests
   every request fails.

When you request a movie, choose under **Advanced → Quality Profile**. The bridge downloads the fastest
torrent with that language and resolution, whatever the page's own setting says.

- Only admins and users with the **Advanced Requests** or **Manage Requests** permission see the list.
  The others get the default profile.
- `PROFILE_LANGUAGES` sets the languages, by the names on the bridge's page. Seerr shows a change after
  up to an hour.
- **Open in Radarr**, in Seerr's **Manage** panel of a movie, opens its list of torrents to pick one by hand.
- **Remove from Radarr**, in the same panel, deletes the downloaded movie from the disk.
- Seerr can't change the profile of an approved request. Choose a torrent by hand, or delete the request
  and make a new one.
- A request made while the bridge is down fails; press **Retry** in Seerr.

For series, add the bridge as a Sonarr server too: **Add Sonarr Server** with the same values, plus
**URL Base** `/series` and the **External URL** `http://<server IP>:8098` without it. Series requests need
this: without a Sonarr server Seerr can't offer the profiles.

#### Series

- The bridge downloads the seasons you request, episode by episode. Episodes that haven't aired yet follow
  after the date Seerr has for them, as soon as there is a torrent. A new season needs a new request.
- Seerr closes a season when Jellyfin has as many episodes as Seerr's list. Episodes added to that list
  later need a new request.
- To change the language or resolution, delete the request and make a new one. Running downloads start over;
  episodes that are complete stay as they are.
- The first episode picks the torrent as with movies. The next ones take the same torrent without a test
  when it contains them, such as a season pack, and otherwise get their own. Only the episodes' files are
  downloaded, and only when their names or the addon say they are the right ones.
- Episodes go to `Name (Year) [tvdbid-…]/Season 01/Name S01E01.mkv`.
- An episode you delete stays deleted while its season is still requested; choose a torrent by hand to get it
  again. **Remove from Sonarr** in Seerr deletes the whole series.
- Specials are left out. Anime follows the season numbers Seerr shows, so releases with one continuous count
  may not be found.

#### How it works

The bridge looks for approved requests every minute and downloads up to four files at the same time.
The others wait: first what has a torrent chosen by hand, then movies, then episodes. A file appears
in Jellyfin only when it is complete, and Seerr marks it available after its next Jellyfin scan.
Deleting a request in Seerr stops its downloads. An interrupted download continues where it stopped.
When a torrent stalls, its partial file is kept until another torrent has more data, so one movie can
briefly take the space of two. When no torrent works, the bridge searches again every hour.

| Setting | Default | |
|---|---|---|
| `DOWNLOAD_DIR` | `/var/lib/aiostreams-p2p-movies` | For another disk, change it and run the install command again, which creates the folder. A folder that already exists must be writable by the `aiostreams-p2p` user. |
| `SERIES_DIR` | `/var/lib/aiostreams-p2p-series` | The same for series. Without it, series requests are ignored. |
| `MAX_MOVIE_GB` | `120` | Larger torrents are skipped. |
| `MAX_EPISODE_GB` | `20` | The same for one episode; the size of a whole season doesn't matter. |
| `MIN_FREE_GB` | `20` | A download that would leave less free space than this doesn't start. What the running downloads still need counts as taken. |
| `PAGE_PORT` | `8098` | The port of the page. With Docker, change it in `docker-compose.yml` instead. |
| `PAGE_PASSWORD` | random | Without a password the page and the profiles in Seerr are off. |
| `PROFILE_LANGUAGES` | `Spanish,Latino,English` | The languages Seerr offers. |

Nothing is deleted automatically: delete a movie or an episode in Jellyfin or Seerr when you no
longer want it.

## TorrServer settings

The bridge applies these to TorrServer every time it starts, from `/etc/aiostreams-p2p-bridge.env`
(installer) or `.env` (Docker), so there's no need to open TorrServer's own web UI.

| Setting | Default | Recommendation |
|---|---|---|
| `CACHE_SIZE_MB` | `256` | RAM cache per torrent that is playing or downloading. 256 for 1080p; 512–1024 for 4K remuxes if the server has the RAM. |
| `CONNECTIONS_LIMIT` | `50` | Peer connections per torrent. Raise to 100 for 4K or slow swarms; lower to 25 on a weak upload line. |
| `DISCONNECT_TIMEOUT` | `60` | Seconds a torrent stays connected after the last reader leaves. Covers Jellyfin's probe-then-play gap and short pauses; 120–300 keeps long pauses warm at the cost of staying in the swarm longer. |

Settings the bridge leaves at TorrServer's defaults, on purpose:

- **Disk cache**: off. TorrServer keeps only a window around the playback position in RAM; nothing
  is written to disk, and the file is gone once the torrent disconnects.
- **Preload**: TorrServer's default (50 % of the cache). It only applies when a player asks
  TorrServer to preload; Jellyfin starts reading at once, which fills the cache the same way.
- **Read-ahead** (95 %): already right for streaming.

**Responsive mode** is on, as in TorrServer's defaults, until you set up downloads. Then the bridge
turns it off, so that only verified data is saved; starting a stream can take slightly longer.

TorrServer's data (settings, torrent list) lives in `/var/lib/aiostreams-p2p-torrserver`
(installer) or `./torrserver` (Docker). Its web UI has no login, so it only listens on `127.0.0.1`
(installer) or isn't published at all (Docker). To look at it with Docker, uncomment the `ports`
lines under `torrserver`; then open `http://127.0.0.1:8090` on the server itself.

## Known limitations

- **Start-up delay.** A torrent first needs its file list from peers, then the first pieces. On
  healthy swarms that's 2–10 s (Sintel and Big Buck Bunny: under 4 s to a full `ffprobe`); on slow
  ones up to a minute. If the Jellyfin player gives up, press play again: TorrServer keeps loading.
- **Dead swarms.** Old or niche releases may have no seeders. After 60 s the bridge answers
  `504` and playback fails; pick another version (Jellyfin's version picker lists all of them).
- **Seeking** works, but jumping to a part not downloaded yet waits for those pieces: a few seconds
  on a good swarm, longer on a weak one.
- **4K and transcoding.** A 4K remux needs 40–80 Mbit/s from the swarm, and transcoding 4K HDR is
  heavy for the server. Play 4K on a client that Direct Plays HEVC/HDR (Jellyfin on a 4K TV,
  Android TV, Swiftfin/Infuse), not in the browser.
- **Your home IP joins the swarm.** While something plays or a requested movie downloads,
  TorrServer downloads from and uploads to other peers with your IP, like Stremio does today.
  There's no VPN in this setup.
- **No incoming peer connections.** Unless you forward TorrServer's BitTorrent port on your router,
  only outgoing connections are used. That's fine for popular torrents; very small swarms may find
  fewer peers.
- **Season packs.** The bridge picks the file by the name the addon gives. Without a name it uses the
  addon's file index, which matches for the usual (sorted) torrents, and otherwise the largest file.
  Downloads of episodes are stricter, see [Series](#series).
- **Slow downloads can hold up the queue.** With four running, the next one waits. A torrent
  you chose by hand, or one taken in AIOStreams' order, is given up only after 5 minutes without data.
- **Languages come from the torrent's name.** Many English releases don't state a language. They don't
  match "English", but you can choose them by hand.
- **The speed test is a snapshot.** A download starts after 10 to 20 seconds of testing when one of the
  four most seeded torrents works. Four dead ones take up to a minute before the next four are tested.
- **The page is plain HTTP.** Use it on your own network; for access from outside, put it behind a
  reverse proxy with HTTPS.
- **No login on the bridge.** Anyone who can reach port 8099 can stream through it and make your
  server join swarms. The installer keeps it on `127.0.0.1`; with Docker, keep it on your LAN and
  don't put it behind a public reverse proxy.

## Troubleshooting

- `journalctl -u aiostreams-p2p-bridge -f` (installer) or `docker compose logs -f bridge`: upstream
  addon errors, torrents that got no metadata, and the progress of requested movies.
- `journalctl -u aiostreams-p2p-torrserver -f` or `docker compose logs -f torrserver`: TorrServer
  itself.
- Jellyfin **Dashboard → Logs**: lines with `Gelato`. `Invalid stream` or `P2P stream, skipping`
  means a stream reached Gelato without an HTTP link: check that the bridge is in AIOStreams and that
  its results show up for that title.

## Development

Node 22+ with no dependencies.

```sh
npm test                                   # unit tests, tests against fake addons/TorrServer, install.sh
UPSTREAM_ADDONS=https://… PUBLIC_URL=http://127.0.0.1:8099 TORRSERVER_URL=http://127.0.0.1:8090 npm start
```

Routes: `GET /manifest.json`, `GET /stream/<type>/<id>.json`, and `GET|HEAD /play/<infohash>/<fileIdx>/<file name>`, which proxies the file from TorrServer.
