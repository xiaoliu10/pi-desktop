import { useState } from 'react';
import type { AgyQuotaBucket, AgyUsageResult } from '../../shared/agy-usage';
import { usePiStore } from './adapter';

const copy = {
  zh: {
    title: 'Antigravity 用量', query: '查询额度', refresh: '刷新额度', busy: '查询中…',
    querying: '正在查询额度…', remaining: '剩余', reset: '重置时间', checked: '查询时间',
    initial: '查询本机 agy 当前登录账号的模型额度。', short: '5 小时', weekly: '每周',
    missing: '未检测到 agy。请安装 Antigravity CLI 并确保命令在 PATH 中。',
    unsupported: '请升级 Antigravity CLI 至 1.5.22 或更高版本后重试。',
    'signed-out': '请在终端登录 Antigravity CLI，然后重新查询。',
    timeout: '查询超时，请重试。', empty: '当前账号没有可显示的额度信息。',
    failed: '查询失败。可在终端运行 agy usage --json 检查，然后重试。',
  },
  en: {
    title: 'Antigravity usage', query: 'Check quota', refresh: 'Refresh quota', busy: 'Checking…',
    querying: 'Checking quota…', remaining: 'Remaining', reset: 'Resets', checked: 'Checked',
    initial: 'Check model quotas for the account signed in to your local Antigravity CLI.', short: '5 hours', weekly: 'Weekly',
    missing: 'Install Antigravity CLI and make sure agy is on your PATH.',
    unsupported: 'Update Antigravity CLI to 1.5.22 or newer and try again.',
    'signed-out': 'Sign in to Antigravity CLI in your terminal and try again.',
    timeout: 'The quota check timed out. Try again.', empty: 'This account returned no quota information.',
    failed: 'Could not check quota. Run agy usage --json in your terminal, then try again.',
  },
} as const;

export function AgyUsageSetting() {
  const lang = usePiStore(state => state.lang);
  const zh = lang === 'zh';
  const t = zh ? copy.zh : copy.en;
  const locale = zh ? 'zh-CN' : 'en';
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AgyUsageResult>();

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await window.localPi?.agyUsage() ?? { status: 'failed' });
    } catch {
      setResult({ status: 'failed' });
    } finally {
      setBusy(false);
    }
  };

  const intervalLabel = (bucket: AgyQuotaBucket) => {
    if (bucket.window === '5h') return t.short;
    if (bucket.window === 'weekly') return t.weekly;
    return bucket.window || bucket.name;
  };
  const formatTime = (timestamp: number, detail: boolean) => new Intl.DateTimeFormat(locale, {
    ...(detail ? { dateStyle: 'medium' } : {}), timeStyle: 'short',
  }).format(timestamp);
  const formatPercent = (fraction: number) => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(fraction);

  return (
    <section className="pi-features__card" aria-label={t.title}>
      <div className="pi-agy-usage__heading">
        <h2>{t.title}</h2>
        <button className="pi-btn pi-btn--outline" type="button" disabled={busy} onClick={() => void refresh()}>
          {busy ? t.busy : result ? t.refresh : t.query}
        </button>
      </div>
      <p role="status">{busy ? t.querying : !result ? t.initial : result.status !== 'ok' ? t[result.status] : <>
        {t.checked} <time dateTime={new Date(result.checkedAt).toISOString()}>{formatTime(result.checkedAt, false)}</time>
      </>}</p>
      {result?.status === 'ok' && <div className="pi-agy-usage__groups">
        {result.groups.map((group, index) => <div className="pi-agy-usage__group" key={index}>
          <h3>{group.name}</h3>
          {group.buckets.map((bucket, bucketIndex) => <div className="pi-agy-usage__bucket" key={bucketIndex}>
            <div className="pi-agy-usage__row">
              <span>{intervalLabel(bucket)}</span>
              <strong>{t.remaining} {formatPercent(bucket.remainingFraction)}</strong>
            </div>
            <meter min={0} max={1} value={bucket.remainingFraction} aria-label={group.name + ' · ' + intervalLabel(bucket) + ' · ' + t.remaining} />
            {bucket.resetAt !== undefined && <small>{t.reset} <time dateTime={new Date(bucket.resetAt).toISOString()}>{formatTime(bucket.resetAt, true)}</time></small>}
          </div>)}
        </div>)}
      </div>}
    </section>
  );
}
