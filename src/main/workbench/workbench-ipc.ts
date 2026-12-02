import type { IpcHandleFactory } from '../ipc-entry';
import type {
  WorkbenchConfigPatch,
  WorkbenchConfigView,
  WorkbenchDecision,
  WorkbenchNotification,
  WorkbenchStatus,
} from '../../shared/workbench';

/**
 * 工作台 IPC 注册（唯一入口，复用 createIpcHandle 的授权/计时/严格一次语义）。
 * 抽成独立模块，使注册链路可在无 Electron 环境用 register 抽象真实驱动测试。
 */
export interface WorkbenchIpcService {
  current(): WorkbenchConfigView;
  status(): WorkbenchStatus;
  recentNotifications(): WorkbenchNotification[];
  configure(patch: WorkbenchConfigPatch): Promise<WorkbenchConfigView>;
  decide(approvalId: string, decision: 'approved' | 'rejected', reason: string): Promise<WorkbenchDecision>;
}

export function registerWorkbenchIpc(handle: IpcHandleFactory, service: WorkbenchIpcService): void {
  handle('workbenchConfig', () => service.current());
  handle('workbenchStatus', () => service.status());
  handle('workbenchNotifications', () => service.recentNotifications());
  handle('workbenchConfigure', patch => service.configure(patch as WorkbenchConfigPatch));
  handle('workbenchDecide', (approvalId, decision, reason) =>
    service.decide(String(approvalId), decision as 'approved' | 'rejected', String(reason ?? '')));
}
