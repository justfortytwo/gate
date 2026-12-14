#!/usr/bin/env node
// PreToolUse hook entry for the standalone safety gate. The runtime pipes the tool
// event as JSON on stdin; we emit a permissionDecision on stdout. Fail-closed: any
// internal error denies the call (a broken gate stops the agent, never leaks).
//
// Wired as a Claude Code plugin hook (hooks/hooks.json): PreToolUse matcher "*" ->
// this command. It can also be wired directly from .claude/settings.json.
//
// --runtime claude|codex (or --runtime=<value>) names the runtime that runs the
// hook; default claude. Any other value, or the flag without a value, denies every
// call. Claude Code holds a call with `defer`; Codex has none, so with
// --runtime codex a held call is denied and the session frozen (see decide), and
// this hook never emits `defer`; an allowed call prints nothing there (exit 0).
//
// The project root, where the policy, the allowlist and the approvals live, is the
// first of: CLAUDE_PROJECT_DIR (set by Claude Code for every hook), FORTYTWO_ROOT
// (set by whoever launches the runtime, e.g. for Codex), the event's cwd, the
// process cwd. So the same files are used after the session changes directory.
// On Codex the event's cwd is chosen by the agent for each call, so it could point
// the gate at a policy and approvals of its own: with --runtime codex the root must
// come from CLAUDE_PROJECT_DIR or FORTYTWO_ROOT, as an absolute path; without
// either, or with a relative one, every call is denied. Both values are trimmed and
// a whitespace-only value counts as unset (on both runtimes).
// FORTYTWO_RUN_ID, when set, is recorded on every hold this process stages.
//
// Configuration (all optional, resolved relative to the project root):
//   GATE_MANIFEST          path to the capability manifest TOML
//                          (default: .claude/policy/capabilities.toml)
//   GATE_BASH_ALLOWLIST    path to the bash allowlist JSONL
//                          (default: rules/bash-allowlist.jsonl)
//   GATE_APPROVALS         path to the durable one-shot approval store JSONL
//                          (default: .gate/approvals.jsonl)
//   GATE_LOCK_TIMEOUT_MS   how long to wait for the store's lock before denying
//                          (default: 5000)

import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { loadManifest, decide, type Decision } from './gate.js';
import { JsonlApprovalStore, approvalsPath } from './approval-store.js';
import { FileLockTimeoutError } from './file-lock.js';
import type { GateRuntime } from './identity.js';

type Permission = Decision['permission'];

// Codex reports a hook that prints an explicit allow as failed (seen on Codex
// 0.177.4); printing nothing and exiting 0 is its allow. Set once --runtime is known.
let silentAllow = false;

function emit(permission: Permission, reason: string): void {
  if (permission === 'allow' && silentAllow) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: permission,
      permissionDecisionReason: reason,
    },
  }));
}

/** The runtime named by --runtime, or an error naming the bad value. */
function parseRuntime(argv: string[]): { runtime: GateRuntime } | { error: string } {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--runtime') {
      const next = argv[i + 1];
      values.push(next === undefined || next.startsWith('--') ? '' : next);
      if (next !== undefined && !next.startsWith('--')) i++;
    } else if (arg.startsWith('--runtime=')) {
      values.push(arg.slice('--runtime='.length));
    }
  }
  for (const v of values) {
    if (v !== 'claude' && v !== 'codex') return { error: v ? `unknown --runtime value '${v}'` : '--runtime needs a value (claude or codex)' };
  }
  if (new Set(values).size > 1) return { error: `conflicting --runtime values (${values.join(', ')})` };
  return { runtime: (values[0] as GateRuntime | undefined) ?? 'claude' };
}

async function main(): Promise<void> {
  const parsed = parseRuntime(process.argv.slice(2));
  if ('error' in parsed) {
    emit('deny', `gate error (fail-closed): ${parsed.error}`);
    return;
  }
  const { runtime } = parsed;
  silentAllow = runtime === 'codex';

  // Empty/garbage stdin (e.g. a non-gating event) -> allow.
  let evt: any = null;
  try {
    const raw = readFileSync(0, 'utf8');
    if (raw.trim()) evt = JSON.parse(raw);
  } catch {
    emit('allow', 'gate: no/invalid stdin event');
    return;
  }
  if (!evt || evt.hook_event_name !== 'PreToolUse') {
    emit('allow', 'gate: not a PreToolUse event');
    return;
  }

  try {
    // Values are trimmed; whitespace-only counts as unset.
    const configuredRoot = process.env.CLAUDE_PROJECT_DIR?.trim() || process.env.FORTYTWO_ROOT?.trim();
    if (runtime === 'codex' && !configuredRoot) {
      emit('deny', 'gate error (fail-closed): FORTYTWO_ROOT is not set; the gate cannot locate the project policy on Codex.');
      return;
    }
    if (runtime === 'codex' && !isAbsolute(configuredRoot!)) {
      emit('deny', 'gate error (fail-closed): FORTYTWO_ROOT must be an absolute path.');
      return;
    }
    const root = resolve(configuredRoot || evt.cwd || process.cwd());
    const manifestPath = process.env.GATE_MANIFEST
      ? resolve(root, process.env.GATE_MANIFEST)
      : resolve(root, '.claude', 'policy', 'capabilities.toml');
    const bashAllowlistPath = process.env.GATE_BASH_ALLOWLIST
      ? resolve(root, process.env.GATE_BASH_ALLOWLIST)
      : undefined; // undefined -> gate uses its default (<root>/rules/bash-allowlist.jsonl)

    const m = loadManifest(manifestPath);
    const store = new JsonlApprovalStore(approvalsPath(root), {
      timeoutMs: Number(process.env.GATE_LOCK_TIMEOUT_MS) || 5000,
    });

    const d = await decide(m, {
      toolName: evt.tool_name,
      toolInput: evt.tool_input ?? {},
      toolUseId: evt.tool_use_id,
      sessionId: evt.session_id,
      cwd: root,
      toolCwd: typeof evt.cwd === 'string' && evt.cwd ? evt.cwd : root,
      bashAllowlistPath,
      runtime,
      turnId: typeof evt.turn_id === 'string' ? evt.turn_id : undefined,
      permissionMode: evt.permission_mode ?? null,
      runId: process.env.FORTYTWO_RUN_ID || undefined,
    }, { store });

    // Codex has no defer: should decide ever return one there, hold it as a deny.
    emit(runtime === 'codex' && d.permission === 'defer' ? 'deny' : d.permission, d.reason);
  } catch (e: any) {
    if (e instanceof FileLockTimeoutError) {
      emit('deny', `gate error (fail-closed): approval store is locked (${e.lockPath})`);
      return;
    }
    emit('deny', `gate error (fail-closed): ${e?.message ?? String(e)}`);
  }
}

main();
