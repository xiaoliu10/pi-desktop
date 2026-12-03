import { useEffect, useState } from 'react';
import { usePiStore } from './adapter';

interface AgyStatus { available: boolean; version?: string; enabled: boolean }

/**
 * 「优先 agy 子代理」开关。
 *
 * 打开后，未显式指定 agent 的子代理任务先交给本机 Antigravity CLI（官方 ACP 接口），
 * 基础设施失败时自动回退到 Pi 子代理。Desktop 不发起登录、不读取凭据：
 * 登录态完全由 CLI 自己管理。
 */
export function AgySubagentSetting() {
  const [status, setStatus] = useState<AgyStatus | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preferences = usePiStore(state => state.desktopPreferences);
  const enabled = preferences?.agySubagents === true;

  useEffect(() => {
    let active = true;
    window.localPi?.agyStatus().then(value => { if (active) setStatus(value); }).catch(() => { if (active) setStatus({ available: false, enabled: false }); });
    return () => { active = false; };
  }, []);

  const save = async (next: boolean) => {
    setBusy(true);
    setError('');
    try {
      await window.localPi!.saveDesktopSettings({ agySubagents: next });
      usePiStore.setState(state => ({ desktopPreferences: { ...(state.desktopPreferences ?? {}), agySubagents: next } as typeof state.desktopPreferences }));
      setStatus(current => current ? { ...current, enabled: next } : current);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pi-features__card" data-testid="agy-setting">
      <h2>优先使用本机 Antigravity 子代理</h2>
      <label className="pi-features__check">
        <input
          type="checkbox"
          data-testid="agy-toggle"
          checked={enabled}
          disabled={busy}
          onChange={e => void save(e.target.checked)}
        />
        未指定 agent 的子代理任务先交给本机 agy
      </label>
      <p>
        通过官方 ACP 接口调用本机 Antigravity CLI；权限请求按当前访问模式弹桌面审批。
        agy 不可用、启动失败、非零退出或超时时，自动用 Pi 子代理重跑同一任务。
        显式点名的 agent（如 code-reviewer）不受影响。
      </p>
      <p data-testid="agy-detection">
        {status === undefined
          ? '正在检测本机 agy…'
          : status.available
            ? `已检测到 agy ${status.version ?? ''}`.trim()
            : '未检测到 agy：请先安装 Antigravity CLI 并确保 agy 在 PATH 中；开关仍可保存，任务会直接走 Pi 子代理。'}
      </p>
      <p className="pi-memory__hint">登录由 CLI 自己管理：Desktop 不发起登录、不读取或保存任何凭据。</p>
      {error && <p className="pi-features__error" data-testid="agy-error">{error}</p>}
    </section>
  );
}
