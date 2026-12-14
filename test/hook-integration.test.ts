// End-to-end: drive the REAL built artifacts as subprocesses, the way Claude Code
// runs them — gate-hook.js reads a PreToolUse event on stdin and prints a
// permissionDecision; the gate CLI clears a deferred approval out of band.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = process.cwd();
const HOOK = join(ROOT, 'dist', 'gate-hook.js');
const CLI = join(ROOT, 'dist', 'cli-bin.js');

const MANIFEST = `
default_tier = "external"
[tiers]
"Read" = "read"
"mcp__messaging__*" = "external"
`;

// The suite may itself run under Claude Code; the hook must only see what a test sets.
const { CLAUDE_PROJECT_DIR: _ignored, FORTYTWO_ROOT: _root, FORTYTWO_RUN_ID: _run, ...BASE_ENV } = process.env;

function newProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-e2e-'));
  mkdirSync(join(dir, '.claude', 'policy'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'policy', 'capabilities.toml'), MANIFEST);
  return dir;
}

function hook(event: Record<string, unknown>, cwd: string, env: Record<string, string> = {}, args: string[] = []) {
  const r = spawnSync(process.execPath, [HOOK, ...args], {
    input: JSON.stringify(event),
    cwd,
    encoding: 'utf8',
    env: { ...BASE_ENV, ...env },
  });
  return JSON.parse(r.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
}

function cli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env } });
}

const evt = (over: Record<string, unknown>, cwd: string) => ({
  hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, cwd, ...over,
});

describe('gate-hook (subprocess)', () => {
  it('auto-tier tool is allowed', () => {
    const dir = newProject();
    expect(hook(evt({ tool_name: 'Read' }, dir), dir).permissionDecision).toBe('allow');
  });

  it('a non-PreToolUse event passes through', () => {
    const dir = newProject();
    expect(hook(evt({ hook_event_name: 'PostToolUse' }, dir), dir).permissionDecision).toBe('allow');
  });

  it('an external tool defers, the CLI approves it, then it is allowed exactly once', () => {
    const dir = newProject();
    const ext = evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'x' }, tool_use_id: 'tu_x' }, dir);

    expect(hook(ext, dir).permissionDecision).toBe('defer');         // staged
    expect(cli(['approve', 'tu_x'], dir).status).toBe(0);            // approved out of band
    expect(hook(ext, dir).permissionDecision).toBe('allow');         // one-shot consumed
    expect(hook(ext, dir).permissionDecision).toBe('deny');          // already executed
  });

  it('the CLI cannot resurrect a consumed one-shot (no double-execution)', () => {
    const dir = newProject();
    const ext = evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'x' }, tool_use_id: 'tu_r' }, dir);
    hook(ext, dir);                                            // defer + stage
    cli(['approve', 'tu_r'], dir);                            // approve
    expect(hook(ext, dir).permissionDecision).toBe('allow');  // one-shot consumed
    expect(hook(ext, dir).permissionDecision).toBe('deny');   // executed -> denied
    expect(cli(['approve', 'tu_r'], dir).status).not.toBe(0); // re-approve refused
    expect(hook(ext, dir).permissionDecision).toBe('deny');   // STILL denied — invariant holds
  });

  it('the CLI can list and deny a staged approval', () => {
    const dir = newProject();
    hook(evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'y' }, tool_use_id: 'tu_y' }, dir), dir);
    expect(cli(['list'], dir).stdout).toMatch(/tu_y/);
    expect(cli(['deny', 'tu_y'], dir).status).toBe(0);
    expect(hook(evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'y' }, tool_use_id: 'tu_y' }, dir), dir).permissionDecision).toBe('deny');
  });

  it('hook denies when the store lock cannot be taken', () => {
    const dir = newProject();
    mkdirSync(join(dir, '.gate'), { recursive: true });
    writeFileSync(join(dir, '.gate', 'approvals.jsonl.lock'), `${process.pid} someone-else`); // a live holder
    const started = Date.now();
    const d = hook(evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'x' }, tool_use_id: 'tu_l' }, dir), dir,
      { GATE_LOCK_TIMEOUT_MS: '100' });
    expect(d.permissionDecision).toBe('deny');
    expect(d.permissionDecisionReason).toContain('lock');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('fails CLOSED: a missing manifest denies rather than leaking', () => {
    const dir = newProject();
    const d = hook(evt({ tool_name: 'mcp__messaging__send', tool_use_id: 'tu_z' }, dir), dir, { GATE_MANIFEST: 'does-not-exist.toml' });
    expect(d.permissionDecision).toBe('deny');
    expect(d.permissionDecisionReason).toMatch(/fail-closed/);
  });

  it('uses CLAUDE_PROJECT_DIR as the root after the session changed directory', () => {
    const dir = newProject();
    const sub = join(dir, 'notes');
    mkdirSync(sub);
    const env = { CLAUDE_PROJECT_DIR: dir };
    // The manifest is found although the event's cwd has none.
    expect(hook(evt({ tool_name: 'Read' }, sub), sub, env).permissionDecision).toBe('allow');
    // The approval lands in the project's store, where the CLI (run from the root) clears it.
    const ext = evt({ tool_name: 'mcp__messaging__send', tool_input: { to: 'x' }, tool_use_id: 'tu_sub' }, sub);
    expect(hook(ext, sub, env).permissionDecision).toBe('defer');
    expect(cli(['approve', 'tu_sub'], dir).status).toBe(0);
    expect(hook(ext, sub, env).permissionDecision).toBe('allow');
  });

  describe('--runtime codex', () => {
    const codexEvt = (over: Record<string, unknown>, cwd: string) => evt({
      tool_name: 'mcp__messaging__send', tool_input: { to: 'x' }, tool_use_id: 'call_1',
      session_id: 'sess_h', turn_id: 'turn_h', permission_mode: 'default', ...over,
    }, cwd);

    // Codex reports a hook that prints an explicit allow as failed (seen on Codex
    // 0.177.4); a hook that prints nothing and exits 0 completes and the call runs.
    it('prints nothing and exits 0 when the call is allowed', () => {
      const dir = newProject();
      const r = spawnSync(process.execPath, [HOOK, '--runtime', 'codex'], {
        input: JSON.stringify(codexEvt({ tool_name: 'Read', tool_input: {} }, dir)),
        cwd: dir,
        encoding: 'utf8',
        env: { ...BASE_ENV, FORTYTWO_ROOT: dir },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    });

    it('reads the policy from FORTYTWO_ROOT, holds with deny, then freezes the session', () => {
      const dir = newProject();
      const sub = join(dir, 'pkg');
      mkdirSync(sub);
      const env = { FORTYTWO_ROOT: dir, FORTYTWO_RUN_ID: 'run_h' };

      const held = hook(codexEvt({}, sub), sub, env, ['--runtime', 'codex']);
      expect(held.permissionDecision).toBe('deny');
      expect(held.permissionDecisionReason).toMatch(/^HELD - \[external\]/);
      const recs = readFileSync(join(dir, '.gate', 'approvals.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      expect(recs).toHaveLength(1);
      expect(recs[0]).toMatchObject({ runtime: 'codex', root: dir, cwd: sub, run_id: 'run_h', turn_id: 'turn_h', permission_mode: 'default' });

      const frozen = hook(codexEvt({ tool_name: 'Read', tool_input: {}, tool_use_id: 'call_2' }, sub), sub, env, ['--runtime=codex']);
      expect(frozen.permissionDecision).toBe('deny');
      expect(frozen.permissionDecisionReason).toMatch(/^Session is waiting for the owner's decision on #/);
    });

    it('denies without FORTYTWO_ROOT or CLAUDE_PROJECT_DIR and writes nothing under the event cwd', () => {
      const dir = newProject();
      for (const env of [{}, { FORTYTWO_ROOT: '', CLAUDE_PROJECT_DIR: '' }]) {
        const d = hook(codexEvt({}, dir), dir, env, ['--runtime', 'codex']);
        expect(d.permissionDecision).toBe('deny');
        expect(d.permissionDecisionReason).toBe(
          'gate error (fail-closed): FORTYTWO_ROOT is not set; the gate cannot locate the project policy on Codex.',
        );
      }
      expect(existsSync(join(dir, '.gate'))).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(['.claude']);
    });

    it('denies an internal-tier call when the approval store cannot be read', () => {
      const dir = newProject();
      mkdirSync(join(dir, '.gate', 'approvals.jsonl'), { recursive: true }); // a directory, not a file
      const d = hook(codexEvt({ tool_name: 'Read', tool_input: {} }, dir), dir, { FORTYTWO_ROOT: dir }, ['--runtime', 'codex']);
      expect(d.permissionDecision).toBe('deny');
      expect(d.permissionDecisionReason).toMatch(/^gate error \(fail-closed\):/);

      const custom = newProject();
      mkdirSync(join(custom, 'store-dir'));
      const c = hook(codexEvt({ tool_name: 'Read', tool_input: {} }, custom), custom,
        { FORTYTWO_ROOT: custom, GATE_APPROVALS: 'store-dir' }, ['--runtime', 'codex']);
      expect(c.permissionDecision).toBe('deny');
      expect(c.permissionDecisionReason).toMatch(/^gate error \(fail-closed\):/);
    });

    it('treats a whitespace-only root as unset', () => {
      const dir = newProject();
      const d = hook(codexEvt({}, dir), dir, { FORTYTWO_ROOT: '  \t', CLAUDE_PROJECT_DIR: ' ' }, ['--runtime', 'codex']);
      expect(d.permissionDecision).toBe('deny');
      expect(d.permissionDecisionReason).toBe(
        'gate error (fail-closed): FORTYTWO_ROOT is not set; the gate cannot locate the project policy on Codex.',
      );
      expect(existsSync(join(dir, '.gate'))).toBe(false);
    });

    it('denies a relative root', () => {
      const dir = newProject();
      for (const env of [{ FORTYTWO_ROOT: '.' }, { CLAUDE_PROJECT_DIR: 'proj' }]) {
        const d = hook(codexEvt({}, dir), dir, env, ['--runtime', 'codex']);
        expect(d.permissionDecision).toBe('deny');
        expect(d.permissionDecisionReason).toBe('gate error (fail-closed): FORTYTWO_ROOT must be an absolute path.');
      }
      expect(existsSync(join(dir, '.gate'))).toBe(false);
    });

    it('trims a root value', () => {
      const dir = newProject();
      const d = hook(codexEvt({}, dir), dir, { FORTYTWO_ROOT: ` ${dir} ` }, ['--runtime', 'codex']);
      expect(d.permissionDecisionReason).toMatch(/^HELD - /);
      expect(existsSync(join(dir, '.gate', 'approvals.jsonl'))).toBe(true);
    });

    it('uses CLAUDE_PROJECT_DIR as the root when FORTYTWO_ROOT is unset', () => {
      const dir = newProject();
      const sub = join(dir, 'pkg');
      mkdirSync(sub);
      const d = hook(codexEvt({}, sub), sub, { CLAUDE_PROJECT_DIR: dir }, ['--runtime', 'codex']);
      expect(d.permissionDecision).toBe('deny');
      expect(d.permissionDecisionReason).toMatch(/^HELD - /);
      expect(existsSync(join(dir, '.gate', 'approvals.jsonl'))).toBe(true);
    });

    it.each([['--runtime', 'bogus'], ['--runtime=bogus'], ['--runtime'], ['--runtime='], ['--runtime=codex', '--runtime=claude']])('denies with %s', (...args) => {
      const dir = newProject();
      const d = hook(evt({ tool_name: 'Read', session_id: 's', tool_use_id: 'c' }, dir), dir, {}, args);
      expect(d.permissionDecision).toBe('deny');
      expect(d.permissionDecisionReason).toMatch(/--runtime/);
    });

    it('without --runtime the same external event still defers', () => {
      const dir = newProject();
      expect(hook(codexEvt({}, dir), dir).permissionDecision).toBe('defer');
    });
  });
});
