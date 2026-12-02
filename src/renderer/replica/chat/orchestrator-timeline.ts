import type { OrchestratorHandoff, OrchestratorPhase, OrchestratorRole, OrchestratorTask } from '../../../shared/orchestrator';
import type { ChatMessage } from '../contracts';

export const ORCHESTRATOR_CONTINUE_CUSTOM_TYPE = 'desktop-orchestrator-continue';

export interface OrchestratorContinuation {
  taskId: string;
  role: OrchestratorRole;
  planRevision: number;
}

export function readOrchestratorContinuation(details: unknown): OrchestratorContinuation | undefined {
  if (!details || typeof details !== 'object') return;
  const { taskId, role, planRevision } = details as Record<string, unknown>;
  if (typeof taskId !== 'string' || !taskId || (role !== 'executor' && role !== 'planner')
    || typeof planRevision !== 'number' || !Number.isSafeInteger(planRevision) || planRevision < 0) return;
  return { taskId, role, planRevision };
}

type TimelineStep = { id: string; phase: OrchestratorPhase; revision: number };
export interface OrchestratorTimelineTask {
  key: string;
  taskId: string;
  source: 'live' | 'history';
  steps: TimelineStep[];
  startedAt?: number;
}

const phaseAfter: Record<OrchestratorHandoff['reason'], OrchestratorPhase> = {
  'plan-written': 'executing', 'plan-revised': 'executing', 'executor-done': 'reviewing',
  'no-plan': 'done', 'plan-unchanged': 'done', cancelled: 'cancelled', 'rework-exhausted': 'blocked',
  'planner-takeover': 'diagnosing', 'takeover-accepted': 'done', 'takeover-stalled': 'blocked',
};

/** 历史只显示已落盘的交接。翻页可能只拿到任务中段，此时不补造开始或终态。 */
export function buildOrchestratorTimeline(messages: ChatMessage[], live?: OrchestratorTask): OrchestratorTimelineTask[] {
  const tasks: OrchestratorTimelineTask[] = [];
  let user: ChatMessage | undefined;
  let current: OrchestratorTimelineTask | undefined;
  for (const message of messages) {
    if (message.role === 'user' && message.meta !== 'protocol') { user = message; current = undefined; }
    const marker = message.orchestrator;
    if (!marker) continue;
    // 主进程的序号在重连后可重复。只认本次任务启动以后落盘的同 taskId 标记。
    if (live && marker.taskId === live.taskId && message.timestamp !== undefined && message.timestamp >= live.startedAt) continue;
    if (!current || current.taskId !== marker.taskId) {
      current = { key: message.id, taskId: marker.taskId, source: 'history', steps: [], startedAt: user?.timestamp };
      tasks.push(current);
      if (user) current.steps.push({ id: user.id, phase: 'planning', revision: 0 });
    }
    current.steps.push({ id: message.id, phase: marker.role === 'executor' ? 'executing' : 'reviewing', revision: marker.planRevision });
  }
  if (live) {
    const steps: TimelineStep[] = [{ id: 'start', phase: 'planning', revision: 0 }];
    for (const h of live.handoffs) steps.push({ id: h.id, phase: phaseAfter[h.reason], revision: h.planRevision });
    if (steps.at(-1)?.phase !== live.phase) steps.push({ id: 'current', phase: live.phase, revision: live.planRevision });
    tasks.push({ key: `${live.taskId}:${live.startedAt}`, taskId: live.taskId, source: 'live', startedAt: live.startedAt, steps });
  }
  return tasks;
}
