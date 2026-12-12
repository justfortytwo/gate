// gateHookTrust asks `codex app-server` (here: a fake binary) whether the gate
// hook is trusted; every failure to confirm rejects.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertGateHookTrusted, gateHookTrust, GateHookUntrustedError } from '../src/codex-trust.js';

const FIXTURE = resolve(__dirname, 'fixtures/codex-app-server.mjs');

function gate(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'hooks.json:preToolUse:0:0',
    eventName: 'preToolUse',
    handlerType: 'command',
    command: 'fortytwo-gate-hook',
    enabled: true,
    trustStatus: 'trusted',
    ...over,
  };
}

function run(env: Record<string, string>, extra: { timeoutMs?: number; bin?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gate-trust-'));
  return { root, env: { ...process.env, ...env } as NodeJS.ProcessEnv, opts: { bin: FIXTURE, ...extra } };
}

async function trust(env: Record<string, string>, extra: { timeoutMs?: number; bin?: string } = {}) {
  const r = run(env, extra);
  return gateHookTrust(r.root, { ...r.opts, env: r.env });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A child killed before it wrote its pidfile was never alive: that counts as gone.
async function childGone(pidfile: string): Promise<boolean> {
  if (!existsSync(pidfile)) await new Promise((r) => setTimeout(r, 300));
  if (!existsSync(pidfile)) return true;
  const text = readFileSync(pidfile, 'utf8');
  return text === '' ? true : gone(Number(text));
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const pidfiles: string[] = [];
function newPidfile(): string {
  const f = join(mkdtempSync(join(tmpdir(), 'gate-trust-pid-')), 'pid');
  pidfiles.push(f);
  return f;
}
afterEach(() => {
  for (const f of pidfiles.splice(0)) {
    if (!existsSync(f)) continue;
    try {
      process.kill(Number(readFileSync(f, 'utf8')), 'SIGKILL');
    } catch {
      // already gone
    }
  }
});

describe('gateHookTrust', () => {
  it('reports trusted for one trusted gate hook', async () => {
    const report = await trust({ FAKE_HOOKS: JSON.stringify([gate()]) });
    expect(report.status).toBe('trusted');
    expect(report.hooks).toEqual([
      { key: 'hooks.json:preToolUse:0:0', trustStatus: 'trusted', enabled: true, command: 'fortytwo-gate-hook' },
    ]);
  });

  it('treats a managed gate hook as trusted and matches a dist path command', async () => {
    const report = await trust({ FAKE_HOOKS: JSON.stringify([gate({ trustStatus: 'managed', command: 'node /x/dist/gate-hook.js' })]) });
    expect(report.status).toBe('trusted');
  });

  it('reports untrusted for a modified hook and assert throws with the report', async () => {
    const env = { FAKE_HOOKS: JSON.stringify([gate({ trustStatus: 'modified' })]) };
    const report = await trust(env);
    expect(report.status).toBe('untrusted');
    const r = run(env);
    const err = await assertGateHookTrusted(r.root, { ...r.opts, env: r.env }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GateHookUntrustedError);
    expect((err as GateHookUntrustedError).name).toBe('GateHookUntrustedError');
    expect((err as GateHookUntrustedError).report.status).toBe('untrusted');
    expect((err as Error).message).toContain('hooks.json:preToolUse:0:0');
    expect((err as Error).message).toMatch(/trust/i);
  });

  it('reports untrusted for an untrusted hook, a disabled hook, a missing or unknown trustStatus', async () => {
    for (const over of [{ trustStatus: 'untrusted' }, { enabled: false }, { trustStatus: undefined }, { trustStatus: 'weird' }]) {
      const report = await trust({ FAKE_HOOKS: JSON.stringify([gate(over)]) });
      expect(report.status, JSON.stringify(over)).toBe('untrusted');
    }
  });

  it('counts a gate hook with no enabled field as enabled', async () => {
    const report = await trust({ FAKE_HOOKS: JSON.stringify([gate({ enabled: undefined })]) });
    expect(report.status).toBe('trusted');
    expect(report.hooks[0]?.enabled).toBe(true);
  });

  it('reports untrusted when any of two gate hooks is untrusted', async () => {
    const report = await trust({ FAKE_HOOKS: JSON.stringify([gate(), gate({ key: 'k2', trustStatus: 'untrusted' })]) });
    expect(report.status).toBe('untrusted');
    expect(report.hooks).toHaveLength(2);
  });

  it('collects gate hooks from every data entry', async () => {
    const entries = [
      { cwd: '/a', hooks: [gate()], errors: [], warnings: [] },
      { cwd: '/b', hooks: [gate({ key: 'k2', trustStatus: 'modified' })], errors: [], warnings: [] },
    ];
    const report = await trust({ FAKE_ENTRIES: JSON.stringify(entries) });
    expect(report.status).toBe('untrusted');
    expect(report.hooks.map((h) => h.key)).toEqual(['hooks.json:preToolUse:0:0', 'k2']);
  });

  it('reports untrusted when an entry has errors and a gate hook is listed', async () => {
    const entries = [{ cwd: '/a', hooks: [gate()], errors: [{ message: 'bad file' }], warnings: [] }];
    expect((await trust({ FAKE_ENTRIES: JSON.stringify(entries) })).status).toBe('untrusted');
  });

  it('reports missing for unrelated hooks, other events and non-command handlers; assert resolves', async () => {
    const hooks = [
      gate({ command: 'echo hi', key: 'a' }),
      gate({ eventName: 'postToolUse', key: 'b' }),
      gate({ handlerType: 'prompt', key: 'c' }),
    ];
    const env = { FAKE_HOOKS: JSON.stringify(hooks) };
    const report = await trust(env);
    expect(report).toEqual({ status: 'missing', hooks: [], errors: [] });
    const r = run(env);
    await expect(assertGateHookTrusted(r.root, { ...r.opts, env: r.env })).resolves.toBeUndefined();
  });

  it('reports missing when codex lists no hooks', async () => {
    expect((await trust({})).status).toBe('missing');
  });

  it('ignores noise lines, notifications and server requests before the reply', async () => {
    const report = await trust({ FAKE_MODE: 'noise', FAKE_HOOKS: JSON.stringify([gate()]) });
    expect(report.status).toBe('trusted');
  });

  it('buffers a reply that arrives split across chunks', async () => {
    const report = await trust({ FAKE_MODE: 'split', FAKE_HOOKS: JSON.stringify([gate()]) });
    expect(report.status).toBe('trusted');
  });

  it('rejects on timeout and the child is gone', async () => {
    const pidfile = newPidfile();
    await expect(trust({ FAKE_MODE: 'silent', FAKE_PIDFILE: pidfile }, { timeoutMs: 50 })).rejects.toThrow(/timed out/i);
    expect(await childGone(pidfile)).toBe(true);
  });

  it('kills the child after a successful answer', async () => {
    const pidfile = newPidfile();
    await trust({ FAKE_PIDFILE: pidfile, FAKE_HOOKS: JSON.stringify([gate()]) });
    expect(await childGone(pidfile)).toBe(true);
  });

  it('rejects on an error reply and kills the child', async () => {
    const pidfile = newPidfile();
    await expect(trust({ FAKE_MODE: 'error', FAKE_PIDFILE: pidfile })).rejects.toThrow(/boom/);
    expect(await childGone(pidfile)).toBe(true);
  });

  it('rejects when the child exits early and the child is gone', async () => {
    const pidfile = newPidfile();
    await expect(trust({ FAKE_MODE: 'exit', FAKE_PIDFILE: pidfile })).rejects.toThrow(/exit/i);
    expect(await childGone(pidfile)).toBe(true);
  });

  it('rejects when the binary is missing', async () => {
    await expect(trust({}, { bin: join(tmpdir(), 'no-such-codex-binary') })).rejects.toThrow(/spawn|ENOENT/i);
  });

  it('takes the binary from CODEX_BIN when opts.bin is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gate-trust-'));
    const env = { ...process.env, CODEX_BIN: FIXTURE, FAKE_HOOKS: JSON.stringify([gate()]) } as NodeJS.ProcessEnv;
    expect((await gateHookTrust(root, { env })).status).toBe('trusted');
  });

  const MALFORMED: Array<[string, string]> = [
    ['no result and no error', '{}'],
    ['an empty result', '{"result":{}}'],
    ['a string data', '{"result":{"data":"x"}}'],
    ['an entry that is not an object', '{"result":{"data":["x"]}}'],
    ['an entry without a hooks array', '{"result":{"data":[{"cwd":"/a"}]}}'],
    ['a null result', '{"result":null}'],
    ['a string error', '{"error":"boom"}'],
    ['an error next to a good result', '{"error":{"message":"x"},"result":{"data":[]}}'],
  ];
  for (const [name, reply] of MALFORMED) {
    it(`rejects a hooks/list reply with ${name} and the child is gone`, async () => {
      const pidfile = newPidfile();
      await expect(trust({ FAKE_REPLY: reply, FAKE_PIDFILE: pidfile })).rejects.toThrow();
      expect(await childGone(pidfile)).toBe(true);
    });
  }

  it('rejects when the initialize reply carries an error and the child is gone', async () => {
    const pidfile = newPidfile();
    await expect(trust({ FAKE_INIT: '{"error":"nope"}', FAKE_PIDFILE: pidfile })).rejects.toThrow();
    expect(await childGone(pidfile)).toBe(true);
  });

  it('matches eventName and handlerType case-insensitively, ignoring _ and -', async () => {
    for (const eventName of ['preToolUse', 'PreToolUse', 'pre_tool_use', 'PRE-TOOL-USE']) {
      const report = await trust({ FAKE_HOOKS: JSON.stringify([gate({ eventName, handlerType: 'Command' })]) });
      expect(report.status, eventName).toBe('trusted');
    }
    expect((await trust({ FAKE_HOOKS: JSON.stringify([gate({ eventName: 'post_tool_use' })]) })).status).toBe('missing');
  });

  it('reports untrusted with the errors when an entry has errors and no gate hook is listed', async () => {
    const entries = [{ cwd: '/a', hooks: [], errors: [{ path: '/a/hooks.json', message: 'bad json' }, 'plain'], warnings: [] }];
    const report = await trust({ FAKE_ENTRIES: JSON.stringify(entries) });
    expect(report.status).toBe('untrusted');
    expect(report.errors).toEqual(['/a/hooks.json: bad json', '"plain"']);
  });

  it('reports untrusted with the errors when an entry has errors and a trusted gate hook is listed', async () => {
    const entries = [{ cwd: '/a', hooks: [gate()], errors: [{ path: 'p', message: 'm' }], warnings: [] }];
    const env = { FAKE_ENTRIES: JSON.stringify(entries) };
    const report = await trust(env);
    expect(report.status).toBe('untrusted');
    expect(report.errors).toEqual(['p: m']);
    const r = run(env);
    const err = await assertGateHookTrusted(r.root, { ...r.opts, env: r.env }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('p: m');
  });

  it('has an empty errors list when nothing went wrong', async () => {
    expect((await trust({ FAKE_HOOKS: JSON.stringify([gate()]) })).errors).toEqual([]);
  });

  it('requirePresent makes assert throw on a missing gate hook, default does not', async () => {
    const env = { FAKE_HOOKS: '[]' };
    const r = run(env);
    await expect(assertGateHookTrusted(r.root, { ...r.opts, env: r.env })).resolves.toBeUndefined();
    await expect(assertGateHookTrusted(r.root, { ...r.opts, env: r.env, requirePresent: false })).resolves.toBeUndefined();
    const err = await assertGateHookTrusted(r.root, { ...r.opts, env: r.env, requirePresent: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GateHookUntrustedError);
    expect((err as Error).message).toMatch(/no gate hook is configured for Codex in this project/i);
    expect((err as GateHookUntrustedError).report.status).toBe('missing');
    const ok = run({ FAKE_HOOKS: JSON.stringify([gate()]) });
    await expect(assertGateHookTrusted(ok.root, { ...ok.opts, env: ok.env, requirePresent: true })).resolves.toBeUndefined();
  });
});

describe('package export', () => {
  it('re-exports the trust check from @justfortytwo/gate/holds', async () => {
    const specifier = '@justfortytwo/gate/holds';
    const mod = await import(/* @vite-ignore */ specifier);
    expect(typeof mod.gateHookTrust).toBe('function');
    expect(typeof mod.assertGateHookTrusted).toBe('function');
    expect(typeof mod.GateHookUntrustedError).toBe('function');
  });
});
