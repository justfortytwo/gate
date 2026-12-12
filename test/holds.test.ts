// The holds helper: watchTurn ends a Codex turn once a hold for it is staged;
// withHeld reports which call was held; decisions and expiry go through the store.
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlApprovalStore, type HoldStore, type StageHoldInput } from '../src/approval-store.js';
import {
  RUN_ID_ENV,
  decideHold,
  decisionPrompt,
  expireHold,
  expireSessionHolds,
  newRunId,
  watchTurn,
  withHeld,
  type Held,
  type HoldContext,
} from '../src/holds.js';

const T0 = Date.parse('2026-12-12T10:00:00.000Z');

function setup(): { root: string; store: JsonlApprovalStore; clock: { now: number }; ctx: HoldContext } {
  const root = mkdtempSync(join(tmpdir(), 'gate-holds-'));
  const clock = { now: T0 };
  const store = new JsonlApprovalStore(join(root, 'approvals.jsonl'), {}, () => clock.now);
  return { root, store, clock, ctx: { root, runtime: 'codex', sessionId: 's1', store } };
}

function hold(over: Partial<StageHoldInput> = {}): StageHoldInput {
  return {
    tool: 'Bash',
    target: 'rm -rf build',
    payload: { command: 'rm -rf build' },
    tier: 'external',
    tool_use_id: 'tu_1',
    runtime: 'codex',
    session_id: 's1',
    root: '/repo',
    cwd: '/repo',
    identity: 'id_1',
    ...over,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(2);
}

function held(over: Partial<Held> = {}): Held {
  return {
    id: 'pa_1', toolUseId: 'tu_1', name: 'Bash', input: { command: 'ls' }, detail: 'ls', detailCut: false,
    cwd: null, permissionMode: null, status: 'pending', ...over,
  };
}

describe('newRunId', () => {
  it('returns a fresh uuid and names the env variable', () => {
    expect(RUN_ID_ENV).toBe('FORTYTWO_RUN_ID');
    const a = newRunId();
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(newRunId()).not.toBe(a);
  });
});

describe('watchTurn', () => {
  it('interrupts once when a pending hold of the session appears, then stops polling', async () => {
    const { store, clock, ctx } = setup();
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    await sleep(20);
    expect(interrupt).not.toHaveBeenCalled();
    await store.stageHold(hold());
    await until(() => interrupt.mock.calls.length > 0);
    await store.stageHold(hold({ tool_use_id: 'tu_2', identity: 'id_2', session_id: 's1' }));
    await sleep(40);
    expect(interrupt).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('matches by run id when one is given', async () => {
    const { store, clock, ctx } = setup();
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, { ...ctx, runId: 'r1' }, { pollMs: 5, now: () => clock.now });
    await store.stageHold(hold({ run_id: 'other' }));
    await sleep(30);
    expect(interrupt).not.toHaveBeenCalled();
    await store.stageHold(hold({ tool_use_id: 'tu_2', identity: 'id_2', session_id: 's2', run_id: 'r1' }));
    await until(() => interrupt.mock.calls.length > 0);
    expect(interrupt).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('ignores a hold created before the watch started', async () => {
    const { store, clock, ctx } = setup();
    await store.stageHold(hold());
    clock.now += 1000;
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    await sleep(40);
    expect(interrupt).not.toHaveBeenCalled();
    w.stop();
  });

  it('ignores a hold of another session', async () => {
    const { store, clock, ctx } = setup();
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    await store.stageHold(hold({ session_id: 'other' }));
    await sleep(40);
    expect(interrupt).not.toHaveBeenCalled();
    w.stop();
  });

  it('ignores a newest hold that is not pending', async () => {
    const { store, clock, ctx } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'denied');
    const denied = await store.getByToolUseId('tu_1');
    const stub = Object.create(store) as HoldStore;
    let calls = 0;
    stub.findHold = async () => { calls += 1; return denied; };
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, { ...ctx, store: stub }, { pollMs: 5, now: () => clock.now });
    await until(() => calls >= 3);
    expect(interrupt).not.toHaveBeenCalled();
    w.stop();
  });

  it('interrupts for a hold staged in the same millisecond the watch started', async () => {
    const { store, clock, ctx } = setup();
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    await store.stageHold(hold());
    await until(() => interrupt.mock.calls.length > 0);
    expect(interrupt).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('keeps polling when the onError handler throws', async () => {
    const { store, clock, ctx } = setup();
    const real = store.findHold.bind(store);
    const flaky = Object.create(store) as HoldStore;
    let calls = 0;
    flaky.findHold = async (m) => {
      calls += 1;
      if (calls <= 2) throw new Error('lock');
      return real(m);
    };
    const onError = vi.fn(() => { throw new Error('handler'); });
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, { ...ctx, store: flaky }, { pollMs: 5, now: () => clock.now, onError });
    await store.stageHold(hold());
    await until(() => interrupt.mock.calls.length > 0);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(interrupt).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('does not interrupt after stop(), and stop() is idempotent', async () => {
    const { store, clock, ctx } = setup();
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    w.stop();
    w.stop();
    await store.stageHold(hold());
    await sleep(40);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('allows stop() from inside interrupt()', async () => {
    const { store, clock, ctx } = setup();
    let w: { stop(): void } | undefined;
    const interrupt = vi.fn(() => { w?.stop(); w?.stop(); });
    w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now });
    await store.stageHold(hold());
    await until(() => interrupt.mock.calls.length > 0);
    await sleep(20);
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it('reports a store error to onError and keeps polling', async () => {
    const { store, clock, ctx } = setup();
    const real = store.findHold.bind(store);
    let calls = 0;
    const flaky = Object.create(store) as HoldStore;
    flaky.findHold = async (m) => {
      calls += 1;
      if (calls === 1) throw new Error('lock timeout');
      return real(m);
    };
    const errors: unknown[] = [];
    const interrupt = vi.fn();
    const w = watchTurn({ interrupt }, { ...ctx, store: flaky }, { pollMs: 5, now: () => clock.now, onError: (e) => errors.push(e) });
    await store.stageHold(hold());
    await until(() => interrupt.mock.calls.length > 0);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('lock timeout');
    expect(interrupt).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('reports a rejected or throwing interrupt() to onError and stops', async () => {
    for (const interrupt of [
      vi.fn(async () => { throw new Error('rejected'); }),
      vi.fn(() => { throw new Error('thrown'); }),
    ]) {
      const { store, clock, ctx } = setup();
      const errors: unknown[] = [];
      const w = watchTurn({ interrupt }, ctx, { pollMs: 5, now: () => clock.now, onError: (e) => errors.push(e) });
      await store.stageHold(hold());
      await until(() => errors.length > 0);
      await sleep(30);
      expect(errors).toHaveLength(1);
      expect(interrupt).toHaveBeenCalledTimes(1);
      w.stop();
    }
  });

  it('ignores errors by default', async () => {
    const { clock, ctx } = setup();
    const broken = Object.create(ctx.store as object) as HoldStore;
    let calls = 0;
    broken.findHold = async () => { calls += 1; throw new Error('boom'); };
    const w = watchTurn({ interrupt: vi.fn() }, { ...ctx, store: broken }, { pollMs: 5, now: () => clock.now });
    await until(() => calls >= 2);
    expect(calls).toBeGreaterThanOrEqual(2);
    w.stop();
  });

  it('never overlaps reads when the store is slow', async () => {
    const { clock, ctx } = setup();
    const slow = Object.create(ctx.store as object) as HoldStore;
    let running = 0;
    let maxRunning = 0;
    let calls = 0;
    slow.findHold = async () => {
      calls += 1;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(20);
      running -= 1;
      return undefined;
    };
    const w = watchTurn({ interrupt: vi.fn() }, { ...ctx, store: slow }, { pollMs: 2, now: () => clock.now });
    await until(() => calls >= 3);
    w.stop();
    expect(maxRunning).toBe(1);
  });

  it('leaves no timer running after stop()', async () => {
    const { clock, ctx } = setup();
    const spy = vi.spyOn(ctx.store as HoldStore, 'findHold');
    const w = watchTurn({ interrupt: vi.fn() }, ctx, { pollMs: 5, now: () => clock.now });
    await sleep(20);
    w.stop();
    await sleep(20);
    const n = spy.mock.calls.length;
    await sleep(40);
    expect(spy.mock.calls.length).toBe(n);
  });

  it('unrefs its timer', () => {
    const { ctx } = setup();
    const unref = vi.fn();
    const orig = global.setTimeout;
    const fake = ((fn: () => void, ms?: number) => {
      const t = orig(fn, ms);
      const real = t.unref.bind(t);
      t.unref = () => { unref(); return real(); };
      return t;
    }) as unknown as typeof setTimeout;
    global.setTimeout = fake;
    let w;
    try {
      w = watchTurn({ interrupt: vi.fn() }, ctx, { pollMs: 5 });
    } finally {
      global.setTimeout = orig;
    }
    w.stop();
    expect(unref).toHaveBeenCalled();
  });

  it('throws TypeError with neither runId nor sessionId', () => {
    const { ctx } = setup();
    expect(() => watchTurn({ interrupt: vi.fn() }, { root: ctx.root, runtime: 'codex', store: ctx.store })).toThrow(TypeError);
  });
});

describe('withHeld', () => {
  it('Claude: builds held from nativeHeld and reads id/status from the store', async () => {
    const { store, ctx } = setup();
    await store.addPending({ tool: 'Bash', target: 't', payload: { command: 'git push' }, tier: 'external', tool_use_id: 'tu_n', session_id: 's1' });
    const result = { sessionId: 's1', nativeHeld: { id: 'tu_n', name: 'Bash', input: { command: 'git push' } } };
    const out = await withHeld(result, { ...ctx, runtime: 'claude' });
    expect(out.held).toMatchObject({ toolUseId: 'tu_n', name: 'Bash', input: { command: 'git push' }, detail: 'git push', status: 'pending' });
    expect(out.held?.id).toMatch(/^pa_/);
    expect(result).not.toHaveProperty('held');
  });

  it('Claude: no store record gives id "" and no status', async () => {
    const { ctx } = setup();
    const out = await withHeld({ nativeHeld: { id: 'x', name: 'Write', input: { path: 'a' } } }, { ...ctx, runtime: 'claude' });
    expect(out.held).toEqual({
      id: '', toolUseId: 'x', name: 'Write', input: { path: 'a' }, detail: '{"path":"a"}', detailCut: false, cwd: null, permissionMode: null,
    });
    expect(out.held).not.toHaveProperty('status');
  });

  it('Claude: a failing store read still reports nativeHeld', async () => {
    const { ctx } = setup();
    const broken = Object.create(ctx.store as object) as HoldStore;
    broken.getByToolUseId = async () => { throw new Error('lock'); };
    const out = await withHeld({ nativeHeld: { id: 'x', name: 'Bash', input: { command: 'ls' } } }, { ...ctx, runtime: 'claude', store: broken });
    expect(out.held).toEqual({
      id: '', toolUseId: 'x', name: 'Bash', input: { command: 'ls' }, detail: 'ls', detailCut: false, cwd: null, permissionMode: null,
    });
  });

  it('Claude without nativeHeld returns no held', async () => {
    const { ctx } = setup();
    const out = await withHeld({ sessionId: 's1' }, { ...ctx, runtime: 'claude' });
    expect(out.held).toBeUndefined();
  });

  it('Codex: finds the pending hold by session id taken from the result', async () => {
    const { store, clock, ctx } = setup();
    await store.stageHold(hold({ turn_id: 't1' }));
    const out = await withHeld({ sessionId: 's1', turnId: 't1' }, { root: ctx.root, runtime: 'codex', store, since: clock.now });
    expect(out.held).toMatchObject({ toolUseId: 'tu_1', name: 'Bash', input: { command: 'rm -rf build' }, detail: 'rm -rf build', status: 'pending' });
    expect(out.held?.id).toMatch(/^pa_/);
  });

  it('Codex: exposes the working directory and permission mode of the held call', async () => {
    const { store, clock, ctx } = setup();
    await store.stageHold(hold({ cwd: '/repo/sub', permission_mode: 'default' }));
    const out = await withHeld({ sessionId: 's1' }, { ...ctx, since: clock.now });
    expect(out.held).toMatchObject({ cwd: '/repo/sub', permissionMode: 'default', detail: 'rm -rf build' });
  });

  it('Claude: cwd and permission mode come from the store record, null when it has none', async () => {
    const { store, ctx } = setup();
    await store.addPending({
      tool: 'Bash', target: 't', payload: { command: 'ls' }, tier: 'external', tool_use_id: 'tu_c', session_id: 's1',
      runtime: 'claude', root: '/repo', cwd: '/repo/sub', permission_mode: 'acceptEdits',
    });
    await store.addPending({ tool: 'Bash', target: 't', payload: { command: 'ls' }, tier: 'external', tool_use_id: 'tu_old', session_id: 's1' });
    const c = { ...ctx, runtime: 'claude' as const };
    const withFields = await withHeld({ nativeHeld: { id: 'tu_c', name: 'Bash', input: { command: 'ls' } } }, c);
    expect(withFields.held).toMatchObject({ cwd: '/repo/sub', permissionMode: 'acceptEdits' });
    const old = await withHeld({ nativeHeld: { id: 'tu_old', name: 'Bash', input: { command: 'ls' } } }, c);
    expect(old.held).toMatchObject({ cwd: null, permissionMode: null });
  });

  it('Codex: ctx.runId wins over the session', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold({ run_id: 'r1', session_id: 'other' }));
    const out = await withHeld({ sessionId: 's1' }, { ...ctx, runId: 'r1' });
    expect(out.held?.toolUseId).toBe('tu_1');
  });

  it('Codex: a hold from before `since` is not reported', async () => {
    const { store, clock, ctx } = setup();
    await store.stageHold(hold());
    const out = await withHeld({ sessionId: 's1' }, { ...ctx, since: clock.now + 1000 });
    expect(out.held).toBeUndefined();
  });

  it('Codex: a hold of another turn is not reported', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold({ turn_id: 't_old' }));
    const out = await withHeld({ sessionId: 's1', turnId: 't_new' }, ctx);
    expect(out.held).toBeUndefined();
  });

  it('Codex: a hold without turn id is reported whatever the result turn is', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    const out = await withHeld({ sessionId: 's1', turnId: 't_new' }, ctx);
    expect(out.held?.toolUseId).toBe('tu_1');
  });

  it('Codex: a hold that is not pending is not reported', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'approved');
    const out = await withHeld({ sessionId: 's1' }, ctx);
    expect(out.held).toBeUndefined();
  });

  it('Codex: a store error propagates', async () => {
    const { ctx } = setup();
    const broken = Object.create(ctx.store as object) as HoldStore;
    broken.findHold = async () => { throw new Error('lock'); };
    await expect(withHeld({ sessionId: 's1' }, { ...ctx, store: broken })).rejects.toThrow('lock');
  });

  it('does not mutate the input result', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    const result = { sessionId: 's1' };
    const out = await withHeld(result, ctx);
    expect(out).not.toBe(result);
    expect(result).toEqual({ sessionId: 's1' });
  });

  it('shows {} as an empty detail', async () => {
    const { ctx } = setup();
    const out = await withHeld({ nativeHeld: { id: 'b', name: 'Foo', input: {} } }, { ...ctx, runtime: 'claude' });
    expect(out.held).toMatchObject({ detail: '', detailCut: false });
  });

  it('shows the bare command only for Bash with a command alone', async () => {
    const { ctx } = setup();
    const c = { ...ctx, runtime: 'claude' as const };
    const a = await withHeld({ nativeHeld: { id: 'a', name: 'Bash', input: { command: 'ls' } } }, c);
    expect(a.held?.detail).toBe('ls');
    const b = await withHeld({ nativeHeld: { id: 'b', name: 'Bash', input: { command: 'ls', run_in_background: true } } }, c);
    expect(b.held?.detail).toBe('ls\n{"run_in_background":true}');
  });

  it('shows every key of a non-Bash tool, even when it has a command key', async () => {
    const { ctx } = setup();
    const input = { command: 'ls', url: 'https://x' };
    const out = await withHeld({ nativeHeld: { id: 'a', name: 'Fetch', input } }, { ...ctx, runtime: 'claude' });
    expect(out.held?.detail).toBe(JSON.stringify(input));
  });

  it('marks a detail longer than 600 characters as cut', async () => {
    const { ctx } = setup();
    const c = { ...ctx, runtime: 'claude' as const };
    const exact = await withHeld({ nativeHeld: { id: 'a', name: 'Bash', input: { command: 'x'.repeat(600) } } }, c);
    expect(exact.held).toMatchObject({ detail: 'x'.repeat(600), detailCut: false });
    const over = await withHeld({ nativeHeld: { id: 'b', name: 'Bash', input: { command: 'x'.repeat(601) } } }, c);
    expect(over.held).toMatchObject({ detail: `${'x'.repeat(600)}… (cut)`, detailCut: true });
    const json = { k: 'y'.repeat(700) };
    const other = await withHeld({ nativeHeld: { id: 'c', name: 'Foo', input: json } }, c);
    expect(other.held).toMatchObject({ detail: `${JSON.stringify(json).slice(0, 600)}… (cut)`, detailCut: true });
  });

  it('counts the extra keys of a Bash input toward the cut', async () => {
    const { ctx } = setup();
    const input = { command: 'x'.repeat(590), note: 'z'.repeat(50) };
    const out = await withHeld({ nativeHeld: { id: 'a', name: 'Bash', input } }, { ...ctx, runtime: 'claude' });
    expect(out.held?.detailCut).toBe(true);
    expect(out.held?.detail.endsWith('… (cut)')).toBe(true);
  });
});

describe('decisionPrompt', () => {
  it('words an approval and a denial exactly', () => {
    expect(decisionPrompt(held(), 'approved')).toBe('[Owner approved: Bash ls. Run it again exactly as before.]');
    expect(decisionPrompt(held(), 'denied')).toBe('[Owner denied: Bash. Do not retry it.]');
  });

  it('leaves no double space when the detail is empty', () => {
    expect(decisionPrompt(held({ detail: '' }), 'approved')).toBe('[Owner approved: Bash. Run it again exactly as before.]');
  });
});

describe('decisions and expiry', () => {
  it('decideHold records the decision through the tool use id and returns the store boolean', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    expect(await decideHold(ctx, held(), 'approved', 'owner')).toBe(true);
    expect((await store.getByToolUseId('tu_1'))?.status).toBe('approved');
    expect(await decideHold(ctx, held({ toolUseId: 'missing' }), 'denied')).toBe(false);
  });

  it('expireHold expires an unresolved hold with the reason', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    expect(await expireHold(ctx, held(), 'run_ended')).toBe(true);
    const row = await store.getByToolUseId('tu_1');
    expect(row).toMatchObject({ status: 'expired', expired_reason: 'run_ended' });
    expect(await expireHold(ctx, held(), 'again')).toBe(false);
  });

  it('expireSessionHolds expires the session holds and counts them', async () => {
    const { store, ctx } = setup();
    await store.stageHold(hold());
    await store.stageHold(hold({ tool_use_id: 'tu_o', identity: 'id_o', session_id: 'other' }));
    expect(await expireSessionHolds(ctx, 'session_reset')).toBe(1);
    expect((await store.getByToolUseId('tu_o'))?.status).toBe('pending');
  });

  it('expireSessionHolds without a session id throws TypeError', async () => {
    const { ctx } = setup();
    const { sessionId: _s, ...noSession } = ctx;
    await expect(expireSessionHolds(noSession, 'x')).rejects.toBeInstanceOf(TypeError);
  });

  it('uses a JSONL store at the approvals path when none is given', async () => {
    const { root, store } = setup();
    const env = { GATE_APPROVALS: join(root, 'custom.jsonl') } as NodeJS.ProcessEnv;
    const file = new JsonlApprovalStore(join(root, 'custom.jsonl'));
    await file.stageHold(hold());
    expect(await decideHold({ root, runtime: 'codex', sessionId: 's1', env }, held(), 'approved')).toBe(true);
    expect(await store.list()).toEqual([]);
  });
});

describe('package export', () => {
  it('resolves @justfortytwo/gate/holds from the built package', async () => {
    const specifier = '@justfortytwo/gate/holds';
    const mod = await import(/* @vite-ignore */ specifier);
    expect(typeof mod.watchTurn).toBe('function');
    expect(mod.RUN_ID_ENV).toBe('FORTYTWO_RUN_ID');
  });
});
