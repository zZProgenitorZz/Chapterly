import {
  DEFAULTS,
  formatRate,
  getApiToken,
  getSettings,
  normalizeBackendUrl,
  saveApiToken,
  saveSettings,
  voiceSelectionFor,
} from '../shared/settings.js';
import { positions } from '../shared/session-store.js';
import { fetchSpeech as fetchFromServer, fetchVoices, toErrorInfo } from '../player/tts-client.js';
import { describeError } from '../shared/error-messages.js';
import { describeVoice, parseVoiceKey, renderVoiceOptions } from '../shared/voices.js';
import { createAudioStore } from '../player/audio-store.js';
import { KEY_ENGINE_STATUS, MessageType, toBackground } from '../shared/messages.js';
import { originPattern } from '../background/navigation.js';
import { browserCatalog } from '../engine/voice-catalog.js';
import { formatDownload } from '../engine/download-progress.js';
import { DTYPE_FOR_DEVICE, MODEL_FILES, clearModelCache, isModelCached, likelyDevice } from '../engine/model-cache.js';

const SAMPLE = 'This is how chapters will sound with this voice.';

const form = document.getElementById('form');
const input = document.getElementById('backendUrl');
const message = document.getElementById('message');
const voiceSelect = document.getElementById('voice');
const previewButton = document.getElementById('preview');
const voiceMessage = document.getElementById('voice-message');
const voiceHint = document.getElementById('voice-hint');
const previewAudio = document.getElementById('preview-audio');
const engineRadios = [...document.querySelectorAll('input[name="engine"]')];
const engineMessage = document.getElementById('engine-message');

const VOICE_HINTS = {
  browser:
    'Kokoro voices, generated on this computer. A voice you pick for the first time is downloaded once (about 0.5 MB).',
  server:
    'Kokoro runs on your backend and is its default. Microsoft Azure voices appear when the backend has Azure ' +
    "credentials. If the chosen voice's provider fails, the backend may fall back to another provider.",
};

let engine = DEFAULTS.engine;
let catalog = null;
let previewUrl = null;
let previewAbort = null;
let browserPreviewPending = false; // a browser-engine preview is being generated in the offscreen document

function show(el, text, kind) {
  el.textContent = text;
  el.dataset.kind = kind;
}

/**
 * Asks Chrome for access to the backend's address. Must run synchronously inside the click
 * or submit (permissions.request needs the user gesture). Declining is fine: the backend's
 * CORS settings allow every extension origin.
 */
function requestBackendPermission(url) {
  let pattern = null;
  try {
    pattern = originPattern(normalizeBackendUrl(url));
  } catch {
    return; // saveSettings reports the invalid URL
  }
  if (pattern) chrome.permissions.request({ origins: [pattern] }).catch(() => {});
}

async function save(url) {
  requestBackendPermission(url);
  try {
    const saved = await saveSettings({ backendUrl: url });
    input.value = saved.backendUrl;
    show(message, 'Saved', 'ok');
    await loadVoices();
  } catch (err) {
    show(message, err.message, 'error');
  }
}

// ---------- voice engine ----------

function renderEngine(value) {
  engine = value;
  document.body.dataset.engine = value;
  for (const radio of engineRadios) radio.checked = radio.value === value;
  document.getElementById('browser-engine').hidden = value !== 'browser';
  voiceHint.textContent = VOICE_HINTS[value] ?? '';
}

for (const radio of engineRadios) {
  radio.addEventListener('change', async () => {
    if (!radio.checked) return;
    if (radio.value === 'server') requestBackendPermission(input.value || DEFAULTS.backendUrl); // inside the click
    try {
      await saveSettings({ engine: radio.value });
      renderEngine(radio.value);
      show(engineMessage, radio.value === 'server' ? 'Using your own server' : 'Using the voice in your browser', 'ok');
      await loadVoices();
    } catch (err) {
      show(engineMessage, err.message, 'error');
    }
  });
}

const DEVICE_NAMES = { webgpu: 'your graphics card (WebGPU)', wasm: 'your processor (WebAssembly)' };

/** "Runs on: …" and whether the voice is downloaded. */
async function showEngineInfo(status) {
  const [cached, likely] = await Promise.all([isModelCached(), likelyDevice()]);
  const device = document.getElementById('engine-device');
  if (status?.state === 'ready' && status.device) {
    device.textContent = `Runs on ${DEVICE_NAMES[status.device] ?? status.device}.`;
  } else if (status?.state === 'downloading') {
    device.textContent = `Downloading the voice: ${formatDownload(status)}`;
  } else {
    device.textContent = `Will run on ${DEVICE_NAMES[likely]}.`;
  }
  const mb = Math.round(MODEL_FILES[DTYPE_FOR_DEVICE[likely]].mb / 10) * 10;
  document.getElementById('model-info').textContent = cached
    ? 'The voice is downloaded and works offline. Chapter text never leaves your computer.'
    : `The voice (about ${mb} MB) is downloaded from Hugging Face the first time you read. Chapter text never leaves your computer.`;
  document.getElementById('remove-model').disabled = !cached;
}

document.getElementById('remove-model').addEventListener('click', async () => {
  const modelMessage = document.getElementById('model-message');
  try {
    await clearModelCache();
    show(modelMessage, 'Removed. It is downloaded again the next time you read.', 'ok');
  } catch (err) {
    show(modelMessage, String(err?.message ?? err), 'error');
  }
  await showEngineInfo(null);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && KEY_ENGINE_STATUS in changes) {
    const status = changes[KEY_ENGINE_STATUS].newValue;
    void showEngineInfo(status);
    if (browserPreviewPending) showPreviewProgress(status);
  }
  if (area === 'sync' && 'engine' in changes) {
    renderEngine(changes.engine.newValue ?? DEFAULTS.engine);
    void loadVoices();
  }
});

/** Engine status (from the offscreen document) while a browser-engine preview is pending. */
function showPreviewProgress(status) {
  if (status?.state === 'downloading') show(voiceMessage, `Downloading the voice: ${formatDownload(status)}`, 'info');
  else if (status?.state === 'loading') show(voiceMessage, 'Loading voice…', 'info');
  else if (status?.state === 'ready') show(voiceMessage, 'Generating preview…', 'info');
}

/**
 * In-browser engine: the offscreen document generates and plays the sample with the engine it
 * already has (no second model here). It pauses reading first and says so.
 */
async function previewInBrowser(selection) {
  browserPreviewPending = true;
  try {
    const result = await toBackground(MessageType.PREVIEW_VOICE, { voice: selection, text: SAMPLE });
    if (result?.aborted) return;
    const paused = result?.pausedReading ? 'Paused reading to play the preview. ' : '';
    if (!result?.ok) {
      show(voiceMessage, paused + describeError(result?.error ?? { message: result?.error }), 'error');
      return;
    }
    show(voiceMessage, `${paused}Playing: ${describeVoice(result, catalog).replace(/^Voice: /, '')}`, 'ok');
  } finally {
    browserPreviewPending = false;
  }
}

/** Own server: fetched and played by this page, as before. */
async function previewFromServer(selection) {
  previewAbort?.abort();
  previewAbort = new AbortController();
  try {
    const { backendUrl, apiToken } = await getSettings();
    const result = await fetchFromServer(SAMPLE, { baseUrl: backendUrl, apiToken, signal: previewAbort.signal, ...selection });
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(result.blob);
    previewAudio.src = previewUrl;
    await previewAudio.play();
    show(voiceMessage, `Playing: ${describeVoice(result, catalog).replace(/^Voice: /, '')}`, result.fallback ? 'error' : 'ok');
  } catch (err) {
    if (err?.name !== 'AbortError') show(voiceMessage, describeError(toErrorInfo(err)), 'error');
  }
}

// Leaving the page stops a preview that's still playing in the offscreen document.
window.addEventListener('pagehide', () => {
  if (engine === 'browser') toBackground(MessageType.PREVIEW_STOP).catch(() => {});
});

/** Fills the voice select: locally in browser mode, from GET /api/voices for a server. On failure the stored choice is kept. */
async function loadVoices() {
  const settings = await getSettings();
  const selection = voiceSelectionFor(settings);
  if (settings.engine === 'browser') {
    catalog = browserCatalog(); // static list: listing voices never loads the model
    renderVoiceOptions(voiceSelect, catalog, selection);
    voiceSelect.disabled = false;
    previewButton.disabled = false;
    show(voiceMessage, '', 'info');
    return;
  }
  voiceSelect.disabled = true;
  show(voiceMessage, 'Loading voices…', 'info');
  try {
    catalog = await fetchVoices(settings.backendUrl, { apiToken: settings.apiToken });
    renderVoiceOptions(voiceSelect, catalog, selection);
    voiceSelect.disabled = false;
    previewButton.disabled = false;
    show(voiceMessage, '', 'info');
  } catch (err) {
    catalog = null;
    renderVoiceOptions(voiceSelect, null, selection); // only the stored choice
    previewButton.disabled = true;
    show(voiceMessage, `${describeError(toErrorInfo(err))}. Your voice choice is kept.`, 'error');
  }
}

voiceSelect.addEventListener('change', async () => {
  const selection = parseVoiceKey(voiceSelect.value);
  if (!selection) return;
  try {
    await saveSettings(selection);
    show(voiceMessage, 'Voice saved', 'ok');
  } catch (err) {
    show(voiceMessage, err.message, 'error');
  }
});

previewButton.addEventListener('click', async () => {
  const selection = parseVoiceKey(voiceSelect.value);
  if (!selection) return;
  previewButton.disabled = true;
  show(voiceMessage, 'Generating preview…', 'info');
  try {
    if (selection.provider === 'browser') await previewInBrowser(selection);
    else await previewFromServer(selection);
  } catch (err) {
    show(voiceMessage, String(err?.message ?? err), 'error');
  } finally {
    previewButton.disabled = false;
  }
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  void save(input.value);
});

document.getElementById('reset').addEventListener('click', () => save(DEFAULTS.backendUrl));

// ---------- speed, reading behaviour, shortcuts, positions ----------

const speed = document.getElementById('speed');
const speedValue = document.getElementById('speed-value');
const CHECKBOXES = ['autoNextChapter', 'arrowKeysControl', 'clickToJump', 'floatingControls'];

function renderSpeed(rate) {
  speed.value = String(rate);
  speedValue.textContent = formatRate(rate);
}

speed.addEventListener('input', () => (speedValue.textContent = formatRate(speed.value)));
speed.addEventListener('change', () => saveSettings({ playbackRate: speed.value }).then((s) => renderSpeed(s.playbackRate)));
document.getElementById('speed-reset').addEventListener('click', () =>
  saveSettings({ playbackRate: DEFAULTS.playbackRate }).then((s) => renderSpeed(s.playbackRate)),
);

for (const key of CHECKBOXES) {
  const box = document.getElementById(key);
  box.addEventListener('change', () => saveSettings({ [key]: box.checked }));
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if ('playbackRate' in changes) renderSpeed(changes.playbackRate.newValue ?? DEFAULTS.playbackRate);
  for (const key of CHECKBOXES) {
    if (key in changes) document.getElementById(key).checked = Boolean(changes[key].newValue ?? DEFAULTS[key]);
  }
});

async function loadShortcuts() {
  const list = document.getElementById('shortcut-list');
  const commands = (await chrome.commands?.getAll?.().catch(() => [])) ?? [];
  list.replaceChildren(
    ...commands
      .filter((c) => c.description)
      .map((c) => {
        const li = document.createElement('li');
        li.textContent = `${c.description}: ${c.shortcut || 'not set'}`;
        return li;
      }),
  );
}

document.getElementById('edit-shortcuts').addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

const positionsMessage = document.getElementById('positions-message');
async function showPositionCount() {
  const count = Object.keys(await positions().getAll()).length;
  document.getElementById('positions-info').textContent =
    `Chapterly remembers where you stopped in each novel (${count} saved, at most 200).`;
}
document.getElementById('forget-positions').addEventListener('click', async () => {
  await positions().forget();
  show(positionsMessage, 'Forgotten', 'ok');
  await showPositionCount();
});

const audioCacheMessage = document.getElementById('audio-cache-message');
async function showAudioCacheUsage() {
  try {
    const { entries, bytes } = await createAudioStore().usage();
    document.getElementById('audio-cache-info').textContent =
      `Finished audio is kept on this computer, so resuming after a long pause, going back and reading a chapter ` +
      `again need no new request. Now: ${entries} chunks, ${(bytes / (1024 * 1024)).toFixed(1)} MB of at most 150 MB.`;
  } catch {
    // Cache Storage unavailable: keep the static text
  }
}
document.getElementById('clear-audio-cache').addEventListener('click', async () => {
  try {
    // Through the service worker, so a running player drops its in-memory index too.
    await toBackground(MessageType.CLEAR_AUDIO_CACHE);
    show(audioCacheMessage, 'Cleared', 'ok');
  } catch (err) {
    show(audioCacheMessage, String(err?.message ?? err), 'error');
  }
  await showAudioCacheUsage();
});

// ---------- API token (chrome.storage.local: a secret, never synced) ----------

const tokenInput = document.getElementById('apiToken');
const tokenMessage = document.getElementById('token-message');
document.getElementById('token-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const token = await saveApiToken(tokenInput.value);
    tokenInput.value = token;
    show(tokenMessage, token ? 'Saved' : 'Removed', 'ok');
    await loadVoices(); // shows at once whether the backend accepts it
  } catch (err) {
    show(tokenMessage, err.message, 'error');
  }
});
document.getElementById('token-show').addEventListener('change', (e) => {
  tokenInput.type = e.target.checked ? 'text' : 'password';
});
void getApiToken().then((token) => (tokenInput.value = token));

getSettings().then((s) => {
  renderEngine(s.engine);
  input.value = s.backendUrl;
  renderSpeed(s.playbackRate);
  for (const key of CHECKBOXES) document.getElementById(key).checked = s[key];
  void loadVoices();
});
void loadShortcuts();
void showPositionCount();
void showAudioCacheUsage();
void chrome.storage.session
  .get(KEY_ENGINE_STATUS)
  .then((stored) => showEngineInfo(stored?.[KEY_ENGINE_STATUS] ?? null))
  .catch(() => showEngineInfo(null));
