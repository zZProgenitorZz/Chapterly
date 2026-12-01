import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_CLOSE_MS, WARM_IDLE_CLOSE_MS, idleDelay } from '../src/offscreen/idle-delay.js';

test('paused with the in-browser model loaded: keep the document (and model) for 5 minutes', () => {
  assert.equal(WARM_IDLE_CLOSE_MS, 5 * 60_000);
  assert.equal(idleDelay({ playerStatus: 'paused', engineState: 'ready' }), WARM_IDLE_CLOSE_MS);
});

test('every other case: 30 seconds', () => {
  assert.equal(IDLE_CLOSE_MS, 30_000);
  for (const [playerStatus, engineState] of [
    ['paused', undefined], // Own server, or the browser engine never started
    ['paused', 'idle'],
    ['paused', 'error'],
    ['idle', 'ready'], // stopped or finished: nothing to resume
    ['error', 'ready'],
    [undefined, undefined],
  ]) {
    assert.equal(idleDelay({ playerStatus, engineState }), IDLE_CLOSE_MS, `${playerStatus}/${engineState}`);
  }
  assert.equal(idleDelay(), IDLE_CLOSE_MS);
});
