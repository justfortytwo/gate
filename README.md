# @justfortytwo/gate

A standalone, agent-agnostic **PreToolUse safety gate** for Claude Code and
Codex CLI.

It is the piece that decides, *before any tool runs*, whether a call is safe to
auto-run, must be **deferred for a one-shot human approval**, or should be
**denied outright** — and it does so **fail-closed**: anything it doesn't
recognise, and anything that errors, is blocked rather than waved through.

It is built from three independent parts you can use together or à la carte:

1. **A capability policy engine** — every tool is tagged with an *autonomy tier*
   (`read`, `internal`, `draft`, `external`, `irreversible`) in a small TOML
   manifest. Auto tiers pass; outward/destructive tiers defer for approval.
2. **A fail-closed bash allowlist** — `Bash` defers by default; only commands you
   explicitly allowlist (anchored, chaining-safe globs in a JSONL file) fast-path.
   **Deny always wins**: a dangerous command (`git push`, `rm -rf`, `curl --data`,
   `sudo`, …) can never be laundered past the gate by a broad allowlist glob.
3. **A PreToolUse hook** — reads the hook event of Claude Code or Codex CLI on
   stdin and emits the permission decision on stdout.

No database, no network, no agent-specific policy. It runs as a Claude Code
plugin, a hook wired by hand on either runtime, or a plain library. Claude Code
is covered first below; the [Codex](#codex) section lists what differs there.

## Why

LLM agents are happy to run whatever a tool, a web page, or a chat message tells
them to. A blocklist ("never run `rm -rf`") fails open: anything you didn't think
of slips through. This gate inverts that — the dangerous and the *unknown* both
stop and wait for you, while genuinely safe, known operations stay fast.

## Install

```sh
npm install @justfortytwo/gate
```

`@justfortytwo/gate` is a leaf package — it has **no `@justfortytwo/*` peer
dependencies**.

## Use as a Claude Code plugin (recommended)

This repo ships a plugin manifest (`.claude-plugin/plugin.json`) and a hook
(`hooks/hooks.json`) that wires a `PreToolUse` matcher `"*"` to the compiled
`dist/gate-hook.js` via `${CLAUDE_PLUGIN_ROOT}`. Plugin hooks **compose** with your
project and user hooks, so the gate adds to — never replaces — your existing setup.

Then, in the project the agent operates in, provide:

- `.claude/policy/capabilities.toml` — your capability manifest
  (copy `examples/capabilities.toml`).
- `rules/bash-allowlist.jsonl` — your bash allowlist
  (copy `examples/bash-allowlist.jsonl`).

Paths are configurable via environment variables (all resolved relative to the
project root: `CLAUDE_PROJECT_DIR`, which Claude Code sets for every hook, so the
same files apply after the session changes directory; without it, the hook
event's `cwd`):

| Env var | Default | Purpose |
| --- | --- | --- |
| `GATE_MANIFEST` | `.claude/policy/capabilities.toml` | capability manifest TOML |
| `GATE_BASH_ALLOWLIST` | `rules/bash-allowlist.jsonl` | bash allowlist JSONL |
| `GATE_APPROVALS` | `.gate/approvals.jsonl` | durable one-shot approval store; `approvalsPath(root, env?)` returns the resolved path for integrations that record decisions |
| `GATE_LOCK_TIMEOUT_MS` | `5000` | how long a call waits for the approval store's lock (`<store>.lock`, shared by every process that uses the store) before it is denied |
| `GATE_ACTOR` | `agent` | label recorded as the actor in the audit log |

## Use as a hook without the plugin

Add to `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "node node_modules/@justfortytwo/gate/dist/gate-hook.js" }
        ]
      }
    ]
  }
}
```

The hook reads the tool event on stdin and writes one JSON object on stdout:

```json
{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow | deny | defer", "permissionDecisionReason": "<human-readable reason>" } }
```

`permissionDecision` is exactly one of `allow`, `deny`, or `defer`. `allow` and
`deny` resolve the call immediately. `defer` is the gate asking the host to **hold
the call for a one-shot human approval** rather than run it: the gate stages a
pending one-shot and emits `defer`, and the defer → approval → re-fire loop only
completes if the host actually pauses on that decision (re-firing the same call
once the approval is recorded). The gate emits the decision; it cannot itself stop
a host that ignores `defer`. Approvals are cleared out of band via the bundled
`fortytwo-gate` CLI (see below).

On Claude Code the plugin or settings hook needs no flag. The same hook also
serves Codex when started with `--runtime codex` (see [Codex](#codex)).

### How an approval flows

1. The agent calls an `external`/`irreversible` tool. The gate **defers** and
   stages a pending one-shot keyed by the call's `tool_use_id`.
2. You clear it out of band with the bundled CLI — **`fortytwo-gate approve <tool_use_id>`**
   (or `fortytwo-gate deny <tool_use_id>`). A host integration can instead call
   `setDecisionByToolUseId(...)` on its own store.
3. The agent re-fires the same call. The gate **consumes the one-shot exactly
   once** and allows it; any later re-fire is denied.

An approval covers the identical call only. On Claude Code the re-fired call is
matched by `tool_use_id` and must also agree with the staged call on runtime, project root,
session id, tool name and tool input; a retry that differs in any of them is denied
and the approval stays unused. The working directory and permission mode are not
compared on Claude Code: the `tool_use_id` already pins the call, and a resumed
session may report a different directory or mode. Holds staged by 1.0.x carry no
such identity and behave as before. (On Codex the retry
is a new call with a new id, so it is matched by this identity alone; see
[Codex](#codex).)

Holds expire on both runtimes: a pending one after 24 hours, an approved one that
is not used within 10 minutes of the decision (`PENDING_TTL_MS`, `APPROVED_TTL_MS`). Expiry runs
whenever the store is read or written, so even `fortytwo-gate list` may rewrite
the file, and each process measures the TTLs with its own clock. A pending approval
staged by 1.0.x expires after 24 hours too. An approved record written by 1.0.x has
no decision time and never expires on its own; clear it with
`fortytwo-gate deny <tool_use_id>`, which also revokes an approved record that has
not been used yet.

## Clearing approvals — the `fortytwo-gate` CLI

When the gate defers a call it stages a one-shot in the approvals store
(`GATE_APPROVALS`, default `.gate/approvals.jsonl`). The bundled `fortytwo-gate` command
lets you clear it standalone — no host required:

```sh
fortytwo-gate list                   # status, tier, tool_use_id, target; [codex] marks a Codex hold,
                                     # (expired: <reason>) an expired one
fortytwo-gate approve <tool_use_id>  # allow it once (the agent's next re-fire consumes it)
fortytwo-gate deny <tool_use_id>     # block it
```

Run it from the **same project root** the agent runs in: the default
`.gate/approvals.jsonl` is resolved relative to the current directory, so a
different cwd points at a different (or empty) store. `fortytwo-gate list` prints the
resolved store path so a mismatch is obvious; set `GATE_APPROVALS` to an absolute
path to remove the ambiguity. With the package installed, invoke it as `fortytwo-gate`
(or `npx @justfortytwo/gate`).

`approve` only acts on a **pending** call. `deny` acts on a pending call and also
revokes an approved one that has not been used yet; this is how to clear an approved
record written by 1.0.x, which never expires on its own. An already-consumed
(executed), denied or expired one-shot is immutable, so an approval can never be
resurrected into a second run.

## Codex

Codex CLI runs the same hook, with these differences. The policy files do not move:
`.claude/policy/capabilities.toml`, `rules/bash-allowlist.jsonl` and
`.gate/approvals.jsonl` are used on both runtimes.

### Wire the hook

Put this in the project's `.codex/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          { "type": "command", "command": "FORTYTWO_ROOT=/abs/path/to/project fortytwo-gate-hook --runtime codex" }
        ]
      }
    ]
  }
}
```

`--runtime codex` is required. Without it the hook behaves as on Claude Code and
can emit `defer`, which Codex does not support. The project root comes from
`CLAUDE_PROJECT_DIR`, else `FORTYTWO_ROOT` (the first one that is set and not
blank wins); on Codex it must be an absolute path. An inherited `CLAUDE_PROJECT_DIR`
in the environment that starts Codex therefore overrides `FORTYTWO_ROOT` and
points the gate at that project's policy; unset it. If
neither is set, or the value is relative, the hook denies every call. It never
falls back to the call's working directory, because on Codex the agent chooses
that directory.

### A held call freezes the session

Codex has no `defer`. A call that needs approval is denied and staged as a hold,
and the session is then **frozen**: every later tool call of that session, even a
harmless one, is denied without staging anything. The freeze lasts while the hold
is unresolved, that is until the owner denies it, until the approved call is run
again and consumed, or until the hold expires. A session has at most one
unresolved hold. Claude Code sessions are never frozen: a deferred call ends the
run there.

Freeze denials are reported to the audit logger only. The shipped hook has no
audit log file, so nothing is written for them.

### What an approval covers

On Codex: one call that is identical in runtime, project root, session id, tool
name, tool input, effective working directory and permission mode (the seven fields
hashed by `approvalIdentity`). (On Claude Code: runtime, project root, session id,
tool name and tool input, plus the `tool_use_id` match.) The retried call is a new call with a new id, so on Codex it
is matched by this identity alone (`consumeMatching`), not by `tool_use_id`. A
retried call that differs in any of them is denied, and the approval stays unused.

Clear holds with `fortytwo-gate list|approve|deny` (run it from the project root),
or with the `holds` helper below.

### Expiry

A pending hold expires after 24 hours; an approved hold expires 10 minutes after
the decision if it was not used. An approved record written by 1.0.x has no decision
time and never expires on its own. See "How an approval flows" for how and when expiry runs. An expired hold
cannot be approved and no longer freezes the session.

### What the gate does not see

Hosted tools such as web search are not hookable on Codex, so the gate never sees
them. Keep `web_search = "disabled"` in the Codex configuration unless you accept
ungated web search.

`apply_patch` run through the shell (`apply_patch <<EOF` via `Bash`) is only as
guarded as the `[bash]` patterns and the allowlist.

### Trust the hook, or the gate is off

Codex silently skips a project hook that is not trusted, or whose definition
changed since it was trusted. Any edit to `.codex/hooks.json` therefore needs the
hook trusted again, and until then no call is gated. `@justfortytwo/gate/holds`
can ask Codex (`codex app-server`, `hooks/list`):

```ts
import { gateHookTrust, assertGateHookTrusted } from '@justfortytwo/gate/holds';

const report = await gateHookTrust('/abs/path/to/project');
// report.status: 'trusted' | 'untrusted' | 'missing'
await assertGateHookTrusted('/abs/path/to/project', { requirePresent: true });
// throws GateHookUntrustedError when the hook is untrusted or missing
```

Without `requirePresent`, status `missing` resolves: a project with no gate hook
wired passes the check while the gate is off. A service that expects the gate to
be on must pass `requirePresent: true`.

Anything that cannot be confirmed counts as `untrusted` or makes the call reject:
Codex not answering, a reply that cannot be parsed, or any hook-file error Codex
reports.

### File edits and `apply_patch`

Codex edits files with `apply_patch`. The gate classifies it as an edit and reads
the target paths from the file markers in the patch text. A patch that touches a
guarded path is `irreversible`; a patch that names no file is at least `external`.

A manifest written for 1.0.x has no `apply_patch` entry, so the call falls to
`default_tier` (usually `external`) and every Codex file edit is held. Add
`"apply_patch" = "internal"` next to `Write` and `Edit` in `[tiers]`; the example
manifest has it.

### Built-in guard

On both runtimes, independent of the manifest, an edit tool call (`Write`, `Edit`,
`NotebookEdit` or `apply_patch`) whose target is under `<root>/.gate/` or
`<root>/.codex/` is `irreversible` and always needs approval. This covers edit
tools only. A shell command that writes there (`echo … > .gate/approvals.jsonl`) is
governed only by the `[bash]` patterns and the allowlist: do not allowlist shell
commands that can write into those directories.

Edit targets are resolved one path component at a time, as the operating system
does (symbolic links including dangling ones, `..`, missing folders, letter case).
A path that cannot be resolved (a link loop, a file used as a folder, an unreadable
folder) counts as guarded. A `GATE_APPROVALS` path outside `.gate/` is not covered:
list it under `[guard]`.

### The `holds` helper

`@justfortytwo/gate/holds` is for the service that starts the agent. It only needs
the approval store; the project root locates it.

| Export | Purpose |
| --- | --- |
| `watchTurn(target, ctx, opts?)` | Poll the store during a turn; on the first pending hold of the run (by `runId`, else `sessionId`) call `target.interrupt()` once and stop. Returns `{ stop() }`. |
| `withHeld(result, ctx)` | Add `held` to a run result: the pending hold of this turn on Codex, or the runtime's `nativeHeld` enriched from the store on Claude. |
| `decideHold(ctx, held, status, by?)` | Record `'approved'` or `'denied'` for the held call. Returns `false` when nothing pending matched. |
| `decisionPrompt(held, status)` | The text to resume the agent with after a decision. |
| `expireHold(ctx, held, reason)` | End one unresolved hold with a reason. |
| `expireSessionHolds(ctx, reason)` | End every unresolved hold of `ctx.sessionId`; returns the count. |
| `RUN_ID_ENV`, `newRunId()` | `FORTYTWO_RUN_ID`, the environment variable that tags a one-shot run. A fresh `codex exec` has no session id until it ends, so tag it with a run id and the hook records it on every hold it stages. |
| `gateHookTrust`, `assertGateHookTrusted` | See above. |

```ts
import {
  watchTurn, withHeld, decideHold, decisionPrompt, newRunId, RUN_ID_ENV,
} from '@justfortytwo/gate/holds';

const ctx = { root: '/abs/path/to/project', runtime: 'codex' as const, runId: newRunId() };

// Start Codex with { FORTYTWO_ROOT: ctx.root, [RUN_ID_ENV]: ctx.runId } in its environment.
const watch = watchTurn(turn, ctx);          // `turn` has interrupt(); a hold ends the turn
const result = await withHeld(await turn.finished(), ctx);
watch.stop();

if (result.held) {
  // Show the owner result.held.name and result.held.detail, and result.held.cwd
  // when it is set and differs from the project root (the directory it runs in).
  // Never approve when result.held.detailCut is true: detail does not show the whole input.
  await decideHold(ctx, result.held, 'approved', 'owner');
  const resume = decisionPrompt(result.held, 'approved'); // send this text as the next turn
}
```

`Held.detail` is the Bash command, or the compact JSON of the input, cut at 600
characters with `detailCut` set. `Held.cwd` and `Held.permissionMode` come from the
staged record (null when unknown); show `cwd` to the owner when it is set and differs
from the project root, because on Codex an approval covers the call in that directory.

## Upgrading from 1.0.x

- Holds now expire: pending after 24 hours (including pending approvals written by
  1.0.x), approved but unused 10 minutes after the decision. An approved record from
  1.0.x has no decision time and never expires on its own.
- Edits under `.gate/` and `.codex/` are always `irreversible`, on both runtimes.
- On Claude Code a retried call must also match the staged call's identity
  (runtime, project root, session id, tool name and tool input).
- On Codex, add `"apply_patch" = "internal"` to `[tiers]` of an existing manifest,
  or every file edit is held.

## Use as a library

```ts
import {
  loadManifest,
  decide,
  JsonlApprovalStore,
} from '@justfortytwo/gate';

const manifest = loadManifest('.claude/policy/capabilities.toml');
const store = new JsonlApprovalStore('.gate/approvals.jsonl');

const decision = await decide(manifest, {
  toolName: 'Bash',
  toolInput: { command: 'git push origin main' },
  toolUseId: 'toolu_123',
  cwd: process.cwd(),
}, { store });

// decision.permission -> 'allow' | 'defer' | 'deny'
```

Bring your own durable approval store / audit log by implementing the
`ApprovalStore` / `AuditLogger` interfaces and passing them to `decide(...)`. The
package ships an `InMemoryApprovalStore` (the library default) and a file-backed
`JsonlApprovalStore` (used by the hook); a richer host integration can supply a
transactional store instead.

There is also a content-trust policy engine (`decidePolicy`, `classifyAuthority`,
`canUseAsInstruction`, …) for the *"may this source instruct the agent?"* question —
useful if you ingest untrusted content (web pages, messages, tool output) and want
a principled trusted/untrusted boundary.

## The `policySchema` contract: `POLICY_SCHEMA_VERSION`

```ts
import { POLICY_SCHEMA_VERSION } from '@justfortytwo/gate'; // 1
```

`POLICY_SCHEMA_VERSION` is the version of the **`policySchema` contract**: the
shape and meaning of the `Tier` model (the capability manifest) and of the
`Authority` / `MemoryClass` / `SourceKind` types and `decidePolicy()` outcomes (the
content-trust engine).

Other `@justfortytwo/*` packages depend on this contract via a **caret range** on
this package. Any change to the *meaning* of these types or decisions is a breaking
change: it bumps `POLICY_SCHEMA_VERSION` **and** the package major version (a major
bump signals a contract break to every consumer).

## Manifest format

A small TOML file (see `examples/capabilities.toml`):

- `default_tier` — tier for any tool not listed (recommended: `external`). If it is
  missing or not a valid tier, it falls back to `external`, so unlisted tools are held
  for approval.
- `[tiers]` — exact tool name → tier, plus trailing-`*` **prefix globs**
  (e.g. `"mcp__messaging__*" = "external"`). A value that is not a valid tier falls back to
  `external`, whatever `default_tier` says.
- `[bash]` — JS-regex command patterns that **elevate** Bash above its base tier
  (and double as the denylist). Highest match wins; patterns only ever raise.
- `[guard].files` — project-relative paths whose edit is `irreversible`; point this
  at the manifest, settings, and allowlist so the gate can't be silently weakened.
  An entry ending in `/` guards everything below that directory (e.g.
  `"node_modules/"`, so the hook's own code cannot be rewritten).
- `[guard].outside_project = true` — editing any path outside the project root is
  `irreversible` too (user-level settings, other repositories). Off unless set.

The guard covers the file-writing tools (`Write`, `Edit`, `NotebookEdit`) and,
on Codex, `apply_patch`. A path is checked as written and with symbolic links
resolved, without regard to letter case, and a relative path is resolved from the
session's current directory. `.gate/` and `.codex/` are guarded without any entry
(see [Built-in guard](#built-in-guard)).

## Bash allowlist format

JSONL, one entry per line (see `examples/bash-allowlist.jsonl`). Fields:
`command_glob` (required, anchored, matched against the whole command),
`cwd_glob` (optional, default `*`), `expires_at` (optional ISO 8601),
`approved_by`, `note`. Prefer **exact** commands; a trailing `*` re-enables
chaining and should be used sparingly.

## License

MIT — Copyright (c) 2026 Enrico Deleo.

---

Created and maintained by [**Enrico Deleo**](https://enricodeleo.com).
