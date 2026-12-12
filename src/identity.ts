import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export type GateRuntime = 'claude' | 'codex';

export interface IdentityFields {
  runtime: GateRuntime;
  root: string;
  sessionId: string;
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  permissionMode: string | null;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = normalize(v);
    }
    return out;
  }
  return value;
}

/** Object keys sorted at every depth, arrays in order, no whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

/** Hash of exactly what an approval authorizes: one identical tool call. */
export function approvalIdentity(fields: IdentityFields): string {
  const canonical = canonicalJson({
    v: 1,
    runtime: fields.runtime,
    root: resolve(fields.root),
    session_id: fields.sessionId,
    tool: fields.tool,
    input: fields.input,
    cwd: resolve(fields.cwd),
    permission_mode: fields.permissionMode,
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}
