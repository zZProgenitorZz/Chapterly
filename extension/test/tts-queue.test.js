import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTtsQueue, QueueCancelled } from '../src/engine/tts-queue.js';

/** A run() whose jobs finish only when the test says so. */
function controlledRun() {
  const started = [];
  const finish = new Map();
  const run = (task) =>
    new Promise((resolve, reject) => {
      started.push(task.id);
      finish.set(task.id, { resolve, reject });
    });
  return { run, started, finish: (id, value = id) => finish.get(id).resolve(value), fail: (id, err) => finish.get(id).reject(err) };
}

const tick = () => new Promise((r) => setImmediate(r));

test('runs one request at a time, first come first served', async () => {
  const c = controlledRun();
  const q = createTtsQueue(c.run);
  const a = q.add('a', { id: 'a' });
  const b = q.add('b', { id: 'b' });
  await tick();
  assert.deepEqual(c.started, ['a']);
  assert.equal(q.runningId, 'a');
  assert.deepEqual(q.waitingIds, ['b']);
  c.finish('a');
  assert.equal(await a, 'a');
  await tick();
  assert.deepEqual(c.started, ['a', 'b']);
  c.finish('b');
  assert.equal(await b, 'b');
});

test('"now" overtakes waiting prefetches, FIFO within a priority', async () => {
  const c = controlledRun();
  const q = createTtsQueue(c.run);
  q.add('p0', { id: 'p0' }, 'prefetch');
  q.add('p1', { id: 'p1' }, 'prefetch');
  q.add('p2', { id: 'p2' }, 'prefetch');
  q.add('n1', { id: 'n1' }, 'now');
  q.add('n2', { id: 'n2' }, 'now');
  await tick();
  assert.equal(q.runningId, 'p0', 'a running request is never interrupted');
  assert.deepEqual(q.waitingIds, ['n1', 'n2', 'p1', 'p2']);
  for (const id of ['p0', 'n1', 'n2', 'p1', 'p2']) {
    await tick();
    c.finish(id);
  }
  await tick();
  assert.deepEqual(c.started, ['p0', 'n1', 'n2', 'p1', 'p2']);
});

test('cancel drops a waiting request; a running one is only signalled', async () => {
  const c = controlledRun();
  const q = createTtsQueue(c.run);
  const a = q.add('a', { id: 'a' }, 'prefetch');
  const b = q.add('b', { id: 'b' }, 'prefetch');
  await tick();
  assert.equal(q.cancel('b'), true);
  await assert.rejects(b, QueueCancelled);
  assert.equal(q.cancel('b'), false, 'unknown now');
  c.finish('a', 'done');
  assert.equal(await a, 'done');
  await tick();
  assert.deepEqual(c.started, ['a'], 'b never ran');
});

test('a failing request rejects and the queue goes on', async () => {
  const c = controlledRun();
  const q = createTtsQueue(c.run);
  const a = q.add('a', { id: 'a' });
  const b = q.add('b', { id: 'b' });
  await tick();
  c.fail('a', new Error('boom'));
  await assert.rejects(a, /boom/);
  await tick();
  c.finish('b');
  assert.equal(await b, 'b');
});

test('a run() that throws synchronously still rejects', async () => {
  const q = createTtsQueue(() => {
    throw new Error('sync');
  });
  await assert.rejects(q.add('a', {}), /sync/);
});

test('cancelling the running job aborts its signal, and a job that checks it stops early', async () => {
  const steps = [];
  let release;
  // A job of three steps that checks its signal between them, like the worker between sentence groups.
  const q = createTtsQueue(async (task, signal) => {
    for (let step = 1; step <= 3; step++) {
      if (signal.aborted) throw signal.reason;
      steps.push(`${task.name}${step}`);
      await new Promise((r) => (release = r));
    }
    return 'done';
  });
  const job = q.add('a', { name: 'a' });
  const next = q.add('b', { name: 'b' });
  await tick();
  assert.deepEqual(steps, ['a1']);
  assert.equal(q.runningId, 'a');
  assert.equal(q.cancel('a'), true, 'the running job is known');
  release();
  await assert.rejects(job, QueueCancelled);
  assert.equal(steps.includes('a2'), false, 'a stopped before step 2');
  await tick();
  assert.equal(q.runningId, 'b', 'the next job starts right away');
  for (let i = 0; i < 3; i++) {
    release();
    await tick();
  }
  assert.equal(await next, 'done');
  assert.deepEqual(steps, ['a1', 'b1', 'b2', 'b3']);
  assert.equal(q.cancel('zzz'), false, 'unknown id');
});

test('run() gets a signal that is not aborted for a normal job', async () => {
  let seen;
  const q = createTtsQueue(async (task, signal) => {
    seen = signal;
    return 1;
  });
  assert.equal(await q.add('a', {}), 1);
  assert.equal(seen.aborted, false);
});
