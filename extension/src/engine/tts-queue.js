// Generation queue of the in-browser engine, like the backend's TtsQueue: one generation at a
// time, "now" before "prefetch", first come first served within a priority. Cancelling a
// waiting request drops it; cancelling the running one aborts its signal, so a long job can
// stop at its next checkpoint (the worker checks between sentence groups).
// Pure module (no worker or ONNX APIs), so it is tested in Node.

export class QueueCancelled extends Error {
  constructor(id) {
    super(`Request ${id} was cancelled`);
    this.name = 'QueueCancelled';
    this.id = id;
  }
}

/**
 * @template T, R
 * @param {(task: T, signal: AbortSignal) => Promise<R>} run generates one task; never called
 *   concurrently. `signal` is aborted (reason: QueueCancelled) when the task is cancelled.
 */
export function createTtsQueue(run) {
  /** @type {{id: string, priority: 'now'|'prefetch', task: T, controller: AbortController, resolve: Function, reject: Function}[]} */
  const waiting = [];
  let running = null;

  function pump() {
    if (running || waiting.length === 0) return;
    const next = waiting.findIndex((job) => job.priority === 'now');
    const [job] = waiting.splice(next >= 0 ? next : 0, 1);
    running = job; // set synchronously: requests added in the same tick wait
    Promise.resolve()
      .then(() => run(job.task, job.controller.signal))
      .then(job.resolve, job.reject)
      .finally(() => {
        running = null;
        pump();
      });
  }

  return {
    /**
     * Adds a request. Resolves with run()'s result, rejects with its error, or with
     * QueueCancelled if cancel(id) removed it before it started.
     * @param {string} id
     * @param {T} task
     * @param {'now'|'prefetch'} [priority]
     * @returns {Promise<R>}
     */
    add(id, task, priority = 'now') {
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        waiting.push({ id, task, priority: priority === 'prefetch' ? 'prefetch' : 'now', controller, resolve, reject });
        pump();
      });
    },

    /**
     * Drops a waiting request (it rejects with QueueCancelled), or aborts the running one's
     * signal (it ends however run() reacts). Returns false if the id is unknown.
     */
    cancel(id) {
      if (running?.id === id) {
        running.controller.abort(new QueueCancelled(id));
        return true;
      }
      const i = waiting.findIndex((job) => job.id === id);
      if (i < 0) return false;
      const [job] = waiting.splice(i, 1);
      job.controller.abort(new QueueCancelled(id));
      job.reject(new QueueCancelled(id));
      return true;
    },

    /** Ids in the order they will run (for tests and debugging). */
    get waitingIds() {
      return waiting
        .filter((job) => job.priority === 'now')
        .concat(waiting.filter((job) => job.priority !== 'now'))
        .map((job) => job.id);
    },

    get runningId() {
      return running?.id ?? null;
    },
  };
}
