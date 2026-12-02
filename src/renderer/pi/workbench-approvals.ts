import type { WorkbenchNotification } from '../../shared/workbench';

/**
 * 审批卡合并判据（pi-waker ac35571 契约，cs-workbench-architecture.md §4「已决状态广播」）。
 *
 * 服务端在审批真实状态变更时向归属账号收件箱追加 kind='approval_resolved' 事件：
 * ref_id=审批 id、body=终态字符串。渲染层按 ref_id 合并到对应审批卡（标记终态，
 * 不当新待办）；同账号全部设备经游标拉取即可一致，跨挂载/重启不丢（事件在通知流里）。
 * 幂等重放与二次收口服务端不重复推；权威状态仍以 GET /approvals/:id 为准。
 */

/** 服务端契约的五种终态；未知字符串不猜测语义（保持待办，交由权威接口）。 */
export const RESOLVED_LABELS: Record<string, string> = {
  approved: '已通过',
  rejected: '已驳回',
  closed_approved: '已通过（其他渠道收口）',
  closed_rejected: '已驳回（其他渠道收口）',
  cancelled: '已取消',
};

export function isApprovalResolvedKind(kind: string): boolean {
  return kind === 'approval_resolved';
}

export interface ApprovalCard {
  refId: string;
  title: string;
  body?: string;
  projectId?: string | null;
  /** 原审批通知的 seq（排序锚点）；仅有 resolved 事件时用事件 seq。 */
  seq: number;
  /** 终态（RESOLVED_LABELS 键）；undefined = 仍待办。 */
  resolved?: string;
}

/**
 * 把通知流折叠成审批卡：approval 提供内容，approval_resolved 按 ref_id 标记终态。
 * 同一审批多条 resolved（乱序/重放边界）取 seq 最大的一条；resolved 先到（原通知
 * 已出最近 100 条窗口）仍渲染终态卡。普通通知与缺 ref_id 的 approval 不进审批卡。
 */
export function approvalCards(notifications: WorkbenchNotification[]): ApprovalCard[] {
  const cards = new Map<string, ApprovalCard>();
  const resolvedSeq = new Map<string, number>();
  for (const n of notifications) {
    const ref = n.ref_id;
    if (!ref) continue;
    if (n.kind === 'approval') {
      const existing = cards.get(ref);
      cards.set(ref, {
        refId: ref,
        title: n.title,
        body: n.body,
        projectId: n.project_id,
        seq: existing?.seq ?? n.seq,
        resolved: existing?.resolved,
      });
    } else if (isApprovalResolvedKind(n.kind)) {
      const state = n.body && Object.hasOwn(RESOLVED_LABELS, n.body) ? n.body : undefined;
      const prevSeq = resolvedSeq.get(ref) ?? -Infinity;
      if (n.seq >= prevSeq) {
        resolvedSeq.set(ref, n.seq);
        const existing = cards.get(ref);
        cards.set(ref, existing
          ? { ...existing, resolved: state }
          : { refId: ref, title: n.title, body: undefined, projectId: n.project_id, seq: n.seq, resolved: state });
      }
    }
  }
  return [...cards.values()].sort((a, b) => a.seq - b.seq);
}
