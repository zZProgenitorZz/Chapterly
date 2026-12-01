// Voices of the in-browser engine, in the shape of the backend's GET /api/voices, so the
// popup and options page render them with renderVoiceOptions() unchanged. Built locally from
// a static list: listing voices never loads the model. No chrome.* APIs.

export const BROWSER_PROVIDER = 'browser';
export const BROWSER_DISPLAY_NAME = 'Kokoro (in browser)';
export const DEFAULT_BROWSER_VOICE = 'af_heart';

/** English voices of Kokoro-82M v1.0 as shipped by kokoro-js 1.2 (tts.voices). */
export const KOKORO_VOICE_IDS = Object.freeze([
  'af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova',
  'af_river', 'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam',
  'am_michael', 'am_onyx', 'am_puck', 'am_santa', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
  'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis',
]);

const ENGLISH = /^[ab][fm]_[a-z]+$/;

/** English voices only (af_, am_, bf_, bm_), as the backend offers. */
export function isEnglishVoice(id) {
  return ENGLISH.test(String(id ?? ''));
}

/** "am_michael" -> {id, label: "Michael (US, male)", language: "en-US", gender: "male"}, like the backend. */
export function toVoice(id) {
  const us = id.charAt(0) === 'a';
  const gender = id.charAt(1) === 'f' ? 'female' : 'male';
  const raw = id.slice(3);
  const name = raw.charAt(0).toUpperCase() + raw.slice(1);
  return { id, label: `${name} (${us ? 'US' : 'GB'}, ${gender})`, language: us ? 'en-US' : 'en-GB', gender };
}

/** English voices sorted like the backend: US before GB, female before male, then by name. */
export function englishVoices(ids) {
  return [...new Set(ids)]
    .filter(isEnglishVoice)
    .sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0) || a.charCodeAt(1) - b.charCodeAt(1) || a.slice(3).localeCompare(b.slice(3)))
    .map(toVoice);
}

/** {defaultProvider, providers: [{name: 'browser', ...}]}, the GET /api/voices shape. */
export function browserCatalog(ids = KOKORO_VOICE_IDS) {
  return {
    defaultProvider: BROWSER_PROVIDER,
    providers: [
      {
        name: BROWSER_PROVIDER,
        displayName: BROWSER_DISPLAY_NAME,
        available: true,
        defaultVoice: DEFAULT_BROWSER_VOICE,
        voices: englishVoices(ids),
      },
    ],
  };
}
