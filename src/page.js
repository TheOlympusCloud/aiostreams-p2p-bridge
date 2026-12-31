import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { LANGUAGES, RESOLUTIONS, profileName } from './choices.js';
import { reason } from './downloads.js';
import { answerRadarr } from './radarr.js';
import { episodeCode, parseKey, seasonKey } from './series.js';
import { answerSonarr } from './sonarr.js';

const MAX_BODY_BYTES = 10_000;
const RADARR = '/api/v3';
const SONARR = '/series/api/v3'; // Seerr's URL Base for it is /series

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ENTITIES[c]);

function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { max-width: 70rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .5rem; border-bottom: 1px solid #8884; overflow-wrap: anywhere; }
</style>
<h1>${escape(title)}</h1>
${body}
</html>
`;
}

function select(name, label, values, current) {
  const options = values.map((v) => `<option${v === current ? ' selected' : ''}>${v}</option>`).join('');
  return `<label>${label} <select name="${name}"><option value="">Any</option>${options}</select></label>`;
}

const table = (heads, rows) => `<table><tr>${heads.map((h) => `<th>${h}</th>`).join('')}</tr>\n${rows.join('\n')}</table>`;
const row = (cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;

function startPage({ language, resolution, manual, profiles }, movies, series, error) {
  const choice = (tmdbId) => (manual[tmdbId] ? 'By hand' : profiles[tmdbId] ? profileName(profiles[tmdbId]) : 'Automatic');
  const movieRows = movies.map((m) => row([`<a href="/movie/${m.tmdbId}">${escape(m.title)}</a>`, escape(choice(m.tmdbId)), escape(m.status)]));
  const seasonState = ({ season, episodes, error }) =>
    `Season ${season}: ${error ?? `${episodes.filter((e) => e.downloaded).length} of ${episodes.length} episodes downloaded`}`;
  const seriesRows = series.map((s) => row([`<a href="/series/${s.tvdbId}">${escape(s.title)}</a>`, s.seasons.map((x) => escape(seasonState(x))).join('<br>')]));
  const list = [
    movies.length && table(['Movie', 'Torrent', 'State'], movieRows),
    series.length && table(['Series', 'State'], seriesRows),
  ].filter(Boolean);
  return layout(
    'Requested downloads',
    `<form method="post" action="/">
<p>Automatic downloads take the fastest torrent with:</p>
<p>${select('language', 'Language', LANGUAGES, language)} ${select('resolution', 'Resolution', RESOLUTIONS, resolution)} <button>Save</button></p>
<p>With "Any" for both, they take the first torrent that works, in AIOStreams' order. What was requested with a quality profile in Seerr follows that profile instead.</p>
</form>
${error ? `<p role="alert">${escape(error)}</p>` : list.join('\n') || '<p>Nothing is requested.</p>'}`
  );
}

function seriesPage({ tvdbId, title, seasons }, downloader) {
  const torrent = (key) => {
    const chosen = downloader.chosen(key);
    if (!chosen) return 'Automatic';
    return chosen.from === key ? 'By hand' : `By hand, for ${episodeCode(parseKey(chosen.from))}`;
  };
  const tables = seasons.map(({ season, profile, episodes, error }) => {
    const rows = episodes.map((e) =>
      row([`<a href="/series/${tvdbId}/${season}x${e.episode}">${e.episode}. ${escape(e.name || 'Episode')}</a>`, escape(torrent(e.key)), escape(e.status)])
    );
    return `<h2>Season ${season}</h2>
${profile ? `<p>Requested with ${escape(profileName(profile))}.</p>` : ''}
${error ? `<p role="alert">${escape(error)}</p>` : table(['Episode', 'Torrent', 'State'], rows)}`;
  });
  return layout(title, `<p><a href="/">All downloads</a></p>\n${tables.join('\n')}`);
}

/** The torrents of a movie or an episode. */
function torrentsPage(video, torrents, chosen, limit, error) {
  const button = (t) => {
    if (video.downloaded) return '';
    if (t.size > limit.bytes) return `Larger than ${limit.setting}`;
    if (t.part === chosen?.part) return 'Chosen';
    return `<button name="torrent" value="${escape(t.part)}">Download this</button>`;
  };
  const rows = torrents.map((t) => {
    const cells = [
      t.filename ?? t.hash,
      t.languages.join(', ') || 'Unknown',
      t.resolution ?? 'Unknown',
      t.size ? `${(t.size / 1e9).toFixed(1)} GB` : 'Unknown',
      t.seeders ?? 'Unknown',
      t.speed === undefined ? 'Not tested' : t.speed ? `${(t.speed / 1e6).toFixed(1)} MB/s` : 'No data',
    ];
    return row([...cells.map(escape), button(t)]);
  });
  const heads = ['File', 'Language', 'Resolution', 'Size', 'Seeders', 'Speed', ''];
  const list = rows.length ? table(heads, rows) : '<p>AIOStreams found no torrents.</p>';
  const from = chosen && chosen.from !== video.key && episodeCode(parseKey(chosen.from));
  return layout(
    video.title,
    `<p><a href="${video.back}">${escape(video.backText)}</a></p>
<p>${escape(video.status)}</p>
<form method="post">
${chosen && !from && !video.downloaded ? `<p>Chosen by hand: ${escape(chosen.filename ?? chosen.hash)} <button name="torrent" value="">Back to automatic</button></p>` : ''}
${from ? `<p>Uses the torrent chosen for ${from} if it has this episode. Choose another one here, or go back to automatic there.</p>` : ''}
${parseKey(video.key) && !video.downloaded ? '<p>A torrent you choose is also used for the later episodes of this season that are in it.</p>' : ''}
${error ? `<p role="alert">${escape(error)}</p>` : list}
</form>`
  );
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) return null;
  }
  return body;
}

/** The page to choose torrents on: open to the network, so everything needs the password. */
export function createPage({ downloads }, downloader) {
  const { pagePassword } = downloads;
  const digest = (text) => createHash('sha256').update(text).digest();
  const isPassword = (text) => timingSafeEqual(digest(text), digest(pagePassword));
  const allowed = ({ authorization = '' }) => {
    const [scheme, value = ''] = authorization.split(' ');
    const password = Buffer.from(value, 'base64').toString().replace(/^[^:]*:/, '');
    return scheme === 'Basic' && isPassword(password);
  };
  // Browsers send the password along with a form on any website, so a change must come from this page.
  const fromThisPage = ({ origin, host }) => URL.canParse(origin) && new URL(origin).host === host;

  /** The requested movie or episode a path is about; undefined when it is not requested. */
  const find = async (path) => {
    const tmdbId = Number(/^\/movie\/(\d+)$/.exec(path)?.[1]);
    if (tmdbId) {
      const movie = (await downloader.list()).find((m) => m.tmdbId === tmdbId);
      return movie && { ...movie, key: tmdbId, back: '/', backText: 'All downloads' };
    }
    const [tvdbId, season, episode] = /^\/series\/(\d+)\/(\d+)x(\d+)$/.exec(path).slice(1).map(Number);
    const series = (await downloader.series()).find((s) => s.tvdbId === tvdbId);
    const key = `${seasonKey(tvdbId, season)}e${episode}`;
    const found = series?.seasons.find((s) => s.season === season)?.episodes.find((e) => e.key === key);
    return found && { ...found, title: `${series.title} ${episodeCode({ season, episode })}`, back: `/series/${tvdbId}`, backText: series.title };
  };

  return http.createServer(async (req, res) => {
    const send = (status, html, headers) => res.writeHead(status, { ...HEADERS, ...headers }).end(html);
    const refuse = (status, message, headers) => send(status, layout('Not possible', `<p>${escape(message)}</p>`), headers);
    try {
      const { pathname: path, searchParams } = new URL(req.url, 'http://page');
      const servers = [[RADARR, answerRadarr], ...(downloads.seriesDir ? [[SONARR, answerSonarr]] : [])];
      const [base, answer] = servers.find(([prefix]) => path.startsWith(`${prefix}/`)) ?? [];
      if (answer) {
        const json = (status, body) => send(status, JSON.stringify(body), { 'content-type': 'application/json' });
        if (!isPassword(searchParams.get('apikey') ?? '')) return json(401, { message: 'The API key is PAGE_PASSWORD in the settings.' });
        const body = await readBody(req);
        if (body === null) return json(413, { message: 'Too large' });
        return json(...(await answer(req.method, path.slice(base.length), searchParams.get('term'), body, downloads, downloader)));
      }
      if (!allowed(req.headers)) return refuse(401, 'The password is PAGE_PASSWORD in the settings.', { 'www-authenticate': 'Basic realm="Requested downloads"' });
      // Seerr puts its URL Base before the link when the server has no external URL.
      const twice = /^\/series(\/series\/\d+)$/.exec(path)?.[1];
      if (twice) return send(302, '', { location: twice });
      const tvdbId = Number(/^\/series\/(\d+)$/.exec(path)?.[1]);
      const isVideo = /^\/(movie\/\d+|series\/\d+\/\d+x\d+)$/.test(path);
      if (path !== '/' && !tvdbId && !isVideo) return refuse(404, 'This page does not exist.');
      if (!['GET', 'POST'].includes(req.method)) return refuse(405, 'Only GET and POST work here.');

      let form;
      if (req.method === 'POST') {
        if (!fromThisPage(req.headers)) return refuse(403, 'This change did not come from this page.');
        const body = await readBody(req);
        if (body === null) return refuse(413, 'The form is too large.');
        form = new URLSearchParams(body);
      }

      if (path === '/' && form) {
        const [language, resolution] = [form.get('language'), form.get('resolution')];
        if (!['', ...LANGUAGES].includes(language) || !['', ...RESOLUTIONS].includes(resolution)) return refuse(400, 'Unknown language or resolution.');
        downloader.setPreferences({ language, resolution });
        return send(303, '', { location: '/' });
      }
      if (path === '/') {
        const [[movies, series], error] = await Promise.all([downloader.list(), downloader.series()]).then((lists) => [lists], (err) => [[[], []], reason(err)]);
        return send(200, startPage(downloader.choices, movies, series, error));
      }
      if (tvdbId) {
        if (form) return refuse(405, 'Only GET works here.');
        const series = (await downloader.series()).find((s) => s.tvdbId === tvdbId);
        return series ? send(200, seriesPage(series, downloader)) : refuse(404, 'This series is not requested.');
      }

      const video = await find(path);
      if (!video) return refuse(404, 'This movie or episode is not requested.');
      const { key } = video;
      if (form?.get('torrent') === '') {
        downloader.choose(key, null);
        return send(303, '', { location: path });
      }
      const limit = downloader.limit(key);
      const [torrents, error] = await downloader.torrents(key).then((list) => [list], (err) => [[], reason(err)]);
      if (form) {
        const torrent = torrents.find((t) => t.part === form.get('torrent') && !(t.size > limit.bytes));
        if (!torrent || video.downloaded) return refuse(400, error ?? 'This torrent cannot be downloaded (any more). Go back and choose another one.');
        downloader.choose(key, torrent);
        return send(303, '', { location: path });
      }
      send(200, torrentsPage(video, torrents, downloader.chosen(key), limit, error));
    } catch (err) {
      console.error(`page: ${reason(err)}`);
      if (!res.headersSent) refuse(502, reason(err));
    }
  });
}
