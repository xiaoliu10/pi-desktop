// 外部 runner 子代理（本机 Antigravity over ACP）没有 pi 会话文件，
// 面板必须投影它留存的 runner 日志，而不是显示空子会话。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { subagentChildTranscript } from '../src/main/pi/official-subagent';
import { childExternalLogPointer } from '../src/main/pi/subagent-snapshots';
import type { PiHistory } from '../src/main/pi/session-index';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));

function makeHistory(sessionPath: string, branch: any[] = []): PiHistory {
  return { session: { path: sessionPath }, branch, entries: branch } as unknown as PiHistory;
}

describe('external runner child log projection', () => {
  let tempBase: string, root: string, agentDir: string, savedEnv: string | undefined;
  const now = Date.now();
  const sessionKey = 'b'.repeat(64);
  const callId = 'call-agy1';
  const wfRunId = 'dddddddd-3333-4333-8333-000000000001';
  const childRunId = 'eeeeeeee-4444-4444-8444-000000000002';

  beforeEach(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-log-test-'));
    root = path.join(tempBase, 'async-subagent-runs');
    agentDir = path.join(tempBase, 'agent');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    savedEnv = process.env.PI_SUBAGENTS_TEMP_ROOT;
    process.env.PI_SUBAGENTS_TEMP_ROOT = tempBase;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.PI_SUBAGENTS_TEMP_ROOT; else process.env.PI_SUBAGENTS_TEMP_ROOT = savedEnv;
    try { fs.rmSync(tempBase, { recursive: true, force: true }); } catch { /* gone */ }
  });

  const parentDir = () => path.join(tempBase, 'parent');
  const parentPath = () => path.join(parentDir(), 'parent.jsonl');
  const writeStatus = (runId: string, status: Record<string, unknown>) => {
    const dir = path.join(root, runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status));
    return dir;
  };

  function fixture(logLines?: string[]) {
    fs.mkdirSync(parentDir(), { recursive: true });
    fs.writeFileSync(parentPath(), '');
    const workflowChildren = {
      version: 1, parentToolCallId: callId, workflowRunId: wfRunId, inventoryComplete: true, workflowState: 'completed',
      children: [{ childId: 'agy', runId: childRunId, agent: 'agy-headless', state: 'completed' }],
    };
    writeStatus(wfRunId, {
      runId: wfRunId, toolCallId: callId, sessionId: parentPath(), mode: 'workflow', state: 'completed',
      startedAt: now - 10000, lastUpdate: now - 500, workflowChildren,
    });
    const childDir = writeStatus(childRunId, {
      runId: childRunId, toolCallId: 'ct-agy', sessionId: parentPath(), mode: 'single', state: 'complete',
      startedAt: now - 9000, lastUpdate: now - 400, parentWorkflowRunId: wfRunId, workflowKey: 'agy',
      steps: [{ index: 0, agent: 'agy-headless', status: 'complete' }],
    });
    if (logLines) fs.writeFileSync(path.join(childDir, 'external-0.stderr.log'), logLines.join('\n'));
    const details = {
      mode: 'workflow', runId: wfRunId, asyncId: wfRunId, asyncDir: path.join(root, wfRunId), results: [],
      workflowChildren: { ...workflowChildren, inventoryComplete: false, children: [] },
    };
    const toolCall = { type: 'message', id: 'm1', message: { role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'subagent', arguments: { workflow: '/ext/f.js' } }] }, timestamp: new Date().toISOString() };
    const toolResult = { type: 'message', id: 'm2', message: { role: 'toolResult', toolCallId: callId, toolName: 'subagent', content: [], details } };
    const history = makeHistory(parentPath(), [toolCall, toolResult]);
    const index = { subagentHistory: () => history } as any;
    return { history, index, childDir };
  }

  const diag = (payload: Record<string, unknown>) => `[agy-acp] ${JSON.stringify(payload)}`;

  it('projects runner progress, permission decisions and the terminal phase', async () => {
    const { index } = fixture([
      diag({ phase: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write file', status: 'completed' } }),
      diag({ phase: 'permission', decision: 'allow', toolCallId: 't1' }),
      diag({ phase: 'done', stopReason: 'end_turn' }),
      'unrelated stderr noise',
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy');
    expect('error' in result).toBe(false);
    const texts = (result as any).messages.map((m: any) => m.content[0].text);
    expect(texts).toEqual([
      '· Write file（completed）',
      '· 权限审批：已允许本次',
      '· 回合结束（end_turn）',
    ]);
  });

  it('projects a real captured agy run (smoke log) without breaking on real update kinds', async () => {
    // 以下事件行逐字取自 2026-12-03 真实 agy 冒烟（1+1 任务）的 runner stderr 日志。
    // 真实 agy 会发 available_commands_update / usage_update / session_info_update
    // 等测试合成时想不到的 update 类型——投影必须忽略未知类型、只保留可读进度。
    const { index } = fixture([
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"available_commands_update"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"usage_update"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"session_info_update","title":"Math Problem 1+1 Equals"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"agent_message_chunk"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"usage_update"}}',
      '[agy-acp] {"phase":"done","stopReason":"end_turn"}',
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    expect('error' in result).toBe(false);
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts).toEqual(['· 回合结束（end_turn）']);
  });

  it('projects a real mid-run snapshot: streamed text visible, thought chunks ignored, no terminal event', async () => {
    // 以下事件行逐字取自 2026-12-03 真实 agy 后台运行中段的 runner stderr 快照
    // （/tmp/agy-smoke-proof/panel4-mid-snapshot.log，抓取时 pi 会话仍在运行、任务未完成）。
    // 真实运行还会发 agent_thought_chunk 等合成 fixture 想不到的 update 类型；
    // 运行中面板必须已能看到流式文本，且不出现「回合结束」。
    const { index } = fixture([
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"available_commands_update"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"usage_update"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"session_info_update","title":"Count From 1 To 2000"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"agent_thought_chunk"}}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"agent_thought_chunk"}}',
      '[agy-acp] {"phase":"message","text":"1\\n2\\n3\\n"}',
      '[agy-acp] {"phase":"update","update":{"sessionUpdate":"agent_message_chunk"}}',
      '[agy-acp] {"phase":"message","text":"4\\n5\\n6\\n7\\n8\\n9\\n10\\n11\\n12\\n13\\n"}',
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    expect('error' in result).toBe(false);
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts).toEqual(['1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n']);
    expect(texts.some(t => t.includes('回合结束'))).toBe(false);
  });

  it('merges streamed message chunks into one live transcript entry with the final answer', async () => {
    // 审计指出：runner 把答案写 stdout，面板日志投影丢弃 agent_message_chunk，
    // 运行期间面板看不到任何转录文本、完成后也看不到最终答案。message 条目必须聚合成流式文本。
    const { index } = fixture([
      diag({ phase: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', status: 'completed' } }),
      diag({ phase: 'message', text: '正在计算 ' }),
      diag({ phase: 'message', text: '1+1' }),
      diag({ phase: 'message', text: ' = 2' }),
      diag({ phase: 'done', stopReason: 'end_turn' }),
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    expect('error' in result).toBe(false);
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts).toEqual(['· Read file（completed）', '正在计算 1+1 = 2', '· 回合结束（end_turn）']);
  });

  it('shows a denied permission and a failure reason verbatim', async () => {
    const { index } = fixture([
      diag({ phase: 'permission', decision: 'deny' }),
      diag({ phase: 'session', error: 'Authentication required' }),
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts[0]).toContain('已拒绝');
    expect(texts[1]).toContain('Authentication required');
  });

  it('reports timeout and cancellation without inventing progress', async () => {
    const { index } = fixture([diag({ phase: 'timeout', timeoutMs: 700 }), diag({ phase: 'cancelled', signal: 'SIGTERM' })]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts[0]).toContain('超时');
    expect(texts[1]).toContain('取消');
  });

  it('explains a missing approval bridge as a fallback-bound failure', async () => {
    const { index } = fixture([
      diag({ phase: 'permission', decision: 'unavailable', toolCallId: 't9' }),
      diag({ phase: 'permission-bridge-unavailable' }),
    ]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, 'call-agy1', 'agy') as any;
    const texts = result.messages.map((m: any) => m.content[0].text);
    expect(texts[0]).toContain('审批不可用，已按拒绝处理');
    expect(texts[1]).toContain('审批桥不可用');
    expect(texts[1]).toContain('回退');
  });

  it('keeps the original error when no external log exists', async () => {
    const { index } = fixture();
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy');
    expect('error' in result).toBe(true);
  });

  it('ignores malformed and unknown log entries', async () => {
    const { index } = fixture(['[agy-acp] not json', diag({ phase: 'mystery' }), diag({ phase: 'update', update: { sessionUpdate: 'plan' } })]);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    expect(result.messages).toEqual([]);
  });

  it('projects diagnostics produced by a real runner process, not only hand-written lines', async () => {
    // 真实跑一遍 runner（假 agy success 模式），把它的真实 stderr 落盘成 external 日志，
    // 再走投影：证明 runner 的 diag() 输出格式与面板解析契约端到端一致。
    const { spawn } = await import('node:child_process');
    const runnerPath = path.resolve(here, '..', 'extensions', 'desktop-agy', 'acp-runner.cjs');
    const fakeAgent = path.resolve(here, 'fixtures', 'fake-acp-agent.cjs');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-realpipe-'));
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-realbin-'));
    const shim = path.join(binDir, 'agy');
    fs.writeFileSync(shim, `#!/bin/sh\nexec env FAKE_ACP_MODE=success "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });
    const stderr = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [runnerPath], {
        cwd: work,
        env: { PATH: '/usr/bin:/bin', PI_DESKTOP_AGY_BIN: shim, PI_DESKTOP_AGY_TIMEOUT_MS: '20000' },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let out = '';
      child.stderr.on('data', c => { out += c.toString(); });
      child.on('error', reject);
      child.on('exit', () => resolve(out));
      child.stdin.end('create out.txt');
    });
    expect(stderr).toContain('[agy-acp]');
    const { index, childDir } = fixture();
    fs.writeFileSync(path.join(childDir, 'external-0.stderr.log'), stderr);
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy') as any;
    const texts = result.messages.map((m: any) => m.content[0].text);
    // 真实 runner 至少产出工具进度与回合结束两个可投影阶段。
    expect(texts.some((t: string) => t.includes('completed'))).toBe(true);
    expect(texts.some((t: string) => t.includes('回合结束'))).toBe(true);
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it('refuses a log outside the trusted async root', async () => {
    const { history, childDir } = fixture([diag({ phase: 'done', stopReason: 'end_turn' })]);
    const outside = path.join(tempBase, 'outside.log');
    fs.writeFileSync(outside, diag({ phase: 'done', stopReason: 'end_turn' }));
    fs.rmSync(path.join(childDir, 'external-0.stderr.log'));
    fs.symlinkSync(outside, path.join(childDir, 'external-0.stderr.log'));
    const pointer = await childExternalLogPointer(history, [], callId, 'agy', root, Date.now());
    // The pointer resolves inside the root, but the symlinked target must not be read.
    expect(pointer).toBe(path.join(childDir, 'external-0.stderr.log'));
    const index = { subagentHistory: () => history } as any;
    const result = await subagentChildTranscript(agentDir, sessionKey, index, callId, 'agy');
    expect('error' in result).toBe(true);
  });
});
