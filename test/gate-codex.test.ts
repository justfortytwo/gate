import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, loadManifest, type GateContext, type Manifest } from '../src/gate.js';
import {
  APPROVED_TTL_MS,
  InMemoryApprovalStore,
  JsonlApprovalStore,
  PENDING_TTL_MS,
  type AuditEntry,
  type PendingApproval,
} from '../src/approval-store.js';

const WAITING = (id: string) => `Session is waiting for the owner's decision on #${id}. Do not call tools; end your turn now.`;

let m: Manifest;
let dir: string;
let file: string;
let now: number;
let store: JsonlApprovalStore;
let audit: AuditEntry[];
const opts = () => ({ store, audit: { log: async (e: AuditEntry) => { audit.push(e); } } });

beforeEach(() => {
  m = loadManifest(join(process.cwd(), 'examples', 'capabilities.toml'));
  dir = mkdtempSync(join(tmpdir(), 'gate-codex-'));
  mkdirSync(join(dir, 'sub'));
  file = join(dir, '.gate', 'approvals.jsonl');
  now = Date.parse('2026-12-12T10:00:00.000Z');
  store = new JsonlApprovalStore(file, {}, () => now);
  audit = [];
});

let seq = 0;
function call(over: Partial<GateContext> = {}): GateContext {
  seq += 1;
  return {
    runtime: 'codex',
    toolName: 'mcp__messaging__send',
    toolInput: { to: 'someone', text: 'hi' },
    toolUseId: `call_${seq}`,
    sessionId: 'sess_1',
    cwd: dir,
    toolCwd: dir,
    permissionMode: 'default',
    turnId: 'turn_1',
    runId: 'run_1',
    ...over,
  };
}

function records(): PendingApproval[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PendingApproval);
}

async function holdOne(over: Partial<GateContext> = {}) {
  const ctx = call(over);
  const d = await decide(m, ctx, opts());
  expect(d.permission).toBe('deny');
  const [rec] = await store.list();
  return { ctx, d, rec: rec! };
}

describe('decide — codex runtime', () => {
  it('allows an auto-tier call with no hold', async () => {
    const d = await decide(m, call({ toolName: 'Read', toolInput: { file_path: 'a.txt' } }), opts());
    expect(d.permission).toBe('allow');
    expect(await store.list()).toEqual([]);
  });

  it('denies an external call with the HELD text and stages one codex hold', async () => {
    const ctx = call();
    const d = await decide(m, ctx, opts());
    const recs = records();
    expect(recs).toHaveLength(1);
    const rec = recs[0]!;
    expect(d.permission).toBe('deny');
    expect(d.holdId).toBe(rec.id);
    expect(d.reason).toBe(
      `HELD - [external]\nmcp__messaging__send -> to=someone\nWaiting for the owner's approval (#${rec.id}). Do not retry and do not call other tools; end your turn now.`,
    );
    expect(rec).toMatchObject({
      runtime: 'codex', status: 'pending', tool_use_id: ctx.toolUseId, session_id: 'sess_1',
      root: dir, cwd: dir, permission_mode: 'default', turn_id: 'turn_1', run_id: 'run_1',
    });
    expect(rec.identity).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(audit.map((e) => e.kind)).toEqual(['approval_request']);
  });

  it('never returns defer', async () => {
    const d = await decide(m, call(), opts());
    expect(d.permission).not.toBe('defer');
  });

  describe('freeze', () => {
    it('denies every later call of the session, stages nothing, other sessions unaffected', async () => {
      const { ctx, rec } = await holdOne();
      for (const next of [
        call({ toolName: 'Read', toolInput: { file_path: 'a.txt' } }),
        call({ toolInput: { to: 'other' } }),
        { ...ctx },
      ]) {
        const d = await decide(m, next, opts());
        expect(d.permission).toBe('deny');
        expect(d.reason).toBe(WAITING(rec.id));
        expect(d.holdId).toBe(rec.id);
      }
      expect(records()).toHaveLength(1);
      expect(audit.filter((e) => e.kind === 'frozen_call')).toHaveLength(3);

      expect((await decide(m, call({ sessionId: 'sess_2', toolName: 'Read', toolInput: {} }), opts())).permission).toBe('allow');
    });
  });

  describe('approval', () => {
    it('allows the identical call once; the same call again stages a new hold', async () => {
      const { ctx, rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'approved');

      const allow = await decide(m, { ...ctx, toolUseId: 'call_retry' }, opts());
      expect(allow).toMatchObject({ permission: 'allow', reason: `[external] One-shot approval consumed for #${rec.id}.` });
      expect((await store.getByToolUseId(rec.tool_use_id))?.status).toBe('executed');
      expect(audit.some((e) => e.kind === 'approval_decision' && e.approval_status === 'executed')).toBe(true);

      const again = await decide(m, { ...ctx, toolUseId: 'call_again' }, opts());
      expect(again.permission).toBe('deny');
      expect(again.reason).toMatch(/^HELD - \[external\]/);
      expect(again.holdId).not.toBe(rec.id);
      expect((await store.list()).filter((r) => r.status === 'pending')).toHaveLength(1);
    });

    it.each<[string, Partial<GateContext>]>([
      ['input', { toolInput: { to: 'someone', text: 'bye' } }],
      ['toolCwd', { toolCwd: 'SUB' }],
      ['permissionMode', { permissionMode: 'bypassPermissions' }],
      ['tool name', { toolName: 'mcp__messaging__post' }],
    ])('denies a call differing in %s, keeps the approval, stays frozen', async (_name, change) => {
      const { ctx, rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'approved');
      const changed = { ...change };
      if (changed.toolCwd === 'SUB') changed.toolCwd = join(dir, 'sub');

      const d = await decide(m, { ...ctx, ...changed, toolUseId: 'call_changed' }, opts());
      expect(d).toMatchObject({ permission: 'deny', reason: WAITING(rec.id), holdId: rec.id });
      expect((await store.getByToolUseId(rec.tool_use_id))?.status).toBe('approved');
      expect((await decide(m, call({ toolName: 'Read', toolInput: {} }), opts())).reason).toBe(WAITING(rec.id));
      expect(await store.list()).toHaveLength(1);
    });

    it('a codex approval is not consumed by a claude call with the same tool_use_id, session and input', async () => {
      const { ctx, rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'approved');
      const d = await decide(m, { ...ctx, runtime: 'claude' }, opts());
      expect(d.permission).toBe('deny');
      expect((await store.getByToolUseId(rec.tool_use_id))?.status).toBe('approved');
      expect((await decide(m, ctx, opts())).permission).toBe('allow');
    });

    it('a claude approval is not consumed by a codex call with the same tool_use_id, session and input', async () => {
      const ctx = call({ runtime: 'claude' });
      expect((await decide(m, ctx, opts())).permission).toBe('defer');
      await store.setDecisionByToolUseId(ctx.toolUseId!, 'approved');
      const d = await decide(m, { ...ctx, runtime: 'codex' }, opts());
      expect(d.permission).toBe('deny');
      expect(d.reason).toMatch(/^HELD - /);
      expect(records().some((r) => r.status === 'executed')).toBe(false);
    });

    it('a denied hold unfreezes the session; the next external call stages a new hold', async () => {
      const { rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'denied');
      expect((await decide(m, call({ toolName: 'Read', toolInput: {} }), opts())).permission).toBe('allow');
      const d = await decide(m, call({ toolInput: { to: 'next' } }), opts());
      expect(d.reason).toMatch(/^HELD - /);
      expect(d.holdId).not.toBe(rec.id);
    });
  });

  describe('races', () => {
    it('two parallel external calls stage one hold; the other is frozen behind it', async () => {
      const [a, b] = await Promise.all([decide(m, call(), opts()), decide(m, call({ toolInput: { to: 'b' } }), opts())]);
      const reasons = [a.reason, b.reason];
      expect(reasons.filter((r) => r.startsWith('HELD - '))).toHaveLength(1);
      const [rec] = await store.list();
      expect(reasons).toContain(WAITING(rec!.id));
      expect(a.holdId).toBe(rec!.id);
      expect(b.holdId).toBe(rec!.id);
    });

    it('an approved matching hold that loses the consume race gives the frozen deny', async () => {
      const { ctx, rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'approved');
      const loser = new JsonlApprovalStore(file, {}, () => now);
      loser.consumeMatching = async () => false;
      const d = await decide(m, { ...ctx, toolUseId: 'call_lost' }, { store: loser });
      expect(d).toMatchObject({ permission: 'deny', reason: WAITING(rec.id), holdId: rec.id });
    });
  });

  describe('expiry', () => {
    it('an approval unused for 10 min + 1 ms does not allow the identical call', async () => {
      const { ctx, rec } = await holdOne();
      await store.setDecisionByToolUseId(rec.tool_use_id, 'approved');
      now += APPROVED_TTL_MS + 1;
      const d = await decide(m, { ...ctx, toolUseId: 'call_late' }, opts());
      expect(d.permission).toBe('deny');
      expect(d.reason).toMatch(/^HELD - /);
      expect((await store.getByToolUseId(rec.tool_use_id))?.status).toBe('expired');
    });

    it('a pending hold older than 24 h + 1 ms no longer freezes the session', async () => {
      await holdOne();
      now += PENDING_TTL_MS + 1;
      expect((await decide(m, call({ toolName: 'Read', toolInput: {} }), opts())).permission).toBe('allow');
    });
  });

  describe('fail closed', () => {
    it.each<[string, Partial<GateContext>]>([
      ['no sessionId', { sessionId: undefined }],
      ['empty sessionId', { sessionId: '' }],
      ['no toolUseId', { toolUseId: undefined }],
      ['empty toolUseId', { toolUseId: '' }],
    ])('denies with %s and stages nothing', async (_name, change) => {
      for (const toolName of ['mcp__messaging__send', 'Read']) {
        const d = await decide(m, call({ ...change, toolName }), opts());
        expect(d.permission).toBe('deny');
      }
      expect(await store.list()).toEqual([]);
    });

    it('denies with a store that cannot hold calls', async () => {
      const mem = new InMemoryApprovalStore();
      for (const toolName of ['mcp__messaging__send', 'Read']) {
        expect((await decide(m, call({ toolName }), { store: mem })).permission).toBe('deny');
      }
      expect(await mem.list()).toEqual([]);
    });

    it('denies an input that cannot be hashed', async () => {
      const d = await decide(m, call({ toolInput: { to: 'x', n: 10n as unknown as number } }), opts());
      expect(d.permission).toBe('deny');
      expect(await store.list()).toEqual([]);
    });
  });

  describe('built-in guard', () => {
    it('holds an apply_patch that adds .gate/approvals.jsonl', async () => {
      const d = await decide(m, call({
        toolName: 'apply_patch',
        toolInput: { command: '*** Begin Patch\n*** Add File: .gate/approvals.jsonl\n+{}\n*** End Patch' },
      }), opts());
      expect(d.permission).toBe('deny');
      expect(d.reason).toMatch(/^HELD - \[irreversible\]/);
    });
  });

  describe('bash allowlist', () => {
    function allowlist(glob: string): string {
      const p = join(dir, 'allow.jsonl');
      writeFileSync(p, `${JSON.stringify({ command_glob: glob, expires_at: '2999-01-01T00:00:00.000Z' })}\n`);
      return p;
    }

    it('allows an allowlisted command and stages nothing', async () => {
      const d = await decide(m, call({
        toolName: 'Bash', toolInput: { command: 'ls -la' }, bashAllowlistPath: allowlist('ls -la'),
      }), opts());
      expect(d.permission).toBe('allow');
      expect(await store.list()).toEqual([]);
    });

    it('holds a flagged command even under a matching glob', async () => {
      const d = await decide(m, call({
        toolName: 'Bash', toolInput: { command: 'git push origin main' }, bashAllowlistPath: allowlist('git *'),
      }), opts());
      expect(d.permission).toBe('deny');
      expect(d.reason).toMatch(/^HELD - \[external\]/);
      expect(await store.list()).toHaveLength(1);
    });
  });
});
