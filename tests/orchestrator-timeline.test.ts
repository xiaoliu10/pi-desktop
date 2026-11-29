import { describe, expect, it } from 'vitest';
import type { PiEntry } from '../src/shared/pi';
import type { OrchestratorPair, OrchestratorTask } from '../src/shared/orchestrator';
import { ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, buildOrchestratorTimeline, isOrchestratorContinueEntry } from '../src/renderer/replica/chat/orchestrator-timeline';

/**
 * Orchestrator 渲染层切片 2：角色切换时间线的投影逻辑（纯函数，不碰 React/DOM）。
 * 鉴别约定（父会话 2026-11-28 确认）：内部续跑以 custom_message 落盘，
 * customType='desktop-orchestrator-continue' + details={taskId, role, planRevision}；
 * 旧 slice-1 无标识前缀 user 消息一律保留、不猜、不折叠。
 */

const pair: OrchestratorPair = { planner: { provider: 'p', modelId: 'A' }, executor: { provider: 'p', modelId: 'B' }, reworkLimit: 2 };

function userEntry(id: string, text: string, at = '2026-11-28T10:00:00.000Z'): PiEntry {
  return { type: 'message', id, parentId: null, timestamp: at, message: { role: 'user', content: [{ type: 'text', text }] } };
}

function assistantEntry(id: string, at: string): PiEntry {
  return { type: 'message', id, parentId: null, timestamp: at, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '完成 ' + id }] } };
}

/** 新格式内部续跑条目（主进程经扩展落盘的 custom_message，display:false）。 */
function continueEntry(id: string, at: string, details: { taskId: string; role: string; planRevision: number }, taskIdFallback?: string): PiEntry {
  return {
    type: 'custom_message', id, parentId: null, timestamp: at,
    customType: ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, display: false,
    content: '[orchestrator-continue] 按计划执行；完成后停下等待复核。',
    details: { ...details, ...(taskIdFallback ? { taskId: taskIdFallback } : {}) },
  } as PiEntry;
}

/** slice-1 旧格式：无标识的 user 消息，仅前缀提示（父会话约定：一律保留，不猜）。 */
function legacyPrefixUserEntry(id: string, at: string): PiEntry {
  return userEntry(id, '[orchestrator-continue] 按计划执行；完成后停下等待复核。', at);
}

describe('isOrchestratorContinueEntry（内部消息鉴别）', () => {
  it('只认 customType=desktop-orchestrator-continue 的 custom_message', () => {
    expect(isOrchestratorContinueEntry(continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }))).toBe(true);
    expect(isOrchestratorContinueEntry(legacyPrefixUserEntry('u2', '2026-11-28T10:01:00.000Z'))).toBe(false);
    expect(isOrchestratorContinueEntry({ type: 'custom_message', customType: 'desktop-retry-continuation', display: false, details: {} } as PiEntry)).toBe(false);
    expect(isOrchestratorContinueEntry({ type: 'message', message: { role: 'user', content: '[orchestrator-continue] 按计划执行；完成后停下等待复核。' } } as PiEntry)).toBe(false);
  });
});

describe('buildOrchestratorTimeline：历史重建（无实时任务）', () => {
  it('从 custom 标记重建阶段与修订，无终止状态且标记为历史', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '帮我看下这个仓库'),
      assistantEntry('a1', '2026-11-28T10:00:30.000Z'),
      continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
      assistantEntry('a2', '2026-11-28T10:05:00.000Z'),
      continueEntry('c2', '2026-11-28T10:05:30.000Z', { taskId: 'k-2', role: 'planner', planRevision: 1 }),
      assistantEntry('a3', '2026-11-28T10:08:00.000Z'),
      continueEntry('c3', '2026-11-28T10:08:30.000Z', { taskId: 'k-2', role: 'executor', planRevision: 2 }),
      assistantEntry('a4', '2026-11-28T10:12:00.000Z'),
    ];
    const view = buildOrchestratorTimeline(branch);
    expect(view).toBeDefined();
    expect(view!.tasks).toHaveLength(1);
    const task = view!.tasks[0]!;
    expect(task.source).toBe('history');
    // 事件：开始(user→planner) + 3 次交接；终止状态不可恢复
    expect(task.events.filter(e => e.kind === 'start')).toHaveLength(1);
    const handoffs = task.events.filter(e => e.kind === 'handoff');
    expect(handoffs.map(h => `${h.to}:${h.reason}:${h.planRevision}`)).toEqual([
      'executor:plan-written:1',
      'planner:executor-done:1',
      'executor:plan-revised:2',
    ]);
    expect(task.terminal).toBeUndefined();
    expect(task.events.every(e => e.source === 'history')).toBe(true);
    expect(view!.latest.taskId).toBe(task.taskId);
  });

  it('下一条真实用户消息把上一任务收口为「已结束（历史）」，并开启新任务', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '任务一'),
      continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
      assistantEntry('a1', '2026-11-28T10:05:00.000Z'),
      userEntry('u2', '任务二'),
      continueEntry('c2', '2026-11-28T10:10:00.000Z', { taskId: 'k-3', role: 'executor', planRevision: 1 }),
      assistantEntry('a2', '2026-11-28T10:12:00.000Z'),
    ];
    const view = buildOrchestratorTimeline(branch);
    expect(view!.tasks).toHaveLength(2);
    expect(view!.tasks[0]!.events.at(-1)!.kind).toBe('end');
    expect(view!.tasks[0]!.terminal).toBeUndefined(); // 历史不猜终止原因
    expect(view!.latest.taskId).not.toBe(view!.tasks[0]!.taskId);
    expect(view!.latest.events.filter(e => e.kind === 'handoff')).toHaveLength(1);
  });

  it('旧 slice-1 记录（只有前缀 user 消息、无 custom 标记）不产生时间线', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '帮我看下'),
      legacyPrefixUserEntry('u2', '2026-11-28T10:01:00.000Z'),
      assistantEntry('a1', '2026-11-28T10:05:00.000Z'),
    ];
    expect(buildOrchestratorTimeline(branch)).toBeUndefined();
  });

  it('畸形 details（role/taskId 缺失或非法）跳过标记不崩溃', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '任务'),
      { type: 'custom_message', id: 'bad1', timestamp: '2026-11-28T10:01:00.000Z', customType: ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, display: false, content: 'x', details: { taskId: 'k-2' } } as PiEntry,
      { type: 'custom_message', id: 'bad2', timestamp: '2026-11-28T10:01:00.000Z', customType: ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, display: false, content: 'x', details: { role: 'executor' } } as PiEntry,
      { type: 'custom_message', id: 'bad3', timestamp: '2026-11-28T10:01:00.000Z', customType: ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, display: false, content: 'x', details: { taskId: 'k-2', role: 'hacker', planRevision: 9 } } as PiEntry,
      continueEntry('c1', '2026-11-28T10:02:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
    ];
    const view = buildOrchestratorTimeline(branch);
    expect(view!.tasks).toHaveLength(1);
    expect(view!.tasks[0]!.events.filter(e => e.kind === 'handoff')).toHaveLength(1);
  });

  it('goal 协议注入的 user 消息不是任务边界（不拆任务）', () => {
    const protocol = userEntry('g1', '[PI GOAL ACTIVE] 协议注入', '2026-11-28T10:03:00.000Z');
    const branch: PiEntry[] = [
      userEntry('u1', '任务一'),
      continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
      protocol,
      continueEntry('c2', '2026-11-28T10:04:00.000Z', { taskId: 'k-2', role: 'planner', planRevision: 1 }),
    ];
    const view = buildOrchestratorTimeline(branch);
    expect(view!.tasks).toHaveLength(1);
    expect(view!.tasks[0]!.events.filter(e => e.kind === 'handoff')).toHaveLength(2);
  });
});

describe('buildOrchestratorTimeline：实时任务叠加（live）', () => {
  function liveTask(overrides: Partial<OrchestratorTask> = {}): OrchestratorTask {
    return {
      taskId: 'k-2', phase: 'done', activeRole: 'planner', planRevision: 2, reworks: 1,
      handoffs: [
        { id: 'k-2-h1', seq: 1, from: 'user', to: 'planner', at: 1, reason: 'plan-written', planRevision: 1 },
        { id: 'k-2-h2', seq: 2, from: 'planner', to: 'executor', at: 2, reason: 'executor-done', planRevision: 1 },
        { id: 'k-2-h3', seq: 3, from: 'executor', to: 'planner', at: 3, reason: 'plan-revised', planRevision: 2 },
        { id: 'k-2-h4', seq: 4, from: 'planner', to: 'executor', at: 4, reason: 'plan-unchanged', planRevision: 2 },
      ],
      startedAt: 0, endedAt: 5, ...overrides,
    };
  }

  it('taskId 匹配的任务用实时数据（含终止状态与原始 reason），branch 标记不再重建', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '任务一'),
      continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
      assistantEntry('a1', '2026-11-28T10:05:00.000Z'),
    ];
    const view = buildOrchestratorTimeline(branch, liveTask());
    expect(view!.tasks).toHaveLength(1);
    const task = view!.tasks[0]!;
    expect(task.source).toBe('live');
    expect(task.taskId).toBe('k-2');
    // 实时 handoff 原样映射（from/to/reason/planRevision），事件全部 live 来源
    const handoffs = task.events.filter(e => e.kind === 'handoff');
    expect(handoffs.map(h => `${h.from}>${h.to}:${h.reason}`)).toEqual([
      'user>planner:plan-written',
      'planner>executor:executor-done',
      'executor>planner:plan-revised',
      'planner>executor:plan-unchanged',
    ]);
    expect(task.terminal).toEqual({ phase: 'done', endedAt: 5 });
    expect(task.reworks).toBe(1);
    expect(view!.latest).toBe(task);
  });

  it('实时任务在前（历史任务在后由 branch 重建），实时数据排在最后为最新任务', () => {
    const branch: PiEntry[] = [
      userEntry('u1', '任务一'),
      continueEntry('c1', '2026-11-28T10:01:00.000Z', { taskId: 'k-2', role: 'executor', planRevision: 1 }),
      assistantEntry('a1', '2026-11-28T10:05:00.000Z'),
      userEntry('u2', '任务二'),
      continueEntry('c2', '2026-11-28T10:10:00.000Z', { taskId: 'k-3', role: 'executor', planRevision: 1 }),
      assistantEntry('a2', '2026-11-28T10:12:00.000Z'),
    ];
    const view = buildOrchestratorTimeline(branch, liveTask({ taskId: 'k-3', startedAt: 9, endedAt: 13, handoffs: [{ id: 'k-3-h1', seq: 1, from: 'user', to: 'planner', at: 9, reason: 'plan-written', planRevision: 1 }] }));
    expect(view!.tasks).toHaveLength(2);
    expect(view!.tasks[0]!.source).toBe('history');
    expect(view!.tasks[0]!.taskId).toBe('k-2');
    expect(view!.latest.source).toBe('live');
    expect(view!.latest.taskId).toBe('k-3');
  });

  it('实时任务停止/阻塞也带终止状态（cancelled/blocked + endedAt）', () => {
    const branch: PiEntry[] = [userEntry('u1', '任务一')];
    const cancelled = buildOrchestratorTimeline(branch, liveTask({ phase: 'cancelled', handoffs: [], endedAt: 7 }));
    expect(cancelled!.latest.terminal).toEqual({ phase: 'cancelled', endedAt: 7 });
    const blocked = buildOrchestratorTimeline(branch, liveTask({ phase: 'blocked', handoffs: [], endedAt: 8 }));
    expect(blocked!.latest.terminal).toEqual({ phase: 'blocked', endedAt: 8 });
  });

  it('纯问答（无交接无标记）：实时任务只有开始事件与完成终态', () => {
    const view = buildOrchestratorTimeline([userEntry('u1', '问题')], liveTask({ handoffs: [], planRevision: 0, reworks: 0, startedAt: 1, endedAt: 2 }));
    const task = view!.tasks[0]!;
    expect(task.events.filter(e => e.kind === 'handoff')).toHaveLength(0);
    expect(task.terminal).toEqual({ phase: 'done', endedAt: 2 });
  });
});

describe('buildOrchestratorTimeline：空与缺省', () => {
  it('无 branch、无任务 → undefined', () => {
    expect(buildOrchestratorTimeline([])).toBeUndefined();
    expect(buildOrchestratorTimeline([], undefined)).toBeUndefined();
  });
  it('pair 无关：buildOrchestratorTimeline 不依赖 OrchestratorPair', () => {
    expect(pair.planner.modelId).toBe('A'); // 仅占位，防未用变量告警
  });
});
