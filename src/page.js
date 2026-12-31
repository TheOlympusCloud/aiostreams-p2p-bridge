import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';

// The names AIOStreams uses.
const LANGUAGES = ['English', 'Japanese', 'Chinese', 'Russian', 'Arabic', 'Portuguese', 'Spanish', 'Latino', 'French', 'German', 'Italian', 'Korean', 'Hindi', 'Bengali', 'Punjabi', 'Marathi', 'Gujarati', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Thai', 'Vietnamese', 'Indonesian', 'Turkish', 'Hebrew', 'Persian', 'Ukrainian', 'Greek', 'Lithuanian', 'Latvian', 'Estonian', 'Polish', 'Czech', 'Slovak', 'Hungarian', 'Romanian', 'Bulgarian', 'Serbian', 'Croatian', 'Slovenian', 'Dutch', 'Danish', 'Finnish', 'Swedish', 'Norwegian', 'Malay', 'Multi', 'Dual Audio', 'Dubbed', 'Original'];
const RESOLUTIONS = ['2160p', '1440p', '1080p', '720p', '576p', '480p'];
const MAX_FORM_BYTES = 10_000;

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ENTITIES[c]);
const reason = (err) => err.cause?.message ?? err.message;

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

function startPage({ language, resolution, manual }, movies, error) {
  const rows = movies
    .map((m) => `<tr><td><a href="/movie/${m.tmdbId}">${escape(m.title)}</a></td><td>${manual[m.tmdbId] ? 'By hand' : 'Automatic'}</td><td>${escape(m.status)}</td></tr>`)
    .join('\n');
  const list = rows ? `<table><tr><th>Movie</th><th>Torrent</th><th>State</th></tr>\n${rows}</table>` : '<p>No movies are requested.</p>';
  return layout(
    'Requested movies',
    `<form method="post" action="/">
<p>Automatic downloads take the fastest torrent with:</p>
<p>${select('language', 'Language', LANGUAGES, language)} ${select('resolution', 'Resolution', RESOLUTIONS, resolution)} <button>Save</button></p>
<p>With "Any" for both, they take the first torrent that works, in AIOStreams' order.</p>
</form>
${error ? `<p role="alert">${escape(error)}</p>` : list}`
  );
}

function moviePage(movie, torrents, chosen, maxBytes, error) {
  const button = (t) => {
    if (movie.downloaded) return '';
    if (t.size > maxBytes) return 'Larger than MAX_MOVIE_GB';
    if (t.part === chosen?.part) return 'Chosen';
    return `<button name="torrent" value="${escape(t.part)}">Download this</button>`;
  };
  const rows = torrents
    .map((t) => {
      const cells = [
        t.filename ?? t.hash,
        t.languages.join(', ') || 'Unknown',
        t.resolution ?? 'Unknown',
        t.size ? `${(t.size / 1e9).toFixed(1)} GB` : 'Unknown',
        t.seeders ?? 'Unknown',
        t.speed === undefined ? 'Not tested' : t.speed ? `${(t.speed / 1e6).toFixed(1)} MB/s` : 'No data',
      ];
      return `<tr>${cells.map((c) => `<td>${escape(c)}</td>`).join('')}<td>${button(t)}</td></tr>`;
    })
    .join('\n');
  const list = rows
    ? `<table><tr><th>File</th><th>Language</th><th>Resolution</th><th>Size</th><th>Seeders</th><th>Speed</th><th></th></tr>\n${rows}</table>`
    : '<p>AIOStreams found no torrents.</p>';
  return layout(
    movie.title,
    `<p><a href="/">All movies</a></p>
<p>${escape(movie.status)}</p>
<form method="post">
${chosen && !movie.downloaded ? `<p>Chosen by hand: ${escape(chosen.filename ?? chosen.hash)} <button name="torrent" value="">Back to automatic</button></p>` : ''}
${error ? `<p role="alert">${escape(error)}</p>` : list}
</form>`
  );
}

async function readForm(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_FORM_BYTES) return null;
  }
  return new URLSearchParams(body);
}

/** The page to choose torrents on: open to the network, so everything needs the password. */
export function createPage({ downloads: { pagePassword, maxBytes } }, downloader) {
  const digest = (text) => createHash('sha256').update(text).digest();
  const allowed = ({ authorization = '' }) => {
    const [scheme, value = ''] = authorization.split(' ');
    const password = Buffer.from(value, 'base64').toString().replace(/^[^:]*:/, '');
    return scheme === 'Basic' && timingSafeEqual(digest(password), digest(pagePassword));
  };
  // Browsers send the password along with a form on any website, so a change must come from this page.
  const fromThisPage = ({ origin, host }) => URL.canParse(origin) && new URL(origin).host === host;

  return http.createServer(async (req, res) => {
    const send = (status, html, headers) => res.writeHead(status, { ...HEADERS, ...headers }).end(html);
    const refuse = (status, message, headers) => send(status, layout('Not possible', `<p>${escape(message)}</p>`), headers);
    try {
      if (!allowed(req.headers)) return refuse(401, 'The password is PAGE_PASSWORD in the settings.', { 'www-authenticate': 'Basic realm="Requested movies"' });
      const { pathname: path } = new URL(req.url, 'http://page');
      const tmdbId = Number(/^\/movie\/(\d+)$/.exec(path)?.[1]);
      if (path !== '/' && !tmdbId) return refuse(404, 'This page does not exist.');
      if (!['GET', 'POST'].includes(req.method)) return refuse(405, 'Only GET and POST work here.');

      let form;
      if (req.method === 'POST') {
        if (!fromThisPage(req.headers)) return refuse(403, 'This change did not come from this page.');
        form = await readForm(req);
        if (!form) return refuse(413, 'The form is too large.');
      }

      if (path === '/' && form) {
        const [language, resolution] = [form.get('language'), form.get('resolution')];
        if (!['', ...LANGUAGES].includes(language) || !['', ...RESOLUTIONS].includes(resolution)) return refuse(400, 'Unknown language or resolution.');
        downloader.setPreferences({ language, resolution });
        return send(303, '', { location: '/' });
      }
      if (path === '/') {
        const [movies, error] = await downloader.list().then((list) => [list], (err) => [[], reason(err)]);
        return send(200, startPage(downloader.choices, movies, error));
      }

      const movie = (await downloader.list()).find((m) => m.tmdbId === tmdbId);
      if (!movie) return refuse(404, 'This movie is not requested.');
      if (form?.get('torrent') === '') {
        downloader.choose(tmdbId, null);
        return send(303, '', { location: path });
      }
      const [torrents, error] = await downloader.torrents(tmdbId).then((list) => [list], (err) => [[], reason(err)]);
      if (form) {
        const torrent = torrents.find((t) => t.part === form.get('torrent') && !(t.size > maxBytes));
        if (!torrent || movie.downloaded) return refuse(400, error ?? 'This torrent cannot be downloaded (any more). Go back and choose another one.');
        downloader.choose(tmdbId, torrent);
        return send(303, '', { location: path });
      }
      send(200, moviePage(movie, torrents, downloader.choices.manual[tmdbId], maxBytes, error));
    } catch (err) {
      console.error(`page: ${reason(err)}`);
      if (!res.headersSent) refuse(502, reason(err));
    }
  });
}
