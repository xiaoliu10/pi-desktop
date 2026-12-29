// browser-bridge（主进程 desktop-browser 通道）：
// ① normalizeBrowserPayload 对扩展载荷做 fail-closed 校验（动作枚举 / URL 协议 / ref 形状 / 限幅）；
// ② 判定 helper 供 backend 拦截使用；不合法一律回 {ok:false,error}，绝不进渲染层。
import { describe, expect, it } from 'vitest';
import { BROWSER_CHANNEL, BROWSER_DIALOG_TIMEOUT_MS, normalizeBrowserPayload, isBrowserChannel } from '../src/main/pi/browser-bridge';

describe('browser bridge channel', () => {
  it('channel title is the reserved desktop-browser and dialog timeout is bounded', () => {
    expect(BROWSER_CHANNEL).toBe('desktop-browser');
    expect(BROWSER_DIALOG_TIMEOUT_MS).toBeGreaterThanOrEqual(30000);
    expect(BROWSER_DIALOG_TIMEOUT_MS).toBeLessThanOrEqual(120000);
  });

  it('isBrowserChannel only matches the reserved title', () => {
    expect(isBrowserChannel('desktop-browser')).toBe(true);
    expect(isBrowserChannel('desktop-automation')).toBe(false);
    expect(isBrowserChannel(undefined as unknown as string)).toBe(false);
  });
});

describe('normalizeBrowserPayload', () => {
  const ok = (obj: unknown) => normalizeBrowserPayload(JSON.stringify(obj));

  it('passes a plain list through with v normalized', () => {
    const r = ok({ action: 'list' });
    expect(r).toMatchObject({ ok: true, action: 'list' });
    if (r.ok) expect(r.params).toMatchObject({ v: 1, action: 'list' });
  });

  it.each([undefined, null, 'not-json', 42])('fails closed on malformed payloads (%s)', (raw) => {
    const r = normalizeBrowserPayload(raw as string);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBeTruthy();
  });

  it('rejects unknown actions with the supported list', () => {
    const r = ok({ action: 'drag' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('list / open / navigate');
  });

  it('open/navigate require url and only allow http/https (no file:/javascript:/data:)', () => {
    expect(ok({ action: 'open' }).ok).toBe(false);
    expect(ok({ action: 'navigate', url: '' }).ok).toBe(false);
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,<b>', 'ftp://x.com']) {
      const r = ok({ action: 'open', url });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('http');
    }
    expect(ok({ action: 'navigate', url: 'https://example.com' }).ok).toBe(true);
    expect(ok({ action: 'open', url: 'http://127.0.0.1:4173/x' }).ok).toBe(true);
  });

  it('ref must look like e<number>; click/type require it', () => {
    expect(ok({ action: 'click' }).ok).toBe(false);
    expect(ok({ action: 'click', ref: 'button#go' }).ok).toBe(false);
    expect(ok({ action: 'click', ref: 'e12' })).toMatchObject({ ok: true, action: 'click' });
    expect(ok({ action: 'type', ref: 'e1', text: 'x' })).toMatchObject({ ok: true, action: 'type' });
    expect(ok({ action: 'type', ref: 'e1' }).ok).toBe(false);
  });

  it('type requires non-empty text; clear is honored', () => {
    expect(ok({ action: 'type', ref: 'e1', text: '' }).ok).toBe(false);
    const r = ok({ action: 'type', ref: 'e1', text: 'abc', clear: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.params as any).clear).toBe(true);
  });

  it('evaluate requires code and caps its length', () => {
    expect(ok({ action: 'evaluate' }).ok).toBe(false);
    expect(ok({ action: 'evaluate', code: 'x'.repeat(100001) }).ok).toBe(false);
    expect(ok({ action: 'evaluate', code: '1+1', userGesture: true })).toMatchObject({ ok: true });
  });

  it('timeoutMs is clamped into [1000, 30000]; out-of-band values are corrected, not rejected', () => {
    const lo = ok({ action: 'snapshot', timeoutMs: 1 });
    const hi = ok({ action: 'snapshot', timeoutMs: 999999 });
    const mid = ok({ action: 'snapshot', timeoutMs: 8000 });
    expect(lo.ok && hi.ok && mid.ok).toBe(true);
    if (lo.ok) expect((lo.params as any).timeoutMs).toBe(1000);
    if (hi.ok) expect((hi.params as any).timeoutMs).toBe(30000);
    if (mid.ok) expect((mid.params as any).timeoutMs).toBe(8000);
  });

  it('maxElements clamps to [1, 500]; deltaY must be a finite number when present', () => {
    const big = ok({ action: 'snapshot', maxElements: 9999 });
    expect(big.ok).toBe(true);
    if (big.ok) expect((big.params as any).maxElements).toBe(500);
    expect(ok({ action: 'scroll', deltaY: Number.NaN }).ok).toBe(false);
    expect(ok({ action: 'scroll' })).toMatchObject({ ok: true, action: 'scroll' });
  });

  it('screenshot accepts an optional save path (writable-looking absolute path)', () => {
    expect(ok({ action: 'screenshot', path: '/tmp/shot.png' })).toMatchObject({ ok: true });
    expect(ok({ action: 'screenshot', path: 'relative/shot.png' }).ok).toBe(false);
  });

  it('scroll.ref must look like e<number> (invalid ref rejected, not silently dropped)', () => {
    // 旧实现会静默丢掉无效 ref 并降级成整页滚动——行为意外，必须拒绝。
    expect(ok({ action: 'scroll', ref: 'container', deltaY: 100 }).ok).toBe(false);
    expect(ok({ action: 'scroll', ref: 'e3', deltaY: 100 })).toMatchObject({ ok: true, action: 'scroll' });
  });

  it('screenshot save path rejects control bytes (null byte injection)', () => {
    expect(ok({ action: 'screenshot', path: '/tmp/a\0evil.png' }).ok).toBe(false);
    expect(ok({ action: 'screenshot', path: '/tmp/ok.png' })).toMatchObject({ ok: true });
  });
});
