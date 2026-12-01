// How long the offscreen document waits, with nothing playing, loading or downloading, before
// it asks the service worker to close it (OFFSCREEN_IDLE). Pure module.
//
// Trade-off: closing frees the loaded model (hundreds of MB: fp32 on WebGPU is 326 MB, plus
// GPU buffers); keeping it lets reading resume without reloading it (several seconds on WebGPU).

/** Default: nothing to resume soon, so give the memory back quickly (Chrome's own audio-only rule). */
export const IDLE_CLOSE_MS = 30_000;

/**
 * Paused with the in-browser model loaded: the user is likely to resume after a short break,
 * so the model stays warm this long. After that the memory matters more than a few seconds.
 */
export const WARM_IDLE_CLOSE_MS = 5 * 60_000;

/**
 * @param {{playerStatus?: string, engineState?: string}} state the player's status and the
 *   in-browser engine's state ('ready' = model loaded)
 * @returns {number} ms of idleness before asking to be closed
 */
export function idleDelay({ playerStatus, engineState } = {}) {
  // 'paused' means a session is loaded (a stopped or finished player is 'idle').
  return playerStatus === 'paused' && engineState === 'ready' ? WARM_IDLE_CLOSE_MS : IDLE_CLOSE_MS;
}
