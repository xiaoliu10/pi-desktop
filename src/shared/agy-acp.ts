import path from 'node:path';
import type { AccessMode } from './access-mode';

/**
 * 本地 Antigravity（agy）子代理接入的共享契约与纯函数。
 *
 * 合规边界：只通过官方支持的 ACP 接口调用原版 CLI；登录态完全由 CLI 自己管理。
 * 这里不实现登录、不读取凭据、不替换端点、不做账号池。遇到认证失败按「不可用」
 * 分类并回退到原生 pi 子代理，绝不代替用户发起任何授权动作。
 */

/** Desktop 安装的 agent profile 名（runner.type=external-cli，命令指向 ACP runner）。 */
export const AGY_AGENT_NAME = 'agy-headless';

export type AgyFailureReason = 'unavailable' | 'startup_failed' | 'nonzero_exit' | 'timeout';

export interface RouteInput {
  enabled: boolean;
  /** subagent 调用的 agent 参数；空白视为未显式指定。 */
  agent?: string;
  accessMode: AccessMode;
}

export interface RouteDecision {
  route: boolean;
  reason?: 'disabled' | 'explicit-agent' | 'access-mode';
}

/**
 * 确定性路由：只有「开关打开 + 未显式指定 agent + 非 plan」才改走 agy。
 * 显式点名的 agent（含 worker/delegate 这类通用角色）一律尊重原选择。
 * ask/autoEdit 也路由——ACP 能把权限请求弹回 Desktop 审批。
 */
export function routeSubagentToAgy(input: RouteInput): RouteDecision {
  if (!input.enabled) return { route: false, reason: 'disabled' };
  if (input.accessMode === 'plan') return { route: false, reason: 'access-mode' };
  if (input.agent?.trim()) return { route: false, reason: 'explicit-agent' };
  return { route: true };
}

export interface AcpPermissionRequest {
  toolCall?: {
    kind?: string;
    locations?: ReadonlyArray<{ path?: string }>;
  };
}

export type PermissionDecision = 'allow' | 'deny' | 'ask';

const READ_ONLY_KINDS = new Set(['read', 'search', 'think']);
const EDIT_KINDS = new Set(['edit']);

function isInside(cwd: string, target: string): boolean {
  const rel = path.relative(cwd, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Desktop 访问模式 → ACP 权限裁决。fail-closed：拿不准就交给用户审批。
 * - fullAccess：直接批准（用户已授予完全访问）。
 * - ask：一律弹 Desktop 审批。
 * - autoEdit：只读类与「工作目录内的编辑」直接批准；执行命令、目录外编辑、
 *   以及没有明确位置的写操作都要审批。
 * - plan：拒绝写操作，不静默放宽。
 */
export function decideAcpPermission(input: {
  accessMode: AccessMode;
  cwd: string;
  request: AcpPermissionRequest;
}): { decision: PermissionDecision } {
  const kind = input.request.toolCall?.kind ?? 'other';
  if (input.accessMode === 'fullAccess') return { decision: 'allow' };
  if (input.accessMode === 'ask') return { decision: 'ask' };
  if (input.accessMode === 'plan') {
    return { decision: READ_ONLY_KINDS.has(kind) ? 'allow' : 'deny' };
  }
  // autoEdit
  if (READ_ONLY_KINDS.has(kind)) return { decision: 'allow' };
  if (!EDIT_KINDS.has(kind)) return { decision: 'ask' };
  const locations = input.request.toolCall?.locations ?? [];
  if (locations.length === 0) return { decision: 'ask' };
  const allInside = locations.every(loc => typeof loc.path === 'string' && loc.path.length > 0 && isInside(input.cwd, loc.path));
  return { decision: allInside ? 'allow' : 'ask' };
}

export interface AcpPermissionOption {
  optionId: string;
  kind: string;
}

/** 只选一次性选项：绝不代替用户做「始终允许」这类持久授权。 */
export function selectPermissionOption(
  options: ReadonlyArray<AcpPermissionOption>,
  decision: 'allow' | 'deny',
): string | undefined {
  const wanted = decision === 'allow' ? 'allow_once' : 'reject_once';
  return options.find(o => o.kind === wanted)?.optionId;
}

export interface AcpFailureInput {
  phase: 'spawn' | 'initialize' | 'session' | 'prompt' | 'timeout' | 'cancelled' | 'done';
  errorCode?: string | number;
  errorMessage?: string;
  stopReason?: string;
}

const AUTH_PATTERN = /auth|unauthori[sz]ed|credential|login|sign.?in/i;

/**
 * 失败四分类；undefined 表示正常结束（含模型拒绝内容、达到 token 上限、用户取消），
 * 这些都不触发回退。认证失败归为 unavailable：Desktop 不发起登录。
 */
export function classifyAcpFailure(input: AcpFailureInput): AgyFailureReason | undefined {
  if (input.phase === 'cancelled') return undefined;
  if (input.phase === 'timeout') return 'timeout';
  if (input.phase === 'done') {
    return input.stopReason === 'cancelled' ? undefined : undefined;
  }
  if (input.phase === 'spawn') return 'unavailable';
  if (input.phase === 'prompt') return 'nonzero_exit';
  const message = input.errorMessage ?? '';
  if (AUTH_PATTERN.test(message)) return 'unavailable';
  return 'startup_failed';
}

export type AcpProgress =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; toolCallId?: string; title?: string; toolKind?: string; status?: string };

/** 防御式解析 ACP session/update 通知；未知形态返回 undefined，不抛错。 */
export function parseAcpNotification(message: unknown): AcpProgress | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as Record<string, unknown>;
  if (msg.method !== 'session/update') return undefined;
  const params = msg.params as Record<string, unknown> | undefined;
  const update = params?.update as Record<string, unknown> | undefined;
  if (!update || typeof update !== 'object') return undefined;
  const type = update.sessionUpdate;
  if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
    const content = update.content as Record<string, unknown> | undefined;
    if (content?.type === 'text' && typeof content.text === 'string') {
      return { kind: 'text', text: content.text };
    }
    return undefined;
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    return {
      kind: 'tool',
      toolCallId: typeof update.toolCallId === 'string' ? update.toolCallId : undefined,
      title: typeof update.title === 'string' ? update.title : undefined,
      toolKind: typeof update.kind === 'string' ? update.kind : undefined,
      status: typeof update.status === 'string' ? update.status : undefined,
    };
  }
  return undefined;
}
