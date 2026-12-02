import { useEffect, useState } from 'react';

interface ApprovalRequest { id: string; title: string; detail: string; cwd: string }

/**
 * 本机 Antigravity 子代理的权限审批卡片。
 *
 * ACP 的 session/request_permission 经主进程桥转成这里的一次选择；
 * 只回「本次允许 / 拒绝」，不提供持久授权。超时或窗口关闭由主进程按拒绝结算。
 */
export function AgyApprovalCard() {
  const [request, setRequest] = useState<ApprovalRequest | undefined>();

  useEffect(() => {
    const off = window.localPi?.onAgyApproval(next => setRequest(next));
    return () => { off?.(); };
  }, []);

  if (!request) return null;
  const answer = (decision: 'allow' | 'deny') => {
    const id = request.id;
    setRequest(undefined);
    void window.localPi?.agyApprovalRespond(id, decision);
  };

  return (
    <section className="pi-extdock pi-connectmodal" role="dialog" aria-label="Antigravity 权限审批" data-testid="agy-approval">
      <small className="pi-connectmodal__tag">Antigravity 子代理 · 仅本次调用</small>
      <div className="pi-connectmodal__body">
        <strong>{request.title}</strong>
        <p>{request.detail}</p>
        <p className="pi-memory__hint">{request.cwd}</p>
      </div>
      <div className="pi-features__actions">
        <button className="pi-btn pi-btn--primary" data-testid="agy-approval-allow" onClick={() => answer('allow')}>允许本次</button>
        <button className="pi-btn pi-btn--outline" data-testid="agy-approval-deny" onClick={() => answer('deny')}>拒绝</button>
      </div>
    </section>
  );
}
