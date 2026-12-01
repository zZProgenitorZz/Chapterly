// In-browser Kokoro engine, offscreen-document side. Talks to kokoro-worker.js (a dedicated
// module worker that runs the model) and exposes the same fetchSpeech() contract as
// tts-client.js, so the Player, audio cache, prefetch and highlighting work unchanged.
// No chrome.* APIs: the worker comes from `createWorker`, so Node tests use a fake.
//
// Worker protocol (all messages are plain objects):
//   -> worker  {type: 'generate', id, text, voice, priority}
//              {type: 'cancel', id}        drops a request that is still waiting
//              {type: 'voices', id}
//   <- worker  {type: 'status', status: {state, loaded?, total?, device?}}
//              {type: 'result', id, wav: ArrayBuffer (transferred), voice, duration, elapsedMs, device}
//              {type: 'voices', id, voices: string[]}
//              {type: 'error', id, error: {name, message, phase: 'load'|'generate', modelCached, reason?}}

import { TtsError } from '../player/tts-client.js';
import { BROWSER_PROVIDER, DEFAULT_BROWSER_VOICE } from './voice-catalog.js';
import { MODEL_ID } from './model-cache.js';

const MODEL_URL = `https://huggingface.co/${MODEL_ID}`;

/** The model could not be downloaded: offline, or Hugging Face unreachable. */
export class ModelDownloadFailed extends TtsError {
  constructor(message, cause) {
    super('ModelDownloadFailed', message || "Couldn't download the voice model", { url: MODEL_URL, cause });
    this.provider = BROWSER_PROVIDER;
  }
}

/**
 * The engine itself failed. reason: OUT_OF_MEMORY, UNKNOWN_VOICE, LOAD_FAILED,
 * GENERATION_FAILED or WORKER_FAILED.
 */
export class EngineError extends TtsError {
  constructor(reason, message, cause) {
    super('EngineError', message || 'The in-browser voice engine failed', { cause });
    this.reason = reason ?? null;
    this.provider = BROWSER_PROVIDER;
  }
}

const OUT_OF_MEMORY = /out of memory|could not allocate|allocation failed|memory access out of bounds|OOM/i;
const NETWORK = /fetch|network|locate file|download|unauthorized|status|HTTP|ERR_|offline|CORS/i;

/** Turns the worker's plain error info into a typed error. */
export function toEngineError(info = {}) {
  const message = String(info.message ?? 'Unknown error');
  if (OUT_OF_MEMORY.test(message) || info.name === 'RangeError') return new EngineError('OUT_OF_MEMORY', message);
  if (info.reason === 'UNKNOWN_VOICE') return new EngineError('UNKNOWN_VOICE', message);
  if (info.phase === 'load') {
    if (!info.modelCached && (info.name === 'TypeError' || NETWORK.test(message))) return new ModelDownloadFailed(message);
    return new EngineError('LOAD_FAILED', message);
  }
  // kokoro-js downloads each voice file on its first use: offline, that fails as a fetch.
  if (info.name === 'TypeError' && /fetch/i.test(message)) return new ModelDownloadFailed(message);
  return new EngineError(info.reason ?? 'GENERATION_FAILED', message);
}

const abortError = () => new DOMException('The operation was aborted', 'AbortError');

/** After this many chunks in a row that took longer to make than to play, status.slow is set. */
export const SLOW_STREAK = 3;

/**
 * @param {object} deps
 * @param {() => Worker} deps.createWorker starts kokoro-worker.js; called on first use and
 *   again after the worker crashed
 * @param {() => number} [deps.getPlaybackRate] for the "slower than real time" check
 * @param {() => string} [deps.newId]
 */
export function createBrowserEngine({ createWorker, getPlaybackRate = () => 1, newId = () => crypto.randomUUID() } = {}) {
  if (typeof createWorker !== 'function') throw new TypeError('createBrowserEngine needs createWorker');

  let worker = null;
  /** @type {Map<string, {resolve: Function, reject: Function}>} */
  const pending = new Map();
  const listeners = new Set();
  let status = Object.freeze({ state: 'idle', slow: false });
  let slowStreak = 0;

  function setStatus(next) {
    status = Object.freeze({ ...next, slow: slowStreak >= SLOW_STREAK });
    for (const listener of listeners) {
      try {
        listener(status);
      } catch (err) {
        console.error('[chapterly:engine] status listener', err);
      }
    }
  }

  function ensureWorker() {
    if (worker) return worker;
    const w = createWorker();
    w.onmessage = (event) => onMessage(event.data ?? {});
    w.onerror = (event) => {
      // The worker script failed (e.g. the vendored bundle did not load) or crashed.
      event?.preventDefault?.();
      const err = new EngineError('WORKER_FAILED', String(event?.message ?? 'The voice engine stopped'));
      try {
        w.terminate?.();
      } catch {
        // already gone
      }
      if (worker === w) worker = null; // the next request starts a new one
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(err);
      }
      setStatus({ state: 'error', error: { kind: err.kind, reason: err.reason, message: err.message } });
    };
    worker = w;
    return w;
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'status':
        setStatus(msg.status ?? { state: 'idle' });
        return;
      case 'result':
      case 'voices': {
        const entry = pending.get(msg.id);
        if (!entry) return; // cancelled or aborted meanwhile
        pending.delete(msg.id);
        entry.resolve(msg);
        return;
      }
      case 'error': {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        entry.reject(toEngineError(msg.error));
        return;
      }
      default:
    }
  }

  /** Sends a request and waits for its answer; `signal` aborts it (cancel + reject with its reason). */
  function call(id, message, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.delete(id)) return;
        worker?.postMessage({ type: 'cancel', id });
        reject(signal.reason ?? abortError());
      };
      const done = (fn) => (value) => {
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      pending.set(id, { resolve: done(resolve), reject: done(reject) });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        ensureWorker().postMessage(message);
      } catch (err) {
        pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(new EngineError('WORKER_FAILED', String(err?.message ?? err), err));
      }
    });
  }

  /** Counts chunks that took longer to generate than they take to play. */
  function trackSpeed({ duration, elapsedMs }) {
    if (!(duration > 0) || !(elapsedMs >= 0)) return;
    const rate = Number(getPlaybackRate()) || 1;
    const playMs = (duration * 1000) / rate;
    const before = slowStreak >= SLOW_STREAK;
    slowStreak = elapsedMs > playMs ? slowStreak + 1 : 0;
    if (before !== slowStreak >= SLOW_STREAK) setStatus(status);
  }

  return {
    /**
     * Same contract as tts-client.js fetchSpeech.
     * @param {string} text
     * @param {object} [o]
     * @param {AbortSignal} [o.signal] aborting cancels a waiting request and rejects with the abort reason
     * @param {string} [o.requestId]
     * @param {'now'|'prefetch'} [o.priority]
     * @param {string} [o.voice] Kokoro voice id; af_heart if omitted
     * @returns {Promise<{blob: Blob, provider: 'browser', voice: string, fallback: false}>}
     * @throws {ModelDownloadFailed|EngineError} or the abort reason
     */
    async fetchSpeech(text, { signal, requestId, priority = 'now', voice } = {}) {
      const id = requestId || newId();
      const chosen = voice || DEFAULT_BROWSER_VOICE;
      const msg = await call(id, { type: 'generate', id, text: String(text), voice: chosen, priority }, signal);
      trackSpeed(msg);
      return {
        blob: new Blob([msg.wav], { type: 'audio/wav' }),
        provider: BROWSER_PROVIDER,
        voice: msg.voice ?? chosen,
        fallback: false,
      };
    },

    /** Voice ids the loaded model offers (English only). Loads the model. */
    async listVoices({ signal } = {}) {
      const id = newId();
      const msg = await call(id, { type: 'voices', id }, signal);
      return msg.voices ?? [];
    },

    /** {state: 'idle'|'downloading'|'loading'|'ready'|'error', loaded?, total?, device?, slow, error?} */
    status: () => status,

    /** Calls `listener(status)` on every change. Returns an unsubscribe function. */
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Stops the worker (tests; the offscreen document just closes). */
    dispose() {
      worker?.terminate?.();
      worker = null;
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(abortError());
      }
    },
  };
}
