// The durable one-shot approval store: the seam between the agent-agnostic gate
// and whatever records human approvals out of band. The original host backed this
// with a transactional database and surfaced approvals over a chat bridge; the
// gate only needs the small contract below.
//
//   TODO(wire): a host integration (e.g. @justfortytwo/memory) may provide a
//   richer, transactional ApprovalStore + an AuditLogger that persists to its own
//   store and notifies an approver channel. Pass it to decide() via opts.store /
//   opts.audit. The two implementations here keep the gate fully standalone.

import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { withFileLock, type FileLockOptions } from './file-lock.js';
import type { GateRuntime } from './identity.js';

/** A pending hold left undecided this long expires (`expired_reason: 'timeout'`). */
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
/** An approved hold not consumed this long after its decision expires (`'approval_unused'`). */
export const APPROVED_TTL_MS = 10 * 60 * 1000;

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
  /** Absent on records written before holds: such a record is a Claude record. */
  runtime?: GateRuntime;
  root?: string;
  cwd?: string;
  permission_mode?: string | null;
  turn_id?: string;
  run_id?: string;
  identity?: string;
  /** When the record was approved or denied; absent on 1.0.x decisions. */
  decided_at?: string;
  expired_reason?: string;
}

export interface AddPendingInput {
  tool: string;
  target: string;
  payload: Record<string, unknown>;
  tier: string;
  tool_use_id: string;
  session_id?: string | null;
  runtime?: GateRuntime;
  root?: string;
  cwd?: string;
  permission_mode?: string | null;
  turn_id?: string;
  run_id?: string;
  identity?: string;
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

export interface StageHoldInput extends AddPendingInput {
  runtime: GateRuntime;
  session_id: string;
  root: string;
  cwd: string;
  identity: string;
}

export type StageHoldResult =
  | { staged: true; hold: PendingApproval }
  | { staged: false; frozenBy: PendingApproval };

export interface HoldMatch {
  runtime: GateRuntime;
  runId?: string;
  sessionId?: string;
  since?: number;
}

/**
 * A store that can freeze a session on an unresolved hold. A hold is unresolved
 * while `pending` or `approved`; only `runtime: 'codex'` records freeze a session.
 */
export interface HoldStore extends ApprovalStore {
  /** Stage unless this runtime+session already has an unresolved hold. Atomic. */
  stageHold(input: StageHoldInput): Promise<StageHoldResult>;
  /** Flip the approved hold with this identity to executed; true exactly once across processes. */
  consumeMatching(identity: string): Promise<boolean>;
  /** The pending-or-approved hold of a session, after the expiry sweep. */
  unresolvedForSession(runtime: GateRuntime, sessionId: string): Promise<PendingApproval | undefined>;
  /** Newest hold for a run id (if given) else a session id, created at or after `since`; any status. */
  findHold(match: HoldMatch): Promise<PendingApproval | undefined>;
  /** pending|approved → expired with a reason. */
  expire(toolUseId: string, reason: string): Promise<boolean>;
  expireSession(runtime: GateRuntime, sessionId: string, reason: string): Promise<number>;
}

export function isHoldStore(store: ApprovalStore): store is HoldStore {
  const s = store as Partial<HoldStore>;
  return typeof s.stageHold === 'function'
    && typeof s.consumeMatching === 'function'
    && typeof s.unresolvedForSession === 'function'
    && typeof s.findHold === 'function'
    && typeof s.expire === 'function'
    && typeof s.expireSession === 'function';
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
// The random suffix keeps ids distinct across processes that share a millisecond
// and a counter value.
function nextId(now: number = Date.now()): string {
  counter += 1;
  return `pa_${now.toString(36)}_${counter.toString(36)}_${randomBytes(4).toString('hex')}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isUnresolved(row: PendingApproval): boolean {
  return row.status === 'pending' || row.status === 'approved';
}

function runtimeOf(row: PendingApproval): GateRuntime {
  return row.runtime ?? 'claude';
}

/** A new pending record; hold fields are copied only when given, so 1.0.x-shaped input stays 1.0.x-shaped. */
function newRecord(input: AddPendingInput, id: string, ts: string): PendingApproval {
  const row: PendingApproval = {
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
  };
  if (input.runtime !== undefined) row.runtime = input.runtime;
  if (input.root !== undefined) row.root = input.root;
  if (input.cwd !== undefined) row.cwd = input.cwd;
  if (input.permission_mode !== undefined) row.permission_mode = input.permission_mode;
  if (input.turn_id !== undefined) row.turn_id = input.turn_id;
  if (input.run_id !== undefined) row.run_id = input.run_id;
  if (input.identity !== undefined) row.identity = input.identity;
  return row;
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
 *
 * Every operation first sweeps expired holds (see PENDING_TTL_MS, APPROVED_TTL_MS),
 * so even a read (`list`, `getByToolUseId`) may rewrite the file when it expires a
 * record. TTLs are measured with the clock of whichever process runs the operation,
 * against timestamps written with the clocks of the processes that wrote them.
 */
export class JsonlApprovalStore implements HoldStore {
  constructor(
    private readonly filePath: string,
    private readonly lock: FileLockOptions = {},
    private readonly clock: () => number = Date.now,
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

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  /**
   * Expire stale records in place: `pending` older than PENDING_TTL_MS, `approved`
   * whose decided_at is older than APPROVED_TTL_MS. An approved record without
   * decided_at (1.0.x) never expires by time; a timestamp that does not parse counts
   * as stale. Returns whether anything changed.
   */
  private sweep(rows: PendingApproval[]): boolean {
    const now = this.clock();
    const stale = (iso: string, ttl: number): boolean => {
      const t = Date.parse(iso);
      return Number.isNaN(t) || now - t > ttl;
    };
    let changed = false;
    for (const row of rows) {
      let reason: string | undefined;
      if (row.status === 'pending' && stale(row.created_at, PENDING_TTL_MS)) reason = 'timeout';
      else if (row.status === 'approved' && row.decided_at !== undefined && stale(row.decided_at, APPROVED_TTL_MS)) reason = 'approval_unused';
      if (reason === undefined) continue;
      this.expireRow(row, reason);
      changed = true;
    }
    return changed;
  }

  /**
   * One locked operation: read, sweep, run `fn` on the rows, then rewrite the file
   * when the sweep or `fn` changed something. `fn` returns its result and whether
   * it modified `rows`.
   */
  private transact<T>(fn: (rows: PendingApproval[]) => { result: T; changed?: boolean }): T {
    return this.locked(() => {
      const rows = this.readAll();
      const swept = this.sweep(rows);
      const { result, changed } = fn(rows);
      if (swept || changed) this.writeAll(rows);
      return result;
    });
  }

  private expireRow(row: PendingApproval, reason: string): void {
    row.status = 'expired';
    row.expired_reason = reason;
    row.updated_at = this.nowIso();
  }

  /**
   * Add a new pending record to `rows` already read and swept under the lock: append
   * it, or rewrite the file when the sweep changed something. Id and timestamps are
   * taken here, inside the lock, so created_at follows the order records were staged in.
   */
  private insert(rows: PendingApproval[], swept: boolean, input: AddPendingInput): PendingApproval {
    const now = this.clock();
    const row = newRecord(input, nextId(now), new Date(now).toISOString());
    if (swept) this.writeAll([...rows, row]);
    else this.append(row);
    return row;
  }

  /** Stage a Claude record. A Codex hold must go through stageHold, which enforces the session freeze. */
  async addPending(input: AddPendingInput): Promise<string> {
    if (input.runtime === 'codex') throw new TypeError('addPending: codex holds are staged with stageHold');
    return this.locked(() => {
      const rows = this.readAll();
      return this.insert(rows, this.sweep(rows), input).id;
    });
  }

  async stageHold(input: StageHoldInput): Promise<StageHoldResult> {
    return this.locked(() => {
      const rows = this.readAll();
      const swept = this.sweep(rows);
      const frozenBy = input.runtime === 'codex'
        ? rows.find((r) => r.runtime === 'codex' && r.session_id === input.session_id && isUnresolved(r))
        : undefined;
      if (frozenBy) {
        if (swept) this.writeAll(rows);
        return { staged: false, frozenBy };
      }
      return { staged: true, hold: this.insert(rows, swept, input) };
    });
  }

  async getByToolUseId(toolUseId: string): Promise<PendingApproval | undefined> {
    return this.transact((rows) => ({ result: rows.find((r) => r.tool_use_id === toolUseId) }));
  }

  async markExecutedByToolUseId(toolUseId: string): Promise<boolean> {
    return this.transact((rows) => this.consume(rows.find((r) => r.tool_use_id === toolUseId)));
  }

  async consumeMatching(identity: string): Promise<boolean> {
    return this.transact((rows) => {
      if (!identity) return { result: false };
      let match: PendingApproval | undefined;
      for (const r of rows) {
        if (typeof r.identity === 'string' && r.identity === identity && r.status === 'approved') match = r;
      }
      return this.consume(match);
    });
  }

  /** The one-shot: flip an `approved` record to `executed`. */
  private consume(row: PendingApproval | undefined): { result: boolean; changed: boolean } {
    if (!row || row.status !== 'approved') return { result: false, changed: false };
    row.status = 'executed';
    row.updated_at = this.nowIso();
    return { result: true, changed: true };
  }

  async setDecisionByToolUseId(toolUseId: string, status: 'approved' | 'denied', _by?: string): Promise<boolean> {
    return this.transact((rows) => {
      const row = rows.find((r) => r.tool_use_id === toolUseId);
      if (!row || !canDecide(row.status, status)) return { result: false };
      const ts = this.nowIso();
      row.status = status;
      row.updated_at = ts;
      row.decided_at = ts;
      return { result: true, changed: true };
    });
  }

  async list(): Promise<PendingApproval[]> {
    return this.transact((rows) => ({ result: rows }));
  }

  async unresolvedForSession(runtime: GateRuntime, sessionId: string): Promise<PendingApproval | undefined> {
    return this.transact((rows) => ({
      result: rows.find((r) => runtimeOf(r) === runtime && r.session_id === sessionId && isUnresolved(r)),
    }));
  }

  async findHold(match: HoldMatch): Promise<PendingApproval | undefined> {
    return this.transact((rows) => {
      let best: PendingApproval | undefined;
      let bestAt = -Infinity;
      for (const r of rows) {
        if (runtimeOf(r) !== match.runtime) continue;
        if (match.runId !== undefined) {
          if (r.run_id !== match.runId) continue;
        } else if (match.sessionId !== undefined) {
          if (r.session_id !== match.sessionId) continue;
        } else {
          continue;
        }
        const at = Date.parse(r.created_at);
        if (Number.isNaN(at)) continue;
        if (match.since !== undefined && at < match.since) continue;
        if (at >= bestAt) {
          best = r;
          bestAt = at;
        }
      }
      return { result: best };
    });
  }

  async expire(toolUseId: string, reason: string): Promise<boolean> {
    return this.transact((rows) => {
      const row = rows.find((r) => r.tool_use_id === toolUseId);
      if (!row || !isUnresolved(row)) return { result: false };
      this.expireRow(row, reason);
      return { result: true, changed: true };
    });
  }

  async expireSession(runtime: GateRuntime, sessionId: string, reason: string): Promise<number> {
    return this.transact((rows) => {
      let count = 0;
      for (const r of rows) {
        if (runtimeOf(r) !== runtime || r.session_id !== sessionId || !isUnresolved(r)) continue;
        this.expireRow(r, reason);
        count += 1;
      }
      return { result: count, changed: count > 0 };
    });
  }
}
