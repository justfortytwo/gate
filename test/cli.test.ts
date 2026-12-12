import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryApprovalStore, JsonlApprovalStore, PENDING_TTL_MS, type ApprovalStore } from '../src/index.js';
import { runCli } from '../src/cli.js';

async function staged(): Promise<ApprovalStore> {
  const store = new InMemoryApprovalStore();
  await store.addPending({ tool: 'mcp__messaging__send', target: 'to=x', payload: {}, tier: 'external', tool_use_id: 'tu_1' });
  return store;
}

function sink() {
  const lines: string[] = [];
  return { write: (s: string) => lines.push(s), text: () => lines.join('\n') };
}

describe('runCli', () => {
  it('approve flips a pending approval to approved and exits 0', async () => {
    const store = await staged();
    const out = sink();
    const code = await runCli(['approve', 'tu_1'], { store, out: out.write });
    expect(code).toBe(0);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('approved');
  });

  it('deny flips a pending approval to denied and exits 0', async () => {
    const store = await staged();
    const code = await runCli(['deny', 'tu_1'], { store, out: sink().write });
    expect(code).toBe(0);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('denied');
  });

  it('approve of an unknown tool_use_id exits non-zero and changes nothing', async () => {
    const store = await staged();
    const err = sink();
    const code = await runCli(['approve', 'tu_nope'], { store, out: sink().write, err: err.write });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/tu_nope/);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('pending');
  });

  it('list prints each staged approval and exits 0', async () => {
    const store = await staged();
    const out = sink();
    const code = await runCli(['list'], { store, out: out.write });
    expect(code).toBe(0);
    expect(out.text()).toMatch(/tu_1/);
    expect(out.text()).toMatch(/mcp__messaging__send/);
  });

  it('no command prints usage and exits 2', async () => {
    const err = sink();
    const code = await runCli([], { store: await staged(), out: sink().write, err: err.write });
    expect(code).toBe(2);
    expect(err.text()).toMatch(/usage/i);
  });

  it('approve refuses a consumed one-shot and exits 1', async () => {
    const store = await staged();
    await store.setDecisionByToolUseId('tu_1', 'approved');
    await store.markExecutedByToolUseId('tu_1'); // consumed
    const code = await runCli(['approve', 'tu_1'], { store, out: sink().write, err: sink().write });
    expect(code).toBe(1);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('executed');
  });

  it('fails closed (exit 1) when the store throws, rather than rejecting', async () => {
    const boom: ApprovalStore = {
      addPending: async () => { throw new Error('boom'); },
      getByToolUseId: async () => { throw new Error('boom'); },
      markExecutedByToolUseId: async () => { throw new Error('boom'); },
      setDecisionByToolUseId: async () => { throw new Error('boom'); },
      list: async () => { throw new Error('boom'); },
    };
    const err = sink();
    const code = await runCli(['list'], { store: boom, out: sink().write, err: err.write });
    expect(code).toBe(1);
    expect(err.text()).toMatch(/error/i);
  });

  describe('records with runtime and expiry', () => {
    const holdInput = (n: number, runtime: 'codex' | 'claude') => ({
      tool: 'Bash', target: `cmd=run ${n}`, payload: { command: `run ${n}` }, tier: 'external',
      tool_use_id: `tu_h${n}`, session_id: `s${n}`, runtime, root: '/p', cwd: '/p', identity: `sha256:${n}`,
    });

    function fileStore(clock: () => number) {
      const dir = mkdtempSync(join(tmpdir(), 'gate-cli-'));
      return { store: new JsonlApprovalStore(join(dir, 'a.jsonl'), {}, clock), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    }

    it('list marks a Codex hold with [codex] after the target', async () => {
      const { store, cleanup } = fileStore(() => Date.now());
      try {
        await store.stageHold(holdInput(1, 'codex'));
        const out = sink();
        expect(await runCli(['list'], { store, out: out.write })).toBe(0);
        expect(out.text()).toBe('pending  external     tu_h1  Bash -> cmd=run 1 [codex]');
      } finally { cleanup(); }
    });

    it('list shows (in <cwd>) before [codex] when the cwd differs from the root', async () => {
      const { store, cleanup } = fileStore(() => Date.now());
      try {
        await store.stageHold({ ...holdInput(1, 'codex'), cwd: '/p/sub' });
        await store.addPending({ ...holdInput(2, 'claude'), cwd: '/p/other' });
        await store.addPending({ tool: 'Bash', target: 'cmd=old', payload: {}, tier: 'external', tool_use_id: 'tu_old' });
        const out = sink();
        expect(await runCli(['list'], { store, out: out.write })).toBe(0);
        expect(out.text()).toBe([
          'pending  external     tu_h1  Bash -> cmd=run 1 (in /p/sub) [codex]',
          'pending  external     tu_h2  Bash -> cmd=run 2 (in /p/other)',
          'pending  external     tu_old  Bash -> cmd=old',
        ].join('\n'));
      } finally { cleanup(); }
    });

    it('list shows (expired: timeout) for a hold that timed out, after [codex]', async () => {
      let now = Date.now();
      const { store, cleanup } = fileStore(() => now);
      try {
        await store.stageHold(holdInput(1, 'codex'));
        now += PENDING_TTL_MS + 1;
        const out = sink();
        expect(await runCli(['list'], { store, out: out.write })).toBe(0);
        expect(out.text()).toBe('expired  external     tu_h1  Bash -> cmd=run 1 [codex] (expired: timeout)');
      } finally { cleanup(); }
    });

    it('list shows (expired: <reason>) without [codex] for a Claude record', async () => {
      const { store, cleanup } = fileStore(() => Date.now());
      try {
        await store.addPending(holdInput(2, 'claude'));
        await store.expire('tu_h2', 'session_ended');
        const out = sink();
        await runCli(['list'], { store, out: out.write });
        expect(out.text()).toBe('expired  external     tu_h2  Bash -> cmd=run 2 (expired: session_ended)');
      } finally { cleanup(); }
    });

    it('list prints a 1.0.x record (no runtime, no expiry) exactly as before', async () => {
      const store = await staged();
      const out = sink();
      await runCli(['list'], { store, out: out.write });
      expect(out.text()).toBe('pending  external     tu_1  mcp__messaging__send -> to=x');
    });

    it('deny clears an approved 1.0.x record that would never expire', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gate-cli-'));
      try {
        const file = join(dir, 'a.jsonl');
        const ts = '2025-01-01T00:00:00.000Z'; // long ago: an approved 1.0.x record has no decided_at
        writeFileSync(file, `${JSON.stringify({
          id: 'pa_old', tool: 'Bash', target: 'cmd=x', payload: { command: 'x' }, tier: 'external',
          tool_use_id: 'tu_old', session_id: 's', status: 'approved', created_at: ts, updated_at: ts,
        })}\n`);
        const store = new JsonlApprovalStore(file);
        expect((await store.getByToolUseId('tu_old'))?.status).toBe('approved');
        expect(await runCli(['deny', 'tu_old'], { store, out: sink().write })).toBe(0);
        expect((await store.getByToolUseId('tu_old'))?.status).toBe('denied');
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it('approve of an expired hold exits 1 and leaves it expired', async () => {
      let now = Date.now();
      const { store, cleanup } = fileStore(() => now);
      try {
        await store.stageHold(holdInput(1, 'codex'));
        now += PENDING_TTL_MS + 1;
        const err = sink();
        const code = await runCli(['approve', 'tu_h1'], { store, out: sink().write, err: err.write });
        expect(code).toBe(1);
        expect((await store.getByToolUseId('tu_h1'))!.status).toBe('expired');
      } finally { cleanup(); }
    });
  });
});
