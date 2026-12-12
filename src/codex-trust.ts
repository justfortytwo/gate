// Is the gate hook trusted by Codex? Codex silently skips a project hook the
// owner has not trusted (or whose definition changed since), so the gate can be
// off without notice. This asks Codex itself: it spawns `codex app-server` and
// sends `hooks/list`. A rejection means "cannot confirm", i.e. not trusted.

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type GateHookTrust = 'trusted' | 'untrusted' | 'missing';

export interface GateHookReport {
  status: GateHookTrust;
  hooks: Array<{ key: string; trustStatus: string; enabled: boolean; command: string }>;
  /** Hook files Codex could not read: "<path>: <message>", else the item as JSON. */
  errors: string[];
}

export interface GateHookTrustOptions {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawn?: typeof nodeSpawn;
}

export interface AssertGateHookOptions extends GateHookTrustOptions {
  /** When true a 'missing' gate hook also throws. Default false. */
  requirePresent?: boolean;
}

export class GateHookUntrustedError extends Error {
  readonly report: GateHookReport;
  constructor(report: GateHookReport) {
    let text: string;
    if (report.status === 'missing') {
      text = 'No gate hook is configured for Codex in this project.';
    } else {
      const keys = report.hooks.filter((h) => !isTrusted(h)).map((h) => h.key);
      text = `The gate hook is not trusted by Codex${keys.length > 0 ? ` (${keys.join(', ')})` : ''}.`;
      if (report.errors.length > 0) text += ` Codex could not read hook files: ${report.errors.join('; ')}.`;
      text += ' Review and trust the hook in Codex, then start again.';
    }
    super(text);
    this.name = 'GateHookUntrustedError';
    this.report = report;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 500;

function isTrusted(h: GateHookReport['hooks'][number]): boolean {
  return h.enabled && (h.trustStatus === 'trusted' || h.trustStatus === 'managed');
}

function packageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function norm(v: unknown): string {
  return typeof v === 'string' ? v.toLowerCase().replace(/[_-]/g, '') : '';
}

function describeError(item: unknown): string {
  if (isRecord(item) && typeof item['path'] === 'string' && typeof item['message'] === 'string') {
    return `${item['path']}: ${item['message']}`;
  }
  return JSON.stringify(item) ?? String(item);
}

/** Strict: anything that is not the documented shape throws, so the caller rejects. */
function collect(result: unknown): GateHookReport {
  if (!isRecord(result) || !Array.isArray(result['data'])) {
    throw new Error('codex app-server answered hooks/list with an unexpected result');
  }
  const hooks: GateHookReport['hooks'] = [];
  const errors: string[] = [];
  for (const entry of result['data'] as unknown[]) {
    if (!isRecord(entry) || !Array.isArray(entry['hooks'])) {
      throw new Error('codex app-server answered hooks/list with an unexpected entry');
    }
    const entryErrors = entry['errors'];
    if (entryErrors !== undefined && !Array.isArray(entryErrors)) {
      throw new Error('codex app-server answered hooks/list with an unexpected errors field');
    }
    for (const item of (entryErrors as unknown[] | undefined) ?? []) errors.push(describeError(item));
    for (const h of entry['hooks'] as unknown[]) {
      if (!isRecord(h)) continue;
      const command = h['command'];
      if (norm(h['eventName']) !== 'pretooluse' || norm(h['handlerType']) !== 'command') continue;
      if (typeof command !== 'string' || !command.includes('gate-hook')) continue;
      hooks.push({
        key: typeof h['key'] === 'string' ? h['key'] : '',
        trustStatus: typeof h['trustStatus'] === 'string' ? h['trustStatus'] : 'unknown',
        enabled: h['enabled'] !== false,
        command,
      });
    }
  }
  if (errors.length > 0) return { status: 'untrusted', hooks, errors };
  if (hooks.length === 0) return { status: 'missing', hooks, errors };
  return { status: hooks.every(isTrusted) ? 'trusted' : 'untrusted', hooks, errors };
}

export function gateHookTrust(root: string, opts: GateHookTrustOptions = {}): Promise<GateHookReport> {
  const env = opts.env ?? process.env;
  const bin = opts.bin ?? env['CODEX_BIN'] ?? 'codex';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const spawn = opts.spawn ?? nodeSpawn;

  return new Promise<GateHookReport>((resolve, reject) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const c = child;
      if (c === undefined || c.exitCode !== null || c.signalCode !== null) return;
      try {
        c.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      killTimer = setTimeout(() => {
        try {
          c.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
      c.once('exit', () => {
        if (killTimer !== undefined) clearTimeout(killTimer);
        killTimer = undefined;
      });
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      stop();
      fn();
    };
    const fail = (e: Error): void => finish(() => reject(e));

    try {
      child = spawn(bin, ['app-server'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      fail(new Error(`cannot start ${bin} app-server: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    const c = child;
    timer = setTimeout(() => fail(new Error(`codex app-server timed out after ${timeoutMs}ms`)), timeoutMs);

    const send = (msg: Record<string, unknown>): void => {
      if (settled || !c.stdin) return;
      c.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    c.on('error', (e) => fail(new Error(`cannot run ${bin} app-server: ${e.message}`)));
    c.on('exit', (code, signal) =>
      fail(new Error(`codex app-server exited early (${signal ?? `code ${String(code)}`}) before answering`)),
    );
    c.stdin?.on('error', () => {
      // A dead child surfaces through 'exit' or the timeout.
    });

    const onMessage = (msg: unknown): void => {
      if (!isRecord(msg) || msg['id'] === undefined || msg['method'] !== undefined) return;
      if (msg['error'] !== undefined) {
        const e = msg['error'];
        const m = isRecord(e) ? e['message'] : undefined;
        fail(new Error(`codex app-server error: ${typeof m === 'string' ? m : JSON.stringify(e)}`));
        return;
      }
      if (msg['id'] === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [root] } });
      } else if (msg['id'] === 2) {
        let report: GateHookReport;
        try {
          report = collect(msg['result']);
        } catch (e) {
          fail(e instanceof Error ? e : new Error(String(e)));
          return;
        }
        finish(() => resolve(report));
      }
    };

    let buf = '';
    c.stdout?.setEncoding('utf8');
    c.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === '') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        onMessage(parsed);
      }
    });

    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fortytwo-gate', version: packageVersion() } } });
  });
}

/** Resolves for 'trusted' (and 'missing' unless requirePresent); throws GateHookUntrustedError otherwise. */
export async function assertGateHookTrusted(root: string, opts?: AssertGateHookOptions): Promise<void> {
  const report = await gateHookTrust(root, opts);
  if (report.status === 'untrusted' || (report.status === 'missing' && opts?.requirePresent === true)) throw new GateHookUntrustedError(report);
}
