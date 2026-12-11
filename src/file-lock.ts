// Cross-process mutual exclusion for the file-backed approval store. Hook calls are
// separate short-lived processes, and a chat bridge records decisions from yet
// another one, so every read-modify-write of the store must hold this lock.
//
// The lock is `<path>.lock`, created with O_EXCL and holding `<pid> <token>`. Only
// the holder whose token is in the file removes it. A lock is abandoned when its
// process is gone (same host) or it is older than `staleMs`; breaking one is itself
// serialized by `<path>.lock.break` and re-checks the token under that guard, so a
// breaker can never remove a lock someone else just took. Synchronous on purpose:
// the store's file operations are synchronous, and a hook process does nothing else.

import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, writeSync, closeSync, readFileSync, statSync, unlinkSync } from 'node:fs';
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
const sleep = (ms: number): void => { Atomics.wait(sleeper, 0, 0, ms); };

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/** Create `path` exclusively with `content`; false when it already exists. */
function createExclusive(path: string, content: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    if (code(e) === 'EEXIST') return false;
    throw e;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** The lock's content and age, or undefined when it does not exist. */
function inspect(path: string): { content: string; ageMs: number } | undefined {
  try {
    const ageMs = Date.now() - statSync(path).mtimeMs;
    return { content: readFileSync(path, 'utf8'), ageMs };
  } catch (e) {
    if (code(e) === 'ENOENT') return undefined;
    throw e;
  }
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if (code(e) !== 'ENOENT') throw e;
  }
}

/** The holder process is known to be gone (only provable for a pid on this host). */
function holderIsDead(content: string): boolean {
  const pid = Number(content.split(' ')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return code(e) === 'ESRCH';
  }
}

function isAbandoned(lock: { content: string; ageMs: number }, staleMs: number): boolean {
  return lock.ageMs > staleMs || holderIsDead(lock.content);
}

/**
 * Remove the lock only if it is still the abandoned one we saw. Breakers take
 * `<lock>.break` first, so two of them cannot interleave, and the content check under
 * that guard means a lock re-created in between (new token) is left alone.
 */
function breakAbandoned(lockPath: string, seen: string, staleMs: number): void {
  const guard = `${lockPath}.break`;
  if (!createExclusive(guard, `${process.pid}`)) {
    const g = inspect(guard);
    // A breaker that died inside this tiny critical section: clear its guard.
    if (g && isAbandoned(g, staleMs)) removeIfPresent(guard);
    return;
  }
  try {
    const now = inspect(lockPath);
    if (now && now.content === seen && isAbandoned(now, staleMs)) removeIfPresent(lockPath);
  } finally {
    removeIfPresent(guard);
  }
}

/** Runs fn while holding `${path}.lock`; synchronous; always releases what it holds. */
export function withFileLock<T>(path: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 30_000;
  const retryMs = opts.retryMs ?? 10;
  const lockPath = `${path}.lock`;
  const mine = `${process.pid} ${randomUUID()}`;
  mkdirSync(dirname(path), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  while (!createExclusive(lockPath, mine)) {
    const held = inspect(lockPath);
    if (!held) continue; // released meanwhile
    if (isAbandoned(held, staleMs)) {
      breakAbandoned(lockPath, held.content, staleMs);
      continue;
    }
    if (Date.now() >= deadline) throw new FileLockTimeoutError(lockPath, timeoutMs);
    sleep(retryMs);
  }

  try {
    return fn();
  } finally {
    // Release only our own lock: if it was broken as stale and re-taken, it is not ours.
    if (inspect(lockPath)?.content === mine) removeIfPresent(lockPath);
  }
}
