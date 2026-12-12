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
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return value;
    case 'object':
      break;
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value} value`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalize(item)));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError('canonicalJson: only plain objects and arrays are supported');
  }
  const record = value as Record<string, unknown>;
  // fromEntries defines own properties, so an own "__proto__" key is preserved.
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, normalize(record[key])]),
  );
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
