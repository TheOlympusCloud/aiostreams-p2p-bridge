import { readConfig, createBridge, applyTorrServerSettings } from './bridge.js';
import { Downloader } from './downloads.js';
import { createPage } from './page.js';

const config = readConfig(process.env);

createBridge(config).listen(config.port, config.host, () => {
  console.log(`P2P bridge on port ${config.port}, manifest at ${config.publicUrl}/manifest.json`);
  console.log(`${config.upstreams.length} upstream addon(s), TorrServer at ${config.torrServerUrl}`);
});

function startDownloads(config) {
  const { dir, seriesDir, pagePort, pagePassword } = config.downloads;
  let downloader;
  try {
    downloader = new Downloader(config);
  } catch (err) {
    return console.error(`Downloads are off: ${err.message}`); // streaming still works
  }
  console.log(`Downloading requested movies to ${dir}${seriesDir ? ` and series to ${seriesDir}` : ''}`);
  downloader.watch();
  if (!pagePassword) return console.log('The page to choose torrents is off: PAGE_PASSWORD is not set');
  createPage(config, downloader)
    .on('error', (err) => console.error(`The page to choose torrents is off: ${err.message}`))
    .listen(pagePort, () => console.log(`Choose torrents on port ${pagePort}`));
}

// TorrServer may still be starting: try for about a minute.
for (let attempt = 1; ; attempt++) {
  try {
    await applyTorrServerSettings(config.torrServerUrl, config.torrServerSettings);
    console.log('TorrServer settings applied:', JSON.stringify(config.torrServerSettings));
    if (config.downloads) startDownloads(config);
    break;
  } catch (err) {
    if (attempt === 30) {
      console.error(`could not apply TorrServer settings: ${err.message}`);
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}
