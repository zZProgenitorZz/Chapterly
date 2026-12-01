// In-browser engine with a fake worker. The real model is never loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineError, ModelDownloadFailed, SLOW_STREAK, createBrowserEngine, toEngineError } from '../src/engine/browser-engine.js';
import { createTtsQueue } from '../src/engine/tts-queue.js';
import { TtsError, toErrorInfo } from '../src/player/tts-client.js';

const tick = () => new Promise((r) => setImmediate(r));

/**
 * Fake kokoro-worker.js: the real queue (tts-queue.js) in front of a generator the test
 * finishes by hand. Records every message it receives.
 */
function fakeWorker() {
  const received = [];
  const jobs = new Map(); // id -> {resolve, reject}
  const started = [];
  const queue = createTtsQueue(
    ({ id }) =>
      new Promise((resolve, reject) => {
        started.push(id);
        jobs.set(id, { resolve, reject });
      }),
  );
  const worker = {
    onmessage: null,
    onerror: null,
    terminated: false,
    received,
    started,
    reply(data) {
      worker.onmessage?.({ data });
    },
    postMessage(msg) {
      received.push(msg);
      if (msg.type === 'cancel') queue.cancel(msg.id);
      if (msg.type === 'generate') {
        queue.add(msg.id, msg, msg.priority).then(
          (result) => worker.reply({ type: 'result', id: msg.id, voice: msg.voice, ...result }),
          (err) => err.name !== 'QueueCancelled' && worker.reply({ type: 'error', id: msg.id, error: err }),
        );
      }
    },
    /** Finishes the running generation. */
    finish(id, { bytes = 8, duration = 1, elapsedMs = 100 } = {}) {
      jobs.get(id).resolve({ wav: new Uint8Array(bytes).buffer, duration, elapsedMs, device: 'wasm' });
    },
    fail(id, error) {
      jobs.get(id).reject(error);
    },
    terminate() {
      worker.terminated = true;
    },
  };
  return worker;
}

function setup(options = {}) {
  const workers = [];
  const engine = createBrowserEngine({
    createWorker: () => {
      const w = fakeWorker();
      workers.push(w);
      return w;
    },
    ...options,
  });
  return { engine, workers, worker: () => workers.at(-1) };
}

test('the worker starts lazily, on the first request', async () => {
  const { engine, workers } = setup();
  assert.equal(workers.length, 0);
  assert.deepEqual(engine.status(), { state: 'idle', slow: false });
  void engine.fetchSpeech('Hello.', { requestId: 'r1' });
  assert.equal(workers.length, 1);
});

test('result shape: WAV blob, provider browser, the voice, no fallback', async () => {
  const { engine, worker } = setup();
  const pending = engine.fetchSpeech('Hello there.', { requestId: 'r1', priority: 'now', voice: 'bf_emma' });
  await tick();
  assert.deepEqual(worker().received[0], { type: 'generate', id: 'r1', text: 'Hello there.', voice: 'bf_emma', priority: 'now' });
  worker().finish('r1', { bytes: 44 });
  const result = await pending;
  assert.deepEqual(Object.keys(result).sort(), ['blob', 'fallback', 'provider', 'voice']);
  assert.equal(result.provider, 'browser');
  assert.equal(result.voice, 'bf_emma');
  assert.equal(result.fallback, false);
  assert.ok(result.blob instanceof Blob);
  assert.equal(result.blob.type, 'audio/wav');
  assert.equal(result.blob.size, 44);
});

test('voice defaults to af_heart', async () => {
  const { engine, worker } = setup();
  const pending = engine.fetchSpeech('Hi.', { requestId: 'r1' });
  await tick();
  assert.equal(worker().received[0].voice, 'af_heart');
  worker().finish('r1');
  assert.equal((await pending).voice, 'af_heart');
});

test('abort sends cancel and rejects with the abort reason', async () => {
  const { engine, worker } = setup();
  const running = engine.fetchSpeech('First.', { requestId: 'r1' });
  const controller = new AbortController();
  const waiting = engine.fetchSpeech('Second.', { requestId: 'r2', priority: 'prefetch', signal: controller.signal });
  await tick();
  const reason = new DOMException('Chunk no longer needed', 'AbortError');
  controller.abort(reason);
  await assert.rejects(waiting, (err) => err === reason);
  assert.deepEqual(worker().received.at(-1), { type: 'cancel', id: 'r2' });
  worker().finish('r1');
  await running;
  await tick();
  assert.deepEqual(worker().started, ['r1'], 'the cancelled request never generated');
});

test('an already aborted signal rejects at once and sends nothing', async () => {
  const { engine, workers } = setup();
  const controller = new AbortController();
  controller.abort(new Error('stop'));
  await assert.rejects(engine.fetchSpeech('x', { signal: controller.signal }), /stop/);
  assert.equal(workers.length, 0);
});

test('a result that arrives after abort is ignored', async () => {
  const { engine, worker } = setup();
  const controller = new AbortController();
  const p = engine.fetchSpeech('x', { requestId: 'r1', signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(p, { name: 'AbortError' });
  worker().finish('r1'); // already running: it finishes, nobody listens
  await tick();
});

test('"now" overtakes waiting prefetch requests', async () => {
  const { engine, worker } = setup();
  const done = [];
  const track = (id, p) => p.then(() => done.push(id));
  track('p1', engine.fetchSpeech('a', { requestId: 'p1', priority: 'prefetch' }));
  track('p2', engine.fetchSpeech('b', { requestId: 'p2', priority: 'prefetch' }));
  track('p3', engine.fetchSpeech('c', { requestId: 'p3', priority: 'prefetch' }));
  track('n1', engine.fetchSpeech('d', { requestId: 'n1', priority: 'now' }));
  for (const id of ['p1', 'n1', 'p2', 'p3']) {
    await tick();
    worker().finish(id);
  }
  await tick();
  assert.deepEqual(worker().started, ['p1', 'n1', 'p2', 'p3']);
  assert.deepEqual(done, ['p1', 'n1', 'p2', 'p3']);
});

test('worker errors map to the typed errors', async () => {
  const { engine, worker } = setup();
  const p = engine.fetchSpeech('x', { requestId: 'r1' });
  await tick();
  worker().fail('r1', { name: 'TypeError', message: 'Failed to fetch', phase: 'load', modelCached: false });
  const err = await p.catch((e) => e);
  assert.ok(err instanceof ModelDownloadFailed);
  assert.ok(err instanceof TtsError);
  assert.equal(toErrorInfo(err).kind, 'ModelDownloadFailed');
  assert.equal(toErrorInfo(err).provider, 'browser');

  const q = engine.fetchSpeech('y', { requestId: 'r2' });
  await tick();
  worker().fail('r2', { name: 'RangeError', message: 'WebAssembly.Memory(): could not allocate memory', phase: 'load' });
  const oom = await q.catch((e) => e);
  assert.ok(oom instanceof EngineError);
  assert.equal(oom.reason, 'OUT_OF_MEMORY');
});

test('toEngineError: download vs engine failures', () => {
  const kinds = (info) => {
    const e = toEngineError(info);
    return [e.kind, e.reason ?? null];
  };
  assert.deepEqual(kinds({ name: 'Error', message: 'Could not locate file: "https://huggingface.co/x"', phase: 'load' }), ['ModelDownloadFailed', null]);
  assert.deepEqual(kinds({ name: 'TypeError', message: 'Failed to fetch', phase: 'load', modelCached: true }), ['EngineError', 'LOAD_FAILED'], 'cached model: not a download problem');
  assert.deepEqual(kinds({ name: 'Error', message: 'no available backend found', phase: 'load' }), ['EngineError', 'LOAD_FAILED']);
  assert.deepEqual(kinds({ name: 'Error', message: 'out of memory', phase: 'generate' }), ['EngineError', 'OUT_OF_MEMORY']);
  assert.deepEqual(kinds({ name: 'Error', message: 'Unknown Kokoro voice: xx', phase: 'generate', reason: 'UNKNOWN_VOICE' }), ['EngineError', 'UNKNOWN_VOICE']);
  assert.deepEqual(kinds({ name: 'TypeError', message: 'Failed to fetch', phase: 'generate' }), ['ModelDownloadFailed', null], 'a voice file download');
  assert.deepEqual(kinds({ name: 'Error', message: 'something odd', phase: 'generate' }), ['EngineError', 'GENERATION_FAILED']);
});

test('a crashed worker rejects pending requests and is replaced on the next request', async () => {
  const { engine, workers, worker } = setup();
  const statuses = [];
  engine.onStatus((s) => statuses.push(s.state));
  const p = engine.fetchSpeech('x', { requestId: 'r1' });
  await tick();
  worker().onerror({ message: 'Failed to load module script', preventDefault() {} });
  const err = await p.catch((e) => e);
  assert.ok(err instanceof EngineError);
  assert.equal(err.reason, 'WORKER_FAILED');
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(statuses, ['error']);
  void engine.fetchSpeech('y', { requestId: 'r2' });
  assert.equal(workers.length, 2);
});

test('status follows the worker and notifies listeners', async () => {
  const { engine, worker } = setup();
  const seen = [];
  const off = engine.onStatus((s) => seen.push(s));
  void engine.fetchSpeech('x', { requestId: 'r1' });
  worker().reply({ type: 'status', status: { state: 'downloading', loaded: 10, total: 100 } });
  worker().reply({ type: 'status', status: { state: 'loading' } });
  worker().reply({ type: 'status', status: { state: 'ready', device: 'webgpu' } });
  assert.deepEqual(
    seen.map((s) => s.state),
    ['downloading', 'loading', 'ready'],
  );
  assert.equal(seen[0].loaded, 10);
  assert.equal(seen[0].total, 100);
  assert.deepEqual(engine.status(), { state: 'ready', device: 'webgpu', slow: false });
  off();
  worker().reply({ type: 'status', status: { state: 'idle' } });
  assert.equal(seen.length, 3, 'unsubscribed');
});

test('slow is set after several chunks slower than real time, and cleared by a fast one', async () => {
  let rate = 1;
  const { engine, worker } = setup({ getPlaybackRate: () => rate });
  const run = async (id, opts) => {
    const p = engine.fetchSpeech('x', { requestId: id });
    await tick();
    worker().finish(id, opts);
    await p;
  };
  for (let i = 0; i < SLOW_STREAK - 1; i++) await run(`s${i}`, { duration: 2, elapsedMs: 3000 });
  assert.equal(engine.status().slow, false);
  await run('s-last', { duration: 2, elapsedMs: 3000 });
  assert.equal(engine.status().slow, true);
  await run('fast', { duration: 2, elapsedMs: 500 });
  assert.equal(engine.status().slow, false);
  rate = 2; // 2 s of audio plays in 1 s at 2x
  for (let i = 0; i < SLOW_STREAK; i++) await run(`r${i}`, { duration: 2, elapsedMs: 1500 });
  assert.equal(engine.status().slow, true, 'the playback rate counts');
});

test('listVoices asks the worker', async () => {
  const { engine, worker } = setup({ newId: () => 'v1' });
  const p = engine.listVoices();
  await tick();
  assert.deepEqual(worker().received[0], { type: 'voices', id: 'v1' });
  worker().reply({ type: 'voices', id: 'v1', voices: ['af_heart', 'bm_george'] });
  assert.deepEqual(await p, ['af_heart', 'bm_george']);
});
