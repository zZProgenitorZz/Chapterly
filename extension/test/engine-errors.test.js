// Which engine errors are downloads, which are out of memory, and which switch WebGPU to WASM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNetworkError, isOutOfMemory, shouldFallBackToWasm } from '../src/engine/engine-errors.js';

const error = (name, message, extra = {}) => Object.assign(new (globalThis[name] ?? Error)(message), extra);

test('a fetch TypeError is a network error and keeps WebGPU', () => {
  const err = new TypeError('Failed to fetch');
  assert.equal(isNetworkError(err), true);
  assert.equal(shouldFallBackToWasm(err, 'webgpu'), false);
});

test('"Failed to fetch" and transformers.js download messages are network errors, also as plain {name, message}', () => {
  for (const message of [
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'net::ERR_INTERNET_DISCONNECTED',
    'Could not locate file: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_bella.bin".',
    'Internal server error error occurred while trying to load file: "https://huggingface.co/x".',
    'Unauthorized access to file: "https://huggingface.co/x".',
  ]) {
    assert.equal(isNetworkError({ name: 'Error', message }), true, message);
    assert.equal(shouldFallBackToWasm(error('Error', message), 'webgpu'), false, message);
  }
});

test('WebGPU device lost and ONNX Runtime errors switch to WASM', () => {
  for (const message of [
    'WebGPU device was lost: (reason: unknown)',
    "GPUDevice lost: The device was lost because of a driver error",
    "Failed to run 'Kokoro'. Non-zero status code returned while running Conv node. Name:'/decoder/Conv' Status Message: ...",
    'no available backend found. ERR: [webgpu] Error: Failed to get GPU adapter.',
  ]) {
    const err = error('Error', message);
    assert.equal(isNetworkError(err), false, `${message}: "status" is not a network error`);
    assert.equal(shouldFallBackToWasm(err, 'webgpu'), true, message);
  }
});

test('out of memory does not switch to WASM', () => {
  for (const err of [
    error('RangeError', 'Array buffer allocation failed'),
    error('Error', 'WebAssembly.Memory(): could not allocate memory'),
    error('Error', 'out of memory'),
  ]) {
    assert.equal(isOutOfMemory(err), true, err.message);
    assert.equal(shouldFallBackToWasm(err, 'webgpu'), false, err.message);
  }
});

test('never falls back from WASM, nor for our own errors', () => {
  assert.equal(shouldFallBackToWasm(error('Error', 'GPUDevice lost'), 'wasm'), false);
  assert.equal(shouldFallBackToWasm(error('Error', 'Unknown Kokoro voice: xx', { reason: 'UNKNOWN_VOICE' }), 'webgpu'), false);
});
