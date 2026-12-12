import { describe, it, expect } from 'vitest';
import { approvalIdentity, canonicalJson, type IdentityFields } from '../src/identity.js';

const base: IdentityFields = {
  runtime: 'claude',
  root: '/p/x',
  sessionId: 's1',
  tool: 'Bash',
  input: { command: 'ls', opts: { a: 1, b: [1, 2] } },
  cwd: '/p/x/sub',
  permissionMode: null,
};

describe('canonicalJson', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } })).toBe(
      '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
  });

  it('omits undefined object properties', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe('approvalIdentity', () => {
  it('has the sha256 format', () => {
    expect(approvalIdentity(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('ignores input key order and trailing slash on root', () => {
    const other: IdentityFields = {
      ...base,
      root: '/p/x/',
      input: { opts: { b: [1, 2], a: 1 }, command: 'ls' },
    };
    expect(approvalIdentity(other)).toBe(approvalIdentity(base));
  });

  it.each<[string, Partial<IdentityFields>]>([
    ['runtime', { runtime: 'codex' }],
    ['root', { root: '/p/y' }],
    ['sessionId', { sessionId: 's2' }],
    ['tool', { tool: 'Write' }],
    ['input', { input: { command: 'ls -la' } }],
    ['cwd', { cwd: '/p/x/other' }],
    ['permissionMode', { permissionMode: 'default' }],
  ])('differs when %s changes', (_name, change) => {
    expect(approvalIdentity({ ...base, ...change })).not.toBe(approvalIdentity(base));
  });
});
