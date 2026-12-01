// Pure helpers of the in-browser engine: WAV encoding, download progress, voice catalog, model cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { concatSamples, encodeWav16 } from '../src/engine/wav.js';
import { createDownloadProgress, formatDownload } from '../src/engine/download-progress.js';
import { KOKORO_VOICE_IDS, browserCatalog, englishVoices, isEnglishVoice, toVoice } from '../src/engine/voice-catalog.js';
import { MODEL_CACHE_NAMES, clearModelCache, isModelCached, likelyDevice } from '../src/engine/model-cache.js';
import { renderVoiceOptions } from '../src/shared/voices.js';
import { fakeCaches } from './helpers/fakes.js';

test('encodeWav16: header and clipped 16-bit samples', () => {
  const wav = encodeWav16(new Float32Array([0, 1, -1, 2, -0.5]), 24000);
  const view = new DataView(wav);
  const ascii = (o, n) => String.fromCharCode(...new Uint8Array(wav, o, n));
  assert.equal(wav.byteLength, 44 + 5 * 2);
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(view.getUint16(20, true), 1, 'PCM');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 24000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true)),
    [0, 32767, -32768, 32767, -16384],
  );
});

test('concatSamples joins in order', () => {
  assert.deepEqual([...concatSamples([new Float32Array([1, 2]), new Float32Array([]), new Float32Array([3])])], [1, 2, 3]);
});

test('download progress sums all files and tolerates unknown totals', () => {
  const p = createDownloadProgress();
  assert.equal(p.update({ status: 'initiate', file: 'config.json' }).total, 0);
  p.update({ status: 'progress', file: 'config.json', loaded: 50, total: 100 });
  p.update({ status: 'done', file: 'config.json' });
  const sum = p.update({ status: 'progress', file: 'onnx/model_quantized.onnx', loaded: 1000, total: 4000 });
  assert.deepEqual(sum, { loaded: 1100, total: 4100, file: 'onnx/model_quantized.onnx' });
  assert.equal(p.update({ status: 'ready', task: 'x' }), null);
  assert.equal(p.update({ status: 'something', file: 'x' }), null);
  assert.equal(formatDownload({ loaded: 1.5 * 1048576, total: 92 * 1048576 }), '1.5 / 92.0 MB');
  assert.equal(formatDownload({ loaded: 1048576 }), '1.0 MB');
});

test('voice catalog: English only, labelled and sorted like the backend', () => {
  assert.equal(isEnglishVoice('af_heart'), true);
  assert.equal(isEnglishVoice('jf_alpha'), false);
  assert.equal(isEnglishVoice('zm_yunxi'), false);
  assert.deepEqual(toVoice('bm_george'), { id: 'bm_george', label: 'George (GB, male)', language: 'en-GB', gender: 'male' });
  assert.deepEqual(
    englishVoices(['bm_lewis', 'am_adam', 'jf_alpha', 'af_sky', 'bf_emma', 'af_heart', 'af_heart']).map((v) => v.id),
    ['af_heart', 'af_sky', 'am_adam', 'bf_emma', 'bm_lewis'],
  );
  const catalog = browserCatalog();
  assert.equal(catalog.defaultProvider, 'browser');
  const [provider] = catalog.providers;
  assert.equal(provider.displayName, 'Kokoro (in browser)');
  assert.equal(provider.available, true);
  assert.equal(provider.defaultVoice, 'af_heart');
  assert.equal(provider.voices.length, KOKORO_VOICE_IDS.length);
  assert.equal(provider.voices[0].label, 'Alloy (US, female)', 'sorted by name, like the backend');
  assert.equal(provider.voices.find((v) => v.id === 'af_heart').label, 'Heart (US, female)');
});

test('the browser catalog renders with renderVoiceOptions unchanged', () => {
  const select = new JSDOM('<select></select>').window.document.querySelector('select');
  const found = renderVoiceOptions(select, browserCatalog(), { provider: 'browser', voice: 'bf_emma' });
  assert.equal(found, true);
  assert.equal(select.value, 'browser:bf_emma');
  assert.equal(select.querySelector('optgroup').label, 'Kokoro (in browser)');
});

test('model cache: detects the model file per dtype, clears both caches', async () => {
  const caches = fakeCaches();
  assert.equal(await isModelCached({ caches }), false);
  const cache = await caches.open('transformers-cache');
  await cache.put('https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/config.json', new Response('{}'));
  assert.equal(await isModelCached({ caches }), false, 'config alone is not the model');
  await cache.put(
    'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx',
    new Response('x'),
  );
  assert.equal(await isModelCached({ caches }), true);
  assert.equal(await isModelCached({ caches, dtype: 'q8' }), true);
  assert.equal(await isModelCached({ caches, dtype: 'fp32' }), false);
  await (await caches.open('kokoro-voices')).put('https://huggingface.co/x/voices/af_heart.bin', new Response('v'));
  await clearModelCache({ caches });
  for (const name of MODEL_CACHE_NAMES) assert.equal(await caches.has(name), false);
  assert.equal(await isModelCached({ caches: undefined }), false);
});

test('likelyDevice: WebGPU only with an adapter', async () => {
  assert.equal(await likelyDevice({}), 'wasm');
  assert.equal(await likelyDevice({ gpu: { requestAdapter: async () => null } }), 'wasm');
  assert.equal(await likelyDevice({ gpu: { requestAdapter: async () => ({}) } }), 'webgpu');
  assert.equal(await likelyDevice({ gpu: { requestAdapter: async () => { throw new Error('x'); } } }), 'wasm');
});
