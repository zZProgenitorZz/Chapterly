// User settings stored in chrome.storage.sync. Keep every setting in DEFAULTS.
// Exception: the API token is a secret and stays on this device (chrome.storage.local);
// getSettings() still returns it as apiToken.
// The voice depends on the engine: see voiceSelectionFor().
// The content scripts read some settings directly and duplicate their defaults:
// page-controls.js (arrowKeysControl, clickToJump), floating-controls.js (floatingControls).

import { BROWSER_PROVIDER, DEFAULT_BROWSER_VOICE } from '../engine/voice-catalog.js';

export const DEFAULTS = Object.freeze({
  // 'browser': Kokoro runs in the extension (src/engine/). 'server': the Chapterly backend
  // ("Own server (advanced)"). Fresh installs get 'browser'; installs from before 0.6.0
  // are migrated to 'server' (see migrateSettings).
  engine: 'browser',
  browserVoice: DEFAULT_BROWSER_VOICE, // Kokoro voice id of the in-browser engine
  backendUrl: 'http://localhost:8080', // server engine only
  provider: 'kokoro', // server engine: TTS provider tried first by the backend
  voice: 'af_heart', // server engine: voice id of that provider
  playbackRate: 1, // audio element speed (no new TTS request)
  autoNextChapter: false, // "Continue with the next chapter"
  arrowKeysControl: true, // "Arrow keys control reading" on the page
  clickToJump: true, // "Click a paragraph to read from there"
  floatingControls: false, // "Floating buttons on the page" (src/content/floating-controls.js)
});

export const ENGINES = Object.freeze(['browser', 'server']);

/** Provider name of the in-browser engine in voice selections ({provider: 'browser', voice}). */
export { BROWSER_PROVIDER };

/** Settings keys that change which voice (or engine) is used. */
export const VOICE_KEYS = Object.freeze(['engine', 'browserVoice', 'provider', 'voice']);

/**
 * The voice selection of the chosen engine: {provider: 'browser', voice: browserVoice} in
 * browser mode, the backend's {provider, voice} in server mode. Each engine keeps its own
 * choice, so switching engines loses neither.
 */
export function voiceSelectionFor(settings) {
  const s = { ...DEFAULTS, ...settings };
  if (s.engine === 'server') return { provider: s.provider, voice: s.voice };
  return { provider: BROWSER_PROVIDER, voice: s.browserVoice || DEFAULTS.browserVoice };
}

/** 'browser' or 'server'; anything else is an error. */
export function normalizeEngine(engine) {
  if (!ENGINES.includes(engine)) throw new Error(`Unknown engine: ${engine}`);
  return engine;
}

/** "0.5.3" < "0.6.0". Missing or invalid versions count as 0. */
function versionBefore(version, than) {
  const parts = (v) => String(v ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(version), parts(than)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

/** Keys only versions before 0.6.0 (backend only) wrote. */
const LEGACY_KEYS = ['backendUrl', 'provider', 'voice'];

/**
 * Settings to write once after install or update (chrome.runtime.onInstalled), or null.
 * - Fresh install: engine 'browser' is stored explicitly, so later updates can tell a 0.6+
 *   install from an old one. If Chrome sync brings backend settings of an older install,
 *   the user ran the backend: 'server'.
 * - Update from before 0.6.0: the user had the backend, so they stay on 'server' with their voice.
 * @param {object} stored everything in chrome.storage.sync
 * @param {{reason: string, previousVersion?: string}} details
 */
export function migrateSettings(stored, { reason, previousVersion } = {}) {
  if (stored && typeof stored.engine === 'string') return null; // already decided
  if (reason === 'install') {
    const hadBackend = LEGACY_KEYS.some((key) => key in (stored ?? {}));
    return { engine: hadBackend ? 'server' : 'browser' };
  }
  if (reason === 'update') {
    return { engine: versionBefore(previousVersion, '0.6.0') ? 'server' : 'browser' };
  }
  return null;
}

/** Runs migrateSettings against chrome.storage.sync. Returns what was written (or null). */
export async function runSettingsMigration(details) {
  const stored = await chrome.storage.sync.get(null);
  const changes = migrateSettings(stored, details);
  if (changes) await chrome.storage.sync.set(changes);
  return changes;
}

export const SPEED = Object.freeze({ min: 0.75, max: 2.5, step: 0.1 });

/** Clamps to [0.75, 2.5] and rounds to 0.05 (steps of 0.1 from 1 stay exact). */
export function normalizeRate(rate) {
  const r = Number(rate);
  if (!Number.isFinite(r)) return DEFAULTS.playbackRate;
  return Math.round(Math.min(SPEED.max, Math.max(SPEED.min, r)) * 20) / 20;
}

/** One step faster (+1) or slower (-1). */
export function stepRate(rate, direction) {
  return normalizeRate(Math.round((Number(rate) + direction * SPEED.step) * 100) / 100);
}

/** "1.2x", "1x", "0.75x". */
export function formatRate(rate) {
  return `${Number(normalizeRate(rate).toFixed(2))}x`;
}

/** Trims and removes trailing slashes. Throws if the URL is not http(s). */
export function normalizeBackendUrl(input) {
  const raw = String(input ?? '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Enter a full URL, e.g. http://localhost:8080');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The backend URL must start with http:// or https://');
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/** Validates a {provider, voice} pair (ids as returned by GET /api/voices). */
export function normalizeVoiceSelection({ provider, voice } = {}) {
  const id = /^[A-Za-z0-9_.-]{1,64}$/;
  if (!id.test(String(provider ?? '')) || !id.test(String(voice ?? ''))) {
    throw new Error('Invalid voice selection');
  }
  return { provider: String(provider), voice: String(voice) };
}

export async function getSettings() {
  const [stored, apiToken] = await Promise.all([chrome.storage.sync.get(DEFAULTS), getApiToken()]);
  return { ...DEFAULTS, ...stored, apiToken };
}

const KEY_API_TOKEN = 'apiToken';

/** Trims; rejects characters that can't go into an HTTP header. '' = no token. */
export function normalizeApiToken(input) {
  const token = String(input ?? '').trim();
  if (token && !/^[!-~]+$/.test(token)) {
    throw new Error('The API token may only contain printable ASCII characters without spaces');
  }
  return token;
}

/** The backend's shared token (CHAPTERLY_API_TOKEN), or '' if none is set. Never synced. */
export async function getApiToken() {
  const local = globalThis.chrome?.storage?.local;
  if (!local) return '';
  const stored = await local.get(KEY_API_TOKEN);
  return typeof stored?.[KEY_API_TOKEN] === 'string' ? stored[KEY_API_TOKEN] : '';
}

export async function saveApiToken(input) {
  const token = normalizeApiToken(input);
  await chrome.storage.local.set({ [KEY_API_TOKEN]: token });
  return token;
}

/** The voice of the chosen engine: {provider, voice} (provider 'browser' in browser mode). */
export async function getVoiceSelection() {
  return voiceSelectionFor(await getSettings());
}

/**
 * Saves a partial update. A voice selection with provider 'browser' (from the voice list in
 * browser mode) is stored as browserVoice, so the server engine's choice stays untouched.
 */
export async function saveSettings(partial) {
  const next = { ...partial };
  if (next.provider === BROWSER_PROVIDER) {
    next.browserVoice = next.voice;
    delete next.provider;
    delete next.voice;
  }
  if ('engine' in next) next.engine = normalizeEngine(next.engine);
  if ('browserVoice' in next) {
    next.browserVoice = normalizeVoiceSelection({ provider: BROWSER_PROVIDER, voice: next.browserVoice }).voice;
  }
  if ('backendUrl' in next) next.backendUrl = normalizeBackendUrl(next.backendUrl);
  if ('playbackRate' in next) next.playbackRate = normalizeRate(next.playbackRate);
  for (const key of ['autoNextChapter', 'arrowKeysControl', 'clickToJump', 'floatingControls']) {
    if (key in next) next[key] = Boolean(next[key]);
  }
  if ('provider' in next || 'voice' in next) {
    const current = await getSettings();
    Object.assign(next, normalizeVoiceSelection({ provider: current.provider, voice: current.voice, ...next }));
  }
  await chrome.storage.sync.set(next);
  return getSettings();
}
