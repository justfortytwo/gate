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

  it('turns undefined inside arrays into null', () => {
    expect(canonicalJson([1, undefined, 2])).toBe('[1,null,2]');
  });

  it('keeps own __proto__ keys', () => {
    const a = canonicalJson(JSON.parse('{"__proto__":{"x":1},"a":1}'));
    const b = canonicalJson(JSON.parse('{"__proto__":{"x":2},"a":1}'));
    expect(a).not.toBe(b);
    expect(a).toContain('__proto__');
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['bigint', 1n],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['Set', new Set()],
    ['class instance', new (class Foo { x = 1; })()],
    ['nested Date', { a: [{ b: new Date(0) }] }],
    ['nested function', { a: () => 1 }],
  ])('throws TypeError for %s', (_n, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });
});

describe('approvalIdentity', () => {
  it('has the sha256 format', () => {
    expect(approvalIdentity(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('matches the golden vector', () => {
    expect(
      approvalIdentity({
        runtime: 'codex',
        root: '/p/x',
        sessionId: 'sess-1',
        tool: 'Bash',
        input: { command: 'ls', args: [1, 2] },
        cwd: '/p/x/sub',
        permissionMode: 'default',
      }),
    ).toBe('sha256:6b6be3f2e249141d37dada46bd53cd7216b72bd89a728187cefd3ca7012b9853');
  });

  it('ignores trailing slash on cwd', () => {
    expect(approvalIdentity({ ...base, cwd: '/p/x/sub/' })).toBe(approvalIdentity(base));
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
