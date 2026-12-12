import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseManifest,
  classify,
  decide,
  InMemoryApprovalStore,
  type Manifest,
  type ApprovalStore,
} from '../src/index.js';
import { patchTargets } from '../src/gate.js';
import { JsonlApprovalStore } from '../src/approval-store.js';

const MANIFEST_SRC = `
default_tier = "external"
[tiers]
"Read" = "read"
"Write" = "internal"
"Bash" = "external"
"mcp__messaging__*" = "external"
[bash]
"\\brm\\s+-rf?\\b" = "irreversible"
"\\bgit\\s+push\\b" = "external"
[guard]
files = [".claude/policy/capabilities.toml"]
`;

let m: Manifest;
let store: ApprovalStore;
beforeEach(() => {
  m = parseManifest(MANIFEST_SRC);
  store = new InMemoryApprovalStore();
});

describe('classify', () => {
  it('auto tiers pass, prefix globs and bash elevation work', () => {
    expect(classify(m, 'Read', {})).toBe('read');
    expect(classify(m, 'Write', { file_path: 'note.md' })).toBe('internal');
    expect(classify(m, 'mcp__messaging__send', {})).toBe('external');
    expect(classify(m, 'Bash', { command: 'rm -rf /tmp/x' })).toBe('irreversible');
    // Bash fails closed: an unmatched command stays at the external base.
    expect(classify(m, 'Bash', { command: 'ls -la' })).toBe('external');
  });
});

describe('decide — one-shot approval state machine', () => {
  const ext = { toolName: 'mcp__messaging__send', toolInput: { to: 'someone' }, toolUseId: 'tu_1' };

  it('auto-tier tools allow without any pending record', async () => {
    const d = await decide(m, { toolName: 'Read', toolInput: {}, toolUseId: 'tu_r' }, { store });
    expect(d.permission).toBe('allow');
  });

  it('an external call defers and stages an approval, then allows once after approval', async () => {
    const first = await decide(m, ext, { store });
    expect(first.permission).toBe('defer');

    await store.setDecisionByToolUseId('tu_1', 'approved', 'tester');

    const allow = await decide(m, ext, { store });
    expect(allow.permission).toBe('allow');

    const again = await decide(m, ext, { store });
    expect(again.permission).toBe('deny');
  });

  it('fails closed when an external call has no tool_use_id', async () => {
    const d = await decide(m, { toolName: 'mcp__messaging__send', toolInput: {} }, { store });
    expect(d.permission).toBe('deny');
  });

  it('deny-wins: a broad allowlist glob cannot permit git push', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    const allowFile = join(dir, 'bash-allowlist.jsonl');
    writeFileSync(allowFile, `${JSON.stringify({ command_glob: 'git *', expires_at: '2999-01-01T00:00:00.000Z' })}\n`);

    const push = await decide(m, {
      toolName: 'Bash', toolInput: { command: 'git push origin main' },
      toolUseId: 'tu_push', cwd: dir, bashAllowlistPath: allowFile,
    }, { store });
    expect(push.permission).toBe('defer');

    const status = await decide(m, {
      toolName: 'Bash', toolInput: { command: 'git status' },
      toolUseId: 'tu_status', cwd: dir, bashAllowlistPath: allowFile,
    }, { store });
    expect(status.permission).toBe('allow');
  });
});

describe('classify — edge cases', () => {
  it('editing a guarded file is irreversible; an ordinary edit is not', () => {
    expect(classify(m, 'Write', { file_path: '.claude/policy/capabilities.toml' })).toBe('irreversible');
    expect(classify(m, 'Write', { file_path: 'src/app.ts' })).toBe('internal');
  });
  it('an entry ending in / guards everything below that directory', () => {
    const g = parseManifest(`
[tiers]
"Write" = "internal"
"Edit" = "internal"
"NotebookEdit" = "internal"
[guard]
files = ["node_modules/", "./.gate/", ".env", "/"]
`);
    const root = '/proj';
    expect(classify(g, 'Write', { file_path: 'node_modules/@justfortytwo/gate/dist/gate-hook.js' }, root)).toBe('irreversible');
    expect(classify(g, 'Edit', { file_path: '/proj/node_modules/x/index.js' }, root)).toBe('irreversible');
    expect(classify(g, 'Write', { file_path: 'notes/../.gate/approvals.jsonl' }, root)).toBe('irreversible');
    expect(classify(g, 'Write', { file_path: '.env' }, root)).toBe('irreversible');
    expect(classify(g, 'NotebookEdit', { notebook_path: 'node_modules/a.ipynb' }, root)).toBe('irreversible');
    // Not below a guarded directory: a look-alike name, and (without outside_project) other roots.
    expect(classify(g, 'Write', { file_path: 'node_modules_notes/a.md' }, root)).toBe('internal');
    expect(classify(g, 'Write', { file_path: 'notes/a.md' }, root)).toBe('internal');
    expect(classify(g, 'Write', { file_path: '/elsewhere/a.md' }, root)).toBe('internal');
  });
  it('outside_project = true holds edits outside the project root', () => {
    const g = parseManifest(`
[tiers]
"Write" = "internal"
"Read" = "read"
[guard]
files = []
outside_project = true
`);
    const root = '/proj';
    expect(classify(g, 'Write', { file_path: '/home/me/.claude/settings.json' }, root)).toBe('irreversible');
    expect(classify(g, 'Write', { file_path: '../other/a.md' }, root)).toBe('irreversible');
    expect(classify(g, 'Write', { file_path: '/proj-sibling/a.md' }, root)).toBe('irreversible');
    expect(classify(g, 'Write', { file_path: '/proj/notes/a.md' }, root)).toBe('internal');
    expect(classify(g, 'Write', { file_path: 'notes/a.md' }, root)).toBe('internal');
    expect(classify(g, 'Read', { file_path: '/etc/hosts' }, root)).toBe('read'); // reading is not editing
  });
  describe('guard hardening', () => {
    const g = parseManifest(`
[tiers]
"Write" = "internal"
"NotebookEdit" = "internal"
[guard]
files = [".env", ".gate/"]
outside_project = true
`);
    it('ignores letter case', () => {
      expect(classify(g, 'Write', { file_path: '.ENV' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'Write', { file_path: '.Gate/approvals.jsonl' }, '/proj')).toBe('irreversible');
    });
    it('checks every path field, not only the first', () => {
      expect(classify(g, 'NotebookEdit', { file_path: 'notes/a.md', notebook_path: '.env' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'Write', { file_path: 'notes/a.md', notebook_path: '/elsewhere/x' }, '/proj')).toBe('irreversible');
    });
    it('resolves a relative path from the directory the tool runs in', () => {
      expect(classify(g, 'Write', { file_path: '../.env' }, '/proj', '/proj/sub')).toBe('irreversible');
      expect(classify(g, 'Write', { file_path: '.env' }, '/proj', '/proj/sub')).toBe('internal'); // sub/.env
      expect(classify(g, 'Write', { file_path: '../../x' }, '/proj', '/proj/sub')).toBe('irreversible'); // outside
    });
    it('follows symbolic links to a guarded path or out of the project', () => {
      const base = mkdtempSync(join(tmpdir(), 'gate-guard-'));
      try {
        const root = join(base, 'proj');
        mkdirSync(join(root, '.gate'), { recursive: true });
        mkdirSync(join(base, 'outside'));
        symlinkSync(join(root, '.gate'), join(root, 'innocent'));
        symlinkSync(join(base, 'outside'), join(root, 'exit'));
        expect(classify(g, 'Write', { file_path: 'innocent/approvals.jsonl' }, root)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: join(root, 'exit', 'new', 'a.md') }, root)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: 'notes/new/a.md' }, root)).toBe('internal');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
  describe('built-in guard: .gate/ and .codex/', () => {
    const bare = parseManifest(`
default_tier = "external"
[tiers]
"Write" = "internal"
"apply_patch" = "internal"
[guard]
files = []
`);
    it.each(['.gate/approvals.jsonl', '.gate/approvals.jsonl.lock', '.codex/hooks.json', '.codex/config.toml'])(
      'a Write to %s is irreversible with an empty [guard]', (path) => {
        expect(classify(bare, 'Write', { file_path: path }, '/proj')).toBe('irreversible');
        expect(classify(bare, 'Write', { file_path: `/proj/${path}` }, '/proj')).toBe('irreversible');
      },
    );
    it('guards Edit, NotebookEdit and apply_patch the same way', () => {
      expect(classify(bare, 'Edit', { file_path: '.gate/approvals.jsonl' }, '/proj')).toBe('irreversible');
      expect(classify(bare, 'NotebookEdit', { notebook_path: '.codex/x.ipynb' }, '/proj')).toBe('irreversible');
      expect(classify(bare, 'apply_patch', { command: '*** Begin Patch\n*** Add File: .gate/x\n+y\n*** End Patch' }, '/proj'))
        .toBe('irreversible');
    });
    it('ignores letter case and follows symbolic links', () => {
      expect(classify(bare, 'Write', { file_path: '.GATE/approvals.jsonl' }, '/proj')).toBe('irreversible');
      expect(classify(bare, 'Write', { file_path: '.Codex/hooks.json' }, '/proj')).toBe('irreversible');
      const base = mkdtempSync(join(tmpdir(), 'gate-builtin-'));
      try {
        mkdirSync(join(base, '.gate'));
        symlinkSync(join(base, '.gate'), join(base, 'innocent'));
        expect(classify(bare, 'Write', { file_path: 'innocent/approvals.jsonl' }, base)).toBe('irreversible');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
    it('guards a path that names the project root in another letter case', () => {
      const base = mkdtempSync(join(tmpdir(), 'gate-case-'));
      try {
        const root = join(base, 'proj');
        mkdirSync(join(root, '.gate'), { recursive: true });
        const upper = join(base, 'PROJ');
        expect(classify(bare, 'Write', { file_path: join(upper, '.gate', 'approvals.jsonl') }, root)).toBe('irreversible');
        expect(classify(bare, 'Write', { file_path: join(upper, '.gate', 'new', 'x') }, root)).toBe('irreversible');
        expect(classify(bare, 'Write', { file_path: '../PROJ/.codex/hooks.json' }, root)).toBe('irreversible');
        expect(classify(bare, 'Write', { file_path: join(upper, 'notes.md') }, root)).toBe('internal');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
    it('guards only whole path segments at the project root', () => {
      expect(classify(bare, 'Write', { file_path: '.gatekeeper/notes.txt' }, '/proj')).toBe('internal');
      expect(classify(bare, 'Write', { file_path: 'src/.gate.ts' }, '/proj')).toBe('internal');
      expect(classify(bare, 'Write', { file_path: '.codexrc' }, '/proj')).toBe('internal');
    });
  });
  describe('dangling symbolic links', () => {
    const g = parseManifest(`
default_tier = "external"
[tiers]
"Write" = "internal"
"apply_patch" = "internal"
[guard]
files = [".env"]
`);
    let base: string;
    beforeEach(() => {
      base = mkdtempSync(join(tmpdir(), 'gate-dangle-'));
      mkdirSync(join(base, '.gate'));
      mkdirSync(join(base, '.codex'));
    });
    const done = () => rmSync(base, { recursive: true, force: true });

    it('guards a dangling link to a file not yet created under .gate/', () => {
      try {
        symlinkSync(join(base, '.gate', 'approvals.jsonl'), join(base, 'f'));
        expect(classify(g, 'Write', { file_path: 'f' }, base)).toBe('irreversible');
        symlinkSync('.gate/approvals.jsonl', join(base, 'rel'));
        expect(classify(g, 'Write', { file_path: 'rel' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('guards a dangling link to a manifest-guarded file', () => {
      try {
        symlinkSync('.env', join(base, 'f'));
        expect(classify(g, 'Write', { file_path: 'f' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('follows a chain of links (a -> b -> .codex/hooks.json)', () => {
      try {
        mkdirSync(join(base, 'sub'));
        symlinkSync('.codex/hooks.json', join(base, 'b'));
        symlinkSync('../b', join(base, 'sub', 'a'));
        expect(classify(g, 'Write', { file_path: 'sub/a' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('guards a link loop', () => {
      try {
        symlinkSync('y', join(base, 'x'));
        symlinkSync('x', join(base, 'y'));
        expect(classify(g, 'Write', { file_path: 'x' }, base)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: 'x/below.txt' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('leaves a dangling link to an unguarded path at the manifest tier', () => {
      try {
        symlinkSync('notes/new.md', join(base, 'f'));
        expect(classify(g, 'Write', { file_path: 'f' }, base)).toBe('internal');
      } finally { done(); }
    });
    it('guards an apply_patch that adds a file through a dangling link', () => {
      try {
        symlinkSync('.gate/approvals.jsonl', join(base, 'f'));
        expect(classify(g, 'apply_patch', { command: '*** Begin Patch\n*** Add File: f\n+{}\n*** End Patch' }, base))
          .toBe('irreversible');
      } finally { done(); }
    });
  });
  describe("'..' after a symbolic link", () => {
    const g = parseManifest(`
default_tier = "external"
[tiers]
"Write" = "internal"
"apply_patch" = "internal"
[guard]
files = [".env"]
`);
    let base: string;
    beforeEach(() => {
      base = mkdtempSync(join(tmpdir(), 'gate-dotdot-'));
      mkdirSync(join(base, '.gate'));
      mkdirSync(join(base, 'x'));
      mkdirSync(join(base, 'deep'));
      mkdirSync(join(base, 'sub'));
      symlinkSync('../x', join(base, 'deep', 'L'));
    });
    const done = () => rmSync(base, { recursive: true, force: true });

    it('applies .. to the real directory a link leads to (deep/L -> ../x)', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'deep/L/../.gate/approvals.jsonl' }, base)).toBe('irreversible');
        // Built as a string: join() would collapse the '..' itself.
        expect(classify(g, 'Write', { file_path: `${base}/deep/L/../.gate/approvals.jsonl` }, base)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: 'deep/L/../.env' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('does the same from the tool cwd', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'L/../.gate/approvals.jsonl' }, base, join(base, 'deep'))).toBe('irreversible');
      } finally { done(); }
    });
    it('does the same through an absolute link target', () => {
      try {
        symlinkSync(join(base, 'x'), join(base, 'deep', 'A'));
        expect(classify(g, 'Write', { file_path: 'deep/A/../.gate/approvals.jsonl' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('does the same inside a dangling link target', () => {
      try {
        symlinkSync('deep/L/../.gate/new.json', join(base, 'f'));
        expect(classify(g, 'Write', { file_path: 'f' }, base)).toBe('irreversible');
      } finally { done(); }
    });
    it('guards a .. that leaves the project through a link when outside_project is on', () => {
      try {
        const out = parseManifest('[tiers]\n"Write" = "internal"\n[guard]\noutside_project = true\n');
        const root = join(base, 'proj');
        mkdirSync(join(root, 'deep'), { recursive: true });
        mkdirSync(join(base, 'outside', 'inner'), { recursive: true });
        symlinkSync('../../outside/inner', join(root, 'deep', 'O'));
        expect(classify(out, 'Write', { file_path: 'deep/O/../escape.txt' }, root)).toBe('irreversible');
        expect(classify(out, 'Write', { file_path: 'deep/new.txt' }, root)).toBe('internal');
      } finally { done(); }
    });
    it('leaves a harmless .. at the manifest tier', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'sub/../src/a.ts' }, base)).toBe('internal');
        expect(classify(g, 'Write', { file_path: 'deep/L/../x/a.ts' }, base)).toBe('internal');
      } finally { done(); }
    });
    it('keeps walking after a missing component (missing/../deep/L/../.gate)', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'missing/../deep/L/../.gate/approvals.jsonl' }, base)).toBe('irreversible');
        mkdirSync(join(base, '.codex'));
        expect(classify(g, 'Write', { file_path: 'missing/a/../../.codex/hooks.json' }, base)).toBe('irreversible');
        expect(classify(g, 'apply_patch', { command: '*** Begin Patch\n*** Add File: missing/../deep/L/../.gate/approvals.jsonl\n+{}\n*** End Patch' }, base))
          .toBe('irreversible');
      } finally { done(); }
    });
    it('leaves harmless paths through missing components at the manifest tier', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'new/dir/file.txt' }, base)).toBe('internal');
        expect(classify(g, 'Write', { file_path: 'missing/../src/a.ts' }, base)).toBe('internal');
        expect(classify(g, 'Write', { file_path: 'missing/a/../b/c.txt' }, base)).toBe('internal');
      } finally { done(); }
    });
    it('guards a path that uses a regular file as a directory', () => {
      try {
        writeFileSync(join(base, 'file.txt'), 'x');
        expect(classify(g, 'Write', { file_path: 'file.txt/../.gate/x' }, base)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: 'file.txt/inner.txt' }, base)).toBe('irreversible');
        expect(classify(g, 'Write', { file_path: 'file.txt' }, base)).toBe('internal');
      } finally { done(); }
    });
    it('resolves a tool cwd holding .. after a link like the OS does', () => {
      try {
        const root = join(base, 'proj');
        mkdirSync(join(root, 'src'), { recursive: true });
        mkdirSync(join(root, '.gate'));
        mkdirSync(join(base, 'out'));
        symlinkSync(join(root, 'src'), join(base, 'out', 'L'));
        // Built as a string: resolve()/join() would collapse the '..' as text.
        const cwd = `${base}/out/L/..`;
        expect(classify(g, 'Write', { file_path: '.gate/approvals.jsonl' }, root, cwd)).toBe('irreversible');
        expect(classify(g, 'apply_patch', { command: '*** Add File: .gate/approvals.jsonl' }, root, cwd)).toBe('irreversible');
        mkdirSync(join(root, 'out'));
        symlinkSync(join(root, 'src'), join(root, 'out', 'L'));
        expect(classify(g, 'Write', { file_path: '.gate/approvals.jsonl' }, root, 'out/L/..')).toBe('irreversible');
      } finally { done(); }
    });
    it('leaves a harmless .. in the tool cwd at the manifest tier', () => {
      try {
        expect(classify(g, 'Write', { file_path: 'notes/a.md' }, base, `${base}/sub/..`)).toBe('internal');
        expect(classify(g, 'Write', { file_path: 'notes/a.md' }, base, 'sub/..')).toBe('internal');
      } finally { done(); }
    });
    it('guards an apply_patch naming such a path', () => {
      try {
        expect(classify(g, 'apply_patch', { command: '*** Begin Patch\n*** Add File: deep/L/../.gate/approvals.jsonl\n+{}\n*** End Patch' }, base))
          .toBe('irreversible');
      } finally { done(); }
    });
  });
  describe('apply_patch', () => {
    const g = parseManifest(`
default_tier = "external"
[tiers]
"apply_patch" = "internal"
[guard]
files = [".env", ".claude/policy/capabilities.toml", ".gate/"]
outside_project = true
`);
    const patch = (...lines: string[]) => ({ command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
    it('patchTargets lists every marker kind in order, trimmed, CRLF-safe', () => {
      const src = [
        '*** Begin Patch',
        '*** Add File:  a.txt ',
        '+x',
        '*** Update File: b.txt\r',
        '*** Move to: c.txt',
        '@@',
        '-a',
        '+b',
        '*** Delete File: d.txt',
        '*** End Patch',
      ].join('\n');
      expect(patchTargets(src)).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
      expect(patchTargets(src.split('\n').join('\r\n'))).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
      expect(patchTargets('  *** Update File: indented.txt')).toEqual(['indented.txt']);
      expect(patchTargets('*** Update File:   ')).toEqual([]);
    });
    it('patchTargets tolerates whitespace, case and every line separator', () => {
      expect(patchTargets('\t*** Update File: tab.txt')).toEqual(['tab.txt']);
      expect(patchTargets('*** update file: lower.txt')).toEqual(['lower.txt']);
      expect(patchTargets('*** ADD FILE: upper.txt')).toEqual(['upper.txt']);
      expect(patchTargets('***  Update File:x.txt')).toEqual(['x.txt']);
      expect(patchTargets('***\tUpdate File:\t y.txt \t')).toEqual(['y.txt']);
      expect(patchTargets('*** Update File: cr.txt\r')).toEqual(['cr.txt']);
      expect(patchTargets('*** Add File: a.txt\r*** Add File: b.txt')).toEqual(['a.txt', 'b.txt', 'a.txt\r*** Add File: b.txt']);
      expect(patchTargets('*** Add File: a.txt\u2028*** Add File: b.txt\u2029*** Add File: c.txt'))
        .toEqual(['a.txt', 'b.txt', 'c.txt', 'a.txt\u2028*** Add File: b.txt\u2029*** Add File: c.txt']);
      expect(patchTargets('\u0085*** Update File: nel.txt\u0085')).toEqual(['nel.txt']);
      expect(patchTargets('*** Add File: a.txt\u0085*** Add File: b.txt')).toEqual(['a.txt', 'b.txt', 'a.txt\u0085*** Add File: b.txt']);
      expect(patchTargets('*** Update File: x\u2028/../.env')).toEqual(['x', 'x\u2028/../.env']);
      expect(patchTargets('*** Delete File: old.txt\n*** Move to: new.txt')).toEqual(['old.txt', 'new.txt']);
    });
    it('patchTargets splits on every line separator and tolerates any whitespace', () => {
      expect(patchTargets('*** Add File: ok\v*** Add File: .env')).toEqual(['ok', '.env', 'ok\v*** Add File: .env']);
      for (const sep of ['\f', '\u001c', '\u001d', '\u001e']) {
        expect(patchTargets(`*** Add File: ok${sep}*** Add File: .env`)).toEqual(['ok', '.env', `ok${sep}*** Add File: .env`]);
      }
      expect(patchTargets('*** Update File: .env')).toEqual(['.env']);
      expect(patchTargets('***\u00a0Update\u00a0File\u00a0:\u00a0.env')).toEqual(['.env']);
      expect(patchTargets('***\u3000Add\u2003File\ufeff:\u2002.env')).toEqual(['.env']);
    });
    it('patchTargets keeps a path holding \\v or \\f whole in the LF-only reading', () => {
      for (const sep of ['\v', '\f', '\u001c', '\u001d', '\u001e']) {
        expect(patchTargets(`*** Update File: x${sep}/../.env`)).toEqual(['x', `x${sep}/../.env`]);
        expect(classify(g, 'apply_patch', { command: `*** Update File: x${sep}/../.env` }, '/proj')).toBe('irreversible');
      }
    });
    it('patchTargets returns a quoted path both quoted and unquoted', () => {
      expect(patchTargets('*** Update File: ".env"')).toEqual(['".env"', '.env']);
      expect(patchTargets("*** Update File: '.env'")).toEqual(["'.env'", '.env']);
      expect(patchTargets('*** Update File: ".env\'')).toEqual(['".env\'']);
    });
    it('guards .env reached through a vertical tab, odd whitespace or quotes', () => {
      expect(classify(g, 'apply_patch', { command: '*** Add File: ok\v*** Add File: .env' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', { command: '*** Update File: .env' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', { command: '***\u00a0Update File\u00a0:\u00a0.env' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', { command: '*** Update File: ".env"' }, '/proj')).toBe('irreversible');
    });
    it('guards an indented, odd-case or CR-separated marker', () => {
      expect(classify(g, 'apply_patch', patch('  *** Update File: .env'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** update file: .env'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', { command: '*** Add File: ok.txt\r*** Add File: .env' }, '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', { command: '*** Add File: ok.txt\u2028*** Add File: .env' }, '/proj')).toBe('irreversible');
    });
    it('guards a path that contains a line separator, checked whole', () => {
      expect(classify(g, 'apply_patch', patch('*** Update File: x\u2028/../.env'), '/proj')).toBe('irreversible');
    });
    it('uses the manifest tier for an unguarded patch', () => {
      expect(classify(g, 'apply_patch', patch('*** Update File: src/a.ts', '@@', '-a', '+b'), '/proj')).toBe('internal');
    });
    it('guards added, moved and deleted targets', () => {
      expect(classify(g, 'apply_patch', patch('*** Add File: .claude/policy/capabilities.toml', '+x'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** Update File: a.txt', '*** Move to: .env'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** Delete File: .ENV'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** Update File: .gate/approvals.jsonl'), '/proj')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** Add File: ../outside', '+x'), '/proj')).toBe('irreversible');
    });
    it('guards when any one of several targets is guarded, with CRLF', () => {
      const cmd = ['*** Begin Patch', '*** Add File: ok.txt', '+x', '*** Add File: .env', '+y', '*** End Patch'].join('\r\n');
      expect(classify(g, 'apply_patch', { command: cmd }, '/proj')).toBe('irreversible');
    });
    it('resolves relative targets against toolCwd', () => {
      expect(classify(g, 'apply_patch', patch('*** Update File: ../.env'), '/proj', '/proj/sub')).toBe('irreversible');
      expect(classify(g, 'apply_patch', patch('*** Update File: .env'), '/proj', '/proj/sub')).toBe('internal');
    });
    it('guards an indented marker (the Codex parser trims lines)', () => {
      expect(classify(g, 'apply_patch', patch('  *** Update File: .env'), '/proj')).toBe('irreversible');
    });
    it('holds a patch that names no target at external or above', () => {
      expect(classify(g, 'apply_patch', { command: 'no markers here' }, '/proj')).toBe('external');
      expect(classify(g, 'apply_patch', {}, '/proj')).toBe('external');
      expect(classify(g, 'apply_patch', { command: 42 }, '/proj')).toBe('external');
      expect(classify(g, 'apply_patch', patch('*** Update File: '), '/proj')).toBe('external');
    });
    it('never lowers a higher manifest tier', () => {
      const h = parseManifest('[tiers]\n"apply_patch" = "irreversible"\n');
      expect(classify(h, 'apply_patch', { command: 'x' })).toBe('irreversible');
      expect(classify(h, 'apply_patch', patch('*** Update File: a.ts'))).toBe('irreversible');
    });
  });
  it('unknown tools fall back to the default tier', () => {
    expect(classify(m, 'SomeUnknownTool', {})).toBe('external'); // default_tier
  });
});

describe('decide — additional paths', () => {
  const ext = { toolName: 'mcp__messaging__send', toolInput: { to: 'x' }, toolUseId: 'tu_d' };

  it('a manifest without default_tier defers an unlisted tool', async () => {
    const g = parseManifest(`
[tiers]
"Read" = "read"
`);
    expect(g.defaultTier).toBe('external');
    const d = await decide(g, { toolName: 'mcp__unlisted__run', toolInput: {}, toolUseId: 'tu_nd' }, { store });
    expect(d.permission).toBe('defer');
  });

  it('an invalid default_tier defers an unlisted tool', async () => {
    const g = parseManifest(`
default_tier = "trusted"
[tiers]
"Read" = "read"
`);
    expect(g.defaultTier).toBe('external');
    const d = await decide(g, { toolName: 'mcp__unlisted__run', toolInput: {}, toolUseId: 'tu_inv' }, { store });
    expect(d.permission).toBe('defer');
  });

  it('a misspelled [tiers] value defers even when default_tier is an auto tier', async () => {
    const g = parseManifest(`
default_tier = "internal"
[tiers]
"mcp__messaging__*" = "extrenal"
`);
    const d = await decide(g, { toolName: 'mcp__messaging__send', toolInput: {}, toolUseId: 'tu_typo' }, { store });
    expect(d.permission).toBe('defer');
  });

  it('a denied record denies on re-fire', async () => {
    expect((await decide(m, ext, { store })).permission).toBe('defer');
    await store.setDecisionByToolUseId('tu_d', 'denied');
    expect((await decide(m, ext, { store })).permission).toBe('deny');
  });

  it('a benign bash command matching the allowlist is allowed without approval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    const allow = join(dir, 'bash-allowlist.jsonl');
    writeFileSync(allow, `${JSON.stringify({ command_glob: 'ls -la', expires_at: '2999-01-01T00:00:00.000Z' })}\n`);
    const d = await decide(m, {
      toolName: 'Bash', toolInput: { command: 'ls -la' },
      toolUseId: 'tu_ls', cwd: dir, bashAllowlistPath: allow,
    }, { store });
    expect(d.permission).toBe('allow');
  });
});

describe('decide — claude approval identity', () => {
  let dir: string;
  let file: string;
  let jstore: JsonlApprovalStore;
  const ext = () => ({
    toolName: 'mcp__messaging__send', toolInput: { to: 'x' }, toolUseId: 'tu_id',
    sessionId: 'sess_c', cwd: dir, toolCwd: dir, permissionMode: 'default',
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gate-id-'));
    mkdirSync(join(dir, 'sub'));
    file = join(dir, '.gate', 'approvals.jsonl');
    jstore = new JsonlApprovalStore(file);
  });

  it('stages a claude hold with its identity and defers', async () => {
    const d = await decide(m, { ...ext(), turnId: 'turn_c' }, { store: jstore });
    expect(d.permission).toBe('defer');
    const rec = await jstore.getByToolUseId('tu_id');
    expect(rec).toMatchObject({ runtime: 'claude', root: dir, cwd: dir, permission_mode: 'default', turn_id: 'turn_c' });
    expect(rec?.identity).toMatch(/^sha256:/);
  });

  it('allows an approved record whose identity matches', async () => {
    await decide(m, ext(), { store: jstore });
    await jstore.setDecisionByToolUseId('tu_id', 'approved');
    expect((await decide(m, ext(), { store: jstore })).permission).toBe('allow');
    expect((await jstore.getByToolUseId('tu_id'))?.status).toBe('executed');
  });

  it('consumes the approval on resume even when cwd and permission mode changed', async () => {
    await decide(m, { ...ext(), toolCwd: join(dir, 'sub'), permissionMode: 'default' }, { store: jstore });
    await jstore.setDecisionByToolUseId('tu_id', 'approved');
    const d = await decide(m, { ...ext(), toolCwd: dir, permissionMode: 'acceptEdits' }, { store: jstore });
    expect(d.permission).toBe('allow');
    expect((await jstore.getByToolUseId('tu_id'))?.status).toBe('executed');
  });

  it('denies, without consuming, an approved record whose tool input differs', async () => {
    await decide(m, ext(), { store: jstore });
    await jstore.setDecisionByToolUseId('tu_id', 'approved');
    const id = (await jstore.getByToolUseId('tu_id'))!.id;
    const d = await decide(m, { ...ext(), toolInput: { to: 'someone-else' } }, { store: jstore });
    expect(d).toMatchObject({ permission: 'deny', reason: `[external] This call does not match approval #${id}.` });
    expect((await jstore.getByToolUseId('tu_id'))?.status).toBe('approved');
  });

  it('allows an approved 1.0.x record without identity as before', async () => {
    mkdirSync(join(dir, '.gate'), { recursive: true });
    const ts = new Date().toISOString();
    writeFileSync(file, `${JSON.stringify({
      id: 'pa_old', tool: 'mcp__messaging__send', target: 'to=x', payload: { to: 'x' }, tier: 'external',
      tool_use_id: 'tu_id', session_id: 'sess_c', status: 'approved', created_at: ts, updated_at: ts,
    })}\n`);
    const d = await decide(m, { ...ext(), toolCwd: join(dir, 'sub') }, { store: jstore });
    expect(d.permission).toBe('allow');
    expect((await jstore.getByToolUseId('tu_id'))?.status).toBe('executed');
  });

  it('stages without identity when the claude call has no session', async () => {
    const d = await decide(m, { ...ext(), sessionId: undefined }, { store: jstore });
    expect(d.permission).toBe('defer');
    expect((await jstore.getByToolUseId('tu_id'))?.identity).toBeUndefined();
  });

  it('stages without identity when the input cannot be hashed', async () => {
    // A function value cannot be hashed (identity throws) but JSON.stringify drops it, so the record is written.
    const d = await decide(m, { ...ext(), toolInput: { to: 'x', f: (() => 1) as unknown as string } }, { store: jstore });
    expect(d.permission).toBe('defer');
    const rec = await jstore.getByToolUseId('tu_id');
    expect(rec).toMatchObject({ runtime: 'claude', status: 'pending', payload: { to: 'x' } });
    expect(rec).not.toHaveProperty('identity');
  });
});

describe('decide — runtime', () => {
  it('denies an unknown runtime value', async () => {
    const d = await decide(m, {
      toolName: 'Read', toolInput: {}, toolUseId: 'tu_rt', runtime: 'gemini' as unknown as 'codex',
    }, { store });
    expect(d.permission).toBe('deny');
    expect(d.reason).toContain("'gemini'");
  });
});
