import { useMemo } from 'react';
import type { OrchestratorPhase, OrchestratorTask } from '../../../shared/orchestrator';
import type { ChatMessage } from '../contracts';
import { buildOrchestratorTimeline } from './orchestrator-timeline';

const phaseLabels: Record<OrchestratorPhase, readonly [string, string]> = {
  planning: ['规划者 · 规划', 'Planner · Planning'], executing: ['执行者 · 执行', 'Executor · Execution'],
  reviewing: ['规划者 · 复核', 'Planner · Review'],
  diagnosing: ['规划者接管 · 亲自执行', 'Planner takeover · hands-on'],
  done: ['已完成', 'Completed'],
  cancelled: ['已停止', 'Stopped'], blocked: ['已阻塞 · 接管也停滞', 'Blocked · Takeover stalled'],
};

export function OrchestratorTimeline({ messages, live, zh }: { messages: ChatMessage[]; live?: OrchestratorTask; zh: boolean }) {
  const tasks = useMemo(() => buildOrchestratorTimeline(messages, live), [messages, live]);
  if (!tasks.length) return null;
  return <div className="pi-orch">
    {tasks.map(task => <details key={task.key} data-source={task.source}>
      <summary>{zh ? '角色切换时间线' : 'Role timeline'} · {task.source === 'history'
        ? (zh ? '历史记录' : 'History') : phaseLabels[live!.phase][zh ? 0 : 1]}</summary>
      {task.startedAt !== undefined && <time>{new Date(task.startedAt).toLocaleString(zh ? 'zh-CN' : 'en-US')}</time>}
      <ol>{task.steps.map(step => <li key={step.id}>
        {phaseLabels[step.phase][zh ? 0 : 1]}
        {step.revision > 0 && ` · ${zh ? '计划修订' : 'Plan revision'} v${step.revision}`}
      </li>)}</ol>
    </details>)}
  </div>;
}
