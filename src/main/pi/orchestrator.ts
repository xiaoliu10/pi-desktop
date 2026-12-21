/**
 * Orchestrator 阶段状态机（纯逻辑，不依赖 pi 进程）。
 *
 * 由 PiBackend 按会话驱动：用户发送 → begin()；每个 pi 回合 agent_settled 时用本回合
 * 观测到的事实（是否调用了 desktop_update_plan）调 onSettled()，拿到下一阶段与目标模型，
 * 由 backend 切模型并发下一条内部续跑指令。取消（stop）立即终止，优先级高于任何续跑。
 *
 * 契约见 src/shared/orchestrator.ts；设计见 docs/design/plan-execution-models.md §4。
 */
import type { OrchestratorPair, OrchestratorRole, OrchestratorTask } from '../../shared/orchestrator';
import { ORCHESTRATOR_DEFAULT_REWORK_LIMIT } from '../../shared/orchestrator';

/** 规划者写计划清单所用的工具（与 extensions/desktop-policy/plan.mjs 一致）。 */
export const PLAN_TOOL_NAME = 'desktop_update_plan';
/** 规划者声明「问题已答完、无需派发执行」的工具（纯问答收口）。 */
export const ANSWER_TOOL_NAME = 'desktop_answer_complete';

/** 规划者接管阶段允许的自我修订上限：接管回合继续改清单的次数达到该值即视为
 *  决策模型自身停滞（agy 的 loop-detection 思路：重复模式触发终止），转 blocked。
 *  耗尽后的首次接管回合豁免一次（它需要把「未达标清单」落成自己的计划）。 */
export const ORCHESTRATOR_TAKEOVER_STALL_LIMIT = 3;

export interface SettledFacts {
  /** 本回合内调用 desktop_update_plan 的次数（≥1 即视为写了/改了计划）。 */
  planToolCalls: number;
  /** 本回合内规划者调用了 desktop_answer_complete（声明「用户的问题已经回答完，没有要执行的工作」）。 */
  answered?: boolean;
}

export class OrchestratorMachine {
  private readonly tasks = new Map<string, OrchestratorTask>();
  private seq = 0;
  constructor(private readonly pair: OrchestratorPair) {}

  get defaultReworkLimit() { return Number.isFinite(this.pair.reworkLimit) && this.pair.reworkLimit >= 0 ? this.pair.reworkLimit : ORCHESTRATOR_DEFAULT_REWORK_LIMIT; }

  task(taskId: string): OrchestratorTask | undefined { return this.tasks.get(taskId); }
  get current(): OrchestratorTask | undefined { return [...this.tasks.values()].at(-1); }

  /** 用户发送：开一个新任务，规划者先上。同一会话上一任务若未终态，先按取消收口。 */
  begin(taskId: string): OrchestratorTask {
    for (const t of this.tasks.values()) if (!['done', 'blocked', 'cancelled'].includes(t.phase)) this.cancel(t.taskId);
    const task: OrchestratorTask = { taskId, phase: 'planning', activeRole: 'planner', planRevision: 0, reworks: 0, handoffs: [], startedAt: Date.now() };
    this.tasks.set(taskId, task);
    return task;
  }

  /** 当前阶段应使用的模型。 */
  modelFor(task: OrchestratorTask) { return task.activeRole === 'planner' ? this.pair.planner : this.pair.executor; }

  /** 规划者是否处于只读阶段（规划首回合与复核都不该改文件）。
   *  diagnosing 是返工耗尽后的接管阶段：规划者此刻在亲自执行，必须有写权限。 */
  plannerReadOnly(task: OrchestratorTask) { return task.phase === 'planning' || task.phase === 'reviewing' || task.phase === 'concluding'; }

  /**
   * 一个 pi 回合结算。返回更新后的任务；未知/已终态任务返回 undefined（调用方不得续跑）。
   * 同一结算重复投递是幂等的：终态任务不再产生交接。
   */
  onSettled(taskId: string, facts: SettledFacts): OrchestratorTask | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (['done', 'blocked', 'cancelled'].includes(task.phase)) return task;
    const record = (from: OrchestratorRole | 'user', to: OrchestratorRole, reason: OrchestratorTask['handoffs'][number]['reason']) => this.record(taskId, from, to, reason, task);
    const handoff = (to: OrchestratorRole, reason: OrchestratorTask['handoffs'][number]['reason']) => { record(task.activeRole, to, reason); task.activeRole = to; };
    const wrotePlan = facts.planToolCalls > 0;
    switch (task.phase) {
      case 'planning':
        // 规划者明确声明「已答完」：纯问答立即收口，即使它顺手更新过任务清单也不派发执行者
        // （2026-12-21 用户实报：纯问答被当任务派发，复核表成了对用户的最后回答）。
        if (facts.answered) { task.phase = 'done'; task.endedAt = Date.now(); task.handoffs.push({ id: `${taskId}-h${++this.seq}`, seq: this.seq, from: 'user', to: 'planner', at: Date.now(), reason: 'answered', planRevision: task.planRevision }); return task; }
        if (!wrotePlan) { task.phase = 'done'; task.endedAt = Date.now(); task.handoffs.push({ id: `${taskId}-h${++this.seq}`, seq: this.seq, from: 'user', to: 'planner', at: Date.now(), reason: 'no-plan', planRevision: 0 }); return task; }
        task.planRevision += 1; // 一个回合 = 一次修订，调用次数不是版本数
        handoff('executor', 'plan-written');
        task.phase = 'executing';
        return task;
      case 'executing':
        handoff('planner', 'executor-done');
        task.phase = 'reviewing';
        return task;
      case 'reviewing':
        if (!wrotePlan) {
          // 验收通过 ≠ 任务结束：复核者的「验收通过 + 复验表」不能是对用户的最后一条消息。
          // 交给规划者一个只写结论的收口回合，让它直接回答用户最初的问题。
          handoff('planner', 'review-passed');
          task.phase = 'concluding';
          return task;
        }
        if (task.reworks >= this.defaultReworkLimit) {
          // 返工耗尽不是终态（目标明确时任务必须推进，参考 Antigravity 的 goal mode）：
          // 决策模型亲自接管剩余项。takeoverTurns 归零开护栏计数。
          task.takeoverTurns = 0;
          handoff('planner', 'planner-takeover');
          task.phase = 'diagnosing';
          return task;
        }
        task.planRevision += 1;
        task.reworks += 1;
        handoff('executor', 'plan-revised');
        task.phase = 'executing';
        return task;
      case 'concluding':
        // 结论回合结束即收口；该回合里再写清单不算修订（不得回到执行）。
        task.phase = 'done'; task.endedAt = Date.now();
        task.handoffs.push({ id: `${taskId}-h${++this.seq}`, seq: this.seq, from: 'planner', to: 'planner', at: Date.now(), reason: 'concluded', planRevision: task.planRevision });
        return task;
      case 'diagnosing':
        // 正常路径不会到这里（接管回合由 recordTakeoverTurn 结算），防御：按停滞计。
        return this.recordTakeoverTurn(taskId, facts);
      default:
        return task;
    }
  }

  /**
   * 接管（diagnosing）阶段一个回合的结算。规划者停止改清单 = 剩余项已亲自完成 → done；
   * 继续改清单则推进护栏计数，超过 ORCHESTRATOR_TAKEOVER_STALL_LIMIT 转 blocked。
   * 幂等：终态任务重复投递返回原任务，不产生新交接。
   */
  recordTakeoverTurn(taskId: string, facts: SettledFacts): OrchestratorTask | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (['done', 'blocked', 'cancelled'].includes(task.phase)) return task;
    if (task.phase !== 'diagnosing') return task;
    if (facts.planToolCalls > 0) {
      task.takeoverTurns = (task.takeoverTurns ?? 0) + 1;
      if (task.takeoverTurns >= ORCHESTRATOR_TAKEOVER_STALL_LIMIT) {
        task.phase = 'blocked'; task.endedAt = Date.now();
        this.record(taskId, 'planner', 'planner', 'takeover-stalled', task);
        return task;
      }
      task.planRevision += 1;
      this.record(taskId, 'planner', 'planner', 'plan-revised', task);
      return task;
    }
    task.phase = 'done'; task.endedAt = Date.now();
    this.record(taskId, 'planner', 'planner', 'takeover-accepted', task);
    return task;
  }

  /** 一次交接的可见记录（任务时间线上的一步）。 */
  private record(taskId: string, from: OrchestratorRole | 'user', to: OrchestratorRole, reason: OrchestratorTask['handoffs'][number]['reason'], task: OrchestratorTask) {
    task.handoffs.push({ id: `${taskId}-h${++this.seq}`, seq: this.seq, from, to, at: Date.now(), reason, planRevision: task.planRevision });
  }

  /** 用户停止：取消优先于任何自动续跑；已终态任务不变。 */
  cancel(taskId: string): OrchestratorTask | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (['done', 'blocked', 'cancelled'].includes(task.phase)) return task;
    task.phase = 'cancelled'; task.endedAt = Date.now();
    task.handoffs.push({ id: `${taskId}-h${++this.seq}`, seq: this.seq, from: task.activeRole, to: task.activeRole, at: Date.now(), reason: 'cancelled', planRevision: task.planRevision });
    return task;
  }

  /** backend 发出一次续跑后调用：记录「已派发」，同一结算不会被再次续跑。 */
  markDispatched(_taskId: string) { /* 预留：崩溃恢复对账时使用 */ }
}
