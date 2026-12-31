import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = '.bridge.json';

/** The language and resolution for automatic downloads, and the torrents chosen by hand by TMDB id. */
export function loadChoices(dir) {
  const path = join(dir, FILE);
  try {
    return { language: '', resolution: '', manual: {}, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch (err) {
    if (err.code === 'ENOENT') return { language: '', resolution: '', manual: {} };
    throw new Error(`cannot read ${path}: ${err.message}. Repair or delete it`);
  }
}

export function saveChoices(dir, choices) {
  const path = join(dir, FILE);
  // A rename, so a crash never leaves half a file.
  writeFileSync(`${path}.tmp`, JSON.stringify(choices, null, 2));
  renameSync(`${path}.tmp`, path);
}
