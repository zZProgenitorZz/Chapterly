// Where the in-browser engine's model lives, and whether it is already downloaded.
// transformers.js keeps model files in the Cache Storage "transformers-cache" (keyed by their
// Hugging Face URL) and kokoro-js keeps voice files in "kokoro-voices". Both belong to the
// extension origin, so the popup, options page, offscreen document and worker see the same
// caches. No chrome.* APIs.

export const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const MODEL_CACHE_NAMES = Object.freeze(['transformers-cache', 'kokoro-voices']);

/** dtype per device: fp32 on WebGPU, 8-bit on the CPU (WASM), as kokoro-js recommends. */
export const DTYPE_FOR_DEVICE = Object.freeze({ webgpu: 'fp32', wasm: 'q8' });

/** Model file per dtype (transformers.js naming) and its approximate size. */
export const MODEL_FILES = Object.freeze({
  q8: { file: 'onnx/model_quantized.onnx', mb: 92 },
  fp32: { file: 'onnx/model.onnx', mb: 326 },
});

const keyUrl = (req) => (typeof req === 'string' ? req : req?.url ?? '');

/**
 * True if the model file for `dtype` (any dtype if omitted) is in the cache.
 * Never throws: without Cache Storage it answers false.
 */
export async function isModelCached({ dtype, caches = globalThis.caches } = {}) {
  try {
    if (!caches || !(await caches.has(MODEL_CACHE_NAMES[0]))) return false;
    const cache = await caches.open(MODEL_CACHE_NAMES[0]);
    const files = dtype ? [MODEL_FILES[dtype]?.file].filter(Boolean) : Object.values(MODEL_FILES).map((f) => f.file);
    const keys = (await cache.keys()).map(keyUrl);
    return keys.some((url) => url.includes(MODEL_ID) && files.some((file) => url.endsWith(file)));
  } catch {
    return false;
  }
}

/** "Remove downloaded voice": deletes the model and voice caches. */
export async function clearModelCache({ caches = globalThis.caches } = {}) {
  if (!caches) return;
  await Promise.all(MODEL_CACHE_NAMES.map((name) => caches.delete(name)));
}

/**
 * The device the worker is going to pick (WebGPU if an adapter is available, else WASM),
 * without loading anything. Used for the size in the first-run note.
 */
export async function likelyDevice(nav = globalThis.navigator) {
  try {
    if (nav?.gpu && (await nav.gpu.requestAdapter())) return 'webgpu';
  } catch {
    // no WebGPU
  }
  return 'wasm';
}
