// Real processes racing on one JSONL approval store: the one-shot must hold across
// processes, and a decision must never overwrite a record staged at the same time.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonlApprovalStore } from '../src/index.js';

const ROOT = process.cwd();
const INDEX = pathToFileURL(join(ROOT, 'dist', 'index.js')).href;

beforeAll(() => {
  execFileSync('npx', ['tsc'], { cwd: ROOT, stdio: 'ignore' });
}, 120_000);

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'gate-race-')), 'approvals.jsonl');
}

/** Run an ESM snippet in a fresh node process with `store` bound to the file; resolves to its stdout. */
function child(file: string, body: string): Promise<string> {
  const script = `import { JsonlApprovalStore } from ${JSON.stringify(INDEX)};
const store = new JsonlApprovalStore(${JSON.stringify(file)});
${body}`;
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  });
}

const pending = { tool: 'X', target: 't', payload: {}, tier: 'external' };

describe('JsonlApprovalStore across processes', () => {
  it('exactly one of N processes consumes an approval', async () => {
    const file = tmpFile();
    const store = new JsonlApprovalStore(file);
    await store.addPending({ ...pending, tool_use_id: 'tu_1' });
    await store.setDecisionByToolUseId('tu_1', 'approved');

    const results = await Promise.all(
      Array.from({ length: 8 }, () => child(file, `console.log(await store.markExecutedByToolUseId('tu_1'));`)),
    );

    expect(results.filter((r) => r === 'true')).toHaveLength(1);
    expect(results.filter((r) => r === 'false')).toHaveLength(7);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('executed');
  }, 60_000);

  it('processes racing to break one abandoned lock never overlap', async () => {
    const file = tmpFile();
    const { writeFileSync, readFileSync, utimesSync } = await import('node:fs');
    writeFileSync(`${file}.lock`, `${process.pid} long-gone`);
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(`${file}.lock`, old, old);
    const counter = `${file}.count`;
    writeFileSync(counter, '0');
    const LOCK = pathToFileURL(join(ROOT, 'dist', 'file-lock.js')).href;
    await Promise.all(Array.from({ length: 12 }, () => child(file, `
const { withFileLock } = await import(${JSON.stringify(LOCK)});
const { readFileSync, writeFileSync } = await import('node:fs');
withFileLock(${JSON.stringify(file)}, () => {
  const n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); // widen the window
  writeFileSync(${JSON.stringify(counter)}, String(n + 1));
});`)));
    expect(readFileSync(counter, 'utf8')).toBe('12');
  }, 60_000);

  it('decision racing a stage loses nothing', async () => {
    const file = tmpFile();
    const store = new JsonlApprovalStore(file);
    await store.addPending({ ...pending, tool_use_id: 'tu_0' });

    await Promise.all([
      child(file, `for (let i = 0; i < 50; i++) await store.addPending({ tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_a' + i });`),
      child(file, `for (let i = 0; i < 50; i++) { await store.setDecisionByToolUseId('tu_0', 'approved'); await store.setDecisionByToolUseId('tu_0', 'denied'); await store.list(); }`),
    ]);

    const rows = await store.list();
    expect(rows).toHaveLength(51);
    expect((await store.getByToolUseId('tu_0'))!.status).toBe('denied');
  }, 60_000);
});
