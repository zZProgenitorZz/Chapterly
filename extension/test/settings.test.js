import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  getSettings,
  getVoiceSelection,
  migrateSettings,
  runSettingsMigration,
  voiceSelectionFor,
  normalizeBackendUrl,
  normalizeVoiceSelection,
  formatRate,
  normalizeRate,
  saveSettings,
  stepRate,
} from '../src/shared/settings.js';

/** In-memory chrome.storage.sync. */
let stored;
beforeEach(() => {
  stored = {};
  globalThis.chrome = {
    storage: {
      sync: {
        get: async (defaults) => (defaults === null ? { ...stored } : { ...defaults, ...stored }),
        set: async (items) => Object.assign(stored, items),
      },
    },
  };
});

test('normalizes backend URLs', () => {
  assert.equal(normalizeBackendUrl(' http://localhost:8080/ '), 'http://localhost:8080');
  assert.equal(normalizeBackendUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(normalizeBackendUrl('https://tts.example/base/'), 'https://tts.example/base');
});

test('rejects invalid backend URLs', () => {
  assert.throws(() => normalizeBackendUrl('localhost:8080'));
  assert.throws(() => normalizeBackendUrl(''));
  assert.throws(() => normalizeBackendUrl('ftp://localhost'));
});

test('defaults: browser engine with af_heart, 1x, auto-next off, page controls on, floating buttons off', async () => {
  assert.deepEqual(DEFAULTS, {
    engine: 'browser',
    browserVoice: 'af_heart',
    backendUrl: 'http://localhost:8080',
    provider: 'kokoro',
    voice: 'af_heart',
    playbackRate: 1,
    autoNextChapter: false,
    arrowKeysControl: true,
    clickToJump: true,
    floatingControls: false,
  });
  assert.deepEqual(await getVoiceSelection(), { provider: 'browser', voice: 'af_heart' });
});

test('saving a voice selection (server engine)', async () => {
  await saveSettings({ engine: 'server' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'kokoro', voice: 'af_heart' }, 'the backend default');
  await saveSettings({ provider: 'azure', voice: 'en-US-BrianNeural' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'azure', voice: 'en-US-BrianNeural' });
  assert.equal((await getSettings()).backendUrl, 'http://localhost:8080');
});

test('invalid voice selections are rejected', async () => {
  assert.throws(() => normalizeVoiceSelection({ provider: 'kokoro', voice: '' }));
  assert.throws(() => normalizeVoiceSelection({ provider: 'a b', voice: 'x' }));
  await assert.rejects(saveSettings({ voice: '<script>' }));
  await assert.rejects(saveSettings({ provider: 'browser', voice: 'a b' }));
  await assert.rejects(saveSettings({ engine: 'cloud' }));
  assert.deepEqual(await getVoiceSelection(), { provider: 'browser', voice: 'af_heart' });
});

test('speed: 0.75x to 2.5x in steps of 0.1x', () => {
  assert.equal(normalizeRate(1), 1);
  assert.equal(normalizeRate(0.5), 0.75);
  assert.equal(normalizeRate(9), 2.5);
  assert.equal(normalizeRate('abc'), 1);
  assert.equal(stepRate(1, 1), 1.1);
  assert.equal(stepRate(1.1, 1), 1.2, 'no floating point drift');
  assert.equal(stepRate(0.8, -1), 0.75, 'clamped at the minimum');
  assert.equal(stepRate(2.5, 1), 2.5);
  let r = 1;
  for (let i = 0; i < 7; i++) r = stepRate(r, 1);
  assert.equal(r, 1.7);
  assert.equal(formatRate(1), '1x');
  assert.equal(formatRate(1.25), '1.25x');
  assert.equal(formatRate(0.75), '0.75x');
});

test('speed and toggles persist in chrome.storage.sync', async () => {
  await saveSettings({ playbackRate: 1.3, autoNextChapter: 'yes', clickToJump: 0 });
  const s = await getSettings();
  assert.equal(s.playbackRate, 1.3);
  assert.equal(s.autoNextChapter, true);
  assert.equal(s.clickToJump, false);
  assert.equal(s.arrowKeysControl, true, 'untouched default');
  await saveSettings({ playbackRate: 7 });
  assert.equal((await getSettings()).playbackRate, 2.5);
});

// ---------- engines ----------

test('each engine keeps its own voice; switching loses neither', async () => {
  await saveSettings({ provider: 'browser', voice: 'bf_emma' }); // picked in the browser voice list
  assert.equal(stored.browserVoice, 'bf_emma');
  assert.equal('provider' in stored, false, 'the server choice is untouched');
  await saveSettings({ engine: 'server' });
  await saveSettings({ provider: 'azure', voice: 'en-US-AvaNeural' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'azure', voice: 'en-US-AvaNeural' });
  await saveSettings({ engine: 'browser' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'browser', voice: 'bf_emma' });
  await saveSettings({ engine: 'server' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'azure', voice: 'en-US-AvaNeural' });
});

test('voiceSelectionFor', () => {
  assert.deepEqual(voiceSelectionFor({}), { provider: 'browser', voice: 'af_heart' });
  assert.deepEqual(voiceSelectionFor({ engine: 'browser', browserVoice: 'am_adam', provider: 'azure', voice: 'x' }), {
    provider: 'browser',
    voice: 'am_adam',
  });
  assert.deepEqual(voiceSelectionFor({ engine: 'server', browserVoice: 'am_adam' }), { provider: 'kokoro', voice: 'af_heart' });
});

test('migration: fresh install gets the browser engine, stored explicitly', () => {
  assert.deepEqual(migrateSettings({}, { reason: 'install' }), { engine: 'browser' });
});

test('migration: install with synced backend settings of an older version keeps the server', () => {
  assert.deepEqual(migrateSettings({ backendUrl: 'http://100.1.2.3:8080' }, { reason: 'install' }), { engine: 'server' });
  assert.deepEqual(migrateSettings({ provider: 'azure', voice: 'en-US-AvaNeural' }, { reason: 'install' }), { engine: 'server' });
});

test('migration: updates from before 0.6.0 keep the server and their voice', () => {
  assert.deepEqual(migrateSettings({}, { reason: 'update', previousVersion: '0.5.0' }), { engine: 'server' });
  assert.deepEqual(migrateSettings({ playbackRate: 1.2 }, { reason: 'update', previousVersion: '0.4.9' }), { engine: 'server' });
  assert.deepEqual(migrateSettings({}, { reason: 'update', previousVersion: '0.6.0' }), { engine: 'browser' });
  assert.deepEqual(migrateSettings({}, { reason: 'update', previousVersion: '0.10.0' }), { engine: 'browser' });
});

test('migration: a decided engine is never changed; other reasons do nothing', () => {
  assert.equal(migrateSettings({ engine: 'browser' }, { reason: 'update', previousVersion: '0.5.0' }), null);
  assert.equal(migrateSettings({ engine: 'server' }, { reason: 'install' }), null);
  assert.equal(migrateSettings({}, { reason: 'chrome_update' }), null);
});

test('runSettingsMigration: a 0.5 user keeps engine server and their voice', async () => {
  Object.assign(stored, { provider: 'azure', voice: 'en-US-BrianNeural', backendUrl: 'http://localhost:8080' });
  assert.deepEqual(await runSettingsMigration({ reason: 'update', previousVersion: '0.5.0' }), { engine: 'server' });
  assert.deepEqual(await getVoiceSelection(), { provider: 'azure', voice: 'en-US-BrianNeural' });
  assert.equal(await runSettingsMigration({ reason: 'update', previousVersion: '0.6.0' }), null, 'runs once');
});
