import { describe, it, expect } from 'vitest';
import { approvalCards, isApprovalResolvedKind, RESOLVED_LABELS, type ApprovalCard } from '../../src/renderer/pi/workbench-approvals';
import type { WorkbenchNotification } from '../../src/shared/workbench';

// pi-waker ac35571 契约（cs-workbench-architecture.md §4「已决状态广播」）：
// kind='approval_resolved'、ref_id=审批 id、body=终态字符串。渲染层按 ref_id 合并到
// 对应审批卡（标记终态，不当新待办）；幂等重放/二次收口服务端不重复推。
const approval = (seq: number, ref: string, title = '部署到生产'): WorkbenchNotification =>
  ({ seq, kind: 'approval', title, ref_id: ref });
const resolved = (seq: number, ref: string, body: string): WorkbenchNotification =>
  ({ seq, kind: 'approval_resolved', title: '部署到生产', ref_id: ref, body });

describe('approvalCards：resolved 事件按 ref_id 合并为终态', () => {
  it('待审批 + resolved(approved) → 单卡终态 approved，不再是待办', () => {
    const cards = approvalCards([approval(1, 'ap_1'), resolved(2, 'ap_1', 'approved')]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ refId: 'ap_1', resolved: 'approved' });
  });

  it('五种终态都被识别：approved/rejected/closed_approved/closed_rejected/cancelled', () => {
    for (const state of ['approved', 'rejected', 'closed_approved', 'closed_rejected', 'cancelled'] as const) {
      const cards = approvalCards([approval(1, 'ap_x'), resolved(2, 'ap_x', state)]);
      expect(cards[0]?.resolved, state).toBe(state);
      expect(RESOLVED_LABELS[state]).toBeTruthy();
    }
  });

  it('resolved 先到（原通知已出 100 条窗口）→ 仍渲染终态卡，不当新待办', () => {
    const cards = approvalCards([resolved(9, 'ap_old', 'closed_rejected')]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ refId: 'ap_old', resolved: 'closed_rejected' });
  });

  it('无 resolved 的审批保持待办；不同 ref_id 互不影响', () => {
    const cards = approvalCards([approval(1, 'ap_1'), approval(2, 'ap_2'), resolved(3, 'ap_1', 'rejected')]);
    expect(cards).toHaveLength(2);
    const byId = new Map(cards.map(c => [c.refId, c]));
    expect(byId.get('ap_1')?.resolved).toBe('rejected');
    expect(byId.get('ap_2')?.resolved).toBeUndefined();
  });

  it('同一审批多条 resolved（乱序/重放边界）取 seq 最大的一条', () => {
    const cards = approvalCards([approval(1, 'ap_1'), resolved(5, 'ap_1', 'cancelled'), resolved(3, 'ap_1', 'approved')]);
    expect(cards[0]?.resolved).toBe('cancelled');
  });

  it('未知终态字符串不猜测语义：保持待办（权威状态以 GET /approvals/:id 为准）', () => {
    const cards = approvalCards([approval(1, 'ap_1'), resolved(2, 'ap_1', 'weird-state')]);
    expect(cards[0]?.resolved).toBeUndefined();
  });

  it('普通 info 通知与无 ref_id 的 approval 不进审批卡', () => {
    const cards = approvalCards([
      { seq: 1, kind: 'info', title: '任务完成' },
      { seq: 2, kind: 'approval', title: '缺 ref' },
    ]);
    expect(cards).toEqual([]);
  });

  it('isApprovalResolvedKind 只认 approval_resolved', () => {
    expect(isApprovalResolvedKind('approval_resolved')).toBe(true);
    expect(isApprovalResolvedKind('approval')).toBe(false);
    expect(isApprovalResolvedKind('info')).toBe(false);
  });

  it('卡片保留原审批的标题/正文/项目信息（resolved 事件不覆盖原通知内容）', () => {
    const cards: ApprovalCard[] = approvalCards([
      { seq: 1, kind: 'approval', title: '原审批标题', body: '原审批正文', ref_id: 'ap_1', project_id: 'p1' },
      { seq: 2, kind: 'approval_resolved', title: '事件标题', ref_id: 'ap_1', body: 'approved' },
    ]);
    expect(cards[0]).toMatchObject({ title: '原审批标题', body: '原审批正文', projectId: 'p1', resolved: 'approved' });
  });
});
