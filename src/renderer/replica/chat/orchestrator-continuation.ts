import type { OrchestratorRole } from '../../../shared/orchestrator';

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
