// Offscreen document: owns the Player and fetches audio itself (runtime messaging only
// carries JSON, so audio never travels through it). Two engines produce the audio:
// - 'browser': Kokoro in a worker of this document (src/engine/), started lazily on the
//   first browser request and kept while this document lives;
// - 'server': the Chapterly backend over HTTP (tts-client.js).
// Each request goes to the engine of its voice selection ({provider: 'browser'} = browser),
// so requests made before an engine switch never reach the wrong engine.
//
// Offscreen documents only get chrome.runtime: no chrome.storage. Settings arrive with
// PLAYER_LOAD / PLAYER_PREPARE (engine, backend URL, API token, voice), PLAYER_SET_VOICE and
// PLAYER_SET_API_TOKEN. Player state goes back to the service worker as PLAYER_EVENT, the
// browser engine's status (download progress, device) as ENGINE_STATUS.
//
// Lifetime: the document is created with the AUDIO_PLAYBACK and WORKERS reasons. WORKERS has
// no automatic close, so Chrome's "closed after ~30 s without audio" no longer applies and a
// first model download (minutes) is not cut off. This document asks to be closed itself
// (OFFSCREEN_IDLE) once nothing has played, loaded or downloaded for idleDelay(): 30 s as
// before, or 5 minutes while paused with the in-browser model loaded (see idle-delay.js).
// Finished chunks are kept in the persistent audio cache (Cache Storage, see audio-store.js)
// and the model files in the browser's cache, so a new document only reloads them.

import { Player } from '../player/player.js';
import { fetchSpeech as fetchFromServer, toErrorInfo } from '../player/tts-client.js';
import { createAudioStore } from '../player/audio-store.js';
import { createBrowserEngine } from '../engine/browser-engine.js';
import { PREPARED_TTL_MS } from '../background/navigation.js';
import { idleDelay } from './idle-delay.js';
import { BROWSER_PROVIDER, DEFAULTS } from '../shared/settings.js';
import { MessageType, Target, broadcast, listen } from '../shared/messages.js';

let engine = DEFAULTS.engine; // as last sent by the service worker
let backendUrl = DEFAULTS.backendUrl;
let apiToken = ''; // X-Chapterly-Token, if the backend requires one
let preparedTimer = null;
let browserEngine = null;
const audioStore = createAudioStore();

let idleTimer = null;
let idleTimerDelay = 0; // the idleDelay() the running timer was started with

/** The in-browser engine; its worker starts with the first request. */
function getBrowserEngine() {
  if (browserEngine) return browserEngine;
  browserEngine = createBrowserEngine({
    createWorker: () => new Worker(new URL('../engine/kokoro-worker.js', import.meta.url), { type: 'module' }),
    getPlaybackRate: () => player.playbackRate,
  });
  browserEngine.onStatus((status) => {
    void broadcast(Target.BACKGROUND, MessageType.ENGINE_STATUS, { status });
    checkIdle();
  });
  return browserEngine;
}

/** fetchSpeech of the engine that owns this voice selection. Same contract for both. */
function fetchSpeech(text, options) {
  if (options?.provider === BROWSER_PROVIDER) {
    const { signal, requestId, priority, voice } = options;
    return getBrowserEngine().fetchSpeech(text, { signal, requestId, priority, voice });
  }
  return fetchFromServer(text, { ...options, baseUrl: backendUrl, apiToken });
}

const player = new Player({
  audios: [document.getElementById('audio-a'), document.getElementById('audio-b')],
  // The player adds {provider, voice} of the current selection, a request id and a
  // priority to every request.
  fetchSpeech,
  audioStore,
  onEvent: ({ type, data, state }) => {
    void broadcast(Target.BACKGROUND, MessageType.PLAYER_EVENT, { event: type, data: data ?? null, state });
    checkIdle();
  },
});

/** Playing, waiting for audio, generating or playing a preview, or downloading/loading the model. */
function isBusy() {
  const busyPlayer = ['playing', 'loading', 'buffering'].includes(player.getState().status);
  const engineState = browserEngine?.status().state;
  return busyPlayer || preview != null || engineState === 'downloading' || engineState === 'loading';
}

// ---------- Settings → Preview ----------
// Generated with this document's engine (no second model in the options page), at "now"
// priority, and played on its own <audio> element. The service worker pauses reading first.

const previewAudio = document.getElementById('audio-preview');
let preview = null; // {controller, url} while a preview is generated or plays

function stopPreview() {
  if (!preview) return;
  preview.controller.abort(new DOMException('Preview stopped', 'AbortError'));
  previewAudio.pause();
  previewAudio.removeAttribute('src');
  previewAudio.load();
  if (preview.url) URL.revokeObjectURL(preview.url);
  preview = null;
  checkIdle();
}

previewAudio.addEventListener('ended', stopPreview);

/** -> {ok: true, provider, voice, fallback} once it plays, {ok: false, error} or {ok: false, aborted: true}. */
async function playPreview({ voice, text }) {
  stopPreview();
  const current = { controller: new AbortController(), url: null };
  preview = current;
  checkIdle();
  try {
    const result = await fetchSpeech(String(text ?? ''), {
      provider: voice?.provider,
      voice: voice?.voice,
      priority: 'now',
      requestId: crypto.randomUUID(),
      signal: current.controller.signal,
    });
    if (preview !== current) return { ok: false, aborted: true };
    current.url = URL.createObjectURL(result.blob);
    previewAudio.src = current.url;
    previewAudio.playbackRate = player.playbackRate; // as it will sound while reading
    await previewAudio.play();
    return { ok: true, provider: result.provider, voice: result.voice ?? null, fallback: Boolean(result.fallback) };
  } catch (err) {
    if (current.controller.signal.aborted) return { ok: false, aborted: true };
    if (preview === current) stopPreview();
    return { ok: false, error: toErrorInfo(err) };
  }
}

/** (Re)starts or stops the idle timer. Called on every player event and engine status change. */
function checkIdle() {
  if (isBusy()) {
    clearTimeout(idleTimer);
    idleTimer = null;
    return;
  }
  const delay = idleDelay({ playerStatus: player.getState().status, engineState: browserEngine?.status().state });
  if (idleTimer && delay === idleTimerDelay) return;
  // Idle now, or idle in another way (paused -> stopped): start over with the matching delay.
  clearTimeout(idleTimer);
  idleTimerDelay = delay;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!isBusy()) void broadcast(Target.BACKGROUND, MessageType.OFFSCREEN_IDLE);
  }, delay);
}
checkIdle();

// A new document has no model loaded: drop a stale "ready" from the last one.
void broadcast(Target.BACKGROUND, MessageType.ENGINE_STATUS, { status: { state: 'idle', slow: false } });

function applySettings(payload) {
  if (payload.engine) engine = payload.engine;
  if (payload.backendUrl) backendUrl = payload.backendUrl;
  if ('apiToken' in payload) apiToken = payload.apiToken || '';
  if (payload.playbackRate != null) player.playbackRate = payload.playbackRate;
}

function clearPreparedTimer() {
  clearTimeout(preparedTimer);
  preparedTimer = null;
}

/**
 * Warms up a chapter the user may start in a moment. An idle or paused player loads it
 * PAUSED (marked prepared; the service worker ignores its events). A busy player is left
 * alone: the chunk is only fetched into the persistent cache, at prefetch priority.
 */
function prepare(payload) {
  applySettings(payload);
  const { session, voice = null, startIndex = 0 } = payload;
  const busy = ['playing', 'loading', 'buffering'].includes(player.getState().status);
  if (busy) {
    void warmPersistentCache(session.chunks[startIndex]?.text, voice);
    return;
  }
  player.load({ ...session, voice, startIndex, prepared: true });
  clearPreparedTimer();
  preparedTimer = setTimeout(() => {
    preparedTimer = null;
    if (player.getState().prepared) player.unload(); // never started: drop it
  }, PREPARED_TTL_MS);
}

async function warmPersistentCache(text, selection) {
  if (!text) return;
  const sel = selection?.provider ? selection : null;
  if (await audioStore.get(sel, text)) return;
  try {
    const result = await fetchSpeech(text, {
      provider: sel?.provider,
      voice: sel?.voice,
      requestId: crypto.randomUUID(),
      priority: 'prefetch',
    });
    await audioStore.put(sel, text, result);
  } catch {
    // warming up is best effort
  }
}

listen(Target.OFFSCREEN, async ({ type, payload }) => {
  switch (type) {
    case MessageType.PLAYER_LOAD:
      applySettings(payload);
      clearPreparedTimer();
      player.load({
        ...payload.session,
        voice: payload.voice ?? null,
        startIndex: payload.startIndex ?? 0,
        startTime: payload.startTime ?? 0,
        paused: Boolean(payload.startPaused), // restored after a long pause: load, don't play
      });
      if (payload.autoplay) player.play();
      break;
    case MessageType.PLAYER_PREPARE:
      prepare(payload);
      break;
    case MessageType.PLAYER_DROP_PREFETCH:
      player.dropPrefetches();
      break;
    case MessageType.PLAYER_CLEAR_AUDIO_CACHE:
      await audioStore.clear();
      return { ok: true };
    case MessageType.PLAYER_SET_API_TOKEN:
      apiToken = payload.apiToken || '';
      break;
    case MessageType.PLAYER_SET_VOICE: {
      // {provider, voice, engine}: also sent when the engine is switched in Settings.
      const { engine: nextEngine, ...selection } = payload;
      applySettings({ engine: nextEngine });
      player.setVoice(selection); // restarts the current chunk if playing or paused
      break;
    }
    case MessageType.PLAYER_PLAY:
      stopPreview(); // reading takes over the speakers
      player.play(); // progress arrives as events
      break;
    case MessageType.PLAYER_RESUME:
      stopPreview();
      player.resume();
      break;
    case MessageType.PLAYER_PREVIEW:
      return playPreview(payload);
    case MessageType.PLAYER_PREVIEW_STOP:
      stopPreview();
      return { ok: true };
    case MessageType.PLAYER_PAUSE:
      player.pause();
      break;
    case MessageType.PLAYER_STOP:
      player.stop();
      break;
    case MessageType.PLAYER_SEEK:
      player.seekToChunk(payload.index);
      break;
    case MessageType.PLAYER_NEXT:
      player.next();
      break;
    case MessageType.PLAYER_PREVIOUS:
      player.previous();
      break;
    case MessageType.PLAYER_NEXT_PARAGRAPH:
      player.nextParagraph();
      break;
    case MessageType.PLAYER_PREVIOUS_PARAGRAPH:
      player.previousParagraph();
      break;
    case MessageType.PLAYER_SET_RATE:
      player.playbackRate = payload.rate;
      break;
    case MessageType.PLAYER_GET_STATE:
      break;
    case MessageType.PLAYER_IS_IDLE:
      return { idle: !isBusy() };
    default:
      throw new Error(`Unknown offscreen message: ${type}`);
  }
  return player.getState();
});
