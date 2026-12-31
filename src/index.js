import { readConfig, createBridge, applyTorrServerSettings } from './bridge.js';
import { watchRequests } from './downloads.js';

const config = readConfig(process.env);

createBridge(config).listen(config.port, config.host, () => {
  console.log(`P2P bridge on port ${config.port}, manifest at ${config.publicUrl}/manifest.json`);
  console.log(`${config.upstreams.length} upstream addon(s), TorrServer at ${config.torrServerUrl}`);
});

// TorrServer may still be starting: try for about a minute.
for (let attempt = 1; ; attempt++) {
  try {
    await applyTorrServerSettings(config.torrServerUrl, config.torrServerSettings);
    console.log('TorrServer settings applied:', JSON.stringify(config.torrServerSettings));
    if (config.downloads) {
      console.log(`Downloading requested movies to ${config.downloads.dir}`);
      watchRequests(config);
    }
    break;
  } catch (err) {
    if (attempt === 30) {
      console.error(`could not apply TorrServer settings: ${err.message}`);
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}
