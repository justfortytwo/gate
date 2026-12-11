import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileLock, FileLockTimeoutError, hostIdentity } from '../src/file-lock.js';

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
    writeFileSync(`${p}.lock`, `${process.pid} someone-else`); // a live holder
    let called = false;
    expect(() => withFileLock(p, () => { called = true; }, { timeoutMs: 50 })).toThrow(FileLockTimeoutError);
    expect(called).toBe(false);
    expect(existsSync(`${p}.lock`)).toBe(true); // a fresh holder's lock is not ours to remove
  });

  it('recovers a stale lock', () => {
    const p = tmpFile();
    writeFileSync(`${p}.lock`, `${process.pid} someone-else`);
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(`${p}.lock`, old, old);
    expect(withFileLock(p, () => 'ran', { staleMs: 1000 })).toBe('ran');
    expect(existsSync(`${p}.lock`)).toBe(false);
  });

  it('release does not remove a lock it no longer owns', () => {
    const p = tmpFile();
    withFileLock(p, () => {
      // Our lock was judged stale and taken over by another process meanwhile.
      unlinkSync(`${p}.lock`);
      writeFileSync(`${p}.lock`, `${process.pid} new-owner`);
    });
    expect(readFileSync(`${p}.lock`, 'utf8')).toBe(`${process.pid} new-owner`);
  });

  it('takes over at once a lock whose process is dead', () => {
    const p = tmpFile();
    const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    writeFileSync(`${p}.lock`, `${dead.stdout.trim()} ${hostIdentity()} crashed-holder`); // fresh mtime, dead owner on this host
    expect(withFileLock(p, () => 'ran', { timeoutMs: 200 })).toBe('ran');
  });
  it('never judges a lock from another host or pid namespace by its pid', () => {
    const p = tmpFile();
    const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    // Same pid number, but written by another container/host: its liveness is unknowable here.
    writeFileSync(`${p}.lock`, `${dead.stdout.trim()} other-host|pid:[1] someone-else`);
    expect(() => withFileLock(p, () => 'ran', { timeoutMs: 100 })).toThrow(FileLockTimeoutError);
  });
});
