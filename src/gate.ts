// The safety gate: a pure capability classifier plus a defer/allow/deny state
// machine. Auto tiers (read/internal/draft) pass; external/irreversible calls are
// held on first sight (deferred on Claude Code; denied with the session frozen on
// Codex), staged as a one-shot approval, and only run after an out-of-band
// approval is recorded. It is agent-agnostic: it talks to a pluggable
// ApprovalStore for the durable one-shot record and an optional AuditLogger for
// the trail, so it carries no database or host-specific code itself.
//
//   TODO(wire): the original host backed ApprovalStore/AuditLogger with its own
//   transactional store (a memory/DB package). That binding belongs to a host
//   integration package — @justfortytwo/memory exports an ApprovalStore
//   implementation (see its gate-approval-store.ts) and wires it in. The gate
//   ships only the in-memory + JSONL stores below so it stands alone.

import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, parse, resolve, relative, isAbsolute, sep } from 'node:path';
import { bashAllowlistPath, findBashAllowlistMatch } from './bash-allowlist.js';
import {
  type ApprovalStore,
  type AuditLogger,
  type HoldStore,
  type PendingApproval,
  InMemoryApprovalStore,
  NullAuditLogger,
  isHoldStore,
} from './approval-store.js';
import { approvalIdentity, type GateRuntime } from './identity.js';

export type Tier = 'read' | 'internal' | 'draft' | 'external' | 'irreversible';
const AUTO: ReadonlySet<Tier> = new Set(['read', 'internal', 'draft']);
const RANK: Record<Tier, number> = { read: 0, internal: 1, draft: 2, external: 3, irreversible: 4 };
const ACTOR = process.env.GATE_ACTOR ?? 'agent';

export interface Manifest {
  defaultTier: Tier;
  tiers: Map<string, Tier>;             // exact tool name -> tier
  prefixes: Array<{ prefix: string; tier: Tier }>; // trailing-"*" globs, e.g. mcp__messaging__*
  bash: Array<{ re: RegExp; tier: Tier }>;
  guardFiles: Set<string>;              // repo-relative paths whose edit = irreversible
  /** Repo-relative directory prefixes (each ends in "/"); editing anything below one = irreversible. */
  guardDirs?: string[];
  /** Editing any path outside the project root = irreversible. */
  guardOutside?: boolean;
}

export interface GateContext {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId?: string;
  sessionId?: string;
  cwd?: string;                         // project root, for guard-file rel normalization
  /** Directory the tool itself resolves relative paths from (the session's cwd), when it differs from the root. */
  toolCwd?: string;
  bashAllowlistPath?: string;
  /** The runtime that sent the call; default 'claude'. */
  runtime?: GateRuntime;
  turnId?: string;
  runId?: string;
  permissionMode?: string | null;
}

export interface Decision {
  permission: 'allow' | 'defer' | 'deny';
  tier: Tier;
  reason: string;
  /** Set when this call staged a hold or was refused because of one. */
  holdId?: string;
}

// --- minimal TOML parser (schema: default_tier, [tiers], [bash], [guard].files) ---

function findUnquotedHash(line: string): number {
  let inS: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inS) { if (c === inS) inS = null; }
    else if (c === '"' || c === "'") inS = c;
    else if (c === '#') return i;
  }
  return -1;
}

function stripQuotes(s: string): string {
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseValue(v: string): unknown {
  v = v.trim();
  if (v.startsWith('[') && v.endsWith(']')) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((s) => stripQuotes(s.trim()));
  }
  return stripQuotes(v);
}

function startsCollection(v: string): boolean {
  return v.startsWith('[') || v.startsWith('{');
}

/** Brackets/braces balanced (ignoring quoted regions)? Drives multi-line arrays. */
function balanced(v: string): boolean {
  let depth = 0;
  let inS: string | null = null;
  for (const c of v) {
    if (inS) { if (c === inS) inS = null; }
    else if (c === '"' || c === "'") inS = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
  }
  return depth <= 0 && inS === null;
}

export function parseToml(src: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let cur: Record<string, unknown> = out;
  let pendingKey: string | null = null;
  let pendingVal = '';
  for (const raw of src.split('\n')) {
    let line = raw;
    const h = findUnquotedHash(line);
    if (h >= 0) line = line.slice(0, h);
    line = line.trim();
    if (!line) continue;

    // Continue a multi-line array/table value until brackets balance.
    if (pendingKey !== null) {
      pendingVal += ' ' + line;
      if (balanced(pendingVal)) {
        cur[pendingKey] = parseValue(pendingVal.trim());
        pendingKey = null;
        pendingVal = '';
      }
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      const sec = line.slice(1, -1).trim();
      cur = (out[sec] as Record<string, unknown>) ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = stripQuotes(line.slice(0, eq).trim());
    const val = line.slice(eq + 1).trim();
    if (startsCollection(val) && !balanced(val)) {
      pendingKey = key;
      pendingVal = val;
      continue;
    }
    cur[key] = parseValue(val);
  }
  return out;
}

const VALID: Tier[] = ['read', 'internal', 'draft', 'external', 'irreversible'];
function asTier(v: unknown, fallback: Tier): Tier {
  return typeof v === 'string' && (VALID as string[]).includes(v) ? (v as Tier) : fallback;
}

export function parseManifest(src: string): Manifest {
  const o = parseToml(src);
  // Fail closed: a missing or invalid default_tier holds unlisted tools for approval.
  const defaultTier = asTier(o['default_tier'], 'external');
  const tiers = new Map<string, Tier>();
  const prefixes: Array<{ prefix: string; tier: Tier }> = [];
  const tiersSection = (o['tiers'] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(tiersSection)) {
    // A misspelled tier value is held, even when default_tier is an auto tier.
    const tier = asTier(v, 'external');
    if (k.endsWith('*')) prefixes.push({ prefix: k.slice(0, -1), tier });
    else tiers.set(k, tier);
  }
  const bashSection = (o['bash'] ?? {}) as Record<string, unknown>;
  const bash = Object.entries(bashSection).map(([k, v]) => ({ re: new RegExp(k), tier: asTier(v, 'external') }));
  const guardSection = (o['guard'] ?? {}) as Record<string, unknown>;
  const entries = (Array.isArray(guardSection['files']) ? (guardSection['files'] as string[]) : [])
    .map((f) => f.replace(/^\.\//, '')).filter((f) => f.length > 0);
  // An entry ending in "/" guards the whole directory; "/" alone would guard nothing useful.
  const guardDirs = entries.filter((f) => f.endsWith('/') && f.length > 1);
  const guardFiles = new Set(entries.filter((f) => !f.endsWith('/')));
  const guardOutside = guardSection['outside_project'] === 'true' || guardSection['outside_project'] === true;
  return { defaultTier, tiers, prefixes, bash, guardFiles, guardDirs, guardOutside };
}

export function loadManifest(path: string): Manifest {
  return parseManifest(readFileSync(path, 'utf8'));
}

// --- classification ---

const EDIT_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);

/** Every path an edit tool names (NotebookEdit uses `notebook_path`); all of them are checked. */
function editTargets(toolInput: Record<string, unknown>): string[] {
  return ['file_path', 'notebook_path', 'path']
    .map((k) => toolInput[k])
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
}

// A file marker as a patch applier may read it: `***`, a keyword, a colon, a path.
// Any whitespace around and inside the header is tolerated and the keyword is
// case-insensitive; tolerating more than any applier does only over-guards.
const PATCH_MARKER = /^\*\*\*\s*(?:(?:add|update|delete)\s+file|move\s+to)\s*:([\s\S]*)$/i;

// Every sequence an applier might treat as a line break: CRLF, CR, LF, VT, FF,
// the file/group/record separators, NEL and the Unicode line and paragraph separators.
const PATCH_LINE_BREAK = /\r\n|[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/;

/**
 * Paths named by a Codex `apply_patch` body, in order: the path of every line
 * whose trimmed text is an `*** Add File:`, `*** Update File:`, `*** Delete File:`
 * or `*** Move to:` header. Lines split on every PATCH_LINE_BREAK, and again on LF
 * alone (so a path holding a separator is checked whole). A path wrapped in matching
 * quotes is returned both as written and unquoted. A marker with an empty path names
 * nothing. Matching is line-based and does not require a well-formed patch: a content
 * line mistaken for a marker only over-guards.
 */
export function patchTargets(patch: string): string[] {
  const out: string[] = [];
  const add = (path: string): void => {
    if (path && !out.includes(path)) out.push(path);
  };
  // Both splits: the broad one catches markers an applier might see on lines it
  // breaks differently; the LF-only one keeps a path that contains a separator whole.
  for (const split of [PATCH_LINE_BREAK, /\r?\n/]) {
    for (const raw of patch.split(split)) {
      const path = PATCH_MARKER.exec(raw.trim())?.[1]?.trim();
      if (!path) continue;
      add(path);
      const unquoted = stripQuotes(path);
      if (unquoted !== path) add(unquoted.trim());
    }
  }
  return out;
}

/** Symbolic links followed while resolving one path before it counts as a loop. */
const MAX_LINK_HOPS = 40;

/**
 * `abs` with symbolic links resolved: realpath when the whole path exists;
 * otherwise its parent resolved the same way, plus the last component, and when
 * that component is a symbolic link whose target does not exist (yet) the link is
 * followed, so writing through it is placed where the file would be created. A
 * relative link target resolves against the link's directory. Undefined when the
 * links loop or exceed MAX_LINK_HOPS: the caller treats that path as guarded. The
 * native realpath also returns the on-disk letter case (macOS), so `/X/PROJ` and
 * `/x/proj` resolve alike.
 */
function realish(abs: string, hops: { n: number } = { n: 0 }): string | undefined {
  try {
    return realpathSync.native(abs);
  } catch {
    // Missing, dangling, looping or unreadable: resolve it piece by piece.
  }
  const parent = dirname(abs);
  if (parent === abs) return abs;
  const realParent = realish(parent, hops);
  if (realParent === undefined) return undefined;
  const leaf = join(realParent, basename(abs));
  let isLink = false;
  try {
    isLink = lstatSync(leaf).isSymbolicLink();
  } catch {
    return leaf; // does not exist: a file about to be created
  }
  if (!isLink) return leaf;
  hops.n += 1;
  if (hops.n > MAX_LINK_HOPS) return undefined;
  let target: string;
  try {
    target = readlinkSync(leaf);
  } catch {
    return undefined;
  }
  return realish(resolve(realParent, target), hops);
}

/** The components of a path below its root, as written: `.` and `..` are kept. */
function components(p: string): string[] {
  return p.slice(parse(p).root.length).split(sep === '\\' ? /[\\/]+/ : /\/+/).filter((c) => c.length > 0);
}

interface Walked {
  path: string;
  /** How many trailing components of `path` do not exist (directories a write would create). */
  missing: number;
  /** The last existing component is a directory (meaningless while `missing` > 0). */
  isDir: boolean;
}

/**
 * Walk `comps` from the real directory `start` the way the OS does: `.` is
 * skipped, `..` goes to the parent of the directory reached so far, and a symbolic
 * link is replaced by its target, walked the same way (relative to the real
 * directory reached so far; an absolute target restarts at its root). A missing
 * component is taken as a directory a write would create there: the walk goes on
 * below it without lookups (everything below is missing too), and a `..` climbing
 * back out lands on a real directory where lookups resume. Existing components
 * take their on-disk letter case from the native realpath. Undefined when the path
 * cannot be placed: a link loop, more than MAX_LINK_HOPS links, or a regular file
 * used as a directory (the OS refuses that path). Throws on any other error.
 */
function walk(start: string, comps: string[], hops: { n: number }): Walked | undefined {
  let cur = start;
  let missing = 0;
  let isDir = true;
  for (const c of comps) {
    if (missing === 0 && !isDir) return undefined; // e.g. `file.txt/..` or `file.txt/x`
    if (c === '.') continue;
    if (c === '..') {
      cur = dirname(cur);
      if (missing > 0) missing -= 1;
      else isDir = true;
      continue;
    }
    const next = join(cur, c);
    if (missing > 0) {
      cur = next;
      missing += 1;
      continue;
    }
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      cur = next;
      missing = 1;
      continue;
    }
    if (!st.isSymbolicLink()) {
      cur = realpathSync.native(next);
      isDir = st.isDirectory();
      continue;
    }
    hops.n += 1;
    if (hops.n > MAX_LINK_HOPS) return undefined;
    const target = readlinkSync(next);
    const linked = walk(isAbsolute(target) ? parse(target).root : cur, components(target), hops);
    if (linked === undefined) return undefined;
    ({ path: cur, missing, isDir } = linked);
  }
  return { path: cur, missing, isDir };
}

/**
 * Where writing `target` from `toolCwd` lands, resolved one component at a time as
 * the OS does (so `link/..` is the parent of the link's target, not the directory
 * holding the link). Undefined when it cannot be placed: a link loop, too many
 * hops, or any error other than a missing component. The caller treats that as guarded.
 */
function osResolve(target: string, toolCwd: string): string | undefined {
  // Not normalized: '..' must meet the real directories on the way.
  const full = isAbsolute(target) ? target : `${toolCwd}${sep}${target}`;
  try {
    return walk(parse(full).root, components(full), { n: 0 })?.path;
  } catch {
    return undefined;
  }
}

/** `abs` relative to `root` with forward slashes, or null when it is outside. */
function inside(root: string, abs: string): string | null {
  const rel = relative(root, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split('\\').join('/');
}

/**
 * Directories guarded on every runtime whatever the manifest says: `.gate/` holds
 * the approvals (an agent that could write a record could approve itself) and
 * `.codex/` holds the Codex hook wiring (an edit there can switch the gate off).
 * A custom GATE_APPROVALS path outside `.gate/` is not covered by this built-in
 * guard; list it in the manifest's [guard] to protect it.
 */
const BUILTIN_GUARD_DIRS = ['.gate/', '.codex/'];

/**
 * Is writing `target` guarded? Checked on the path as written AND with symbolic
 * links resolved, case-insensitively (a guard on ".env" must hold ".ENV" on
 * macOS/Windows; on a case-sensitive filesystem this only over-guards).
 */
function guarded(m: Manifest, target: string, root: string, toolCwd: string, rawToolCwd: string): boolean {
  const abs = isAbsolute(target) ? resolve(target) : resolve(toolCwd, target);
  const realRoot = realish(root);
  const realAbs = realish(abs);
  // Where the OS would actually write: '..' after a link follows the link, in the
  // tool cwd as written as well as in the target.
  const osAbs = osResolve(target, rawToolCwd);
  // A path that cannot be placed (link loop, unexpected error) fails closed.
  if (realRoot === undefined || realAbs === undefined || osAbs === undefined) return true;
  // A superset check: guarded if the path as written, with links resolved, or as
  // the OS walks it lands in a guarded place. Also placed case-folded: on a
  // case-insensitive filesystem a path may name the root in another letter case.
  for (const rel of [
    inside(root, abs),
    inside(realRoot, realAbs),
    inside(realRoot, osAbs),
    inside(root.toLowerCase(), abs.toLowerCase()),
    inside(realRoot.toLowerCase(), realAbs.toLowerCase()),
    inside(realRoot.toLowerCase(), osAbs.toLowerCase()),
  ]) {
    if (rel === null) {
      if (m.guardOutside) return true;
      continue;
    }
    const lower = rel.toLowerCase();
    for (const f of m.guardFiles) if (f.toLowerCase() === lower) return true;
    for (const dir of [...BUILTIN_GUARD_DIRS, ...(m.guardDirs ?? [])]) {
      const d = dir.toLowerCase();
      // The directory itself (a file written in its place) or anything below it.
      if (lower.startsWith(d) || lower === d.slice(0, -1)) return true;
    }
  }
  return false;
}

export function classify(
  m: Manifest,
  toolName: string,
  toolInput: Record<string, unknown>,
  cwd?: string,
  toolCwd?: string,
): Tier {
  // 1. Protect the guard: editing a guarded path is irreversible. A relative
  //    path is resolved the way the tool resolves it (toolCwd), then placed
  //    against the project root.
  const root = resolve(cwd ?? '.');
  const base = toolCwd ? resolve(toolCwd) : root;
  // The tool cwd as written (a relative one placed under the root), not normalized:
  // `out/link/..` is the parent of the link's target, which resolve() would miss.
  const rawBase = toolCwd ? (isAbsolute(toolCwd) ? toolCwd : `${root}${sep}${toolCwd}`) : root;
  const isGuarded = (t: string): boolean => guarded(m, t, root, base, rawBase);
  if (EDIT_TOOLS.has(toolName)) {
    if (editTargets(toolInput).some(isGuarded)) return 'irreversible';
  }
  //    Codex edits through `apply_patch`; every file section is an edit target.
  //    A patch naming no target cannot be checked, so it is held at external.
  if (toolName === 'apply_patch') {
    const patch = toolInput['command'];
    const targets = typeof patch === 'string' ? patchTargets(patch) : [];
    if (targets.some(isGuarded)) return 'irreversible';
    const manifestTier = m.tiers.get(toolName) ?? m.defaultTier;
    return targets.length === 0 && RANK[manifestTier] < RANK.external ? 'external' : manifestTier;
  }
  // 2. Bash: the base tier is the FLOOR; [bash] patterns only ever elevate.
  //    Bash fails closed — an unmatched command stays at the base tier (external,
  //    deferred) rather than auto-running, and a benign segment can never
  //    de-escalate a chained command (`git commit && node -e "..."`). Known-safe
  //    commands are permitted via the allowlist in decide(), not by lowering here.
  if (toolName === 'Bash' && typeof toolInput['command'] === 'string') {
    let bashTier: Tier = m.tiers.get('Bash') ?? m.defaultTier;
    for (const { re, tier } of m.bash) {
      if (re.test(toolInput['command']) && RANK[tier] > RANK[bashTier]) bashTier = tier;
    }
    return bashTier;
  }
  // 3. Exact tool tier.
  const exact = m.tiers.get(toolName);
  if (exact) return exact;
  // 4. Prefix glob (e.g. mcp__messaging__*).
  for (const { prefix, tier } of m.prefixes) if (toolName.startsWith(prefix)) return tier;
  // 5. Default.
  return m.defaultTier;
}

function describeTarget(toolInput: Record<string, unknown>): string {
  for (const k of ['target', 'to', 'chat_id', 'email', 'url']) {
    const v = toolInput[k];
    if (typeof v === 'string' && v.length) return `${k}=${v.slice(0, 80)}`;
  }
  if (typeof toolInput['command'] === 'string') return `cmd=${(toolInput['command'] as string).slice(0, 80)}`;
  return JSON.stringify(toolInput).slice(0, 80);
}

export interface DecideOptions {
  /** Durable one-shot approval record store. Defaults to a process-local store. */
  store?: ApprovalStore;
  /** Optional audit trail. Defaults to a no-op logger. */
  audit?: AuditLogger;
}

/**
 * The gate's decision for one tool call. Auto tiers pass. External/irreversible
 * calls are held for an out-of-band approval; how depends on the runtime:
 *
 * - Claude Code (default): the first call defers + stages a pending approval keyed
 *   by tool_use_id; a re-fire after the approval is recorded consumes the one-shot
 *   and allows; denied/already-executed calls are denied.
 * - Codex (`runtime: 'codex'`), which has no defer: see decideCodex.
 */
export async function decide(
  m: Manifest,
  ctx: GateContext,
  opts: DecideOptions = {},
): Promise<Decision> {
  const store = opts.store ?? defaultStore;
  const audit = opts.audit ?? new NullAuditLogger();
  if (ctx.runtime === 'codex') return decideCodex(m, ctx, store, audit);
  if (ctx.runtime === undefined || ctx.runtime === 'claude') return decideClaude(m, ctx, store, audit);
  // An unknown runtime cannot be held the way it expects; fail closed.
  const tier = classify(m, ctx.toolName, ctx.toolInput, ctx.cwd, ctx.toolCwd);
  return { permission: 'deny', tier, reason: `[${tier}] ${ctx.toolName} denied: unknown runtime '${String(ctx.runtime)}'.` };
}

/** Where the call runs: the project root and the directory the tool resolves paths from. */
function locations(ctx: GateContext): { root: string; cwd: string } {
  const root = resolve(ctx.cwd ?? '.');
  return { root, cwd: ctx.toolCwd ? resolve(ctx.toolCwd) : root };
}

/** The call's approval identity, or undefined when it has no session or its input is not JSON. */
function identityOf(ctx: GateContext, runtime: GateRuntime): string | undefined {
  if (!ctx.sessionId) return undefined;
  const { root, cwd } = locations(ctx);
  // On Claude Code the resumed call is already pinned by tool_use_id, and nothing
  // guarantees it reports the same cwd or permission mode (a service resumes with a
  // fixed spawn cwd and no mode flag), so those two are left out of its identity.
  // On Codex the retry is a new call matched by identity alone: both stay bound.
  const claude = runtime === 'claude';
  try {
    return approvalIdentity({
      runtime, root, sessionId: ctx.sessionId,
      cwd: claude ? root : cwd,
      permissionMode: claude ? null : ctx.permissionMode ?? null,
      tool: ctx.toolName, input: ctx.toolInput,
    });
  } catch {
    return undefined;
  }
}

/** The hold fields shared by both runtimes; turn/run ids only when present. */
function holdFields(ctx: GateContext, runtime: GateRuntime, identity: string | undefined) {
  const { root, cwd } = locations(ctx);
  return {
    runtime, root, cwd,
    permission_mode: ctx.permissionMode ?? null,
    ...(ctx.turnId ? { turn_id: ctx.turnId } : {}),
    ...(ctx.runId ? { run_id: ctx.runId } : {}),
    ...(identity !== undefined ? { identity } : {}),
  };
}

/**
 * Auto tiers and allowlisted Bash commands pass without approval; undefined means
 * the call needs one. Same rule on every runtime.
 */
async function passWithoutApproval(
  m: Manifest, ctx: GateContext, tier: Tier, audit: AuditLogger,
): Promise<Decision | undefined> {
  if (AUTO.has(tier)) {
    return { permission: 'allow', tier, reason: `[${tier}] auto` };
  }
  // Deny-always-wins: a command flagged by ANY [bash] elevation pattern (external
  // exfil like `curl --data`, `git push`, OR irreversible like `rm -rf`) can never
  // be satisfied by the allowlist — a broad glob (`git *`) must not launder
  // `git push` past the gate. The allowlist only fast-paths commands sitting at
  // the neutral base tier; flagged commands always need explicit one-shot approval.
  const flaggedBash = ctx.toolName === 'Bash' && typeof ctx.toolInput['command'] === 'string'
    && m.bash.some(({ re }) => re.test(ctx.toolInput['command'] as string));
  if (ctx.toolName === 'Bash' && !flaggedBash && typeof ctx.toolInput['command'] === 'string') {
    const cwd = ctx.cwd ? resolve(ctx.cwd) : resolve('.');
    const allowPath = ctx.bashAllowlistPath ?? bashAllowlistPath(cwd);
    const match = findBashAllowlistMatch(allowPath, ctx.toolInput['command'], cwd);
    if (match) {
      await audit.log({
        actor: ACTOR, kind: 'approval_decision',
        content: `Bash allowlist matched: ${ctx.toolInput['command']}`,
        approval_status: 'approved',
        meta: { tier, command_glob: match.command_glob, cwd_glob: match.cwd_glob, expires_at: match.expires_at ?? null },
      });
      return { permission: 'allow', tier, reason: `[${tier}] Bash allowlist matched ${match.command_glob}` };
    }
  }
  return undefined;
}

async function logConsumed(audit: AuditLogger, ctx: GateContext, target: string, id: string, tier: Tier): Promise<Decision> {
  await audit.log({
    actor: ACTOR, kind: 'approval_decision',
    content: `${ctx.toolName} -> ${target} (executed one-shot)`, approval_status: 'executed',
    meta: { pending_id: id, tier },
  });
  return { permission: 'allow', tier, reason: `[${tier}] One-shot approval consumed for #${id}.` };
}

async function logRequested(audit: AuditLogger, ctx: GateContext, target: string, id: string, tier: Tier): Promise<void> {
  await audit.log({
    actor: ACTOR, kind: 'approval_request',
    content: `${ctx.toolName} -> ${target}`, approval_status: 'pending',
    meta: { pending_id: id, tier },
  });
}

async function decideClaude(
  m: Manifest, ctx: GateContext, store: ApprovalStore, audit: AuditLogger,
): Promise<Decision> {
  const tier = classify(m, ctx.toolName, ctx.toolInput, ctx.cwd, ctx.toolCwd);
  const target = describeTarget(ctx.toolInput);

  if (AUTO.has(tier)) return (await passWithoutApproval(m, ctx, tier, audit))!;

  // No identity when there is no session or the input is not JSON: such a call
  // behaves as in 1.0.x and can only consume a record that has no identity either.
  const identity = identityOf(ctx, 'claude');

  // Existing deferred calls are authoritative: consume explicit approvals before
  // consulting durable allowlists, so a pending/denied one-shot cannot be bypassed.
  let existing;
  if (ctx.toolUseId) existing = await store.getByToolUseId(ctx.toolUseId);

  if (existing) {
    if (existing.status === 'pending') {
      return { permission: 'defer', tier, reason: `[${tier}] Still awaiting approval #${existing.id}.` };
    }
    if (existing.status === 'approved') {
      // An approval covers one identical call; a record from 1.0.x has no identity.
      if (existing.identity !== undefined && existing.identity !== identity) {
        return { permission: 'deny', tier, reason: `[${tier}] This call does not match approval #${existing.id}.` };
      }
      const consumed = await store.markExecutedByToolUseId(ctx.toolUseId!);
      if (consumed) return logConsumed(audit, ctx, target, existing.id, tier);
      return { permission: 'deny', tier, reason: `[${tier}] Approval #${existing.id} already consumed.` };
    }
    // denied | executed | expired
    return {
      permission: 'deny', tier,
      reason: `[${tier}] ${ctx.toolName} -> ${target} is ${existing.status} (#${existing.id}). Re-request approval if still needed.`,
    };
  }

  const pass = await passWithoutApproval(m, ctx, tier, audit);
  if (pass) return pass;

  // No prior record -> stage the approval and defer.
  if (!ctx.toolUseId) {
    // Cannot key a one-shot without a tool_use_id; fail closed.
    return { permission: 'deny', tier, reason: `[${tier}] ${ctx.toolName} requires approval but no tool_use_id was provided.` };
  }

  const id = await store.addPending({
    tool: ctx.toolName, target, payload: ctx.toolInput,
    tier, tool_use_id: ctx.toolUseId, session_id: ctx.sessionId ?? null,
    ...holdFields(ctx, 'claude', identity),
  });
  await logRequested(audit, ctx, target, id, tier);
  return {
    permission: 'defer', tier,
    reason: `APPROVAL - [${tier}]\n${ctx.toolName} -> ${target}\nApprove once, allow by policy, or deny. Pending #${id}.`,
  };
}

/**
 * Codex has no defer and a hook deny does not end its turn, so a held call is
 * denied and staged as a hold, and the session is FROZEN: every later call of the
 * session is denied (staging nothing) until the owner decides. An approval covers
 * exactly one call with the same identity (runtime, root, session, tool, input,
 * cwd, permission mode). Any missing piece denies.
 */
async function decideCodex(
  m: Manifest, ctx: GateContext, store: ApprovalStore, audit: AuditLogger,
): Promise<Decision> {
  // Classification is pure; it fills `tier` even where it cannot change the outcome.
  const tier = classify(m, ctx.toolName, ctx.toolInput, ctx.cwd, ctx.toolCwd);
  const target = describeTarget(ctx.toolInput);
  const refuse = (why: string): Decision => ({ permission: 'deny', tier, reason: `[${tier}] ${ctx.toolName} denied: ${why}` });

  if (!ctx.sessionId) return refuse('a Codex call needs a session_id.');
  if (!ctx.toolUseId) return refuse('a Codex call needs a tool_use_id.');
  if (!isHoldStore(store)) return refuse('the approval store cannot hold Codex calls.');
  const sessionId = ctx.sessionId;

  const identity = identityOf(ctx, 'codex');
  if (identity === undefined) return refuse('the tool input is not plain JSON and cannot be approved.');

  const frozen = async (hold: PendingApproval): Promise<Decision> => {
    await audit.log({
      actor: ACTOR, kind: 'frozen_call',
      content: `${ctx.toolName} -> ${target}`, approval_status: hold.status,
      meta: { pending_id: hold.id, tier, session_id: sessionId },
    });
    return {
      permission: 'deny', tier, holdId: hold.id,
      reason: `Session is waiting for the owner's decision on #${hold.id}. Do not call tools; end your turn now.`,
    };
  };

  const held = await store.unresolvedForSession('codex', sessionId);
  if (held) {
    if (held.status === 'approved' && held.identity === identity && await store.consumeMatching(identity)) {
      return logConsumed(audit, ctx, target, held.id, tier);
    }
    return frozen(held);
  }

  const pass = await passWithoutApproval(m, ctx, tier, audit);
  if (pass) return pass;

  return stageCodexHold(ctx, store, audit, { tier, target, sessionId, identity }, frozen);
}

async function stageCodexHold(
  ctx: GateContext,
  store: HoldStore,
  audit: AuditLogger,
  call: { tier: Tier; target: string; sessionId: string; identity: string },
  frozen: (hold: PendingApproval) => Promise<Decision>,
): Promise<Decision> {
  const { tier, target, sessionId, identity } = call;
  const staged = await store.stageHold({
    tool: ctx.toolName, target, payload: ctx.toolInput,
    tier, tool_use_id: ctx.toolUseId!, session_id: sessionId,
    ...holdFields(ctx, 'codex', identity),
    identity,
  });
  // Another call of the session staged a hold first: this one is frozen behind it.
  if (!staged.staged) return frozen(staged.frozenBy);
  const id = staged.hold.id;
  await logRequested(audit, ctx, target, id, tier);
  return {
    permission: 'deny', tier, holdId: id,
    reason: `HELD - [${tier}]\n${ctx.toolName} -> ${target}\nWaiting for the owner's approval (#${id}). Do not retry and do not call other tools; end your turn now.`,
  };
}

// The default durable store for standalone use. The hook persists one-shot
// approvals to a JSONL file (see ./approval-store.ts); this in-memory default is a
// safe library fallback when no store is supplied to decide().
const defaultStore: ApprovalStore = new InMemoryApprovalStore();

export { InMemoryApprovalStore, NullAuditLogger };
export type { ApprovalStore, AuditLogger };
