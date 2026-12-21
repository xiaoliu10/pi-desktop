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

  it('review passed is not the end: the planner gets a concluding turn so the user sees an answer, not a review report', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    m.onSettled('t1', { planToolCalls: 1 });            // planning → executing
    m.onSettled('t1', { planToolCalls: 0 });            // executing → reviewing
    const concluding = m.onSettled('t1', { planToolCalls: 0 }); // review passed
    expect(concluding.phase).toBe('concluding');
    expect(concluding.activeRole).toBe('planner');
    expect(m.modelFor(concluding)).toEqual(pair.planner);
    expect(concluding.handoffs.at(-1)?.reason).toBe('review-passed');
    // 结论回合结束即收口；结论回合再写清单不算修订（不得回到 executing）
    const done = m.onSettled('t1', { planToolCalls: 1 });
    expect(done.phase).toBe('done');
    expect(done.handoffs.at(-1)?.reason).toBe('concluded');
    expect(done.handoffs.some(h => h.to === 'executor' && h.reason === 'plan-revised')).toBe(false);
  });

  it('planner declares the question answered (no work to delegate): task done without an executor or a review round', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    // 规划者既回答了问题，又顺手记了笔记（调用了清单工具）——旧行为会误派发执行者。
    const next = m.onSettled('t1', { planToolCalls: 1, answered: true });
    expect(next.phase).toBe('done');
    expect(next.handoffs.map(h => h.reason)).toEqual(['answered']);
    expect(next.handoffs.every(h => h.to !== 'executor')).toBe(true);
  });

  it('answered flag never overrides a real plan when the planner did not answer: still hands off', () => {
    const m = new OrchestratorMachine(pair);
    m.begin('t1');
    const next = m.onSettled('t1', { planToolCalls: 1, answered: false });
    expect(next.phase).toBe('executing');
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

    // 复核通过 → 规划者收口回合 → 结论回合后 done（R-plan-02：最后一条必须是回答）
    const concluding = m.onSettled('t1', { planToolCalls: 0 });
    expect(concluding.phase).toBe('concluding');
    expect(concluding.handoffs.at(-1)?.reason).toBe('review-passed');
    const done = m.onSettled('t1', { planToolCalls: 0 });
    expect(done.phase).toBe('done');
    expect(done.handoffs.at(-1)?.reason).toBe('concluded');
  });

  it('planner revises plan during review → executor again; exhausted rework enters planner takeover', () => {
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
    const taken = m.onSettled('t1', { planToolCalls: 1 }); // 第 3 次返工 → 上限 → 接管
    expect(taken.phase).toBe('diagnosing');
    expect(taken.handoffs.at(-1)?.reason).toBe('planner-takeover');
  });

  describe('planner takeover after rework exhaustion', () => {
    const exhaust = (m: OrchestratorMachine) => {
      m.begin('t1');
      m.onSettled('t1', { planToolCalls: 1 }); // planning → executing (rev 1)
      m.onSettled('t1', { planToolCalls: 0 }); // → reviewing
      m.onSettled('t1', { planToolCalls: 1 }); // revision → executing (rework 1, rev 2)
      m.onSettled('t1', { planToolCalls: 0 }); // → reviewing
      m.onSettled('t1', { planToolCalls: 1 }); // revision → executing (rework 2, rev 3)
      m.onSettled('t1', { planToolCalls: 0 }); // → reviewing
    };

    it('enters diagnosing with the planner instead of a terminal blocked state', () => {
      const m = new OrchestratorMachine(pair);
      exhaust(m);
      const taken = m.onSettled('t1', { planToolCalls: 1 }); // 复核再次改清单，但返工已耗尽
      expect(taken.phase).toBe('diagnosing');
      expect(taken.activeRole).toBe('planner');
      expect(m.modelFor(taken)).toEqual(pair.planner);
      expect(taken.handoffs.at(-1)?.reason).toBe('planner-takeover');
      // 接管阶段规划者需要写权限：只读判据必须放行
      expect(m.plannerReadOnly(taken)).toBe(false);
    });

    it('accepts the takeover result once the planner stops revising the checklist', () => {
      const m = new OrchestratorMachine(pair);
      exhaust(m);
      m.onSettled('t1', { planToolCalls: 1 });
      const done = m.recordTakeoverTurn('t1', { planToolCalls: 0 });
      expect(done.phase).toBe('done');
      expect(done.handoffs.at(-1)?.reason).toBe('takeover-accepted');
    });

    it('keeps diagnosing while the planner still revises the checklist, then blocks on the stall limit', () => {
      const m = new OrchestratorMachine(pair);
      exhaust(m);
      m.onSettled('t1', { planToolCalls: 1 });
      const first = m.recordTakeoverTurn('t1', { planToolCalls: 2 });
      expect(first.phase).toBe('diagnosing');
      const second = m.recordTakeoverTurn('t1', { planToolCalls: 1 });
      expect(second.phase).toBe('diagnosing');
      const stalled = m.recordTakeoverTurn('t1', { planToolCalls: 1 });
      expect(stalled.phase).toBe('blocked');
      expect(stalled.handoffs.at(-1)?.reason).toBe('takeover-stalled');
    });

    it('treats recordTakeoverTurn on unknown or terminal tasks as a no-op terminal answer', () => {
      const m = new OrchestratorMachine(pair);
      expect(m.recordTakeoverTurn('nope', { planToolCalls: 0 })).toBeUndefined();
      exhaust(m);
      m.onSettled('t1', { planToolCalls: 1 });
      const done = m.recordTakeoverTurn('t1', { planToolCalls: 0 });
      // 幂等：已收口后重复投递不产生新交接
      expect(m.recordTakeoverTurn('t1', { planToolCalls: 1 })).toEqual(done);
      expect(done.handoffs.filter(h => h.reason === 'takeover-accepted')).toHaveLength(1);
    });

    it('cancels an in-flight diagnosing task and keeps cancel terminal', () => {
      const m = new OrchestratorMachine(pair);
      exhaust(m);
      m.onSettled('t1', { planToolCalls: 1 });
      expect(m.cancel('t1').phase).toBe('cancelled');
      expect(m.onSettled('t1', { planToolCalls: 1 }).phase).toBe('cancelled');
    });

    it('a new user send cancels the unfinished diagnosing task', () => {
      const m = new OrchestratorMachine(pair);
      exhaust(m);
      m.onSettled('t1', { planToolCalls: 1 });
      const fresh = m.begin('t2');
      expect(fresh.phase).toBe('planning');
      expect(m.task('t1')?.phase).toBe('cancelled');
    });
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
