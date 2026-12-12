// Holds: Codex approvals staged in the JSONL store, one unresolved per session,
// expired by time. Every case runs on a fake clock injected into the store.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APPROVED_TTL_MS,
  InMemoryApprovalStore,
  isHoldStore,
  JsonlApprovalStore,
  PENDING_TTL_MS,
  type StageHoldInput,
} from '../src/approval-store.js';

const T0 = Date.parse('2026-12-12T10:00:00.000Z');

function tmpFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'gate-hold-')), 'approvals.jsonl');
}

function setup(): { file: string; store: JsonlApprovalStore; clock: { now: number } } {
  const file = tmpFile();
  const clock = { now: T0 };
  const store = new JsonlApprovalStore(file, {}, () => clock.now);
  return { file, store, clock };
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
    permission_mode: null,
    ...over,
  };
}

function lines(file: string): unknown[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('isHoldStore', () => {
  it('is true for JsonlApprovalStore and false for InMemoryApprovalStore', () => {
    expect(isHoldStore(new JsonlApprovalStore(tmpFile()))).toBe(true);
    expect(isHoldStore(new InMemoryApprovalStore())).toBe(false);
  });
});

describe('JsonlApprovalStore — stageHold', () => {
  it('stages a hold with its fields and clock timestamps', async () => {
    const { store } = setup();
    const res = await store.stageHold(hold({ turn_id: 'turn_1', run_id: 'run_1', permission_mode: 'default' }));
    expect(res.staged).toBe(true);
    if (!res.staged) throw new Error('unreachable');
    expect(res.hold).toMatchObject({
      tool: 'Bash',
      tool_use_id: 'tu_1',
      status: 'pending',
      runtime: 'codex',
      session_id: 's1',
      root: '/repo',
      cwd: '/repo',
      identity: 'id_1',
      permission_mode: 'default',
      turn_id: 'turn_1',
      run_id: 'run_1',
      created_at: new Date(T0).toISOString(),
      updated_at: new Date(T0).toISOString(),
    });
    expect(res.hold.id).toMatch(/^pa_/);
    expect(await store.getByToolUseId('tu_1')).toEqual(res.hold);
  });

  it('a second hold in the same session is frozen by the first and not written', async () => {
    const { file, store } = setup();
    const first = await store.stageHold(hold());
    const second = await store.stageHold(hold({ tool_use_id: 'tu_2', identity: 'id_2' }));
    expect(second.staged).toBe(false);
    if (second.staged || !first.staged) throw new Error('unreachable');
    expect(second.frozenBy.id).toBe(first.hold.id);
    expect(lines(file)).toHaveLength(1);
  });

  it('an approved hold still freezes its session', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'approved');
    const res = await store.stageHold(hold({ tool_use_id: 'tu_2' }));
    expect(res.staged).toBe(false);
  });

  it('a different session stages', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    const res = await store.stageHold(hold({ tool_use_id: 'tu_2', session_id: 's2' }));
    expect(res.staged).toBe(true);
  });

  it('after a deny the same session stages again', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'denied');
    const res = await store.stageHold(hold({ tool_use_id: 'tu_2' }));
    expect(res.staged).toBe(true);
  });

  it('only codex records freeze: claude holds never freeze or get frozen', async () => {
    const { store } = setup();
    await store.addPending({ tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_legacy', session_id: 's1' });
    expect((await store.stageHold(hold())).staged).toBe(true);
    expect((await store.stageHold(hold({ tool_use_id: 'tu_c1', runtime: 'claude' }))).staged).toBe(true);
    expect((await store.stageHold(hold({ tool_use_id: 'tu_c2', runtime: 'claude' }))).staged).toBe(true);
    expect((await store.stageHold(hold({ tool_use_id: 'tu_2' }))).staged).toBe(false);
  });
});

describe('JsonlApprovalStore — addPending', () => {
  it('refuses a codex record: codex holds are staged only through stageHold', async () => {
    const { file, store } = setup();
    await store.stageHold(hold());
    await expect(store.addPending({ ...hold({ tool_use_id: 'tu_2' }) })).rejects.toBeInstanceOf(TypeError);
    expect(lines(file)).toHaveLength(1);
  });

  it('still stages claude-shaped and explicit claude records', async () => {
    const { store } = setup();
    await store.addPending({ tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_a' });
    await store.addPending({ tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_b', runtime: 'claude' });
    expect((await store.list()).map((r) => r.tool_use_id)).toEqual(['tu_a', 'tu_b']);
  });
});

describe('JsonlApprovalStore — consumeMatching', () => {
  it('consumes the approved hold with that identity exactly once', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'approved');
    expect(await store.consumeMatching('id_other')).toBe(false);
    expect(await store.consumeMatching('id_1')).toBe(true);
    expect(await store.consumeMatching('id_1')).toBe(false);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('executed');
  });

  it('refuses a pending hold', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    expect(await store.consumeMatching('id_1')).toBe(false);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('pending');
  });

  it('never matches a record without an identity', async () => {
    const { file, store } = setup();
    const ts = new Date(T0).toISOString();
    writeFileSync(file, JSON.stringify({
      id: 'pa_x', tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_x',
      session_id: null, status: 'approved', created_at: ts, updated_at: ts,
    }) + '\n');
    expect(await store.consumeMatching('')).toBe(false);
    expect(await store.consumeMatching('undefined')).toBe(false);
    expect((await store.getByToolUseId('tu_x'))!.status).toBe('approved');
  });
});

describe('JsonlApprovalStore — expiry sweep', () => {
  it('setDecisionByToolUseId stamps decided_at from the clock', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold());
    clock.now = T0 + 5000;
    await store.setDecisionByToolUseId('tu_1', 'approved');
    const row = await store.getByToolUseId('tu_1');
    expect(row!.decided_at).toBe(new Date(T0 + 5000).toISOString());
    expect(row!.updated_at).toBe(new Date(T0 + 5000).toISOString());
  });

  it('a pending hold expires after 24 h with reason timeout', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold());
    clock.now = T0 + PENDING_TTL_MS;
    expect((await store.unresolvedForSession('codex', 's1'))?.tool_use_id).toBe('tu_1');
    clock.now = T0 + PENDING_TTL_MS + 1;
    expect(await store.unresolvedForSession('codex', 's1')).toBeUndefined();
    const row = await store.getByToolUseId('tu_1');
    expect(row).toMatchObject({ status: 'expired', expired_reason: 'timeout', updated_at: new Date(clock.now).toISOString() });
    expect((await store.stageHold(hold({ tool_use_id: 'tu_2' }))).staged).toBe(true);
  });

  it('an approved hold unused for 10 min expires with reason approval_unused', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'approved');
    clock.now = T0 + APPROVED_TTL_MS + 1;
    expect(await store.consumeMatching('id_1')).toBe(false);
    expect(await store.getByToolUseId('tu_1')).toMatchObject({ status: 'expired', expired_reason: 'approval_unused' });
  });

  it('a pending hold is still unresolved at exactly PENDING_TTL_MS and expired at +1 ms', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold());
    clock.now = T0 + PENDING_TTL_MS;
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('pending');
    clock.now += 1;
    expect(await store.getByToolUseId('tu_1')).toMatchObject({ status: 'expired', expired_reason: 'timeout' });
  });

  it('an approved hold is still consumable at exactly APPROVED_TTL_MS and expired at +1 ms', async () => {
    const a = setup();
    await a.store.stageHold(hold());
    await a.store.setDecisionByToolUseId('tu_1', 'approved');
    a.clock.now = T0 + APPROVED_TTL_MS;
    expect(await a.store.consumeMatching('id_1')).toBe(true);

    const b = setup();
    await b.store.stageHold(hold());
    await b.store.setDecisionByToolUseId('tu_1', 'approved');
    b.clock.now = T0 + APPROVED_TTL_MS + 1;
    expect(await b.store.markExecutedByToolUseId('tu_1')).toBe(false);
    expect(await b.store.getByToolUseId('tu_1')).toMatchObject({ status: 'expired', expired_reason: 'approval_unused' });
  });

  it('an unparseable timestamp counts as stale: the record expires and cannot be approved or consumed', async () => {
    const { file, store } = setup();
    const ts = new Date(T0).toISOString();
    const base = { tool: 'X', target: 't', payload: {}, tier: 'external', session_id: 's1', runtime: 'codex', updated_at: ts };
    writeFileSync(file, [
      { ...base, id: 'pa_p', tool_use_id: 'tu_p', identity: 'id_p', status: 'pending', created_at: 'garbage' },
      { ...base, id: 'pa_a', tool_use_id: 'tu_a', identity: 'id_a', status: 'approved', created_at: ts, decided_at: 'garbage' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(await store.setDecisionByToolUseId('tu_p', 'approved')).toBe(false);
    expect(await store.consumeMatching('id_a')).toBe(false);
    expect(await store.markExecutedByToolUseId('tu_a')).toBe(false);
    expect(await store.getByToolUseId('tu_p')).toMatchObject({ status: 'expired', expired_reason: 'timeout' });
    expect(await store.getByToolUseId('tu_a')).toMatchObject({ status: 'expired', expired_reason: 'approval_unused' });
  });

  it('an approved record without decided_at (1.0.x) never expires by time', async () => {
    const { file, store, clock } = setup();
    const ts = new Date(T0).toISOString();
    writeFileSync(file, JSON.stringify({
      id: 'pa_old', tool: 'X', target: 't', payload: {}, tier: 'external', tool_use_id: 'tu_old',
      session_id: null, status: 'approved', created_at: ts, updated_at: ts,
    }) + '\n');
    clock.now = T0 + 11 * 60 * 1000;
    expect(await store.markExecutedByToolUseId('tu_old')).toBe(true);
  });

  it('a read that finds nothing to expire does not rewrite the file', async () => {
    const { file, store } = setup();
    await store.stageHold(hold());
    writeFileSync(file, readFileSync(file, 'utf8') + '# keep me\n');
    await store.list();
    expect(readFileSync(file, 'utf8')).toContain('# keep me');
  });
});

describe('JsonlApprovalStore — expire', () => {
  it('expire flips pending or approved to expired with a reason', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.stageHold(hold({ tool_use_id: 'tu_2', session_id: 's2' }));
    await store.setDecisionByToolUseId('tu_2', 'approved');
    expect(await store.expire('tu_1', 'superseded')).toBe(true);
    expect(await store.expire('tu_2', 'cancelled')).toBe(true);
    expect(await store.getByToolUseId('tu_1')).toMatchObject({ status: 'expired', expired_reason: 'superseded' });
    expect(await store.getByToolUseId('tu_2')).toMatchObject({ status: 'expired', expired_reason: 'cancelled' });
  });

  it('expire refuses terminal and unknown records', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'denied');
    expect(await store.expire('tu_1', 'x')).toBe(false);
    expect((await store.getByToolUseId('tu_1'))!.status).toBe('denied');
    expect(await store.expire('nope', 'x')).toBe(false);
  });

  it('expireSession expires the unresolved records of one runtime+session and returns the count', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.stageHold(hold({ tool_use_id: 'tu_other', session_id: 's2' }));
    await store.stageHold(hold({ tool_use_id: 'tu_c', runtime: 'claude' }));
    expect(await store.expireSession('codex', 's1', 'session_end')).toBe(1);
    expect(await store.getByToolUseId('tu_1')).toMatchObject({ status: 'expired', expired_reason: 'session_end' });
    expect((await store.getByToolUseId('tu_other'))!.status).toBe('pending');
    expect((await store.getByToolUseId('tu_c'))!.status).toBe('pending');
    expect(await store.expireSession('codex', 's1', 'again')).toBe(0);
    expect((await store.getByToolUseId('tu_1'))!.expired_reason).toBe('session_end');
  });
});

describe('JsonlApprovalStore — findHold', () => {
  it('prefers runId over sessionId and returns undefined with neither', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold({ run_id: 'run_a' }));
    await store.setDecisionByToolUseId('tu_1', 'denied');
    clock.now = T0 + 1000;
    await store.stageHold(hold({ tool_use_id: 'tu_2', run_id: 'run_b' }));
    expect((await store.findHold({ runtime: 'codex', runId: 'run_a', sessionId: 's1' }))?.tool_use_id).toBe('tu_1');
    expect((await store.findHold({ runtime: 'codex', runId: 'run_zzz', sessionId: 's1' }))).toBeUndefined();
    expect((await store.findHold({ runtime: 'codex', sessionId: 's1' }))?.tool_use_id).toBe('tu_2');
    expect(await store.findHold({ runtime: 'codex' })).toBeUndefined();
    expect(await store.findHold({ runtime: 'claude', sessionId: 's1' })).toBeUndefined();
  });

  it('honors since (inclusive) and returns any status', async () => {
    const { store, clock } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'denied');
    expect((await store.findHold({ runtime: 'codex', sessionId: 's1', since: T0 }))?.status).toBe('denied');
    expect(await store.findHold({ runtime: 'codex', sessionId: 's1', since: T0 + 1 })).toBeUndefined();
    clock.now = T0 + 10;
    await store.stageHold(hold({ tool_use_id: 'tu_2' }));
    expect((await store.findHold({ runtime: 'codex', sessionId: 's1', since: T0 + 1 }))?.tool_use_id).toBe('tu_2');
  });

  it('breaks created_at ties by file order', async () => {
    const { store } = setup();
    await store.stageHold(hold());
    await store.setDecisionByToolUseId('tu_1', 'denied');
    await store.stageHold(hold({ tool_use_id: 'tu_2' }));
    expect((await store.findHold({ runtime: 'codex', sessionId: 's1' }))?.tool_use_id).toBe('tu_2');
  });
});

describe('JsonlApprovalStore — 1.0.2 files', () => {
  it('a file written by 1.0.2 lists unchanged', async () => {
    const { file, store } = setup();
    const ts = new Date(T0 - 60 * 60 * 1000).toISOString();
    const legacy = ['pending', 'approved', 'denied', 'executed', 'expired'].map((status, i) => ({
      id: `pa_old_${i}`, tool: 'X', target: 't', payload: { n: i }, tier: 'external', tool_use_id: `tu_${i}`,
      session_id: i % 2 ? 'sess' : null, status, created_at: ts, updated_at: ts,
    }));
    const text = legacy.map((r) => JSON.stringify(r)).join('\n') + '\n';
    writeFileSync(file, text);
    expect(await store.list()).toEqual(legacy);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('new record ids are distinct and keep the pa_ prefix', async () => {
    const { store } = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) ids.add(await store.addPending({ tool: 'X', target: 't', payload: {}, tier: 'e', tool_use_id: `tu_${i}` }));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^pa_[a-z0-9]+_[a-z0-9]+_[a-z0-9]+$/);
  });
});
