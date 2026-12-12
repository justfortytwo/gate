// Real processes racing on holds in one JSONL store: one hold per session, one
// consumption per approval, and no record lost to a concurrent decision.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsonlApprovalStore } from '../src/approval-store.js';

const ROOT = process.cwd();
const STORE = pathToFileURL(join(ROOT, 'dist', 'approval-store.js')).href;

beforeAll(() => {
  execFileSync('npx', ['tsc'], { cwd: ROOT, stdio: 'ignore' });
}, 120_000);

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'gate-hold-race-')), 'approvals.jsonl');
}

/** Run an ESM snippet in a fresh node process with `store` and `hold(over)` bound; resolves to its stdout. */
function child(file: string, body: string): Promise<string> {
  const script = `import { JsonlApprovalStore } from ${JSON.stringify(STORE)};
const store = new JsonlApprovalStore(${JSON.stringify(file)});
const hold = (over) => ({ tool: 'Bash', target: 't', payload: {}, tier: 'external', runtime: 'codex', session_id: 's1', root: '/r', cwd: '/r', identity: 'id', ...over });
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

describe('holds across processes', () => {
  it('exactly one of N processes stages a hold for one session', async () => {
    const file = tmpFile();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => child(file, `console.log((await store.stageHold(hold({ tool_use_id: 'tu_${i}', identity: 'id_${i}' }))).staged);`)),
    );
    expect(results.filter((r) => r === 'true')).toHaveLength(1);
    expect(results.filter((r) => r === 'false')).toHaveLength(7);
    expect(await new JsonlApprovalStore(file).list()).toHaveLength(1);
  }, 60_000);

  it('exactly one of N processes consumes an approved identity', async () => {
    const file = tmpFile();
    const store = new JsonlApprovalStore(file);
    await store.stageHold({ tool: 'Bash', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_1', runtime: 'codex', session_id: 's1', root: '/r', cwd: '/r', identity: 'id_1' });
    await store.setDecisionByToolUseId('tu_1', 'approved');

    const results = await Promise.all(
      Array.from({ length: 8 }, () => child(file, `console.log(await store.consumeMatching('id_1'));`)),
    );
    expect(results.filter((r) => r === 'true')).toHaveLength(1);
    expect(results.filter((r) => r === 'false')).toHaveLength(7);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('executed');
  }, 60_000);

  it('a decision racing stageHold of other sessions loses no record', async () => {
    const file = tmpFile();
    const store = new JsonlApprovalStore(file);
    await store.stageHold({ tool: 'Bash', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_0', runtime: 'codex', session_id: 's0', root: '/r', cwd: '/r', identity: 'id_0' });

    await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => child(file, `console.log((await store.stageHold(hold({ tool_use_id: 'tu_s${i}', session_id: 'sess_${i}' }))).staged);`)),
      child(file, `for (let i = 0; i < 20; i++) { await store.setDecisionByToolUseId('tu_0', 'approved'); await store.list(); }`),
    ]);

    const rows = await store.list();
    expect(rows).toHaveLength(21);
    expect(new Set(rows.map((r) => r.id)).size).toBe(21);
    expect((await store.getByToolUseId('tu_0'))!.status).toBe('approved');
  }, 60_000);
});
