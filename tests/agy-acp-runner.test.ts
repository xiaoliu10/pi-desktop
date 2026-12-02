// Runner integration tests: a fake ACP agent stands in for the real CLI.
// No real credentials, no network, no login flow is ever exercised.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '..', 'extensions', 'desktop-agy', 'acp-runner.cjs');
const fakeAgent = path.resolve(here, 'fixtures', 'fake-acp-agent.cjs');

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-run-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A shim named `agy` that execs the fake agent, so the runner spawns it as `agy acp`. */
function fakeBinary(dir: string, mode: string, trace?: string): string {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bin-'));
  cleanups.push(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const shim = path.join(binDir, 'agy');
  const env = [`FAKE_ACP_MODE=${mode}`, ...(trace ? [`FAKE_ACP_TRACE=${trace}`] : [])];
  fs.writeFileSync(shim, `#!/bin/sh\nexec env ${env.join(' ')} "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });
  return shim;
}

interface Bridge {
  socketPath: string;
  requests: Array<Record<string, unknown>>;
  decide: (request: Record<string, unknown>) => { decision: string } | undefined;
}

function startBridge(decide: Bridge['decide']): Bridge {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-'));
  const socketPath = path.join(dir, 'bridge.sock');
  const requests: Array<Record<string, unknown>> = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      const request = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>;
      requests.push(request);
      const answer = decide(request);
      socket.end(`${JSON.stringify(answer ?? {})}\n`);
    });
  });
  server.listen(socketPath);
  cleanups.push(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { socketPath, requests, decide };
}

function runRunner(opts: {
  cwd: string;
  bin: string;
  timeoutMs?: number;
  bridge?: Bridge;
  prompt?: string;
  signal?: NodeJS.Signals;
  signalAfterMs?: number;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner], {
      cwd: opts.cwd,
      env: {
        PATH: '/usr/bin:/bin',
        PI_DESKTOP_AGY_BIN: opts.bin,
        PI_DESKTOP_AGY_TIMEOUT_MS: String(opts.timeoutMs ?? 20000),
        ...(opts.bridge ? { PI_DESKTOP_AGY_BRIDGE: opts.bridge.socketPath, PI_DESKTOP_AGY_TOKEN: 'test-token' } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.stdin.end(opts.prompt ?? 'create out.txt');
    if (opts.signal) {
      const timer = setTimeout(() => child.kill(opts.signal!), opts.signalAfterMs ?? 400);
      cleanups.push(() => clearTimeout(timer));
    }
    const guard = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.on('exit', (code) => { clearTimeout(guard); resolve({ code, stdout, stderr }); });
  });
}

const diagnostics = (stderr: string): Array<Record<string, unknown>> =>
  stderr.split('\n').filter(l => l.startsWith('[agy-acp] ')).map(l => JSON.parse(l.slice('[agy-acp] '.length)));

describe('acp runner', () => {
  it('returns the agent answer on stdout and keeps progress on stderr', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'success') });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('ALL DONE');
    const phases = diagnostics(r.stderr).map(d => d.phase);
    expect(phases).toContain('update');
    expect(phases).toContain('done');
    expect(r.stdout).not.toContain('[agy-acp]');
  });

  it('reports a model refusal as a normal completion, not a failure', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'refusal') });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('I cannot help with that.');
    expect(diagnostics(r.stderr).find(d => d.phase === 'done')?.stopReason).toBe('refusal');
  });

  it('exits 10 when the CLI is missing', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: path.join(cwd, 'no-such-agy') });
    expect(r.code).toBe(10);
    expect(diagnostics(r.stderr)[0]).toMatchObject({ phase: 'spawn', errorCode: 'ENOENT' });
  });

  it('reports authentication failure as a startup fact without starting any login', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'auth-required', trace) });
    expect(r.code).toBe(11);
    const fact = diagnostics(r.stderr).find(d => d.phase === 'session');
    expect(fact?.error).toContain('Authentication required');
    const methods = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
      .map(l => JSON.parse(l)).filter(e => e.in?.method).map(e => e.in.method);
    expect(methods).toEqual(['initialize', 'session/new']);
    expect(methods).not.toContain('authenticate');
  });

  it('separates a non-auth session error from an auth error', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'session-error') });
    expect(r.code).toBe(11);
    expect(diagnostics(r.stderr).find(d => d.phase === 'session')?.error).toContain('workspace unavailable');
  });

  it('exits 12 when the prompt turn fails', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'prompt-error') });
    expect(r.code).toBe(12);
    expect(diagnostics(r.stderr).find(d => d.phase === 'prompt')?.error).toContain('tool exploded');
  });

  it('exits 13 on timeout and cancels the session', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const started = Date.now();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'hang', trace), timeoutMs: 700 });
    expect(Date.now() - started).toBeLessThan(12000);
    expect(r.code).toBe(13);
    const methods = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
      .map(l => JSON.parse(l)).filter(e => e.in?.method).map(e => e.in.method);
    expect(methods).toContain('session/cancel');
  });

  it('forwards permission requests to Desktop and honours an allow answer', async () => {
    const cwd = workspace();
    const bridge = startBridge(() => ({ decision: 'allow' }));
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission'), bridge });
    expect(r.code).toBe(0);
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.requests[0]).toMatchObject({ kind: 'permission', token: 'test-token', cwd: fs.realpathSync(cwd) });
    expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf8')).toBe('written');
    expect(diagnostics(r.stderr).find(d => d.phase === 'permission')?.decision).toBe('allow');
  });

  it('honours a deny answer and never writes the file', async () => {
    const cwd = workspace();
    const bridge = startBridge(() => ({ decision: 'deny' }));
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission'), bridge });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
    expect(diagnostics(r.stderr).find(d => d.phase === 'permission')?.decision).toBe('deny');
  });

  it('fails closed when no approval bridge is reachable', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission') });
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
    expect(diagnostics(r.stderr).find(d => d.phase === 'permission')?.decision).toBe('unavailable');
  });

  it('cancels the agent session when the runner is stopped', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const r = await runRunner({
      cwd, bin: fakeBinary(cwd, 'hang', trace), timeoutMs: 20000, signal: 'SIGTERM', signalAfterMs: 600,
    });
    expect(r.code).not.toBe(0);
    const entries = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(entries.filter(e => e.in?.method).map(e => e.in.method)).toContain('session/cancel');
    expect(entries.some(e => e.signal === 'SIGTERM')).toBe(true);
  });
});
