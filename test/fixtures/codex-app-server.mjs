#!/usr/bin/env node
// Fake `codex` binary for tests: `<fixture> app-server` speaks the app-server
// wire protocol (newline-delimited JSON, no jsonrpc field). Behavior comes from
// the environment: FAKE_HOOKS (JSON array), FAKE_ENTRIES (JSON array of full
// `data` entries, overrides FAKE_HOOKS), FAKE_MODE=silent|error|noise|exit|split,
// FAKE_PIDFILE (path that receives this pid), FAKE_INIT / FAKE_REPLY (JSON object
// sent, with the request id added, as the initialize / hooks/list reply).
import { writeFileSync } from 'node:fs';

if (process.argv[2] !== 'app-server') process.exit(2);
if (process.env.FAKE_PIDFILE) writeFileSync(process.env.FAKE_PIDFILE, String(process.pid));

const mode = process.env.FAKE_MODE ?? '';
const hooks = JSON.parse(process.env.FAKE_HOOKS ?? '[]');
const entries = process.env.FAKE_ENTRIES
  ? JSON.parse(process.env.FAKE_ENTRIES)
  : [{ cwd: process.cwd(), hooks, errors: [], warnings: [] }];

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function onMessage(msg) {
  if (msg.method === 'initialize') {
    if (mode === 'noise') {
      process.stdout.write('this is not json\n');
      send({ method: 'remoteControl/status/changed', params: {} });
      send({ id: 99, method: 'server/request', params: {} });
    }
    if (process.env.FAKE_INIT) return send({ id: msg.id, ...JSON.parse(process.env.FAKE_INIT) });
    send({ id: msg.id, result: { userAgent: 'fake' } });
  } else if (msg.method === 'hooks/list') {
    if (mode === 'silent') return;
    if (mode === 'exit') process.exit(3);
    if (mode === 'error') return send({ id: msg.id, error: { code: -32600, message: 'boom' } });
    if (process.env.FAKE_REPLY) return send({ id: msg.id, ...JSON.parse(process.env.FAKE_REPLY) });
    const line = `${JSON.stringify({ id: msg.id, result: { data: entries } })}\n`;
    if (mode === 'split') {
      const mid = Math.floor(line.length / 2);
      process.stdout.write(line.slice(0, mid));
      setTimeout(() => process.stdout.write(line.slice(mid)), 20);
    } else {
      process.stdout.write(line);
    }
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) onMessage(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
