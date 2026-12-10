import fs from 'node:fs';
import type { AccessMode } from '../../shared/access-mode';
import type { AutomationTask } from '../../shared/automation';

/** 比较两个项目目录是否同一位置（自动化落库的 cwd 已 realpath，会话上下文的未必）。 */
function sameDir(a: string, b: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
  return real(a) === real(b);
}

/** Narrow surface of AutomationService the bridge needs (type-only: avoids a cycle). */
export interface AutomationBridgeService {
  saveTask(task: AutomationTask): AutomationTask;
  /** 删除任务；返回 pending=true 表示任务运行中已标记删除（本轮结束后移除），未真正删除。 */
  deleteTask(id: string): { pending: boolean };
  snapshot(): { tasks: AutomationTask[] };
}

export interface AutomationBridgeContext { cwd: string; permission: AccessMode; stopping?: boolean }

/** 工具参数用友好名（autoedit/full），落库用 AccessMode 内部值（autoEdit/fullAccess）。 */
const ORDER = ['ask', 'autoEdit', 'fullAccess'] as const;
type ExecPermission = (typeof ORDER)[number];
const ALIAS: Record<string, ExecPermission> = { ask: 'ask', autoedit: 'autoEdit', autoEdit: 'autoEdit', full: 'fullAccess', fullAccess: 'fullAccess' };

/** 注入每个 desktop 会话系统提示的调度守则：工具描述 alone 不够——模型在长对话惯性里
 *  会沿用「sleep 等待」等会话内手段（2026-10-04 真实案例：发版任务被 ssh sleep 方案绕过）。 */
export const SCHEDULE_GUIDANCE = '定时/周期任务：当用户要求在特定时间或按周期执行任务（例如「今晚 22:00 发布」「每天 9 点检查」「今天 12:00-13:00 窗口发版」），必须使用 desktop_schedule 工具创建 Desktop 定时任务——任务由 Desktop 调度器到点在项目会话中执行，不依赖当前会话存活。不要用 sleep、后台轮询或服务器端定时器在会话内等待未来时间点（会话退出即丢失）；把到点要执行的完整操作写成自包含的任务 prompt。';

/** Agent-facing scheduled-task bridge: the desktop_schedule tool encodes its request
 *  into a reserved ui.input payload; the backend hands it here. Tasks land in
 *  automations.json and fire in a brand-new session later — surviving this session.
 *  护栏：任务权限永远不高于创建它的会话（防无人值守提权）。此函数绝不抛错。 */
export function runAutomationBridge(service: AutomationBridgeService | undefined, context: AutomationBridgeContext, payloadRaw: string): Record<string, unknown> {
  try {
    if (context.stopping) return { ok: false, error: '会话正在停止，无法操作定时任务' };
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(payloadRaw); } catch { return { ok: false, error: '请求格式无效' }; }
    const action = payload.action;
    if (action === 'list') {
      return { ok: true, action, tasks: (service?.snapshot().tasks ?? []).map(t => ({ id: t.id, name: t.name, schedule: t.schedule, enabled: t.enabled, nextRunAt: t.nextRunAt, lastRunAt: t.lastRunAt, runCount: t.runCount })) };
    }
    if (!service) return { ok: false, error: '自动化服务不可用' };
    if (action === 'create') {
      const current: ExecPermission = context.permission === 'plan' ? 'ask' : context.permission;
      const requested = typeof payload.permission === 'string' && ALIAS[payload.permission] ? ALIAS[payload.permission] : current;
      const permission = ORDER.indexOf(requested) > ORDER.indexOf(current) ? current : requested;
      const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 100) : '会话定时任务';
      const prompt = String(payload.prompt ?? '');
      // 幂等创建：模型重试或并行会话重复调用 desktop_schedule 会落两个完全相同的任务，
      // 到点各执行一份（2026-10-23 实测：同毫秒双任务 → 一个接原会话 + 一个开独立会话）。
      // 已存在完全相同的 enabled 任务时直接返回它，不重复落库。
      const duplicate = service.snapshot().tasks.find(t => t.enabled && t.name === name && t.prompt === prompt
        && JSON.stringify(t.schedule) === JSON.stringify(payload.schedule ?? null)
        && sameDir(t.cwd, context.cwd));
      if (duplicate) return { ok: true, action, duplicate: true, task: { id: duplicate.id, name: duplicate.name, permission: duplicate.permission, schedule: duplicate.schedule, nextRunAt: duplicate.nextRunAt } };
      const task = service.saveTask({ cwd: context.cwd, name, prompt, schedule: payload.schedule, permission, enabled: true } as AutomationTask);
      return { ok: true, action, task: { id: task.id, name: task.name, permission: task.permission, schedule: task.schedule, nextRunAt: task.nextRunAt } };
    }
    if (action === 'cancel') {
      // 调用方（LLM）拿到的标识来自 list 的 name，而任务的真实 id 是 randomUUID()。
      // 早期只按 id 精确匹配，name 传进来时 filter 不命中任何任务却仍返回 ok，
      // 于是「已删除」的假消息让调用方以为删掉了，任务留在库里继续触发。
      // 这里按 id 精确匹配优先，其次按 name 唯一匹配；两者都不确定就报错列出候选。
      const query = String(payload.id ?? '').trim();
      if (!query) return { ok: false, error: 'cancel 需要 id 或 name' };
      const tasks = service?.snapshot().tasks ?? [];
      const byId = tasks.find(t => t.id === query);
      const byName = tasks.filter(t => t.name === query);
      let target = byId;
      if (!target) {
        if (byName.length === 1) target = byName[0];
        else if (byName.length > 1) {
          return { ok: false, error: `名称「${query}」匹配到 ${byName.length} 个任务，请用 id 指定`, candidates: byName.map(t => ({ id: t.id, name: t.name, nextRunAt: t.nextRunAt })) };
        }
      }
      if (!target) return { ok: false, error: `找不到 id 或名称为「${query}」的定时任务`, tasks: tasks.map(t => ({ id: t.id, name: t.name })) };
      const { pending } = service.deleteTask(target.id);
      // 运行中被删（R-automation-03）：不假报 removed、也不报错——明确告知已标记删除，
      // 本轮结束后自动移除，期间不再触发。调用方（LLM）据此可向用户转述真实状态。
      if (pending) return { ok: true, action, pending: true, note: `任务「${target.name}」正在运行，已标记删除：本轮结束后自动移除，期间不再触发` };
      return { ok: true, action, removed: { id: target.id, name: target.name } };
    }
    return { ok: false, error: 'action 只支持 create / list / cancel' };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
