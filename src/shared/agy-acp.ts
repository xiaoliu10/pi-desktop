import fs from 'node:fs';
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

export interface AcpPermissionRequest {
  toolCall?: {
    kind?: string;
    locations?: ReadonlyArray<{ path?: string }>;
  };
}

export type PermissionDecision = 'allow' | 'deny' | 'ask';

const READ_ONLY_KINDS = new Set(['read', 'search', 'think']);
const EDIT_KINDS = new Set(['edit']);

/** 解析到真实路径。目标可能尚不存在（编辑新建文件）：逐级回退到已存在的最深祖先，
 *  再拼回剩余段，保证路径中任何一层 symlink 都会被解开后再做 containment 判断。 */
function realPathSafe(value: string): string {
  let current = value;
  let suffix = '';
  for (;;) {
    try { return path.join(fs.realpathSync(current), suffix); } catch { /* not found: walk up */ }
    const parent = path.dirname(current);
    if (parent === current) return value; // 到根仍无法解析：按原样比较（fail 交给上层 ask）
    suffix = path.join(path.basename(current), suffix);
    current = parent;
  }
}

function isInside(cwd: string, target: string): boolean {
  // 审计指出：仅用 path.relative 会被「工作区内 symlink 指向区外」绕过，
  // 静默批准实际落在工作目录外的编辑。两侧都按真实路径比较。
  const rel = path.relative(realPathSafe(cwd), realPathSafe(target));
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

