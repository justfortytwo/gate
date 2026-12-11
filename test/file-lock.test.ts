import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileLock, FileLockTimeoutError } from '../src/file-lock.js';

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'gate-lock-')), 'approvals.jsonl');
}

describe('withFileLock', () => {
  it('runs fn and removes the lock file', () => {
    const p = tmpFile();
    expect(withFileLock(p, () => 42)).toBe(42);
    expect(existsSync(`${p}.lock`)).toBe(false);
  });

  it('releases the lock when fn throws', () => {
    const p = tmpFile();
    expect(() => withFileLock(p, () => { throw new Error('boom'); })).toThrow('boom');
    expect(existsSync(`${p}.lock`)).toBe(false);
  });

  it('creates the store directory for the lock', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'gate-lock-')), 'missing', '.gate', 'approvals.jsonl');
    expect(withFileLock(p, () => 'ok')).toBe('ok');
    expect(existsSync(join(p, '..'))).toBe(true);
  });

  it('times out with FileLockTimeoutError while another holder is fresh', () => {
    const p = tmpFile();
    writeFileSync(`${p}.lock`, '999999 0');
    let called = false;
    expect(() => withFileLock(p, () => { called = true; }, { timeoutMs: 50 })).toThrow(FileLockTimeoutError);
    expect(called).toBe(false);
    expect(existsSync(`${p}.lock`)).toBe(true); // a fresh holder's lock is not ours to remove
  });

  it('recovers a stale lock', () => {
    const p = tmpFile();
    writeFileSync(`${p}.lock`, '999999 0');
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${p}.lock`, old, old);
    expect(withFileLock(p, () => 'ran', { staleMs: 1000 })).toBe('ran');
    expect(existsSync(`${p}.lock`)).toBe(false);
  });
});
