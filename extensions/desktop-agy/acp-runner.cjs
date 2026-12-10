#!/usr/bin/env node
/**
 * Desktop → Antigravity ACP runner.
 *
 * Spawned by pi-subagents as an `external-cli` agent command. The combined
 * agent instructions + task arrive on stdin; the final answer goes to stdout;
 * progress and diagnostics go to stderr (pi-subagents retains both logs).
 *
 * Compliance: this process only speaks the public ACP protocol to the stock
 * `agy acp` binary. It never starts a login flow, never reads credentials,
 * never rewrites endpoints and never pools accounts. An authentication error
 * is reported as a plain startup failure so the caller can fall back.
 *
 * Permission requests are forwarded to Desktop over a loopback unix socket;
 * Desktop applies the session access mode and its approval UI. Without a
 * reachable bridge the runner fails closed instead of widening access.
 */
'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');
const readline = require('node:readline');

const EXIT = { unavailable: 10, startup: 11, prompt: 12, timeout: 13 };
const BIN = process.env.PI_DESKTOP_AGY_BIN || 'agy';
const TIMEOUT_MS = Number(process.env.PI_DESKTOP_AGY_TIMEOUT_MS || 0) || 0;
const SOCKET = process.env.PI_DESKTOP_AGY_BRIDGE || '';
const TOKEN = process.env.PI_DESKTOP_AGY_TOKEN || '';
const CWD = process.cwd();

const diag = (payload) => {
  process.stderr.write(`[agy-acp] ${JSON.stringify(payload)}\n`);
};

const POSIX = process.platform !== 'win32';
// 终止整棵进程树：只杀直接子进程会让 agent 自己拉起的孙进程存活成孤儿。
// POSIX：子进程以独立进程组启动（detached），对负 pid 发信号整组终止；
// Windows：taskkill /T 按进程树终止。两条路径都必须覆盖孙进程。
const killTree = (signal) => {
  if (!child?.pid) return;
  if (POSIX) {
    try { process.kill(-child.pid, signal); return; } catch { /* group gone */ }
    try { child.kill(signal); } catch { /* already gone */ }
  } else {
    const { spawn: winSpawn } = require('node:child_process');
    try { winSpawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  }
};

let child;
let settled = false;
// 发过 session/cancel 的路径给 agent 一个宽限期：写完取消通知就立刻 SIGTERM 时，
// agent 可能正在执行工具调用（事件循环被占用），还没读到那一行就被杀，来不及做自己的
// 清理（取消子任务/释放资源）。宽限期上限内先让它处理取消，SIGKILL 硬兜底不变。
const CANCEL_GRACE_MS = 400;
const finish = (code, payload, graceMs = 0) => {
  if (settled) return;
  settled = true;
  if (payload) diag(payload);
  if (graceMs > 0) {
    setTimeout(() => killTree('SIGTERM'), graceMs).unref();
    setTimeout(() => killTree('SIGKILL'), graceMs + 200).unref();
    // 不 unref：这个 timer 擑住事件循环直到按指定退出码退出（否则 handle 全 unref 后 Node 自然退出 code 0）。
    setTimeout(() => process.exit(code), graceMs + 1500);
    return;
  }
  killTree('SIGTERM');
  // Give the agent a moment to exit, then make sure nothing is left behind.
  setTimeout(() => killTree('SIGKILL'), 200).unref();
  setTimeout(() => process.exit(code), 1500);
};

function askDesktop(kind, payload) {
  return new Promise((resolve) => {
    if (!SOCKET) return resolve(undefined);
    const socket = net.createConnection(SOCKET);
    let buffer = '';
    const done = (value) => {
      try { socket.destroy(); } catch { /* closed */ }
      resolve(value);
    };
    socket.setTimeout(120000, () => done(undefined));
    socket.on('error', () => done(undefined));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ token: TOKEN, kind, cwd: CWD, modeFile: process.env.PI_DESKTOP_MODE_FILE || '', ...payload })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      try { done(JSON.parse(buffer.slice(0, index))); } catch { done(undefined); }
    });
  });
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const task = await readStdin();
  if (!task) return finish(EXIT.prompt, { phase: 'prompt', error: 'empty task' });

  child = spawn(BIN, ['acp'], { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX });
  child.stderr.on('data', (chunk) => {
    // Keep agent diagnostics, but never echo credential material into our log.
    const text = chunk.toString('utf8').trimEnd();
    if (text) diag({ phase: 'agent-stderr', text: text.slice(0, 2000) });
  });
  child.on('error', (error) => {
    finish(error && error.code === 'ENOENT' ? EXIT.unavailable : EXIT.startup, {
      phase: 'spawn',
      errorCode: error?.code,
      error: String(error?.message || error),
    });
  });
  child.on('exit', (code, signal) => {
    if (!settled) finish(EXIT.startup, { phase: 'exit', code, signal });
  });

  let nextId = 1;
  const pending = new Map();
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const reply = (id, result) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  let sessionId;
  let text = '';
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message || 'ACP error'), { acpCode: msg.error.code }));
      else waiter.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      void (async () => {
        const answer = await askDesktop('permission', { request: msg.params });
        const options = msg.params?.options ?? [];
        // Only an explicit allow from Desktop grants access. An explicit deny is
        // the user's decision: reject this call and keep going. A missing
        // bridge, a timeout or an unknown answer is infrastructure failure --
        // fail closed AND report it, so the caller re-runs the task on a Pi
        // child instead of surfacing a silently empty answer.
        const decision = answer?.decision === 'allow' ? 'allow' : answer?.decision === 'deny' ? 'deny' : 'unavailable';
        diag({ phase: 'permission', decision, toolCallId: msg.params?.toolCall?.toolCallId });
        if (decision === 'unavailable') {
          reply(msg.id, { outcome: { outcome: 'cancelled' } });
          finish(EXIT.startup, { phase: 'permission-bridge-unavailable' });
          return;
        }
        const wanted = decision === 'allow' ? 'allow_once' : 'reject_once';
        const option = options.find((o) => o.kind === wanted);
        if (!option) {
          reply(msg.id, { outcome: { outcome: 'cancelled' } });
          return;
        }
        reply(msg.id, { outcome: { outcome: 'selected', optionId: option.optionId } });
      })();
      return;
    }
    if (msg.method === 'session/update') {
      const update = msg.params?.update ?? {};
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        text += update.content.text;
        // 面板实时转录与最终答案的数据源：逐块落日志（单块限长防日志爆炸），
        // 投影端聚合成一条流式文本。只落文本本身，不落其他载荷。
        const chunk = String(update.content.text).slice(0, 2000);
        if (chunk) diag({ phase: 'message', text: chunk });
      }
      diag({ phase: 'update', update: { sessionUpdate: update.sessionUpdate, toolCallId: update.toolCallId, title: update.title, kind: update.kind, status: update.status } });
      return;
    }
    if (msg.id !== undefined && msg.method) {
      // Unsupported client-side request: answer explicitly rather than hang.
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported by desktop agy runner' } })}\n`);
    }
  });

  const timer = TIMEOUT_MS > 0
    ? setTimeout(() => {
      const cancelled = Boolean(sessionId);
      if (sessionId) { try { notify('session/cancel', { sessionId }); } catch { /* closing */ } }
      finish(EXIT.timeout, { phase: 'timeout', timeoutMs: TIMEOUT_MS }, cancelled ? CANCEL_GRACE_MS : 0);
    }, TIMEOUT_MS)
    : undefined;

  const stop = (signal) => {
    const cancelled = Boolean(sessionId);
    if (sessionId) { try { notify('session/cancel', { sessionId }); } catch { /* closing */ } }
    diag({ phase: 'cancelled', signal });
    finish(EXIT.startup, { phase: 'cancelled', signal }, cancelled ? CANCEL_GRACE_MS : 0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  try {
    await send('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const session = await send('session/new', { cwd: CWD, mcpServers: [] });
    sessionId = session?.sessionId;
    if (!sessionId) throw Object.assign(new Error('session/new returned no sessionId'), { phase: 'session' });
    const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: task }] });
    if (timer) clearTimeout(timer);
    const stopReason = result?.stopReason;
    diag({ phase: 'done', stopReason });
    process.stdout.write(text.trim() ? text : '');
    settled = true;
    killTree('SIGTERM');
    setTimeout(() => killTree('SIGKILL'), 200).unref();
    setTimeout(() => process.exit(0), 1500);
    setTimeout(() => process.exit(0), 2000);
  } catch (error) {
    if (timer) clearTimeout(timer);
    const phase = error?.phase || (sessionId ? 'prompt' : 'session');
    finish(phase === 'prompt' ? EXIT.prompt : EXIT.startup, {
      phase,
      errorCode: error?.acpCode,
      error: String(error?.message || error),
    });
  }
}

void main();
