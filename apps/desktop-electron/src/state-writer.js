// Serialized, atomic per-file writer for shell state (window_state.json,
// theme.json). Guarantees at most one in-flight async write per file, coalesces
// rapid concurrent updates to the latest payload via a dirty re-write loop,
// writes via tmp + rename so readers never observe truncated JSON, and supports
// a synchronous atomic flush on before-quit that invalidates any stale pass.

const defaultFs = require('node:fs');

/**
 * @param {string | (() => string)} pathOrGetter
 * @param {{ fs?: typeof import('node:fs') }} [options]
 */
function createSerializedFileWriter(pathOrGetter, { fs = defaultFs } = {}) {
  const resolvePath = typeof pathOrGetter === 'function' ? pathOrGetter : () => pathOrGetter;

  /** @type {string | null} */
  let lastWritten = null;
  /** @type {string | null} */
  let pending = null;
  let dirty = false;
  /** @type {Promise<void> | null} */
  let inFlight = null;
  let generation = 0;

  /** Record the last-known on-disk content read at startup so identical writes no-op. */
  function seed(content) {
    if (!dirty && inFlight === null) {
      lastWritten = content;
    }
  }

  async function drain() {
    try {
      while (dirty && pending !== null) {
        const gen = generation;
        const content = pending;
        const targetPath = resolvePath();
        const tmpPath = `${targetPath}.tmp`;
        try {
          await fs.promises.writeFile(tmpPath, content, 'utf8');
          if (gen !== generation) {
            await fs.promises.unlink(tmpPath).catch(() => {});
            continue;
          }
          await fs.promises.rename(tmpPath, targetPath);
          if (gen !== generation) continue;
          lastWritten = content;
          if (pending === content) {
            dirty = false;
          }
        } catch {
          await fs.promises.unlink(tmpPath).catch(() => {});
          // Stop on persistent filesystem error unless a newer payload or sync
          // flush arrived while this pass was failing.
          if (pending === content && gen === generation) break;
        }
      }
    } finally {
      inFlight = null;
    }
  }

  /**
   * Queue `content` to be written atomically. Concurrent calls coalesce so only
   * one write is in flight at a time and the latest payload always wins.
   * @param {string} content
   * @returns {Promise<void>}
   */
  function write(content) {
    if (content === lastWritten && !dirty) return inFlight ?? Promise.resolve();
    if (dirty && content === pending && inFlight) return inFlight;
    pending = content;
    dirty = true;
    if (!inFlight) {
      inFlight = drain();
    }
    return inFlight;
  }

  /** Synchronously flush the latest dirty payload (e.g. on app `before-quit`). */
  function flushSync() {
    if (!dirty || pending === null) return;
    generation += 1;
    const targetPath = resolvePath();
    const syncTmpPath = `${targetPath}.sync.tmp`;
    try {
      fs.writeFileSync(syncTmpPath, pending, 'utf8');
      fs.renameSync(syncTmpPath, targetPath);
      lastWritten = pending;
      dirty = false;
    } catch {
      try {
        fs.unlinkSync(syncTmpPath);
      } catch {
        /* best-effort */
      }
    }
  }

  return {
    seed,
    write,
    flushSync,
    isDirty: () => dirty,
    whenIdle: () => inFlight ?? Promise.resolve(),
  };
}

module.exports = { createSerializedFileWriter };
