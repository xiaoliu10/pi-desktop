import { describe, expect, it } from 'vitest';
import type { PiEntry } from '../src/shared/pi';
import { OrchestratorMachine } from '../src/main/pi/orchestrator';
import { sentConversationMessages } from '../src/renderer/pi/adapter';
import { executionTurns } from '../src/renderer/replica/chat/execution';
import { buildOrchestratorTimeline } from '../src/renderer/replica/chat/orchestrator-timeline';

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
    expect(buildOrchestratorTimeline(messages(user(verbatim)))).toEqual([]);
  });

  it('跳过损坏或其他扩展的标记', () => {
    const branch = messages(marker('T', 'x', 1), marker('', 'planner', 1), marker('T', 'planner', -1),
      { ...marker('T', 'planner', 1), customType: 'desktop-retry-continuation' });
    expect(branch).toEqual([]);
  });

  it('历史记录按角色和版本重建已知阶段，分页中段只显示已见交接', () => {
    const data = messages(marker('T1', 'planner', 2), user('第二条任务'), marker('T2', 'executor', 1), marker('T2', 'planner', 1), marker('T2', 'executor', 2));
    const tasks = buildOrchestratorTimeline(data);
    expect(tasks.map(t => t.source)).toEqual(['history', 'history']);
    expect(tasks.map(t => t.steps.map(s => [s.phase, s.revision]))).toEqual([
      [['reviewing', 2]], [['planning', 0], ['executing', 1], ['reviewing', 1], ['executing', 2]],
    ]);
  });
});

describe('Orchestrator 实时与历史任务', () => {
  const machine = () => new OrchestratorMachine({ planner: { provider: 'p', modelId: 'a' }, executor: { provider: 'p', modelId: 'b' }, reworkLimit: 1 });
  it('本轮已落盘标记与实时状态合并，重连前同 taskId 的交接留在历史任务', () => {
    const m = machine(); const live = m.begin('T');
    const old = marker('T', 'executor', 1, live.startedAt - 10000);
    const previous = messages(user('旧任务'), old);
    expect(buildOrchestratorTimeline(previous, live).map(t => t.source)).toEqual(['history', 'live']);
    for (const count of [1, 0, 1, 0, 0]) m.onSettled('T', { planToolCalls: count });
    const tasks = buildOrchestratorTimeline(messages(user('旧任务'), old, user('本轮'), marker('T', 'executor', 1, live.startedAt + 10)), live);
    expect(tasks.map(t => t.source)).toEqual(['history', 'live']);
    expect(tasks[1].steps.map(s => [s.phase, s.revision])).toEqual([
      ['planning', 0], ['executing', 1], ['reviewing', 1], ['executing', 2], ['reviewing', 2], ['done', 2],
    ]);
  });
  it('交接期间插入普通用户输入，已有交接仍归属同一实时任务', () => {
    const m = machine(); const live = m.begin('T'); m.onSettled('T', { planToolCalls: 1 });
    const data = messages(user('任务'), marker('T', 'executor', 1, live.startedAt + 1), user('补充说明'));
    expect(buildOrchestratorTimeline(data, live).map(t => t.source)).toEqual(['live']);
  });
  it('纯问答、主动停止、接管后卡死各有终态，即使历史尚未到达', () => {
    const m = machine(); const qa = m.begin('QA'); m.onSettled('QA', { planToolCalls: 0 });
    const stopped = m.begin('stop'); m.cancel('stop');
    const taken = m.begin('taken'); for (const count of [1, 0, 1, 0, 1]) m.onSettled('taken', { planToolCalls: count });
    // 返工耗尽不再是终态：进入规划者接管
    expect(taken.phase).toBe('diagnosing');
    expect(buildOrchestratorTimeline([], taken)[0].steps.at(-1)?.phase).toBe('diagnosing');
    // 接管回合内继续反复改清单，撞护栏后才 blocked
    m.recordTakeoverTurn('taken', { planToolCalls: 2 });
    m.recordTakeoverTurn('taken', { planToolCalls: 1 });
    const stalled = m.recordTakeoverTurn('taken', { planToolCalls: 1 });
    expect(stalled.phase).toBe('blocked');
    expect([qa, stopped, stalled].map(live => buildOrchestratorTimeline([], live)[0].steps.at(-1)?.phase)).toEqual(['done', 'cancelled', 'blocked']);
  });
  it('接管后规划者停止修订即完成，时间线收口为 done', () => {
    const m = machine(); const live = m.begin('T'); for (const count of [1, 0, 1, 0, 1]) m.onSettled('T', { planToolCalls: count });
    expect(live.phase).toBe('diagnosing');
    const done = m.recordTakeoverTurn('T', { planToolCalls: 0 });
    expect(done.phase).toBe('done');
    expect(buildOrchestratorTimeline([], done)[0].steps.at(-1)?.phase).toBe('done');
  });
});


describe('Orchestrator 接管交接的历史投影', () => {
  it('把 planner-takeover / takeover-* 原因映射到正确阶段', () => {
    const m = new OrchestratorMachine({ planner: { provider: 'p', modelId: 'a' }, executor: { provider: 'p', modelId: 'b' }, reworkLimit: 0 });
    const live = m.begin('T');
    for (const count of [1, 0, 1]) m.onSettled('T', { planToolCalls: count });
    // reworkLimit 0 → 第一次复核修订即接管
    expect(live.phase).toBe('diagnosing');
    let tasks = buildOrchestratorTimeline(messages(marker('T', 'planner', 1)), live);
    expect(tasks.at(-1)!.steps.at(-1)?.phase).toBe('diagnosing');
    // 接管收口
    const done = m.recordTakeoverTurn('T', { planToolCalls: 0 });
    expect(done.handoffs.at(-1)?.reason).toBe('takeover-accepted');
    tasks = buildOrchestratorTimeline(messages(marker('T', 'planner', 1)), done);
    expect(tasks.at(-1)!.steps.at(-1)?.phase).toBe('done');
  });
});
