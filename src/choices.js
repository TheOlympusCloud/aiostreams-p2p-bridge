import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The names AIOStreams uses. Seerr stores profile ids made from the positions: only add at the end.
export const LANGUAGES = ['English', 'Japanese', 'Chinese', 'Russian', 'Arabic', 'Portuguese', 'Spanish', 'Latino', 'French', 'German', 'Italian', 'Korean', 'Hindi', 'Bengali', 'Punjabi', 'Marathi', 'Gujarati', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Thai', 'Vietnamese', 'Indonesian', 'Turkish', 'Hebrew', 'Persian', 'Ukrainian', 'Greek', 'Lithuanian', 'Latvian', 'Estonian', 'Polish', 'Czech', 'Slovak', 'Hungarian', 'Romanian', 'Bulgarian', 'Serbian', 'Croatian', 'Slovenian', 'Dutch', 'Danish', 'Finnish', 'Swedish', 'Norwegian', 'Malay', 'Multi', 'Dual Audio', 'Dubbed', 'Original'];
export const RESOLUTIONS = ['2160p', '1440p', '1080p', '720p', '576p', '480p'];

const FILE = '.bridge.json';

/** What Seerr shows as quality profiles: each language, and any, with the usual resolutions. */
export function profiles(languages) {
  return ['', ...languages].flatMap((language) =>
    ['', '2160p', '1080p', '720p'].map((resolution) => ({
      id: 1 + (LANGUAGES.indexOf(language) + 1) * 10 + RESOLUTIONS.indexOf(resolution) + 1,
      name: profileName({ language, resolution }),
    }))
  );
}

export const profileName = ({ language, resolution }) => `${language || 'Any language'}, ${resolution || 'any resolution'}`;

/** The reverse of the ids above; undefined for an id that is not one of them. */
export function profileOf(id) {
  if (!Number.isInteger(id)) return undefined;
  const language = ['', ...LANGUAGES][Math.floor((id - 1) / 10)];
  const resolution = ['', ...RESOLUTIONS][(id - 1) % 10];
  return language === undefined || resolution === undefined ? undefined : { language, resolution };
}

/**
 * The language and resolution for automatic downloads, the profiles Seerr sent for movies, the torrents
 * chosen by hand, and the episodes that were downloaded once.
 */
export function loadChoices(dir) {
  const path = join(dir, FILE);
  const none = { language: '', resolution: '', manual: {}, profiles: {}, finished: {} };
  try {
    return { ...none, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch (err) {
    if (err.code === 'ENOENT') return none;
    throw new Error(`cannot read ${path}: ${err.message}. Repair or delete it`);
  }
}

export function saveChoices(dir, choices) {
  const path = join(dir, FILE);
  // A rename, so a crash never leaves half a file.
  writeFileSync(`${path}.tmp`, JSON.stringify(choices, null, 2));
  renameSync(`${path}.tmp`, path);
}
