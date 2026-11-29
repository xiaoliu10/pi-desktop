import { expect, it, vi } from 'vitest';
import { sentConversationMessages, usePiStore } from '../src/renderer/pi/adapter';
import type { PiEvent, PiRun } from '../src/shared/pi';

it('实时 custom 消息没有 user 边界，后续用户发送完全相同的原文仍显示', async () => {
  let onEvent: ((e: PiEvent) => void) | undefined;
  const key = 'test-orchestrator';
  const run: PiRun = { key, generation: 'gen', cwd: '/synthetic', file: '/synthetic/session.jsonl', status: 'running', models: [], commands: [], pending: 0 };
  const content = '[orchestrator-continue] 按计划执行；完成后停下等待复核。';
  const branch = [{ type: 'message', id: 'original', message: { role: 'user', content: '任务' } }];
  vi.stubGlobal('window', { localPi: {
    onEvent: (fn: (e: PiEvent) => void) => { onEvent = fn; }, history: vi.fn().mockResolvedValue({ branch }),
    settingsSnapshot: async () => ({ preferences: {} }), environment: async () => ({ sessionDirs: [] }),
    sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
  } });
  vi.useFakeTimers();
  try {
    usePiStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    usePiStore.setState({ selectedKey: key, runs: [run], sends: [] });
    const sendEvent = (message: Record<string, unknown>) => onEvent!({ type: 'rpc', key, generation: run.generation, event: { type: 'message_start', message } });
    sendEvent({ role: 'custom', customType: 'desktop-orchestrator-continue', display: false, details: { taskId: 'T', role: 'executor', planRevision: 1 }, content });
    expect(usePiStore.getState().sends).toHaveLength(0);
    sendEvent({ role: 'user', content });
    const sends = usePiStore.getState().sends;
    expect(sends).toHaveLength(1);
    expect(sentConversationMessages(branch, undefined, undefined, sends).filter(m => m.role === 'user').map(m => m.parts[0])).toEqual([
      expect.objectContaining({ text: '任务' }), expect.objectContaining({ text: content }),
    ]);
  } finally { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
