# Chapterly extension

A Chrome extension (Manifest V3) that reads web novel chapters aloud, or just selected text.

By default the voice runs **inside the extension**: [Kokoro](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) generates speech in your browser, so there is nothing else to install and chapter text never leaves your computer (see [the in-browser engine](#the-in-browser-engine) and [PRIVACY.md](../PRIVACY.md)). If you prefer, Chapterly can use your own Chapterly backend instead, which also offers Microsoft Azure voices (see [Own server (advanced)](#own-server-advanced)).

The extension is plain JavaScript with no bundler and no build step. The engine's third-party files are copied into `vendor/` by `npm run vendor` and committed (see [Vendored engine files](#vendored-engine-files)). The extension contains no secrets.

## Load it in Chrome

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick this `extension/` folder.
2. Open a chapter page, open the toolbar popup and click **Read chapter**. To read only part of a page, select the text and use **Read selection**, or right-click it and choose **Read aloud with Chapterly**.
3. The first time, Chapterly downloads its voice from Hugging Face. The popup shows a progress bar. After that, reading starts within a few seconds and works offline.

The first time you click **Read chapter** on a site, Chrome asks for permission to access that site. Only that one site is requested, never all sites.
- **If you deny it,** reading still works through `activeTab`: clicking the extension's button grants one-off access to the current tab.
- **Why the extension asks anyway:** `activeTab` access is lost once the tab navigates. A later step (auto next chapter) needs to inject into the next chapter page without another click. `chrome.permissions.contains` is the only record of what's granted; the extension stores nothing extra.

## The in-browser engine

Settings → **Voice engine → In your browser (recommended)** is the default for new installs. Installs updated from a version before 0.6.0 keep **Own server**, with the voice they had.

**What runs where.** The offscreen document starts a dedicated module worker (`src/engine/kokoro-worker.js`) on the first request. The worker runs [kokoro-js](https://www.npmjs.com/package/kokoro-js) 1.2.1 on ONNX Runtime Web. Inference never runs on the offscreen document's main thread, so playback doesn't stutter. The worker and the loaded model stay alive while the offscreen document lives.

**WebGPU or WASM.**
- With WebGPU (`navigator.gpu` and an adapter), the worker loads the fp32 model on the GPU.
- Otherwise it uses WebAssembly on the CPU with the 8-bit (q8) model.
- If WebGPU fails to load or to generate, the worker switches to WASM by itself. Settings shows which one is in use ("Runs on your graphics card (WebGPU)" or "…processor (WebAssembly)").

**First download.**
- The model comes from `huggingface.co` (redirected to Hugging Face's CDN). WASM uses q8 (about 92 MB); WebGPU uses fp32 (about 326 MB). Each voice adds about 0.5 MB the first time it's used.
- The download starts when you first press **Read**, never on install. The popup's warm start skips the engine until the model is downloaded.
- The popup explains it once ("Chapterly downloads its voice once (about 90 MB)…", or 330 MB on a WebGPU machine), then shows "x / y MB" while downloading and "Loading voice…" while the model loads.
- There's no client timeout while downloading: a slow connection just takes longer. If the download fails: "Couldn't download the voice. Check your internet connection and try again."
- No host permission is needed for the download: Hugging Face sends CORS headers.

**Cache.**
- transformers.js keeps the model files in Cache Storage (`transformers-cache`), and kokoro-js keeps the voice files in `kokoro-voices`.
- The `unlimitedStorage` permission keeps Chrome from evicting them.
- Later loads read from the cache with no network requests, so reading works offline.
- Settings → **Remove downloaded voice** deletes both caches.

**Speed.** Measured on a 16-core Windows laptop with WebGPU in Chrome 158:

| Device | Speed | A 300-char chunk | A 600-char chunk |
|---|---|---|---|
| WebGPU (fp32) | about 2× real time | ~9 s | ~16–20 s for ~33 s of audio |
| WASM (q8), 4 threads | about 0.53× real time | ~34 s for 18 s of audio (single thread: ~48 s) | |

- **Threads.** The manifest makes extension pages cross-origin isolated (`cross_origin_embedder_policy: require-corp`, `cross_origin_opener_policy: same-origin`), so the offscreen document and its worker get `SharedArrayBuffer` and ONNX Runtime runs WASM on several threads. It picks min(4, half the cores); the bundle doesn't expose `numThreads`. Model downloads still work under COEP, because they are CORS requests, including the redirect to Hugging Face's CDN.
- On WASM, playback still can't keep up on that laptop.
- If generation is slower than playback for 3 chunks in a row, the popup says so.
- Loading a cached model takes about 2 s (WebGPU).

**Chunks.**
- Kokoro reads at most 510 phoneme tokens per call and silently drops the rest, at about 420–450 characters of English (the audio stops growing at about 25 s).
- In browser mode chunks are therefore at most 300 characters, and the first at most 200 for a fast start (`ENGINE_CHUNK_OPTIONS` in `src/shared/chunker.js`). Every chunk is one generation, so a skip or stop never waits behind the second half of a chunk.
- As a safety net for longer text (a selection, a session chunked by an older version), the worker generates it in sentence groups of at most 300 characters and joins them, and stops between groups if the request was cancelled.
- The audio is 16-bit mono WAV at 24 kHz, about 48 KB per second. kokoro-js's own `toWav()` writes 32-bit float, twice the size.

**Queue.** One generation at a time. A `now` request (the chunk a listener waits for) runs before waiting `prefetch` requests, first come first served within a priority. Aborting a request that's still waiting drops it. Aborting the running one aborts its signal: a single generation can't be interrupted, but the worker stops before the next sentence group (`src/engine/tts-queue.js`).

**Offscreen lifetime.**
- The offscreen document is created with the `AUDIO_PLAYBACK` and `WORKERS` reasons. `WORKERS` has no automatic close, so a first download of several minutes isn't cut off after Chrome's 30 seconds without audio.
- The document asks the service worker to close it (`OFFSCREEN_IDLE`) once nothing has played, loaded or downloaded for a while (`idleDelay()` in `src/offscreen/idle-delay.js`). While paused with the in-browser model loaded that is 5 minutes, so resuming after a short break needs no model reload (several seconds on WebGPU). In every other case it is 30 seconds, as before, so the memory (hundreds of MB) is given back quickly.
- On the next command the session is restored. The model is reloaded from the cache ("Loading voice…"), not downloaded again.

**No remote code.** The extension pages' CSP is `script-src 'self' 'wasm-unsafe-eval'`. Everything executable (kokoro-js, transformers.js, ONNX Runtime and its `.wasm`) is in `vendor/`, and the worker points ONNX Runtime's `wasmPaths` there instead of its CDN default. Only model data is downloaded.

### Vendored engine files

`npm run vendor` (`scripts/vendor.mjs`) copies these from `node_modules` into `vendor/`:
- kokoro-js's browser build (`kokoro.web.js`). It bundles transformers.js 3.5.1, ONNX Runtime Web's JavaScript and phonemizer.js (eSpeak NG as inlined wasm).
- ONNX Runtime Web's `ort-wasm-simd-threaded.jsep.mjs` and `.wasm`.
- The license texts.

The script checks that the ONNX Runtime version inside the bundle matches `node_modules/onnxruntime-web` (pinned in `package.json` for that reason). `vendor/README.md` lists the versions. The Web Store zip must contain `vendor/`, so it's committed. To update kokoro-js, change its exact version in `package.json`, then run `npm install && npm run vendor`.

## Own server (advanced)

Settings → **Voice engine → Own server (advanced)** uses the Chapterly backend in this repo instead (see the [root README](../README.md)). It runs Kokoro on your own computer or another one, and can add Microsoft Azure voices. Backend URL and API token show only in this mode.

1. Start the backend from the repo root with `mvn spring-boot:run`.
2. In Settings, choose **Own server (advanced)**. The default backend URL is `http://localhost:8080`.

**Host permission.** The extension has no host permission for the backend by default; any address falls under the optional `http://*/*` and `https://*/*` permissions.
- Choosing Own server, or saving a backend URL, asks Chrome for access to that address.
- If you decline, it still works: the backend's CORS settings allow every extension origin.

Each engine keeps its own voice. The backend's choice is stored as `provider` and `voice`, and the browser engine's as `browserVoice`. Switching engines loses neither, and switching while reading restarts the current chunk with the other engine.

**Backend on another machine** (for example over Tailscale, see the [root README](../README.md#run-with-docker)): set the backend URL to that machine's address, such as `http://100.101.102.103:8080`, and enter the backend's `CHAPTERLY_API_TOKEN` under **Settings → API token**.
- The token is sent as `X-Chapterly-Token` with every request (speech, voice list, cancel). It's stored in `chrome.storage.local` on this computer only, never synced.
- Leave it empty for a local backend without a token.
- A missing or wrong token shows "The backend requires an API token…" or "The backend rejected the API token…" in the popup and in Settings, instead of a generic error. Saving the token reloads the voice list, so you see right away whether it's accepted.

## Controls while reading

Reading works much like Microsoft Edge's Read Aloud. Every chunk is one paragraph. A long paragraph (over 600 characters) is read in parts, split on sentence boundaries, and the part being read gets an extra highlight.

| Action | Popup | Global shortcut | On the chapter page |
|---|---|---|---|
| Play / pause | ⏯ button | `Alt+Shift+P` | `k`, or the floating ⏯ |
| Next chunk (next paragraph, or next part of a long one) | ⏭ | | `→`, or the floating ⏭ |
| Previous chunk (restarts the current one if more than 3 s in) | ⏮ | | `←`, or the floating ⏮ |
| Next paragraph (skips any remaining parts) | | `Alt+Shift+Right` | |
| Previous paragraph | | `Alt+Shift+Left` | |
| Faster / slower (±0.1x) | `+` / `−` (click the value to reset to 1x) | not set by default | |
| Jump to a paragraph | | | click it |

**Global shortcuts** work even when another tab has focus. Chrome allows at most four suggested keys, so "faster" and "slower" have none. You can set or change every shortcut in `chrome://extensions/shortcuts` (Settings has a button for it). The popup footer shows the keys that are actually in effect.

**"Previous paragraph"** follows the same rule as ⏮: if you're already past the first part of the current paragraph, or more than 3 seconds into it, it goes back to the start of that paragraph first.

**Page keys** (`←`, `→`, `k`) only work on the page of the chapter being read, and only while "Arrow keys control reading" is on (the default). They're ignored while you type in a field or hold a modifier key. Space is left alone so it still scrolls the page. Some novel sites use the arrow keys for their own chapter navigation; while a chapter is being read, Chapterly takes those keys.

**Skipping is instant** whenever the target is already in memory, which is usual: the player keeps about 1500 characters (up to 6 chunks) requested ahead and the last 5 chunks behind (see [Prefetch and the audio cache](#prefetch-and-the-audio-cache)). Pressing next or previous several times quickly never overlaps audio or plays a stale chunk:
- **The highlight moves at once** with every press, also while paused.
- **Audio is requested once.** A target that isn't cached is only requested after 200 ms without another press, so five quick presses of ⏮ ask the engine for one chunk, not five. A cached target plays immediately, with no delay.

### Click to jump

While a chapter is being read, a plain click on a paragraph jumps reading to that spot and keeps playing (or starts, if paused or stopped). Paragraphs show a pointer and a faint dotted underline on hover, so it's clear they're clickable.

- **Precision:** the clicked word is found with `document.caretPositionFromPoint` (falling back to `caretRangeFromPoint`). Its offset is mapped onto the same normalised text the extractor produced, and reading starts at the part of the paragraph that contains it. Clicking a paragraph's padding, or anywhere without a text caret, starts at the paragraph's first part.
- **No jump when:** you click a link, button or form control; you select text; you double-click; you hold a modifier key; or "Click a paragraph to read from there" is off in Settings.
- **Approximation:** if a paragraph's live text can't be matched exactly to the extracted text, the click starts at that paragraph's beginning. This can happen with the generic extractor, which sometimes maps a paragraph to a wrapper element, or with text Chapterly dropped, such as an author's-note line.
- The right-click item **Chapterly: read from here** still works.

### Floating buttons on the page

Small previous / play-pause / next buttons that stay on the reading page, so you can skip or pause with the mouse while the popup is closed. **Off by default.** Turn them on with **Floating buttons on the page** in the popup or in Settings; the change applies to the open page at once.

- **Where they show:** on the page of the chapter being read (the popup says so under the switch, and says "Press Read chapter to show them" when no chapter is being read), while that chapter session is the active one: playing, paused, loading, after ⏹ Stop, and when the chapter has finished. They disappear when you turn the setting off, when another session starts, in fullscreen, and when printing. After "Continue with the next chapter" they appear on the next chapter page at the same spot.
- **Not for selections:** "Read selection" sessions don't inject anything into the page, so they have no floating buttons.
- **What they do:** the same as `←`, `k` and `→` on the page. The middle button shows ⏸ while playing, a thin pulsing ring while loading or buffering, and a rose dot on an error (hover it for the message). The buttons work with Tab and Enter/Space too; the page keys keep working as before.
- **Moving them:** drag the grip (the six dots), or drag anywhere on the pill once you've moved more than 4 px (a press without movement is a normal click; a drag never clicks). They always stay fully on screen, 8 px from the edges, also after the window is resized. **Double-click the grip** to put them back in the default spot, 24 px from the bottom-right corner.
- **Remembered per computer:** the position is stored in `chrome.storage.local` as the nearest corner plus the distance to it (`{corner, dx, dy}`), so it stays in the same corner when the window changes size. It is not synced, because screens differ.
- **Isolation:** the buttons live in a closed shadow root on a single `position: fixed` element under `<html>`, created only when they are first shown. The site's CSS can't change them, they don't shift the page's layout, and clicks on them never reach the page (no accidental click-to-jump). Capture-phase listeners that the site registered on `window` or `document` still see the click, because they run before the event reaches the buttons.
- **State:** the service worker sends `CONTROLS_STATE {url, status, index, total, error}` to the reading tab only when the status or the chunk changed, and again whenever a page becomes the session's page. When the buttons are injected or become active, they also ask once with `GET_CONTROLS_STATE`.

### Speed

Speed ranges from 0.75x to 2.5x in steps of 0.1x. You can change it in the popup or with the faster/slower shortcuts, and set a default in Settings.
- **Instant:** it's the audio element's `playbackRate` (pitch preserved), so changing it never requests new audio and prefetched chunks stay valid.
- **Remembered:** it's saved in `chrome.storage.sync` as `playbackRate` and sent with every session load, including a restore after a long pause.

### Continue with the next chapter

**"Continue with the next chapter"** is a checkbox in the popup and in Settings. It's **off** by default, and it's checked when a chapter *ends*, so switching it while a chapter plays counts for that chapter.

- **When on:** at the end of a chapter, Chapterly:
  1. navigates the same tab to the chapter's next-chapter link (the badge shows `→`),
  2. waits for the page to load (up to 20 seconds),
  3. extracts the chapter, and starts reading it.
- **When off:** reading stops, the badge shows `✓`, and the popup shows "Chapter finished" with a **Next chapter** button that runs the same steps once.
- **Site permission:** automatic continuation needs Chapterly's access to that site. That's the per-site permission the popup asks for the first time you click **Read chapter**. Without it, the popup says "Allow Chapterly on this site to continue automatically" and offers an **Allow on this site** button.
- **If you moved on** (navigated the tab elsewhere or closed it), nothing happens. If the next page has no chapter text, reading stops with a notice.

### Moving to another page yourself

When the tab of the chapter being read goes to another page (you clicked the site's "Next" link, typed a URL, went back, or reloaded), Chapterly pauses reading, saves the position, cancels every prefetch (only a current chunk that is already loaded is kept) and sets the badge back to idle. The old page no longer counts as the session's page, so its keys and floating buttons switch off. The old chapter no longer plays on or keeps Kokoro busy. A change of only the `#hash` isn't a new page, and the automatic "Continue with the next chapter" navigation is not affected.

Two independent signals report it, because Chapterly has neither the `tabs` nor the `webNavigation` permission:
- **From the page:** while it has the active session, the page sends `PAGE_LEAVING` on `pagehide`. For sites that change the URL without loading a new page (single-page apps), it also checks on `popstate` and once a second.
- **From `chrome.tabs.onUpdated`:** without the `tabs` permission or the site's host permission, Chrome leaves out the new URL. So a `loading` status of the session's tab counts as leaving too; a reload drops the paragraph marks anyway, so pausing is right.

Both may fire for one navigation; the second one changes nothing (a paused player isn't paused again).

**Warm start:** when you open the popup on a web page that isn't the one being read, and Chapterly already has permission for that site, the service worker quietly extracts the chapter and fetches its first chunk (or the chunk of your remembered position) without playing anything. **Read chapter** then reuses that work and starts almost at once.
- Nothing changes until you press **Read chapter**: the session being read, its highlight, the popup and the badge stay as they were. If something is playing, it keeps playing; the first chunk is only fetched into the audio cache.
- The prepared chapter is dropped after 2 minutes, when another session starts, or when the page reloads.
- Without the site permission nothing is prepared (the permission prompt needs your click on **Read chapter**).

### Remembered positions

Chapterly remembers where you are in each novel, in `chrome.storage.local` under `positions`.
- **What's stored:** one entry per novel. The key is the extractor plus the series title, or the chapter URL when the series isn't known. At most 200 novels are kept; the oldest are dropped.
- **When it's saved:** at most every 5 seconds while reading, and also on pause, on stop and at the end of a chapter.
- **Resuming:** when you click **Read chapter** on the exact chapter URL of a saved position that isn't at the very start or end, the popup offers **Resume from paragraph N** (the default) or **Start from the top**. Positions are matched by paragraph, not chunk, because chunking can change between versions.
- **Settings → Forget saved positions** clears them all.

## Troubleshooting

- **Keys or floating buttons misbehave after an update:** after updating or reloading the extension, Chapterly re-injects its page scripts on the next Read chapter; if keys or the floating buttons still misbehave, refresh the page once.
  - **Why:** a tab keeps the previous version's page scripts after a reload, but they are cut off from the extension. Every injection is therefore stamped with an id that is new for each extension load (kept in `chrome.storage.session`). A stamp from an older load counts as "not injected": its install guards are reset, old floating buttons are removed, and the current scripts are injected again.
  - **Old scripts stay quiet:** page scripts check `chrome.runtime.id` before handling a key or click, so a cut-off copy never swallows input (and its floating buttons remove themselves). This protects every future reload. Scripts injected by versions from before this change don't have that check, which is why one page refresh can still be needed.

## Choosing a voice

**In browser mode** the list holds Kokoro's 28 English voices ("Kokoro (in browser)", default `af_heart`, "Heart (US, female)"). It's built locally from a static list in `src/engine/voice-catalog.js`, in the same shape as `GET /api/voices`, so listing voices never loads the model. The choice is stored as `browserVoice`. The popup shows, for example, **Voice: Heart (Kokoro, in browser)**. **Preview** in Settings is generated and played by the offscreen document with the engine it already has (`PREVIEW_VOICE` → `PLAYER_PREVIEW`, on its own `<audio>` element at `now` priority), so no second model is loaded; reading is paused first ("Paused reading to play the preview"). Progress comes from the same engine status as the popup. With Own server the options page fetches the sample itself.

**In Own server mode** the voice list comes from the backend (`GET /api/voices`), grouped by provider:
- **Kokoro (local)** is the default. Its default voice is `af_heart`, "Heart (US, female)".
- **Microsoft Azure** voices, such as Brian, can be selected only when the backend has Azure credentials. Otherwise the group shows a single disabled "Not configured on the backend" entry.
- Each provider's default voice is marked "· default".

**Where to pick it:**
- **Settings (options page):** the **Voice** select. **Preview** plays "This is how chapters will sound with this voice." If the backend can't be reached, the page shows the error and keeps your stored choice.
- **Popup:** a compact voice select above the controls, so you can switch while reading.

The choice is saved in `chrome.storage.sync` as `provider` and `voice`. Every TTS request sends it to the backend, which tries that provider first.

**Fallback:** if the chosen provider is down, times out or is out of quota, the backend can answer with another provider's default voice. The popup then shows, for example, **Voice: Brian (Azure, fallback)** instead of **Voice: Heart (Kokoro)**.

**Switching mid-chapter:**
1. The service worker sees the settings change and sends `PLAYER_SET_VOICE` to the offscreen player.
2. The player stops the current audio, drops the prefetched chunks (they were made with the old voice) and restarts the **current chunk from its beginning** in the new voice.
3. If you were paused, it stays paused, with the new voice loaded.

Nothing overlaps, and no old-voice audio plays later. If Chrome closed the offscreen document during a long pause, the restored session uses the voice that's selected now.

The extension needs no extra host permissions for any of this: in Own server mode only the backend talks to Kokoro and Azure.

## How it works

```
popup ──READ_CHAPTER / READ_SELECTION / PLAYER_COMMAND──▶ service worker ──PLAYER_*──▶ offscreen document
  ▲                                                        │  │   ▲                    Player + AudioCache
  └──────────────────── PLAYER_STATE ──────────────────────┘  │   └─── PLAYER_EVENT ───┘     │
                                                              │                              ▼
                          executeScript(files) + extract()    │  HIGHLIGHT   browser: kokoro-worker.js
                                                              │              server:  POST {backend}/api/tts
                          ┌───────────────────────────────────┘
                          ▼
                  page: src/content/*   (extraction, highlight, "read from here")
```

| Part | File(s) | Role |
|---|---|---|
| Service worker | `src/background/service-worker.js` | The coordinator. See the list below. It keeps nothing important in memory. |
| Session store | `src/shared/session-store.js` | `getActiveSession`, `saveActiveSession` and `updatePosition`, backed by `chrome.storage.session`. Also holds the latest player snapshot and the restore logic. |
| Content scripts | `src/content/*` | Extract the chapter (ChapterDocument), clean it, highlight the paragraph being read, remember which paragraph was right-clicked, page keys and click-to-jump (`page-controls.js`), and the floating buttons (`floating-controls.js`). |
| Chunker | `src/shared/chunker.js` | `chunkParagraphs(paragraphs, chunkOptionsFor(engine))` returns `[{index, text, paragraphIndexes}]`. It's a pure function. |
| Offscreen document | `src/offscreen/*` | Owns playback with two `<audio>` elements. It fetches audio itself, from the engine of the voice selection (`provider: 'browser'` = in-browser engine); audio never passes through runtime messaging. Reports the engine's status as `ENGINE_STATUS`; the service worker keeps it in `chrome.storage.session` (`engineStatus`) for the popup and Settings. |
| Browser engine | `src/engine/*` | `browser-engine.js`: `createBrowserEngine({createWorker})` gives `fetchSpeech(text, {signal, requestId, priority, voice})` with the same result shape and abort contract as the TTS client (`{blob: audio/wav, provider: 'browser', voice, fallback: false}`), plus `status()` and `onStatus()`. Typed errors `ModelDownloadFailed` and `EngineError`. `kokoro-worker.js`: the worker. `tts-queue.js`, `engine-errors.js`, `download-progress.js`, `wav.js`, `voice-catalog.js`, `model-cache.js`: pure helpers. |
| Player | `src/player/player.js` | Plays a session. See the list below. |
| AudioCache | `src/player/audio-cache.js` | Prefetching. See the list below. |
| TTS client | `src/player/tts-client.js` | `fetchSpeech(text, {baseUrl, signal, provider, voice, requestId, priority})` returns `{blob, provider, voice, fallback}`, read from the `X-TTS-*` headers. `requestId` and `priority` (`now` or `prefetch`) go out as `X-Chapterly-Request-Id` and `X-Chapterly-Priority`; when `signal` aborts, it also sends `DELETE /api/tts/requests/{requestId}` (fire-and-forget) so the backend drops the request if it is still queued. `fetchVoices(baseUrl)` gets the voice list. Errors are typed and include the provider from the error body. The client timeout is 45 seconds, above the backend's 30-second Kokoro timeout. |
| Audio store | `src/player/audio-store.js` | The persistent audio cache (Cache Storage). See [Prefetch and the audio cache](#prefetch-and-the-audio-cache). |
| Voices | `src/shared/voices.js`, `src/shared/error-messages.js` | Builds the grouped voice `<select>` and the "Voice: …" line, and turns errors into text that names the provider (for example "Kokoro is not running. Start the Kokoro server on localhost:8880."). |
| Popup, options | `src/popup/*`, `src/options/*` | The UI, the voice engine choice and the backend URL setting. Both use `src/shared/theme.css` (dark only: colour tokens, cards, pill buttons, the toggle switch) with Inter and Inter Tight bundled in `fonts/` (SIL OFL, `fonts/OFL.txt`), so no font is fetched from the network. |

**Service worker:**
- Context menus, offscreen document lifecycle (`ensureOffscreen()`), page injection, command routing, page highlight and the badge.
- Badge: `▶` while playing, `!` on error, `✓` when the chapter is finished.
- Popup and page commands, shortcuts, "Read chapter", "read from here", the warm start and tab navigation all run through **one serial queue**, so a burst of commands after a long pause restores the session once. When the offscreen player already holds the active session, a command costs one `GET_STATE` and no storage reads.
- Content scripts are injected only if `ChapterlyContent.extract` isn't in the tab yet (a small probe script checks first).
- It highlights on `chunkStarted` and on `chunkSelected` (a seek, also while paused).

**Player:**
- `load({sessionId, title, chunks, startIndex, startTime, paused, prepared})`. `paused` loads the chunk at `startTime` without playing (status `paused`); `prepared` does the same for a warm start, and a later `load()` of that session at that chunk keeps the audio.
- Commands: `play`, `pause`, `stop`, `seekToChunk`, `next`, `previous`, `nextParagraph`, `previousParagraph`, `setVoice`, `dropPrefetches`, `unload`. `previous` restarts the current chunk if you're more than 3 seconds in; otherwise it goes back one chunk.
- Seeks emit `chunkSelected` at once and request uncached audio after 200 ms without another seek.
- `playbackRate` is a field, defaulting to 1, and applies to both audio elements.
- States: `idle`, `loading`, `buffering`, `playing`, `paused`, `error`.

### Prefetch and the audio cache

**AudioCache** (`src/player/audio-cache.js`), one per session, in memory:
- **The current chunk is urgent.** It is requested at once with priority `now`, whatever else is in flight.
- **Prefetches wait for it.** Only once the current chunk is ready are the chunks ahead requested, with priority `prefetch`, closest first and one at a time, until at least 1500 characters or 6 chunks are queued ahead. One at a time keeps up easily with the backend: a GPU Kokoro chunk takes about a second, playing it much longer. The in-browser engine runs one generation at a time anyway; on WebGPU it stays ahead at about 2× real time. After a seek, all capacity goes to the chunk you're waiting for.
- **Back buffer.** Ready chunks behind the current one are kept: the previous chunk always, then back to 5 chunks as long as they add up to at most 2000 characters. Going back a few chunks needs no request.
- **Ahead after a backward seek.** Ready chunks just past the new window, up to 3 beyond it, are kept too.
- **Aborting.** A request still loading is aborted only if it is more than 3 chunks outside the new window; a nearer one finishes, because it'll be needed shortly. Every abort also tells the backend to drop the request (see [the Kokoro queue](../README.md#the-kokoro-queue)), so Kokoro doesn't spend time on audio nobody wants.
- Retries a failed request once after 1 second, with a new request id.

**Persistent audio cache** (`src/player/audio-store.js`): finished chunks (MP3 from the backend, WAV from the in-browser engine) are also stored with the Cache Storage API (`caches.open('chapterly-audio-v1')`), which works in the offscreen document and outlives it.
- **Key:** a synthetic URL `https://chapterly.cache/<sha256>` of the requested provider, voice and text. The in-browser engine's provider is `browser`, so its audio never mixes with the backend's Kokoro. Audio from a fallback provider is never stored, so you still get your chosen voice later.
- **Use:** the AudioCache looks a chunk up there before requesting it, and writes each fetched chunk there without making playback wait. Resuming after a long pause, going back further and reading a chapter again are instant. The content type is kept, so WAV chunks come back as `audio/wav`.
- **Size:** an LRU index lives in the same cache; above 150 MB the least recently used chunks are deleted. An MP3 chunk is about 30–150 KB; a WAV chunk of the in-browser engine about 0.4–1.7 MB (about 48 KB per second of audio).
- **Settings → Clear audio cache** deletes it all (the options page also shows how much is stored).

### Reading a chapter

1. **Inject.** The popup's **Read chapter** sends `READ_CHAPTER`. The service worker injects `CONTENT_SCRIPT_FILES` with `chrome.scripting.executeScript({files})`, then calls `ChapterlyContent.extract()` in the page. These are classic scripts, not modules, so they share the `globalThis.ChapterlyContent` namespace.
2. **Extract.** `extract()` builds a **ChapterDocument**: `{url, title, seriesTitle, paragraphs: [{index, text}], nextChapterUrl, prevChapterUrl, extractorId, charCount}`. Steps:
   1. It removes marks from any earlier run.
   2. It marks hidden elements and note blocks in the *live* DOM (`data-chapterly-hidden`).
   3. It picks the first site extractor whose `matches(location, document)` is true, falling back to the generic extractor.
   4. It tags each paragraph's live element with `data-chapterly-p="<index>"` so it can be highlighted.
3. **Check.** If there are fewer than 3 paragraphs or under 500 characters, the popup shows "No chapter text found on this page".
4. **Chunk and store.** Each paragraph becomes its own chunk; paragraphs are never merged. A paragraph over 600 characters is split on sentence boundaries into parts. Each chunk records `paragraphIndex`, `part`/`parts`, and `startOffset`/`endOffset` within the normalised paragraph text. The very first chunk is at most 400 characters (Own server) or 200 characters (in-browser engine, where every chunk is at most 300), so audio starts quickly. The session (`{sessionId, tabId, url, title, extractorId, nextChapterUrl, prevChapterUrl, chunks, currentIndex}`) is saved as `activeSession` in `chrome.storage.session`.
5. **Play.** The offscreen Player plays the chunks. While element A plays chunk *i*, element B already holds chunk *i+1*, so on `ended` B starts at once. If *i+1* isn't ready yet, the status becomes `buffering`.
6. **Follow along.** On every `chunkStarted`, the service worker:
   - stores `currentIndex`,
   - sends `HIGHLIGHT {paragraphIndexes}` to the tab, which highlights those paragraphs and scrolls them into view only if they're off screen.
   - On `sessionFinished`, it logs the event and sets the badge to `✓`. This is the hook for auto-next-chapter later.
7. **Long pauses.** Chrome closes the offscreen document after about 30 seconds without audio, and its in-memory audio with it. On the next command the service worker recreates it and reloads the stored session at `currentIndex`, once, however many commands arrive:
   - **Paused before:** the player comes back **paused** at the same spot (the chunk comes from the persistent audio cache, at the stored position). Play continues from there; next/previous/click move the highlight and stay paused, as they would have before the pause.
   - **Playing before** (the document closed for another reason): it is restored and keeps playing.
   - Otherwise it comes back idle at `currentIndex`, as before.
8. **Read from here.** While a chapter session is active, right-clicking a paragraph and choosing **Chapterly: read from here** jumps to the chunk that contains that paragraph.

### Cleaning (`src/content/cleaning.js`)

These rules apply to every extractor:
- **Invisible text is skipped.** This covers `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, "sr-only" clipping, zero-size boxes with hidden overflow, and elements pushed off the page. Some sites inject hidden anti-piracy sentences; Royal Road does this with a randomly named class hidden from a `<style>` block. Visibility is checked on the live page *before* the clone is made for Readability.
- **Note blocks are dropped.** These are elements whose class or id contains `author-note`, `authors-note`, `translator`, `a/n`, `notes`, and similar.
- **Note paragraphs are dropped.** These start with "A/N", "Author's note", "TL note", "T/N", "TN:", and similar.
- **Promo lines are dropped.** These are lines that are only Patreon, Discord or Ko-fi links or calls to action.
- **Nav text is dropped.** For example: "Previous Chapter | Table of Contents | Next Chapter".
- **Whitespace is normalised.** `<br>` breaks become separate paragraphs, and anything with no letters or digits (such as `***`) is skipped.

Next and previous chapter links come from `rel="next"`/`rel="prev"` first. Failing that, they come from anchor text (`next`, `›`, `»`, `→` and the reverse), preferring same-origin links and ignoring links inside comment sections.

### Adding a site extractor

1. Create `src/content/extractors/<id>.js`, using `royalroad.js` as a template. It registers `{id, matches(location, doc), extract(doc)}` on `ChapterlyContent.siteExtractors`. `extract` returns `{title, seriesTitle, paragraphs: [{text, element}], nextChapterUrl, prevChapterUrl}`. Use `ns.cleaning.collectParagraphs(container)` for the paragraphs so the shared cleaning rules apply and `element` is the live element used for highlighting.
2. Add `'<id>'` to `SITE_EXTRACTORS` in `src/content/extractors/registry.js`. That list decides which files are injected and in what order; first match wins. If a site extractor finds no paragraphs, for example because the site changed its layout, `extract()` falls back to the generic extractor.
3. Save a trimmed copy of a real chapter page as `test/fixtures/<id>-chapter.html`. Replace the story text with placeholder text and keep the real structure and class names. Then add tests to `test/extract.test.js`.

**Royal Road selectors** (checked against a live chapter page on 2026-11-13):

| What | Selector |
|---|---|
| Chapter title | `.fic-header h1` |
| Fiction title | `.fic-header h2` |
| Story text | `.chapter-inner.chapter-content` |
| Author's notes | `.author-note-portlet`, placed before and after the content |
| Next/previous | `<link rel="next"/"prev">`, falling back to the `.nav-buttons a` "Next Chapter" / "Previous Chapter" buttons |

### Third-party code

`src/content/lib/Readability.js` is [Mozilla Readability](https://github.com/mozilla/readability) 0.6.0, vendored unchanged under the Apache License 2.0. The license header is kept in the file, and the full license is in `src/content/lib/Readability.LICENSE.md`. The generic extractor runs it on `document.cloneNode(true)`, after removing the hidden and note elements that were marked on the live page.

`vendor/` holds the in-browser engine (see [Vendored engine files](#vendored-engine-files)):
- kokoro-js, transformers.js and phonemizer.js are Apache-2.0.
- ONNX Runtime Web is MIT.
- phonemizer.js contains eSpeak NG, which is GPL-3.0.

## Tests

You need Node 20 or newer. The dev dependencies are jsdom 26 (pinned because jsdom 27 and later need a newer Node 22 than 22.11), and kokoro-js and onnxruntime-web (exact versions, only for `npm run vendor`). Nothing from `node_modules` runs in the extension. The tests never load the real model.

```bash
cd extension
npm install
npm test
```

Test files:
- `extract.test.js`: extraction on fixtures in `test/fixtures/`. The fixtures are a Royal Road chapter, a WordPress-style translation blog, and a page with hidden anti-piracy text, author's notes and `<br>`-separated text. The tests cover:
  - which paragraphs are picked,
  - exclusion of notes, hidden text, promo and navigation,
  - next/prev detection,
  - mapping paragraphs to live elements.

  The content scripts are evaluated in jsdom in the same order they are injected. jsdom's `getComputedStyle` only sees inline styles and `<style>` tags, so the hidden fixture text uses `<style>` classes.
- `chunker.test.js`: one chunk per paragraph (dialogue lines stay separate), sentence splitting with parts and offsets, the first-chunk limit, the chunk options per engine (browser chunks fit one Kokoro generation), the backend limit, and the position and paragraph lookups.
- `browser-engine.test.js`: the in-browser engine with a fake worker (the real queue in front of a generator the test finishes by hand):
  - the result shape (`audio/wav` blob, provider `browser`, voice, no fallback) and the lazy worker start;
  - abort sends `cancel` and rejects with the abort reason, and a late result is ignored;
  - `now` overtakes waiting prefetches;
  - worker errors become `ModelDownloadFailed` / `EngineError` (out of memory, unknown voice, load and generation failures);
  - a crashed worker rejects what's pending and is replaced;
  - status events, and the "slower than real time" flag (which counts the playback rate).
- `tts-queue.test.js`: the worker's queue as a pure module: one at a time, `now` before `prefetch`, FIFO within a priority, cancel while waiting, cancelling the running job aborts its signal so it stops at its next step, errors.
- `engine-helpers.test.js`: 16-bit WAV encoding, download progress over several files, the local voice catalog (English only, labels and order like the backend, renders with `renderVoiceOptions`), model cache detection and removal, the device guess.
- `engine-errors.test.js`: which errors are downloads (a fetch `TypeError`, "Failed to fetch", transformers.js's file errors) and keep WebGPU, which come from WebGPU or ONNX Runtime (device lost, a failed session run) and switch to WASM, and that out of memory never switches.
- `idle-delay.test.js`: the offscreen document's idle timer: 5 minutes while paused with the model loaded, 30 seconds otherwise.
- `audio-cache.test.js`: the fixed and size-based prefetch windows; the current chunk first at priority `now` (also with a prefetch in flight); prefetches waiting for it and running one at a time; the back buffer (5 chunks or 2000 characters) and the kept chunks after a backward seek; aborting only far requests; retry with a new request id; the persistent store (hit, write, fallback not stored, failures ignored). Uses a mock fetch.
- `audio-store.test.js`: the persistent audio cache on a fake Cache Storage: keys, put/get, WAV chunks keeping their content type, no fallback audio, LRU eviction above the limit, the index across instances and its rebuild, clear.
- `tts-client-cancel.test.js`: the `X-Chapterly-*` headers, the `DELETE` on abort (and none without an id or after the response), errors of the `DELETE` ignored.
- `background-helpers.test.js`: the serial command queue (order, errors, one restore for a burst of commands), injecting content scripts only when missing, tab-navigation and prepared-chapter decisions.
- `page-leave.test.js`: leaving the reading page. `PAGE_LEAVING` from the session's tab pauses, saves and drops prefetches; from another tab or URL, during auto-next, or for a selection it's ignored; a `loading` update without a URL for the session's tab stops reading, for another tab it doesn't; both paths together pause once.
- `inject.test.js`: versioned injection in a jsdom page:
  - scripts count as present only with this load's instance id; a reload's leftovers are replaced (guards reset, old buttons and style removed, new listeners installed);
  - an orphaned key handler doesn't `preventDefault`, an orphaned floating widget removes itself;
  - `PAGE_LEAVING` on `pagehide` and on an SPA URL change (not on a `#hash` change), only while the page has the session.
- `floating-controls.test.js`: the floating buttons in jsdom with a fake `chrome`:
  - hidden by default (no element created), shown with the setting on and the session active, hidden again for the setting off, another session, or fullscreen; print CSS;
  - buttons send `PAGE_COMMAND` previous/toggle/next with the page URL; clicks don't reach the document; mouse clicks blur, keyboard activation keeps focus;
  - a press under 4 px is a click, a drag doesn't click and is saved on drag end only; grip dragging; clamping 8 px inside the viewport; double-click reset;
  - corner/offset maths for saving and restoring, also after a resize;
  - state rendering (pause icon, loading ring, error dot with message), asking for the state on injection;
  - the service worker's notifier sends `CONTROLS_STATE` only when status or index changed.
- `page-controls.test.js`: key handling (ignored without a session, with the setting off, with modifiers, and in inputs) and click rules (links, buttons, selection, double click). Also click-offset-to-chunk mapping on the fixtures, including `<br>`-separated text with hidden spans, and sentence ranges.
- `chapter-flow.test.js`: auto-next with fake `chrome.tabs`. Covers:
  - `isNavigating()` is true only during auto-next's own navigation (so the tab-navigation stop ignores it);
  - setting off stops at the end; a toggle during the chapter is respected;
  - the manual "Next chapter" button;
  - no permission, a tab that moved on or was closed, no chapter text, load timeout, a superseded session, and double triggers.
- `player.test.js`: uses fake audio elements. Covers:
  - gapless hand-over between the two elements, buffering, and resuming;
  - the error after a retry, naming the chunk;
  - next/previous/stop with no stray audio, and `playbackRate`;
  - `setVoice`: the cache is cleared, the current chunk restarts in the new voice, paused stays paused, and late responses in the old voice are ignored.
  - seeks: five quick `previous()` calls request only the final chunk, the highlight (`chunkSelected`) moves with every press and while paused, a cached target plays at once, going back 3 chunks after playing forward needs no request, `stop()` cancels a pending seek;
  - restoring paused at the stored position (also from the persistent store), prepared sessions reused by `load()`, `dropPrefetches()`.
- `session-store.test.js`: `updatePosition`, and restoring after the offscreen document was closed, including the voice, paused vs. playing snapshots, a prepared chapter in the player, and the prepared-chapter record.
- `tts-client.test.js`: sends the provider and voice, reads the new headers, and covers `fetchVoices` (the happy path and typed errors).
- `settings.test.js`: the defaults (browser engine, `af_heart`), voice validation, each engine keeping its own voice across switches, and the migration: a fresh install gets `browser` (stored explicitly), an update from before 0.6.0 or synced backend settings keep `server`, a decided engine is never changed.
- `error-messages.test.js`: error texts that name the provider, including the in-browser engine's.
- `api-token.test.js`: the token in `chrome.storage.local` (not sync) and its validation, the `X-Chapterly-Token` header on speech, voice-list and cancel requests (also the cancel sent on abort), none without a token, and the 401 messages.
- `voices.test.js`: the voice `<select>` grouping and the "Voice: …" line.

### Manual test checklist

**In-browser engine** (a fresh Chrome profile, no backend running):
- [ ] **First run:** the popup says the voice is downloaded once. **Read chapter** shows "Downloading voice…" with "x / y MB", then reads aloud. Settings shows WebGPU or WebAssembly.
- [ ] **Network:** in `chrome://net-export` or DevTools, the only external requests besides the chapter site are to `huggingface.co` and its CDN; no `.js`, `.mjs` or `.wasm` from any CDN.
- [ ] **Long pause:** pause for 60 s, then play. It continues ("Loading voice…" if the next chunk isn't cached), and the model isn't downloaded again.
- [ ] **Offline:** restart Chrome, disconnect the network, read a chapter. It works.
- [ ] **Switch engines while reading:** the current chunk restarts with the other engine, and each engine's voice is kept.
- [ ] **Remove downloaded voice:** the popup shows the first-run note again, and the next Read downloads it again.

**Own server** (choose it in Settings; the rest of this list assumes the backend at `http://localhost:8080`):

- [ ] **Load unpacked:** no errors on the extension's card or in the service worker console.
- [ ] **Royal Road chapter:**
  - Click **Read chapter**. Chrome asks for royalroad.com access once.
  - The popup shows the chapter title, `royalroad` and `1 / N`. Audio starts after about one short request.
  - The paragraph being read is highlighted and scrolls into view.
  - Author's notes, the hidden anti-piracy sentence and comments are not read.
  - There are no audible gaps between chunks.
- [ ] **A site handled by the generic extractor** (for example a WordPress translation blog): the popup shows `generic`. Only the chapter is read, without the nav links, translator notes or comments.
- [ ] **A page that isn't a chapter** (for example a search page): the popup shows "No chapter text found on this page".
- [ ] **Pause for more than a minute, then play:** reading resumes at the same spot within the chunk, without a noticeable wait. ⏭/⏮ after a long pause move the highlight and stay paused.
- [ ] **⏭ / ⏮ / ⏹ while the next chunk is still loading:** reading lands on the right chunk, and there's no stray or overlapping audio. ⏹ clears the highlight.
- [ ] **Read from here:** right-click a paragraph further down and choose **Chapterly: read from here**.
- [ ] **End of chapter:** the badge shows `✓`, and the service worker console logs "session finished" with the next chapter URL.
- [ ] **Backend stopped:** the popup shows "Chunk n failed: Backend not reachable at …" and the badge shows `!`. Start the backend again and press **Retry**; reading continues from that chunk.
- [ ] **Read selection** still works as in step 2.

**Controls, speed, next chapter, positions:**
- [ ] **Dialogue:** a chapter with short dialogue lines reads them one per chunk. ⏭ moves exactly one line, and the counter shows one chunk per paragraph.
- [ ] **Skipping:** press ⏭ or `→` five times quickly. It lands five chunks further, almost instantly, with no overlapping or stale audio.
- [ ] **Going back:** press ⏮ or `←` five times quickly. The highlight follows every press, and reading starts at the final paragraph without a few seconds' hang (the backend log at debug level shows one `now` request). Going back 2–3 paragraphs you just heard plays at once.
- [ ] **Manual next chapter:** while reading, click the site's own "Next chapter" link. Reading pauses and the badge clears. Open the popup on the new chapter: **Read chapter** starts almost at once.
- [ ] **API token:** start the backend with `CHAPTERLY_API_TOKEN` set. Without a token in Settings, the voice list and reading show "The backend requires an API token…"; a wrong one shows "…rejected the API token…"; the right one works. `curl` without the header gets `401`.
- [ ] **Clear audio cache:** Settings shows the cache size; **Clear audio cache** sets it to 0.
- [ ] **Paragraph shortcuts:** `Alt+Shift+Right` and `Alt+Shift+Left` move by whole paragraphs, also while another tab is focused. `Alt+Shift+P` toggles playback.
- [ ] **Navigating away by hand:** while a chapter plays, click the site's own "Next chapter" link (or reload). Reading pauses within a moment, the badge clears, and the old chapter doesn't keep playing. With auto-next, the next chapter still starts on its own.
- [ ] **Extension reload with a novel tab open:** reload Chapterly in `chrome://extensions`, then press **Read chapter** in that tab. `←`, `→`, `k` and the floating buttons work, and only once per press.
- [ ] **Floating buttons:** turn on "Floating buttons on the page" in the popup while reading. The pill appears bottom-right at once; ⏮ ⏯ ⏭ work and clicking them never jumps to a paragraph. Drag it to the top-left, resize the window: it stays in that corner. Reload the extension and read another chapter: same spot. Double-click the grip: back to bottom-right. Turn the setting off: gone at once. With auto-next on, it appears on the next chapter page too.
- [ ] **Page keys:** on the chapter page, `→`, `←` and `k` work. Typing in the site's search or comment box isn't hijacked. Space still scrolls. With "Arrow keys control reading" off, the site's own arrow-key navigation works again.
- [ ] **Click to jump:**
  - Hovering a paragraph shows a pointer.
  - Clicking a word in a long paragraph starts at the sentence group containing that word.
  - Clicking a link, selecting text, or double-clicking a word does not jump.
- [ ] **Speed:**
  - In the popup, `+`/`−` change the speed at once, and the voice keeps its pitch. Clicking the value resets it to 1x.
  - After a long pause, the speed is still applied.
  - The faster/slower shortcuts work once you've assigned keys.
- [ ] **Auto-next off** (the default): at the end, the popup shows "Chapter finished" and the badge shows `✓`. **Next chapter** loads and reads the next chapter.
- [ ] **Auto-next on:** tick "Continue with the next chapter" while a chapter is playing. At its end, the badge shows `→`, the next chapter loads in the same tab and plays. Untick it during the next chapter, and that chapter stops at its end.
- [ ] **Auto-next on a site without permission:** the popup says "Allow Chapterly on this site to continue automatically". **Allow on this site** grants it and continues.
- [ ] **Positions:**
  - Stop halfway through a chapter, then click **Read chapter** again. It offers "Resume from paragraph N", and resuming starts there.
  - "Start from the top" starts at the top.
  - Settings → **Forget saved positions** removes the offer.

**Voices:**
- [ ] **Kokoro running, Azure not configured:**
  - Chapters read with Kokoro `af_heart`, and the popup shows "Voice: Heart (Kokoro)".
  - In Settings, the Microsoft Azure group shows only a disabled "Not configured on the backend".
- [ ] **Kokoro stopped** (`docker stop kokoro`):
  - Without Azure, the popup shows "Chunk n failed: Kokoro is not running. Start the Kokoro server on localhost:8880."
  - With Azure configured and fallback on, reading continues with Brian, and the popup shows "Voice: Brian (Azure, fallback)".
- [ ] **Switch voice mid-chapter** in the popup:
  - The current chunk restarts in the new voice right away, with no overlap and no old-voice chunks later.
  - Doing it while paused keeps it paused.
- [ ] **Azure configured:** pick Brian in Settings and press **Preview**, then read a chapter. It reads with Brian.

## Credits and license

Voice: [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) by hexgrad (Apache-2.0), running in your browser via kokoro-js and ONNX Runtime Web. Chapterly is GPL-3.0 (GPL-3.0-or-later, see [LICENSE](../LICENSE)): the extension ships eSpeak NG (GPL-3.0) inside phonemizer.js. Every third-party component, its version and license are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md); Settings links to it under **Credits**.
