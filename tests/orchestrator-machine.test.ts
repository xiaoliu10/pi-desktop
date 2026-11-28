import { describe, expect, it } from 'vitest';
import { OrchestratorMachine, PLAN_TOOL_NAME } from '../src/main/pi/orchestrator';

/**
 * Orchestrator 状态机是纯逻辑：输入 pi 事件（结算、工具调用）与用户动作，
 * 输出下一阶段与要做的模型切换。这里不碰 pi 进程。
 */
describe('OrchestratorMachine', () => {
  const pair = { planner: { provider: 'p', modelId: 'a' }, executor: { provider: 'p', modelId: 'b' }, reworkLimit: 2 };

  it('first user send always starts with the planner', () => {
    const m = new OrchestratorMachine(pair);
    const t = m.begin('t1');
    expect(t.phase).toBe('planning');
    expect(m.modelFor(t)).toEqual(pair.planner);
  });

  it('planner turn without a checklist = pure Q&A: task done, executor never starts', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    const next = m.onSettled('t1', { planToolCalls: 0 });
    expect(next.phase).toBe('done');
    expect(next.handoffs.map(h => h.reason)).toEqual(['no-plan']);
    expect(next.handoffs.every(h => h.to !== 'executor')).toBe(true);
  });

  it('planner writes checklist → hand off to executor; executor settles → planner reviews; unchanged plan → done', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    const dispatch = m.onSettled('t1', { planToolCalls: 1 });
    expect(dispatch.phase).toBe('executing');
    expect(dispatch.activeRole).toBe('executor');
    expect(m.modelFor(dispatch)).toEqual(pair.executor);
    expect(dispatch.planRevision).toBe(1);

    const review = m.onSettled('t1', { planToolCalls: 0 });
    expect(review.phase).toBe('reviewing');
    expect(review.activeRole).toBe('planner');
    expect(review.handoffs.at(-1)?.reason).toBe('executor-done');

    const done = m.onSettled('t1', { planToolCalls: 0 });
    expect(done.phase).toBe('done');
    expect(done.handoffs.at(-1)?.reason).toBe('plan-unchanged');
  });

  it('planner revises plan during review → executor again; rework limit stops with blocked', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    m.onSettled('t1', { planToolCalls: 1 });   // → executing (rev 1)
    m.onSettled('t1', { planToolCalls: 0 });   // → reviewing
    const again = m.onSettled('t1', { planToolCalls: 2 }); // 复核时改了清单 → rev 2 → executing
    expect(again.phase).toBe('executing');
    expect(again.planRevision).toBe(2);
    expect(again.reworks).toBe(1);
    m.onSettled('t1', { planToolCalls: 0 });   // → reviewing
    const third = m.onSettled('t1', { planToolCalls: 1 }); // rework 2
    expect(third.phase).toBe('executing');
    expect(third.reworks).toBe(2);
    m.onSettled('t1', { planToolCalls: 0 });
    const blocked = m.onSettled('t1', { planToolCalls: 1 }); // 第 3 次返工 → 上限
    expect(blocked.phase).toBe('blocked');
    expect(blocked.handoffs.at(-1)?.reason).toBe('rework-exhausted');
  });

  it('ignore settled events for unknown or finished tasks (no duplicate handoff)', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    m.onSettled('t1', { planToolCalls: 0 }); // done
    const again = m.onSettled('t1', { planToolCalls: 5 });
    expect(again.phase).toBe('done');
    expect(again.handoffs).toHaveLength(1);
    expect(m.onSettled('nope', { planToolCalls: 1 })).toBeUndefined();
  });

  it('cancel is terminal and wins over any pending settled event', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    const c = m.cancel('t1');
    expect(c.phase).toBe('cancelled');
    expect(m.onSettled('t1', { planToolCalls: 1 })?.phase).toBe('cancelled');
  });

  it('new user send after done starts a fresh task in the same session', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    m.onSettled('t1', { planToolCalls: 0 });
    const t2 = m.begin('t2');
    expect(t2.phase).toBe('planning');
    expect(t2.taskId).toBe('t2');
  });

  it('plan tool name is the shared desktop_update_plan tool', () => {
    expect(PLAN_TOOL_NAME).toBe('desktop_update_plan');
  });
});
