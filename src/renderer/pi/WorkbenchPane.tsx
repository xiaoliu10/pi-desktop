import { useEffect, useState } from 'react';
import type {
  WorkbenchConfigView,
  WorkbenchNotification,
  WorkbenchStatus,
} from '../../shared/workbench';
import { approvalCards, RESOLVED_LABELS } from './workbench-approvals';

const api = () => window.localPi;

const STATE_LABEL: Record<WorkbenchStatus['state'], { text: string; color: string }> = {
  offline: { text: '离线', color: 'var(--pi-text-tertiary)' },
  registering: { text: '注册中', color: 'var(--pi-orange)' },
  online: { text: '在线', color: '#0a7d33' },
};

/**
 * 设置 → 员工工作台（Synapse C/S 瘦客户端）。
 * 连接配置（地址/令牌/设备名/启用）+ 实时连接状态 + 服务端通知列表 + 人工审批卡。
 * 服务端是唯一真源：本地只存设备标识与游标，通知/审批数据不落盘。
 */
export function WorkbenchPane(props: { busy: boolean; act: (fn: () => Promise<unknown>, message?: string) => Promise<void> }) {
  const [config, setConfig] = useState<WorkbenchConfigView>();
  const [status, setStatus] = useState<WorkbenchStatus>({ enabled: false, state: 'offline' });
  const [notes, setNotes] = useState<WorkbenchNotification[]>([]);
  const [baseUrl, setBaseUrl] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [decided, setDecided] = useState<Record<string, 'approved' | 'rejected'>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true;
    // 快照与推送按 seq 归并（P2-3）：首屏快照 resolve 前到达的推送批次不得被整体覆盖丢掉；
    // 同 seq 去重（404 重注册等边界下服务端可能重发，防 React 重复 key）。
    const merge = (prev: WorkbenchNotification[], batch: WorkbenchNotification[]) => {
      const bySeq = new Map(prev.map(n => [n.seq, n]));
      for (const n of batch) bySeq.set(n.seq, n);
      return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-100);
    };
    void api().workbenchConfig().then(c => { if (alive) { setConfig(c); setBaseUrl(c.baseUrl); setDeviceName(c.deviceName); } }).catch(e => { if (alive) setError(String((e as Error).message || e)); });
    void api().workbenchStatus().then(s => { if (alive) setStatus(s); }).catch(() => undefined);
    void api().workbenchNotifications().then(n => { if (alive) setNotes(prev => merge(prev, n)); }).catch(() => undefined);
    const offStatus = api().onWorkbenchStatus(s => { if (alive) setStatus(s); });
    const offNotes = api().onWorkbenchNotifications(batch => { if (alive) setNotes(prev => merge(prev, batch)); });
    return () => { alive = false; offStatus(); offNotes(); };
  }, []);

  const save = (patch: { enabled?: boolean }) => {
    void props.act(async () => {
      // 停用只发 enabled（P2-4）：配置加载失败时表单为空，不得以空地址/设备名覆盖已存配置。
      const next = await api().workbenchConfigure(patch.enabled === false ? { enabled: false } : {
        baseUrl: baseUrl.trim(),
        deviceName: deviceName.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
        ...patch,
      });
      setConfig(next);
      setToken(''); // 安全：明文不残留
      setError('');
      setStatus(await api().workbenchStatus());
    }, '工作台配置已保存').catch(e => setError(String((e as Error).message || e)));
  };

  const decide = (approvalId: string, decision: 'approved' | 'rejected') => {
    void props.act(async () => {
      const result = await api().workbenchDecide(approvalId, decision, reasons[approvalId] ?? '');
      setDecided(prev => ({ ...prev, [approvalId]: decision }));
      // 服务端幂等重放（P2-5）：明确告知本次是重放，不假装新决策。
      if (result.replayed) setNotice('该审批已处理过，服务端返回了已有决策（幂等重放）。');
    }, decision === 'approved' ? '已通过' : '已驳回').catch(e => setError(String((e as Error).message || e)));
  };

  const st = STATE_LABEL[status.state];
  // resolved 事件按 ref_id 合并为终态（pi-waker ac35571）：跨挂载/多设备一致，不当新待办。
  const cards = approvalCards(notes);
  const pendingCount = cards.filter(c => !c.resolved && !decided[c.refId]).length;

  return (
    <div className="pi-features">
      <section className="pi-features__card">
        <h2>员工工作台（Synapse）</h2>
        <p>服务端托管的人机协作平台：本机作为瘦客户端注册到 Hub，拉取通知并处理人工审批。服务端是唯一真源，本地只保存设备标识与拉取游标。</p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0' }}>
          <span className="pi-mcpdot" style={{ background: st.color }} aria-hidden="true" />
          <strong data-testid="workbench-state">{st.text}</strong>
          {status.error && <span className="pi-features__alert" style={{ margin: 0, padding: '4px 10px' }}>{status.error}</span>}
        </div>
        <label>服务端地址（http(s)）
          <input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://hub.example.com" aria-label="服务端地址" />
        </label>
        <label>账号令牌（Hub 账号体系，非模型 key；留空保持不变）
          <input type="password" value={token} onChange={e => setToken(e.target.value)} placeholder={config?.hasToken ? '已保存，留空保持不变' : 'Bearer 令牌'} aria-label="账号令牌" />
        </label>
        <label>设备名称
          <input value={deviceName} onChange={e => setDeviceName(e.target.value)} placeholder="我的笔记本" aria-label="设备名称" />
        </label>
        {config?.deviceId && <p className="pi-features__badge">设备标识：{config.deviceId}</p>}
        {error && <div className="pi-features__alert" role="alert">{error}</div>}
        {notice && <div className="pi-features__notice" role="status">{notice}</div>}
        <div className="pi-features__actions">
          <button className="pi-btn pi-btn--primary" disabled={props.busy} onClick={() => save({ enabled: true })}>保存并启用</button>
          <button className="pi-btn pi-btn--outline" disabled={props.busy} onClick={() => save({ enabled: false })}>停用</button>
        </div>
      </section>

      <section className="pi-features__card">
        <h2>人工审批（待处理 {pendingCount}）</h2>
        {cards.length === 0 && <div className="pi-features__empty">暂无审批通知。服务端产生人工确认时会推送到这里。</div>}
        {cards.map(c => {
          const id = c.refId;
          // 服务端终态优先于本地乐观标记；本地 decided 仅作推送到达前的即时反馈。
          const done = c.resolved ?? decided[id];
          return (
            <div className="pi-features__row" key={`${c.seq}-${id}`} data-testid="workbench-approval">
              <div>
                <strong>{c.title}</strong>
                {c.body && <p>{c.body}</p>}
                {!done && (
                  <input
                    value={reasons[id] ?? ''}
                    onChange={e => setReasons(prev => ({ ...prev, [id]: e.target.value }))}
                    placeholder="审批理由（可选）"
                    aria-label={`审批理由 ${id}`}
                    style={{ marginTop: 8 }}
                  />
                )}
              </div>
              <div className="pi-features__actions">
                {done
                  ? <span className="pi-features__badge" data-testid="workbench-approval-state">{RESOLVED_LABELS[done] ?? (done === 'approved' ? '已通过' : '已驳回')}</span>
                  : <>
                    <button className="pi-btn pi-btn--primary" disabled={props.busy} onClick={() => decide(id, 'approved')}>通过</button>
                    <button className="pi-btn pi-btn--outline" disabled={props.busy} onClick={() => decide(id, 'rejected')}>驳回</button>
                  </>}
              </div>
            </div>
          );
        })}
      </section>

      <section className="pi-features__card">
        <h2>通知（{notes.length}）</h2>
        {notes.filter(n => n.kind !== 'approval' && n.kind !== 'approval_resolved').length === 0 && <div className="pi-features__empty">暂无通知。</div>}
        {notes.filter(n => n.kind !== 'approval' && n.kind !== 'approval_resolved').slice().reverse().map(n => (
          <div className="pi-features__row" key={n.seq}>
            <div>
              <strong>{n.title}</strong>
              {n.body && <p>{n.body}</p>}
            </div>
            <span className="pi-features__badge">{n.kind}</span>
          </div>
        ))}
      </section>
    </div>
  );
}
