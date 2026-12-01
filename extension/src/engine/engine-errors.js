// Classifies errors of the in-browser engine. Pure module, shared by the worker (should a
// WebGPU failure switch to WASM?) and browser-engine.js (which typed error to reject with).
// Works on Error objects and on their plain {name, message} form sent by the worker.

/**
 * Downloads that failed: fetch() itself ("Failed to fetch", Chrome's net::ERR_*), and
 * transformers.js's messages for HTTP errors ("Could not locate file", "Unauthorized access
 * to file", "... occurred while trying to load file"). Deliberately not "status": ONNX
 * Runtime's own errors say "Non-zero status code returned while running ...".
 */
const NETWORK = /failed to fetch|networkerror|network error|load failed|could not locate file|access to file|while trying to load file|ERR_[A-Z_]{3,}|offline|CORS/i;

const OUT_OF_MEMORY = /out of memory|could not allocate|allocation failed|memory access out of bounds|\bOOM\b/i;

/** A failed download (model or voice file), not a problem of the engine itself. */
export function isNetworkError(err) {
  const message = String(err?.message ?? err ?? '');
  return NETWORK.test(message) || (err?.name === 'TypeError' && /fetch/i.test(message));
}

export function isOutOfMemory(err) {
  return err?.name === 'RangeError' || OUT_OF_MEMORY.test(String(err?.message ?? err ?? ''));
}

/**
 * Should a failure on `device` make the worker switch to WASM for good? Only for errors of
 * WebGPU or ONNX Runtime itself (device lost, unsupported operator, a failed session run):
 * - a network error is not the GPU's fault, and WASM would need its own download anyway;
 *   the request fails and the WebGPU model stays loaded;
 * - out of memory is not WebGPU-specific, and loading a second model would make it worse;
 * - errors we raised ourselves (with a reason, such as UNKNOWN_VOICE) aren't the device's either.
 */
export function shouldFallBackToWasm(err, device) {
  if (device !== 'webgpu') return false;
  if (err?.reason) return false;
  return !isNetworkError(err) && !isOutOfMemory(err);
}
