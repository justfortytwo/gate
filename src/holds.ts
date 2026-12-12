// Holds seen from the services that run an agent. On Codex a call that needs the
// owner's approval is only denied, so the service must (a) watch the approval
// store while a turn runs and end the turn once a hold for it appears, and (b)
// afterwards learn which call was held. Only structural types are used here:
// nothing is imported from the runner package.

import { randomUUID } from 'node:crypto';
import { approvalsPath, JsonlApprovalStore, type ApprovalStatus, type HoldStore, type PendingApproval } from './approval-store.js';
import type { GateRuntime } from './identity.js';

/** Environment variable that carries a run id from the service to the hook. */
export const RUN_ID_ENV = 'FORTYTWO_RUN_ID';

const DEFAULT_POLL_MS = 250;
const DETAIL_MAX = 600;

export function newRunId(): string {
  return randomUUID();
}

export interface HoldContext {
  root: string;
  runtime: GateRuntime;
  sessionId?: string;
  runId?: string;
  /** Used for approvalsPath; default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Default: a JsonlApprovalStore at approvalsPath(root, env). */
  store?: HoldStore;
}

export interface Held {
  /** Store record id; '' when the store has no record. */
  id: string;
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  /** Bash: the command; otherwise compact JSON; '' for {}; cut at 600 characters. */
  detail: string;
  /** Undefined when the store has no record. */
  status?: ApprovalStatus;
}

export interface Interruptible {
  interrupt(): void | Promise<void>;
}

export interface TurnWatch {
  stop(): void;
}

function storeOf(ctx: HoldContext): HoldStore {
  return ctx.store ?? new JsonlApprovalStore(approvalsPath(ctx.root, ctx.env ?? process.env));
}

function describeInput(input: Record<string, unknown>): string {
  const command = input['command'];
  const text = typeof command === 'string' ? command : JSON.stringify(input);
  if (text === '{}') return '';
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}… (cut)` : text;
}

function fromRecord(row: PendingApproval): Held {
  const input = row.payload;
  return { id: row.id, toolUseId: row.tool_use_id, name: row.tool, input, detail: describeInput(input), status: row.status };
}

/**
 * Poll the store while a turn runs; on the first pending hold of this run (by run
 * id if given, else session id) created since the call, interrupt the target once
 * and stop. Store and interrupt errors go to `onError` and never escape the timer.
 * `now` is a clock for tests.
 */
export function watchTurn(
  target: Interruptible,
  ctx: HoldContext,
  opts: { pollMs?: number; onError?: (e: unknown) => void; now?: () => number } = {},
): TurnWatch {
  if (ctx.runId === undefined && ctx.sessionId === undefined) {
    throw new TypeError('watchTurn: a runId or a sessionId is required');
  }
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const onError = opts.onError ?? ((): void => {});
  const since = (opts.now ?? Date.now)();
  const store = storeOf(ctx);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const report = (e: unknown): void => {
    try {
      onError(e);
    } catch {
      // A failing error handler must not break the watch.
    }
  };

  const tick = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    try {
      const match = {
        runtime: ctx.runtime,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
        since,
      };
      const found = await store.findHold(match);
      if (stopped) return;
      if (found && found.status === 'pending') {
        stopped = true;
        try {
          await target.interrupt();
        } catch (e) {
          report(e);
        }
        return;
      }
    } catch (e) {
      report(e);
    }
    schedule();
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), pollMs);
    timer.unref();
  };

  schedule();
  return {
    stop(): void {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * Add `held` to a run result. Claude: from the runtime's own `nativeHeld`, enriched
 * from the store when it has a record (a store failure never loses the report).
 * Codex: the pending hold of this run/session since `ctx.since`, for this turn.
 */
export async function withHeld<R extends {
  sessionId?: string;
  turnId?: string;
  nativeHeld?: { id: string; name: string; input: Record<string, unknown> };
}>(result: R, ctx: HoldContext & { since?: number }): Promise<R & { held?: Held }> {
  const native = result.nativeHeld;
  if (native) {
    const base: Held = { id: '', toolUseId: native.id, name: native.name, input: native.input, detail: describeInput(native.input) };
    try {
      const row = await storeOf(ctx).getByToolUseId(native.id);
      if (row) return { ...result, held: { ...base, id: row.id, status: row.status } };
    } catch {
      // The runtime's own report stands on its own.
    }
    return { ...result, held: base };
  }
  if (ctx.runtime !== 'codex') return { ...result };
  const sessionId = ctx.sessionId ?? result.sessionId;
  if (ctx.runId === undefined && sessionId === undefined) return { ...result };
  const row = await storeOf(ctx).findHold({
    runtime: 'codex',
    ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(ctx.since !== undefined ? { since: ctx.since } : {}),
  });
  if (!row || row.status !== 'pending') return { ...result };
  if (result.turnId !== undefined && row.turn_id !== undefined && result.turnId !== row.turn_id) return { ...result };
  return { ...result, held: fromRecord(row) };
}

export function decideHold(ctx: HoldContext, held: Held, status: 'approved' | 'denied', by?: string): Promise<boolean> {
  return storeOf(ctx).setDecisionByToolUseId(held.toolUseId, status, by);
}

export function expireHold(ctx: HoldContext, held: Held, reason: string): Promise<boolean> {
  return storeOf(ctx).expire(held.toolUseId, reason);
}

export async function expireSessionHolds(ctx: HoldContext, reason: string): Promise<number> {
  if (ctx.sessionId === undefined) throw new TypeError('expireSessionHolds: a sessionId is required');
  return storeOf(ctx).expireSession(ctx.runtime, ctx.sessionId, reason);
}

export function decisionPrompt(held: Held, status: 'approved' | 'denied'): string {
  if (status === 'denied') return `[Owner denied: ${held.name}. Do not retry it.]`;
  const what = held.detail === '' ? held.name : `${held.name} ${held.detail}`;
  return `[Owner approved: ${what}. Run it again exactly as before.]`;
}
