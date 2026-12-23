/**
 * Orchestrator 双模型编排契约（主进程 ↔ 渲染层共享）。
 *
 * 设计文档：docs/design/plan-execution-models.md。一次用户发送 = 一个 task，
 * 同一 pi 会话内由规划者（A）与执行者（B）按阶段交替：
 *
 *   规划 A ──纯问答──────────→ 完成
 *   规划 A ──交付计划──→ 执行 B ──完成──→ 复核 A ──计划未变──→ 完成
 *                                           ├─计划修订──→ 执行 B（最多 reworkLimit 次）
 *                                           └─返工耗尽──→ 规划者接管执行（diagnosing）
 *                                                ├─不再改清单──→ 完成
 *                                                └─持续停滞──→ blocked（护栏）
 *
 * 阶段推进只依据 pi 事件（结算、工具调用），不新增扩展工具：
 * - 规划者在本回合调用 desktop_update_plan 写下清单 = 「有实施工作」，清单即计划；
 * - 规划者本回合没写清单 = 纯问答，任务结束，执行者不启动（只走 A）；
 * - 执行者完成后规划者只读复核；复核回合再次改写清单 = 计划修订，重新派发执行。
 */

import { THINKING_LEVELS, type ThinkingLevel } from './composer';

export type OrchestratorRole = 'planner' | 'executor';

/** 一对模型的稳定引用；provider/modelId 与 pi models.json 一致。 */
export interface OrchestratorModelRef { provider: string; modelId: string; thinkingLevel?: ThinkingLevel }

/** 规划者与执行者的配对（用户在设置里选定；Opus/Sonnet 只是示例）。 */
export interface OrchestratorPair {
  planner: OrchestratorModelRef;
  executor: OrchestratorModelRef;
  /** 每条用户任务最多返工次数（规划者复核后重新派发执行）。默认 2。 */
  reworkLimit: number;
}

export type OrchestratorPhase =
  | 'planning'      // 规划者 A 正在处理用户输入（首回合）
  | 'executing'     // 执行者 B 正在按计划执行
  | 'reviewing'     // 规划者 A 只读复核执行结果
  | 'concluding'    // 复核通过后规划者面向用户写最终结论（对话最后一条必须是回答，不是验收表）
  | 'diagnosing'    // 返工耗尽后规划者（决策模型）亲自接管执行
  | 'done'          // 任务完成（纯问答 / 复核通过 / 接管收口）
  | 'blocked'       // 接管也停滞（护栏），等待用户决定
  | 'cancelled';    // 用户停止

/** 一次交接的可见记录（任务时间线上的一次角色切换）。 */
export interface OrchestratorHandoff {
  id: string;
  /** 递增序号，UI 时间线排序用。 */
  seq: number;
  from: OrchestratorRole | 'user';
  to: OrchestratorRole;
  at: number;
  reason: 'plan-written' | 'executor-done' | 'plan-revised' | 'plan-unchanged' | 'review-passed' | 'concluded' | 'no-plan' | 'answered' | 'rework-exhausted' | 'planner-takeover' | 'takeover-accepted' | 'takeover-stalled' | 'cancelled';
  /** 本次交接时计划清单的版本号（规划者每写一次清单 +1）。 */
  planRevision: number;
}

/** 每条用户任务的编排状态；PiRun.orchestrator 携带到渲染层。 */
export interface OrchestratorTask {
  taskId: string;
  phase: OrchestratorPhase;
  /** 当前正在（或下一次将要）使用的角色与真实模型。 */
  activeRole: OrchestratorRole;
  planRevision: number;
  reworks: number;
  /** 接管（diagnosing）阶段已用的自我修订次数；护栏 ORCHESTRATOR_TAKEOVER_STALL_LIMIT。 */
  takeoverTurns?: number;
  handoffs: OrchestratorHandoff[];
  startedAt: number;
  endedAt?: number;
}

export const ORCHESTRATOR_DEFAULT_REWORK_LIMIT = 2;

function isOrchestratorModelRef(value: unknown): value is OrchestratorModelRef {
  if (!value || typeof value !== 'object') return false;
  const { provider, modelId, thinkingLevel } = value as Record<string, unknown>;
  return typeof provider === 'string' && provider.trim().length > 0
    && typeof modelId === 'string' && modelId.trim().length > 0
    && (thinkingLevel === undefined || THINKING_LEVELS.some(level => level === thinkingLevel));
}

export function isOrchestratorPair(value: unknown): value is OrchestratorPair {
  if (!value || typeof value !== 'object') return false;
  const { planner, executor, reworkLimit } = value as Record<string, unknown>;
  return isOrchestratorModelRef(planner) && isOrchestratorModelRef(executor)
    && typeof reworkLimit === 'number' && Number.isSafeInteger(reworkLimit) && reworkLimit >= 0;
}

/** 编排角色守则（随会话注入 systemPrompt，用户不可见）。
 *
 * 编排相位不再改写用户的访问模式——内部切「计划模式」会让策略扩展收窄工具表并对扩展
 * 工具弹审批，把用户选定的完全访问静默降级（用户实报：反复追问权限，体验灾难）。
 * 规划者的只读纪律因此改由本守则承担：它是行为约定，不是权限边界；用户的权限语义
 * 全程由用户自己选定的访问模式决定，编排不插手。
 */
export const ORCHESTRATOR_GUIDANCE = '本会话启用双模型编排：规划者负责调查与验收，执行者负责实施，两者在同一会话内按阶段交替，切换由 Desktop 自动完成。你收到角色交接指令时按该角色行事。作为规划者（首回合，或收到复核/接管指令时）：只做只读调查（read/grep/find/ls、运行只读命令），把要实施的工作写进 desktop_update_plan 清单交给执行者，不要自己修改文件或提交代码。用户的问题在首回合已经回答完、没有需要执行者实施的工作时，先写完整答案，再把 desktop_answer_complete 作为最后一个动作调用一次声明「已答完」（顺手记了任务清单可以同批，但不要和还需要回读结果的工具同批）；否则会被当作需要执行的任务继续派发。收到「结论」指令时：面向用户写出最终结论——直接回答用户最初的问题并给出关键证据，不要输出验收表或复核过程，不要调用任何工具。收到「接管」指令时才亲自实施剩余项。作为执行者：按清单实施并取证，完成后停下等待复核。不要向用户描述角色切换、权限相位或编排内部机制——这些对用户完全透明。';

/**
 * 编排任务活跃时拒绝扩展/未入表斜杠命令的稳定消息前缀（R-collab-08 / #243）。
 * backend prompt()/assertResendable 用它抛错；渲染层用前缀识别这类拒绝，
 * 弹出可停留的编排拦截提示（普通错误横幅会被活跃任务的 agent_start 自动清除）。
 */
export const ORCHESTRATOR_SLASH_BLOCK_PREFIX = '编排任务进行中：';

/** 编排拦截拒绝消息（单一来源，backend 抛错与渲染层识别共用同一文案）。 */
export function orchestratorSlashBlockMessage(commandName: string | undefined): string {
  return `${ORCHESTRATOR_SLASH_BLOCK_PREFIX}/${commandName ?? '?'} 会插入执行者的回合；请等任务结束后再发送，或先停止任务。`;
}

