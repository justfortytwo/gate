// Cross-process mutual exclusion for the file-backed approval store. Hook calls are
// separate short-lived processes, and a chat bridge records decisions from yet
// another one, so every read-modify-write of the store must hold this lock.
//
// The lock is `<path>.lock`, created with O_EXCL. A lock older than `staleMs` is
// treated as left behind by a crashed process and removed. Synchronous on purpose:
// the store's file operations are synchronous, and a hook process does nothing else.

import { mkdirSync, openSync, writeSync, closeSync, statSync, unlinkSync, renameSync, linkSync } from 'node:fs';
import { dirname } from 'node:path';

export interface FileLockOptions {
  /** Max time to wait for the lock, ms. Default 5000. */
  timeoutMs?: number;
  /** A lock file older than this is considered abandoned, ms. Default 30000. */
  staleMs?: number;
  /** Sleep between attempts, ms. Default 10. */
  retryMs?: number;
}

export class FileLockTimeoutError extends Error {
  constructor(readonly lockPath: string, timeoutMs: number) {
    super(`could not take ${lockPath} within ${timeoutMs} ms`);
    this.name = 'FileLockTimeoutError';
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/**
 * Remove an abandoned lock without deleting a fresh one another process just took:
 * move it aside atomically first, then look at what was actually moved. If that turns
 * out to be a live lock (a racer broke the stale one and re-locked in between), put
 * it back.
 */
function breakStaleLock(lockPath: string, staleMs: number): void {
  const aside = `${lockPath}.${process.pid}.${Date.now()}.stale`;
  try {
    renameSync(lockPath, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (Date.now() - statSync(aside).mtimeMs <= staleMs) {
    try {
      linkSync(aside, lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  removeIfPresent(aside);
}

/** Runs fn while holding `${path}.lock`; synchronous; always releases. */
export function withFileLock<T>(path: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 30_000;
  const retryMs = opts.retryMs ?? 10;
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, `${process.pid} ${Date.now()}`);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let age: number;
    try {
      age = Date.now() - statSync(lockPath).mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // released meanwhile
      throw e;
    }
    if (age > staleMs) {
      breakStaleLock(lockPath, staleMs);
      continue;
    }
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    Atomics.wait(sleeper, 0, 0, retryMs);
  }

  try {
    return fn();
  } finally {
    removeIfPresent(lockPath);
  }
}
