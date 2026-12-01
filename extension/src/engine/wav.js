// WAV encoding for the in-browser engine. Pure module.
//
// kokoro-js's RawAudio.toWav() writes 32-bit float samples (96 KB per second at 24 kHz).
// 16-bit PCM sounds the same for speech and halves the size, which matters because every
// chunk is kept in the persistent audio cache (150 MB) and copied to the audio element.

/** Joins sample arrays into one. */
export function concatSamples(parts) {
  const length = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Float32Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Mono 16-bit PCM WAV.
 * @param {Float32Array} samples in [-1, 1] (clipped)
 * @param {number} sampleRate
 * @returns {ArrayBuffer}
 */
export function encodeWav16(samples, sampleRate) {
  const bytesPerSample = 2;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}
