// Sums transformers.js progress_callback events ({status, file, loaded, total}) over all model
// files, for one "x of y MB" progress bar. Pure module.
//
// Events per file: initiate -> download -> progress (repeated) -> done. Files appear one by
// one, so the total grows while the download runs.

export function createDownloadProgress() {
  /** @type {Map<string, {loaded: number, total: number}>} */
  const files = new Map();
  let lastFile = null;

  return {
    /**
     * @param {{status: string, file?: string, loaded?: number, total?: number}} event
     * @returns {{loaded: number, total: number, file: string|null}|null} the new sum, or null
     *   for events that change nothing
     */
    update(event) {
      const file = event?.file;
      if (!file) return null;
      const entry = files.get(file) ?? { loaded: 0, total: 0 };
      switch (event.status) {
        case 'initiate':
        case 'download':
          break;
        case 'progress':
          if (Number.isFinite(event.total) && event.total > 0) entry.total = event.total;
          if (Number.isFinite(event.loaded)) entry.loaded = Math.max(entry.loaded, event.loaded);
          break;
        case 'done':
          entry.loaded = Math.max(entry.loaded, entry.total);
          break;
        default:
          return null;
      }
      files.set(file, entry);
      lastFile = file;
      return this.current();
    },

    current() {
      let loaded = 0;
      let total = 0;
      for (const entry of files.values()) {
        loaded += entry.loaded;
        total += Math.max(entry.total, entry.loaded);
      }
      return { loaded, total, file: lastFile };
    },
  };
}

/** "12.3 / 92.4 MB" (or "12.3 MB" while the total is unknown). */
export function formatDownload({ loaded = 0, total = 0 } = {}) {
  const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
  return total > 0 ? `${mb(loaded)} / ${mb(total)} MB` : `${mb(loaded)} MB`;
}
