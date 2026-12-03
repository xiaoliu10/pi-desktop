import { describe, expect, it } from 'vitest';
import type { PiEntry } from '../src/shared/pi';
import { sentConversationMessages } from '../src/renderer/pi/adapter';
import { executionTurns } from '../src/renderer/replica/chat/execution';

const verbatim = '[orchestrator-continue] 按计划执行；完成后停下等待复核。';
const messages = (...branch: PiEntry[]) => sentConversationMessages(branch, undefined, undefined, []);
const user = (text: string): PiEntry => ({ type: 'message', id: crypto.randomUUID(), message: { role: 'user', content: text } });
function marker(taskId: string, role: string, planRevision: number, at = Date.now()): PiEntry {
  return { type: 'custom_message', customType: 'desktop-orchestrator-continue', id: crypto.randomUUID(),
    timestamp: new Date(at).toISOString(), display: false, details: { taskId, role, planRevision }, content: verbatim };
}

describe('Orchestrator 续跑的历史投影', () => {
  it('用 customType 识别，普通用户输入和旧版同文记录均保留原文', () => {
    const data = messages(user(verbatim), marker('T', 'executor', 1), user('[orchestrator-continue] 自己输入'));
    expect(data.filter(m => m.role === 'user').map(m => m.parts[0])).toEqual([
      expect.objectContaining({ text: verbatim }), expect.objectContaining({ text: '[orchestrator-continue] 自己输入' }),
    ]);
    expect(data[1].orchestrator).toEqual({ taskId: 'T', role: 'executor', planRevision: 1 });
    expect(data[1].parts).toEqual([]);
    expect(executionTurns(data).map(t => t.role)).toEqual(['user', 'user']);
  });

  it('跳过损坏或其他扩展的标记', () => {
    const branch = messages(marker('T', 'x', 1), marker('', 'planner', 1), marker('T', 'planner', -1),
      { ...marker('T', 'planner', 1), customType: 'desktop-retry-continuation' });
    expect(branch).toEqual([]);
  });
});
