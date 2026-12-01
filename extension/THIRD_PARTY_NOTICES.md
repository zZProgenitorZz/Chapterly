# Third-party notices

Chapterly is licensed under the GNU General Public License v3.0 or later (see `LICENSE` at the
repository root). It ships, or downloads at run time, the components below. Versions of the
vendored engine come from `vendor/versions.json`; their license texts are in `vendor/`.

| Component | Version | License | Upstream | Used for |
|---|---|---|---|---|
| kokoro-js | 1.2.1 | Apache-2.0 (`vendor/LICENSE.kokoro-js.txt`) | https://github.com/hexgrad/kokoro (npm: `kokoro-js`) | Runs the Kokoro voice in the browser (`vendor/kokoro.web.js`) |
| transformers.js | 3.5.1 (bundled in kokoro.web.js) | Apache-2.0 (`vendor/LICENSE.transformers.txt`) | https://github.com/huggingface/transformers.js | Downloads and caches the model, tokenizer, ONNX sessions |
| ONNX Runtime Web | 1.22.0-dev.20250409-89f8206ba4 | MIT (`vendor/LICENSE.onnxruntime-web.txt`) | https://github.com/microsoft/onnxruntime | Runs the model with WebGPU or WebAssembly (`vendor/ort-wasm-simd-threaded.jsep.*`, and its JavaScript inside kokoro.web.js) |
| phonemizer.js | 1.2.1 (bundled in kokoro.web.js) | Apache-2.0 (`vendor/LICENSE.phonemizer.txt`) | https://github.com/xenova/phonemizer.js | Turns text into phonemes for Kokoro |
| eSpeak NG | as bundled in phonemizer.js 1.2.1 (version not stated) | GPL-3.0 (`vendor/LICENSE.espeak-ng.txt`) | https://github.com/espeak-ng/espeak-ng | The phonemizer itself, compiled to WebAssembly inside phonemizer.js |
| Kokoro-82M (v1.0, ONNX) | v1.0 | Apache-2.0 | https://huggingface.co/hexgrad/Kokoro-82M, ONNX export https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX | The voice model and voices, by hexgrad. **Not shipped**: downloaded from Hugging Face on first use and cached in the browser |
| Mozilla Readability | 0.6.0 | Apache-2.0 (`src/content/lib/Readability.LICENSE.md`) | https://github.com/mozilla/readability | Finds the chapter text on sites without their own extractor |
| Inter, Inter Tight | 5.3.0 (@fontsource) | SIL Open Font License 1.1 (`fonts/OFL.txt`) | https://github.com/rsms/inter, https://github.com/rsms/inter-tight | Fonts of the popup and settings page |

Because eSpeak NG is GPL-3.0 and ships inside the extension, the extension as distributed is
GPL-3.0-or-later. The source code is the Chapterly repository; the vendored files can be
regenerated from their npm packages with `npm run vendor` (see `vendor/README.md`).
