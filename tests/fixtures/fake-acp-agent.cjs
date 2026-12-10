#!/usr/bin/env node
/**
 * Fake ACP agent used by the runner tests. No network, no credentials.
 * Behaviour is selected by FAKE_ACP_MODE so each test can drive one path.
 */
'use strict';

const readline = require('node:readline');
const fs = require('node:fs');

const mode = process.env.FAKE_ACP_MODE || 'success';
const trace = process.env.FAKE_ACP_TRACE;
// ready 标记：会话已建立且收到 prompt 的确定性信号（替代“跑 N 毫秒后假设握手已完成”）
const readyFile = process.env.FAKE_ACP_READY;
const log = (entry) => { if (trace) fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`); };
const send = (msg) => { log({ out: msg }); process.stdout.write(`${JSON.stringify(msg)}\n`); };

let sessionId = 'fake-session';
let nextId = 1000;
const pending = new Map();

const request = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});

const lines = readline.createInterface({ input: process.stdin });
// FAKE_ACP_BUSY_MS：收到 session/prompt 后同步忙等 N 毫秒，模拟 agent 正在执行工具调用
// （事件循环被占用，stdin 里的 session/cancel 读不到）——确定性复现“写完 cancel 就 SIGTERM”的竞态。
const busyMs = Number(process.env.FAKE_ACP_BUSY_MS || 0);
lines.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  log({ in: msg });

  if (msg.id !== undefined && pending.has(msg.id)) {
    const resolve = pending.get(msg.id);
    pending.delete(msg.id);
    resolve(msg.result ?? msg.error);
    return;
  }

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'fake-acp', version: '0' } } });
    return;
  }
  if (msg.method === 'session/new') {
    if (mode === 'auth-required') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    if (mode === 'session-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'workspace unavailable' } });
      return;
    }
    // slow-new：握手未完成的时间窗（冷启动/高负载下 session/new 往返较慢），
    // 用于确定性复现「握手完成前用户点停止」。
    if (mode === 'slow-new') {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } }), 1500);
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === 'session/cancel') {
    log({ cancelled: true });
    return;
  }
  if (msg.method === 'session/prompt') {
    if (mode === 'hang') {
      if (readyFile) fs.writeFileSync(readyFile, String(process.pid));
      if (busyMs > 0) { const until = Date.now() + busyMs; while (Date.now() < until) { /* busy: agent is running a tool */ } }
      return; // never answer: drives the timeout path
    }
    if (mode === 'prompt-error') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'tool exploded' } });
      return;
    }
    if (mode === 'permission' || mode === 'permission-denied') {
      const answer = await request('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc1', title: 'Write file', kind: 'edit', locations: [{ path: `${process.cwd()}/out.txt` }] },
        options: [
          { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const chosen = answer?.outcome?.optionId;
      log({ permissionAnswer: answer });
      if (chosen !== 'once') {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
        return;
      }
      fs.writeFileSync(`${process.cwd()}/out.txt`, 'written');
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Write file', kind: 'edit', status: 'completed' } },
    });
    const answerText = mode === 'refusal' ? 'I cannot help with that.' : 'ALL DONE';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answerText } } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: mode === 'refusal' ? 'refusal' : 'end_turn' } });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } });
  }
});

process.on('SIGTERM', () => { log({ signal: 'SIGTERM' }); process.exit(0); });
