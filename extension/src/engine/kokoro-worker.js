// Dedicated module worker that runs Kokoro (kokoro-js on ONNX Runtime Web), started by the
// offscreen document through browser-engine.js. Inference runs here, never on the offscreen
// document's main thread, so audio playback does not stutter.
//
// - Loads the model once and reuses it: WebGPU (fp32) when an adapter is available, else
//   WASM (q8). If WebGPU itself fails to load or to generate, it switches to WASM by itself
//   (not for download errors: see engine-errors.js).
// - Model files come from Hugging Face and are cached by transformers.js in Cache Storage.
//   Everything executable (kokoro.web.js, ONNX Runtime's .mjs and .wasm) ships in vendor/.
// - One generation at a time; "now" before "prefetch" (tts-queue.js).
// Protocol: see browser-engine.js.

import { KokoroTTS, env } from '../../vendor/kokoro.web.js';
import { createTtsQueue, QueueCancelled } from './tts-queue.js';
import { shouldFallBackToWasm } from './engine-errors.js';
import { createDownloadProgress } from './download-progress.js';
import { DTYPE_FOR_DEVICE, MODEL_ID, isModelCached, likelyDevice } from './model-cache.js';
import { isEnglishVoice } from './voice-catalog.js';
import { concatSamples, encodeWav16 } from './wav.js';
import { splitLongText } from '../shared/chunker.js';

// ONNX Runtime loads ort-wasm-simd-threaded.jsep.{mjs,wasm} from here instead of its CDN
// default. transformers.js's allowLocalModels is already false in a worker (and not exported
// by the bundle), so the model always comes from the Hugging Face Hub.
env.wasmPaths = new URL('../../vendor/', import.meta.url).href;

/**
 * Kokoro reads at most 510 phoneme tokens per call and silently truncates the rest, about
 * 420-450 characters of English. Browser-engine chunks are at most this long already
 * (ENGINE_CHUNK_OPTIONS); longer text (a selection, a session chunked before) is generated in
 * sentence groups up to this size and joined, checking for a cancel between groups.
 */
const MAX_PIECE_CHARS = 300;

let model = null; // Promise<{tts, device}>
let status = { state: 'idle' };

function postStatus(next) {
  status = next;
  self.postMessage({ type: 'status', status });
}

async function loadOn(device) {
  const dtype = DTYPE_FOR_DEVICE[device];
  const modelCached = await isModelCached({ dtype });
  const progress = createDownloadProgress();
  postStatus(modelCached ? { state: 'loading', device } : { state: 'downloading', loaded: 0, total: 0, device });
  let lastPost = 0;
  try {
    const tts = await KokoroTTS.from_pretrained(MODEL_ID, {
      dtype,
      device,
      // From the cache transformers.js reports "progress" too; then we show "loading" only.
      progress_callback: modelCached
        ? undefined
        : (event) => {
            const sum = progress.update(event);
            const now = Date.now();
            if (!sum || (now - lastPost < 200 && event.status === 'progress')) return;
            lastPost = now;
            postStatus({ state: 'downloading', loaded: sum.loaded, total: sum.total, device });
          },
    });
    return { tts, device };
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { phase: 'load', modelCached });
  }
}

/** The loaded model, loading it on first use. A failed load is retried on the next request. */
function getModel({ forceWasm = false } = {}) {
  if (forceWasm) model = null;
  model ??= (async () => {
    const preferred = forceWasm ? 'wasm' : await likelyDevice(self.navigator);
    if (preferred === 'webgpu') {
      try {
        return await loadOn('webgpu');
      } catch (err) {
        // A failed download is not the GPU's fault: fail this request, try WebGPU again next time.
        if (!shouldFallBackToWasm(err, 'webgpu')) throw err;
        console.warn('[chapterly:worker] WebGPU failed, using WASM instead', err);
      }
    }
    return loadOn('wasm');
  })().then(
    (loaded) => {
      postStatus({ state: 'ready', device: loaded.device });
      return loaded;
    },
    (err) => {
      model = null;
      postStatus({ state: 'error', error: errorInfo(err) });
      throw err;
    },
  );
  return model;
}

/**
 * Frees a model's ONNX sessions (GPU buffers) before another one is loaded. transformers.js's
 * PreTrainedModel.dispose() (in the vendored 3.5.1) disposes each session's handler.
 */
async function release(loaded) {
  try {
    await loaded?.tts?.model?.dispose?.();
  } catch (err) {
    console.warn('[chapterly:worker] could not release the model', err);
  }
}

async function synthesize(tts, text, voice, signal) {
  const pieces = text.length > MAX_PIECE_CHARS ? splitLongText(text, MAX_PIECE_CHARS) : [text];
  const parts = [];
  let sampleRate = 24000;
  for (const piece of pieces) {
    // Cancelled meanwhile (a skip, a stop): don't generate the rest. A piece that started
    // can't be interrupted.
    if (signal?.aborted) throw signal.reason;
    const audio = await tts.generate(piece, { voice });
    parts.push(audio.audio);
    sampleRate = audio.sampling_rate;
  }
  const samples = parts.length === 1 ? parts[0] : concatSamples(parts);
  return { wav: encodeWav16(samples, sampleRate), duration: samples.length / sampleRate };
}

async function generate({ text, voice }, signal) {
  let loaded = await getModel();
  if (signal?.aborted) throw signal.reason;
  if (!isEnglishVoice(voice) || !(voice in loaded.tts.voices)) {
    throw Object.assign(new Error(`Unknown Kokoro voice: ${voice}`), { reason: 'UNKNOWN_VOICE', phase: 'generate' });
  }
  const started = performance.now();
  try {
    return { ...(await synthesize(loaded.tts, text, voice, signal)), elapsedMs: performance.now() - started, device: loaded.device };
  } catch (err) {
    if (err instanceof QueueCancelled) throw err; // cancelled, not a failure
    // Only a failure of WebGPU / ONNX Runtime itself switches to WASM. A voice file that
    // couldn't be downloaded (offline, a Hugging Face hiccup) fails this request and keeps
    // the WebGPU model loaded.
    if (!shouldFallBackToWasm(err, loaded.device)) throw Object.assign(err, { phase: 'generate' });
    console.warn('[chapterly:worker] WebGPU generation failed, switching to WASM', err);
    await release(loaded);
    loaded = await getModel({ forceWasm: true });
    const again = performance.now();
    return { ...(await synthesize(loaded.tts, text, voice, signal)), elapsedMs: performance.now() - again, device: loaded.device };
  }
}

function errorInfo(err) {
  return {
    name: String(err?.name ?? 'Error'),
    message: String(err?.message ?? err),
    phase: err?.phase ?? 'generate',
    modelCached: Boolean(err?.modelCached),
    reason: err?.reason ?? null,
  };
}

const queue = createTtsQueue(generate);

self.onmessage = async ({ data }) => {
  const { type, id } = data ?? {};
  switch (type) {
    case 'generate':
      try {
        const result = await queue.add(id, { text: String(data.text ?? ''), voice: data.voice }, data.priority);
        self.postMessage({ type: 'result', id, voice: data.voice, ...result }, [result.wav]);
      } catch (err) {
        if (err instanceof QueueCancelled) return; // the caller stopped waiting
        self.postMessage({ type: 'error', id, error: errorInfo(err) });
      }
      return;
    case 'cancel':
      queue.cancel(id);
      return;
    case 'voices':
      try {
        const { tts } = await getModel();
        self.postMessage({ type: 'voices', id, voices: Object.keys(tts.voices).filter(isEnglishVoice) });
      } catch (err) {
        self.postMessage({ type: 'error', id, error: errorInfo(err) });
      }
      return;
    default:
  }
};
