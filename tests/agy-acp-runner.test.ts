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
function fakeBinary(dir: string, mode: string, trace?: string, ready?: string, extraEnv: Record<string, string> = {}): string {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bin-'));
  cleanups.push(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const shim = path.join(binDir, 'agy');
  const env = [`FAKE_ACP_MODE=${mode}`, ...(trace ? [`FAKE_ACP_TRACE=${trace}`] : []), ...(ready ? [`FAKE_ACP_READY=${ready}`] : []), ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`)];
  fs.writeFileSync(shim, `#!/bin/sh\nexec env ${env.join(' ')} "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });
  return shim;
}

interface Bridge {
  socketPath: string;
  requests: Array<Record<string, unknown>>;
  decide: (request: Record<string, unknown>) => { decision: string } | undefined;
}

async function startBridge(decide: Bridge['decide']): Promise<Bridge> {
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
  cleanups.push(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // Wait until the socket actually accepts connections: an un-awaited listen()
  // makes the runner's connect fail and the run looks infrastructure-broken.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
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
  /** 确定性触发：等到该文件出现（fake agent 已收到 session/prompt）再发信号，不靠定时赌时序。 */
  signalWhenFile?: string;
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
    if (opts.signal && opts.signalWhenFile) {
      const started = Date.now();
      const poll = setInterval(() => {
        if (!fs.existsSync(opts.signalWhenFile!)) {
          if (Date.now() - started < 20000) return;
          clearInterval(poll); // 等不到就按超时处理，由下方断言报错
          child.kill(opts.signal!);
          return;
        }
        clearInterval(poll);
        child.kill(opts.signal!);
      }, 20);
      cleanups.push(() => clearInterval(poll));
    } else if (opts.signal) {
      const timer = setTimeout(() => child.kill(opts.signal!), opts.signalAfterMs ?? 400);
      cleanups.push(() => clearTimeout(timer));
    }
    const guard = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.on('exit', (code) => { clearTimeout(guard); resolve({ code, stdout, stderr }); });
  });
}

const diagnostics = (stderr: string): Array<Record<string, unknown>> =>
  stderr.split('\n').filter(l => l.startsWith('[agy-acp] ')).map(l => JSON.parse(l.slice('[agy-acp] '.length)));

// Every case spawns a real runner + a real fake-ACP child, so wall time is
// dominated by process startup. The 5s default is not enough on a loaded box
// and produced flaky timeouts; raise it without touching any assertion.
describe('acp runner', { timeout: 30_000, hookTimeout: 30_000 }, () => {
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

  it('logs agent message chunks to stderr so the panel can show a live transcript', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'success') });
    expect(r.code).toBe(0);
    const messages = diagnostics(r.stderr).filter(d => d.phase === 'message');
    expect(messages.map(m => m.text)).toEqual(['ALL DONE']);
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
    const bridge = await startBridge(() => ({ decision: 'allow' }));
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission'), bridge });
    expect(r.code).toBe(0);
    expect(bridge.requests).toHaveLength(1);
    expect(bridge.requests[0]).toMatchObject({ kind: 'permission', token: 'test-token', cwd: fs.realpathSync(cwd) });
    expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf8')).toBe('written');
    expect(diagnostics(r.stderr).find(d => d.phase === 'permission')?.decision).toBe('allow');
  });

  it('honours a deny answer and never writes the file', async () => {
    const cwd = workspace();
    const bridge = await startBridge(() => ({ decision: 'deny' }));
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission'), bridge });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
    expect(diagnostics(r.stderr).find(d => d.phase === 'permission')?.decision).toBe('deny');
  });

  it('fails the run when no approval bridge is reachable, so the caller can fall back', async () => {
    const cwd = workspace();
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission') });
    // Never widen access without Desktop: the write must not happen.
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
    const entries = diagnostics(r.stderr);
    expect(entries.find(d => d.phase === 'permission')?.decision).toBe('unavailable');
    // A missing bridge is infrastructure failure, not a normal completion:
    // report it as a failure so the workflow re-runs the task on a Pi child.
    expect(r.code).not.toBe(0);
    expect(entries.some(d => d.phase === 'permission-bridge-unavailable')).toBe(true);
    expect(r.stdout.trim()).toBe('');
  });

  it('keeps an explicit user denial as a normal completion (no fallback)', async () => {
    const cwd = workspace();
    const bridge = await startBridge(() => ({ decision: 'deny' }));
    const r = await runRunner({ cwd, bin: fakeBinary(cwd, 'permission'), bridge });
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
  });

  it('cancels the agent session when the runner is stopped', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const ready = path.join(cwd, 'ready');
    // 会话已建立（agent 已收到 session/prompt）后才停止：确定性落在「有 session 可取消」窗口。
    // 旧写法固定 600ms 后发信号，负载下握手未完成 → 无 session 可取消，断言时红时绿。
    const r = await runRunner({
      cwd, bin: fakeBinary(cwd, 'hang', trace, ready), timeoutMs: 20000, signal: 'SIGTERM', signalWhenFile: ready,
    });
    expect(r.code).not.toBe(0);
    const entries = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(entries.filter(e => e.in?.method).map(e => e.in.method)).toContain('session/cancel');
    expect(entries.some(e => e.signal === 'SIGTERM')).toBe(true);
  });

  // 握手完成前点停止：此时还没有 session，无从发送 session/cancel。正确契约是：
  // 不进入 session/prompt（不启动任何工作）、非零退出、agent 进程树被清理。
  // slow-new 让 session/new 延迟 1500ms 应答，300ms 处发停止即可确定性复现该窗口。
  it('stopped before the handshake completes never starts a prompt', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const r = await runRunner({
      cwd, bin: fakeBinary(cwd, 'slow-new', trace), timeoutMs: 20000, signal: 'SIGTERM', signalAfterMs: 300,
    });
    expect(r.code).not.toBe(0);
    const methods = fs.existsSync(trace)
      ? fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.in?.method).map(e => e.in.method)
      : [];
    expect(methods).not.toContain('session/prompt');
    expect(diagnostics(r.stderr).some(d => d.phase === 'cancelled' && d.signal === 'SIGTERM')).toBe(true);
  });

  // 取消通知必须先于终止信号被 agent 处理。真实 agent 在跑工具调用时事件循环被占用，
  // stdin 里的 session/cancel 读不到；旧实现写完 cancel 立刻 SIGTERM，agent 还没读到那一行就被杀，
  // 来不及做自己的清理（取消子任务/释放资源）。FAKE_ACP_BUSY_MS=300 确定性复现该竞态。
  it('lets the agent process session/cancel before it is terminated', async () => {
    const cwd = workspace();
    const trace = path.join(cwd, 'trace.jsonl');
    const ready = path.join(cwd, 'ready');
    const r = await runRunner({
      cwd, bin: fakeBinary(cwd, 'hang', trace, ready, { FAKE_ACP_BUSY_MS: '300' }), timeoutMs: 20000,
      signal: 'SIGTERM', signalWhenFile: ready,
    });
    expect(r.code).not.toBe(0);
    const entries = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(entries.filter(e => e.in?.method).map(e => e.in.method)).toContain('session/cancel');
    // agent 是先处理了取消、之后才收到终止信号
    const cancelAt = entries.findIndex(e => e.in?.method === 'session/cancel');
    const sigAt = entries.findIndex(e => e.signal === 'SIGTERM');
    expect(sigAt).toBeGreaterThan(cancelAt);
  });
});
