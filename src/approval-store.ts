// The durable one-shot approval store: the seam between the agent-agnostic gate
// and whatever records human approvals out of band. The original host backed this
// with a transactional database and surfaced approvals over a chat bridge; the
// gate only needs the small contract below.
//
//   TODO(wire): a host integration (e.g. @justfortytwo/memory) may provide a
//   richer, transactional ApprovalStore + an AuditLogger that persists to its own
//   store and notifies an approver channel. Pass it to decide() via opts.store /
//   opts.audit. The two implementations here keep the gate fully standalone.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { withFileLock, type FileLockOptions } from './file-lock.js';

/**
 * Where the PreToolUse hook keeps its approvals for a project: GATE_APPROVALS
 * (relative paths resolve against the project root) or <root>/.gate/approvals.jsonl.
 * Anything that records decisions out of band (the CLI, a chat bridge) must use
 * this same function, or it would write approvals the hook never reads.
 */
export function approvalsPath(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const custom = env['GATE_APPROVALS'];
  return custom ? resolve(root, custom) : resolve(root, '.gate', 'approvals.jsonl');
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'executed' | 'expired';

export interface PendingApproval {
  id: string;
  tool: string;
  target: string;
  payload: Record<string, unknown>;
  tier: string;
  tool_use_id: string;
  session_id?: string | null;
  status: ApprovalStatus;
  created_at: string;
  updated_at: string;
}

export interface AddPendingInput {
  tool: string;
  target: string;
  payload: Record<string, unknown>;
  tier: string;
  tool_use_id: string;
  session_id?: string | null;
}

export interface ApprovalStore {
  /** Stage a new pending approval; returns its id. */
  addPending(input: AddPendingInput): Promise<string>;
  /** Look up the current record for a tool_use_id (most recent wins). */
  getByToolUseId(toolUseId: string): Promise<PendingApproval | undefined>;
  /**
   * Atomically consume an `approved` record: flip it to `executed` and return
   * true exactly once. A second call (already executed) returns false. This is
   * what makes the approval a one-shot.
   */
  markExecutedByToolUseId(toolUseId: string): Promise<boolean>;
  /** Record an out-of-band decision (approve/deny) against a staged approval. */
  setDecisionByToolUseId(toolUseId: string, status: 'approved' | 'denied', by?: string): Promise<boolean>;
  /** All staged approvals with their current status (most recent state per tool_use_id). */
  list(): Promise<PendingApproval[]>;
}

export interface AuditEntry {
  actor: string;
  kind: string;
  content: string;
  approval_status?: ApprovalStatus;
  meta?: Record<string, unknown>;
}

export interface AuditLogger {
  log(entry: AuditEntry): Promise<void>;
}

export class NullAuditLogger implements AuditLogger {
  async log(): Promise<void> {
    /* no-op */
  }
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `pa_${Date.now().toString(36)}_${counter.toString(36)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Fail-closed transition guard for out-of-band decisions. Only an undecided
 * (pending) call may be approved or denied; an approval may still be revoked
 * (-> denied) before it is consumed. Terminal states (executed/denied/expired)
 * are immutable, so `approve` can never resurrect a spent or denied one-shot.
 */
function canDecide(current: ApprovalStatus, next: 'approved' | 'denied'): boolean {
  if (current === 'pending') return true;
  if (current === 'approved' && next === 'denied') return true;
  return false;
}

/**
 * Process-local store. Good enough for a single hook invocation that both stages
 * and (on a later turn) consumes — but only when the hook process is long-lived.
 * Most Claude Code hooks are one-shot processes, so prefer JsonlApprovalStore for
 * the actual hook; this is the safe library default.
 */
export class InMemoryApprovalStore implements ApprovalStore {
  private readonly byToolUse = new Map<string, PendingApproval>();

  async addPending(input: AddPendingInput): Promise<string> {
    const id = nextId();
    const ts = nowIso();
    this.byToolUse.set(input.tool_use_id, {
      id,
      tool: input.tool,
      target: input.target,
      payload: input.payload,
      tier: input.tier,
      tool_use_id: input.tool_use_id,
      session_id: input.session_id ?? null,
      status: 'pending',
      created_at: ts,
      updated_at: ts,
    });
    return id;
  }

  async getByToolUseId(toolUseId: string): Promise<PendingApproval | undefined> {
    return this.byToolUse.get(toolUseId);
  }

  async markExecutedByToolUseId(toolUseId: string): Promise<boolean> {
    const row = this.byToolUse.get(toolUseId);
    if (!row || row.status !== 'approved') return false;
    row.status = 'executed';
    row.updated_at = nowIso();
    return true;
  }

  async setDecisionByToolUseId(toolUseId: string, status: 'approved' | 'denied', _by?: string): Promise<boolean> {
    const row = this.byToolUse.get(toolUseId);
    if (!row || !canDecide(row.status, status)) return false;
    row.status = status;
    row.updated_at = nowIso();
    return true;
  }

  async list(): Promise<PendingApproval[]> {
    return [...this.byToolUse.values()];
  }
}

/**
 * File-backed store: appends approval events as JSONL and replays them to derive
 * current state. Survives across separate one-shot hook processes, which is what a
 * PreToolUse hook needs (stage on turn N, consume on turn N+1). Approvals are
 * recorded out of band by appending a decision line (or via setDecisionByToolUseId
 * from a companion tool). Safe for several processes at once (hook calls, a chat
 * bridge, the CLI): every operation holds `<file>.lock` for its whole read or
 * read-modify-write, so a one-shot is consumed exactly once and a decision never
 * overwrites a record staged meanwhile. A lock that cannot be taken in time throws
 * FileLockTimeoutError (the hook turns that into a deny).
 */
export class JsonlApprovalStore implements ApprovalStore {
  constructor(
    private readonly filePath: string,
    private readonly lock: FileLockOptions = {},
  ) {}

  private locked<T>(fn: () => T): T {
    return withFileLock(this.filePath, fn, this.lock);
  }

  private readAll(): PendingApproval[] {
    if (!existsSync(this.filePath)) return [];
    const byId = new Map<string, PendingApproval>();
    for (const line of readFileSync(this.filePath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      try {
        const rec = JSON.parse(trimmed) as PendingApproval;
        if (rec && typeof rec.tool_use_id === 'string') byId.set(rec.tool_use_id, rec);
      } catch {
        // Ignore malformed lines rather than crash the gate.
      }
    }
    return [...byId.values()];
  }

  private writeAll(rows: PendingApproval[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
    renameSync(tmp, this.filePath);
  }

  private append(row: PendingApproval): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    // A writer that died mid-append leaves a last line with no newline; start a fresh
    // line so this record is not glued onto the torn one and dropped with it.
    appendFileSync(this.filePath, `${this.endsTorn() ? '\n' : ''}${JSON.stringify(row)}\n`, 'utf8');
  }

  private endsTorn(): boolean {
    if (!existsSync(this.filePath)) return false;
    const size = statSync(this.filePath).size;
    if (size === 0) return false;
    const fd = openSync(this.filePath, 'r');
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      closeSync(fd);
    }
  }

  async addPending(input: AddPendingInput): Promise<string> {
    const id = nextId();
    const ts = nowIso();
    this.locked(() => this.append({
      id,
      tool: input.tool,
      target: input.target,
      payload: input.payload,
      tier: input.tier,
      tool_use_id: input.tool_use_id,
      session_id: input.session_id ?? null,
      status: 'pending',
      created_at: ts,
      updated_at: ts,
    }));
    return id;
  }

  async getByToolUseId(toolUseId: string): Promise<PendingApproval | undefined> {
    return this.locked(() => this.readAll().find((r) => r.tool_use_id === toolUseId));
  }

  async markExecutedByToolUseId(toolUseId: string): Promise<boolean> {
    return this.locked(() => this.consumeApproved(toolUseId));
  }

  private consumeApproved(toolUseId: string): boolean {
    const rows = this.readAll();
    const row = rows.find((r) => r.tool_use_id === toolUseId);
    if (!row || row.status !== 'approved') return false;
    row.status = 'executed';
    row.updated_at = nowIso();
    this.writeAll(rows);
    return true;
  }

  async setDecisionByToolUseId(toolUseId: string, status: 'approved' | 'denied', _by?: string): Promise<boolean> {
    return this.locked(() => {
      const rows = this.readAll();
      const row = rows.find((r) => r.tool_use_id === toolUseId);
      if (!row || !canDecide(row.status, status)) return false;
      row.status = status;
      row.updated_at = nowIso();
      this.writeAll(rows);
      return true;
    });
  }

  async list(): Promise<PendingApproval[]> {
    return this.locked(() => this.readAll());
  }
}
