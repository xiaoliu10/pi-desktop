// desktop-browser 通道回归（复核修订项，2026-12-29）：
// ① 远控隔离：browser-agent 事件绝不进远控 SSE（fail-open 降级时也不漏）；
// ② 主进程只转发校验后的参数（norm.params），不透传原始越界载荷；
// ③ pendingDialogs / 远端 respond 守卫：内部通道不进远控待审批列表、不可被远端抢答；
// ④ 渲染层执行器：click 逐段 await sendInputEvent 并传播失败、evaluate 字符串上限、
//    scroll(ref) 脚本可求值、open 只走工作台 opener（不碰聊天链接通道/系统浏览器）。
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteServer } from '../src/main/pi/remote-server';
import { PiBackend } from '../src/main/pi/backend';
import { SessionIndex } from '../src/main/pi/session-index';
import type { PiEvent } from '../src/shared/pi';
import { handleBrowserAgentEvent, setBrowserAgentOpener, setBrowserAgentRegistry, type BrowserAgentRegistry } from '../src/renderer/pi/browser-agent';

describe('remote isolation (P0)', () => {
  it('browser-agent events never reach the remote SSE stream, even when visibility fails open', () => {
    const server = Object.create(RemoteServer.prototype) as RemoteServer & { sseClients: Set<unknown>; visibility: unknown };
    const written: string[] = [];
    (server as any).sseClients = new Set([{ write: (s: string) => written.push(s) }]);
    // 可见性源故障 = 既有 fail-open 契约；browser-agent 必须在 fail-open 之前被拦下。
    (server as any).visibility = { snapshot: () => { throw new Error('visibility boom'); }, invalidate: () => undefined };
    server.publish({ type: 'browser-agent', key: 'k', generation: 'g', request: { id: 'r', method: 'input', title: 'desktop-browser' } } as never);
    expect(written).toEqual([]);
    // 对照：普通 ui 事件在可见性故障时照旧放行（fail-open 契约不因本修复收窄）。
    server.publish({ type: 'ui', key: 'k', generation: 'g', request: { id: 'r2', method: 'confirm' } } as never);
    expect(written.length).toBe(1);
  });

  it('pendingDialogs excludes desktop-browser dialogs; remote respond is rejected for them', () => {
    const root = fs.mkdtempSync('db-channel-');
    try {
      const owned = root + '/desktop';
      fs.mkdirSync(owned, { recursive: true });
      const index = new SessionIndex([root, owned], owned);
      const events: PiEvent[] = [];
      const backend = new PiBackend(
        { executable: '/bin/true', version: '0.0.0', supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] },
        index, owned, root + '/policy.mjs', e => events.push(structuredClone(e)),
      );
      const run = {
        view: { key: 'k1', generation: 'g1', status: 'running' },
        eventCount: 0, lastEventAt: Date.now(), stopUnconfirmed: false,
        outputPerformance: { observe: () => undefined },
        dialogs: new Map<string, { timer?: ReturnType<typeof setTimeout>; method: string; request: unknown }>(),
        client: { send: () => undefined },
      };
      (backend as unknown as { active: Map<string, unknown> }).active.set('k1', run);
      const fire = (req: Record<string, unknown>) => (backend as unknown as { onEvent: (r: unknown, e: unknown) => void }).onEvent(run, { type: 'extension_ui_request', ...req });
      try {
        // 校验后只转发 norm.params：越界 timeoutMs/maxElements 被钳到 30000/500。
        fire({ method: 'input', id: 'r1', title: 'desktop-browser', placeholder: JSON.stringify({ action: 'snapshot', timeoutMs: 99999, maxElements: 99999 }) });
        const forwarded = events.find(e => e.type === 'browser-agent') as { request: { placeholder: string } } | undefined;
        expect(forwarded).toBeTruthy();
        expect(forwarded!.request.placeholder).toBe(JSON.stringify({ v: 1, action: 'snapshot', maxElements: 500, timeoutMs: 30000 }));
        // 内部通道不进远控待审批列表；远端抢答被守卫拒绝。
        expect(backend.pendingDialogs('k1')).toEqual([]);
        expect(() => backend.assertNotBrowserDialog('k1', 'r1')).toThrow(/远控应答|内部通道/);
        // 对照：普通 input 对话照常出现在 pendingDialogs，守卫不拦。
        fire({ method: 'input', id: 'r2', placeholder: 'plain question' });
        expect(backend.pendingDialogs('k1').map(d => d.request.id)).toEqual(['r2']);
        expect(() => backend.assertNotBrowserDialog('k1', 'r2')).not.toThrow();
      } finally {
        for (const d of run.dialogs.values()) if (d.timer) clearTimeout(d.timer);
        run.dialogs.clear();
        (backend as unknown as { active: Map<string, unknown> }).active.delete('k1');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('source contract: remote data respond is guarded and SSE filter lists desktop-browser', () => {
    const index = fs.readFileSync('src/main/index.ts', 'utf8');
    expect(index).toContain('assertNotBrowserDialog'); // 远控 /api/respond 守卫接线
    const remote = fs.readFileSync('src/main/pi/remote-server.ts', 'utf8');
    expect(remote).toContain("if (event.type === 'browser-agent') return false;"); // fail-open 之前拦截
    expect(remote).toContain("'desktop-browser'"); // viewer INTERNAL_CHANNELS 防御位
    const backend = fs.readFileSync('src/main/pi/backend.ts', 'utf8');
    expect(backend).toContain('JSON.stringify(norm.params)'); // 只转发校验后参数
  });
});

describe('renderer executor (P0/P1)', () => {
  let replies: unknown[] = [];
  const installWindow = (): void => {
    replies = [];
    (globalThis as unknown as { window: unknown }).window = { localPi: { respond: (_k: string, _g: string, r: unknown) => replies.push(r) } };
  };
  afterEach(() => { setBrowserAgentRegistry(null); setBrowserAgentOpener(null); });

  const stubDoc = (el: Record<string, unknown>) => ({
    querySelector: () => el,
    elementFromPoint: () => el,
    activeElement: el,
  });
  const baseEl = {
    disabled: false, getAttribute: () => null, scrollIntoView: () => undefined,
    getBoundingClientRect: () => ({ x: 1, y: 2, width: 10, height: 20 }),
    tagName: 'BUTTON', isContentEditable: false,
  };

  function makeRegistry(webview: Record<string, unknown>, resolveTarget = true): BrowserAgentRegistry {
    return {
      list: () => [],
      resolve: () => (resolveTarget ? { id: 't1', url: 'https://x.com', title: 'T', active: true, loading: false, webview: webview as never } : null),
      open: async () => ({ id: 't1', url: 'https://x.com', title: 'T', active: true, loading: false, webview: webview as never }),
    };
  }

  it('click awaits each sendInputEvent in order and propagates dispatch failures', async () => {
    installWindow();
    const sent: string[] = [];
    const webview = {
      executeJavaScript: async (code: string) => new Function('document', `return (${code})`)(stubDoc(baseEl)),
      sendInputEvent: async (ev: { type: string }) => {
        sent.push(ev.type);
        if (ev.type === 'mouseDown') await new Promise(r => setTimeout(r, 25));
        if (ev.type === 'mouseUp') throw new Error('guest gone');
      },
      insertText: () => undefined,
    };
    setBrowserAgentRegistry(makeRegistry(webview));
    await handleBrowserAgentEvent('k', 'g', { id: 'r', method: 'input', title: 'desktop-browser', placeholder: JSON.stringify({ v: 1, action: 'click', ref: 'e1' }) } as never);
    expect(sent).toEqual(['mouseMove', 'mouseDown', 'mouseUp']);
    const result = JSON.parse((replies[0] as { value: string }).value) as { ok: boolean; error: string };
    expect(result.ok).toBe(false);
    expect(result.error).toContain('派发失败');
  });

  it('evaluate caps oversized string results instead of passing them through', async () => {
    installWindow();
    const webview = {
      executeJavaScript: async () => 'x'.repeat(300000),
      sendInputEvent: () => undefined, insertText: () => undefined,
    };
    setBrowserAgentRegistry(makeRegistry(webview));
    await handleBrowserAgentEvent('k', 'g', { id: 'r', method: 'input', title: 'desktop-browser', placeholder: JSON.stringify({ v: 1, action: 'evaluate', code: 'big' }) } as never);
    const result = JSON.parse((replies[0] as { value: string }).value) as { ok: boolean; result: string };
    expect(result.ok).toBe(true);
    expect(result.result.length).toBeLessThanOrEqual(200010);
    expect(result.result.endsWith('…(截断)')).toBe(true);
  });

  it('scroll with a ref produces a runnable IIFE script (paren fix) and returns scrollY', async () => {
    installWindow();
    const scripts: string[] = [];
    const webview = {
      executeJavaScript: async (code: string) => {
        scripts.push(code);
        return new Function('document', 'window', `return (${code})`)({ querySelector: () => null }, { scrollY: 5 });
      },
      sendInputEvent: () => undefined, insertText: () => undefined,
    };
    setBrowserAgentRegistry(makeRegistry(webview));
    await handleBrowserAgentEvent('k', 'g', { id: 'r', method: 'input', title: 'desktop-browser', placeholder: JSON.stringify({ v: 1, action: 'scroll', ref: 'e1', deltaY: 200 }) } as never);
    const result = JSON.parse((replies[0] as { value: string }).value) as { ok: boolean; scrollY: number };
    expect(result.ok).toBe(true);
    expect(result.scrollY).toBe(5);
    expect(scripts[0].startsWith('((ref) =>')).toBe(true);
  });

  it('open only drives the workbench opener (never the chat-link channel / system browser)', async () => {
    installWindow();
    let opened = false;
    const webview = { executeJavaScript: async () => 1, sendInputEvent: () => undefined, insertText: () => undefined };
    setBrowserAgentRegistry(null);
    setBrowserAgentOpener(() => {
      opened = true;
      setBrowserAgentRegistry(makeRegistry(webview));
    });
    await handleBrowserAgentEvent('k', 'g', { id: 'r', method: 'input', title: 'desktop-browser', placeholder: JSON.stringify({ v: 1, action: 'open', url: 'https://x.com' }) } as never);
    expect(opened).toBe(true);
    const result = JSON.parse((replies[0] as { value: string }).value) as { ok: boolean; tab: { id: string } };
    expect(result.ok).toBe(true);
    expect(result.tab.id).toBe('t1');
    const source = fs.readFileSync('src/renderer/pi/browser-agent.ts', 'utf8');
    expect(source).not.toContain('requestOpenInBrowser'); // 聊天链接通道可能回退系统浏览器，禁止复用
    expect(source).toContain("type: 'mouseMove'"); // Electron 类型名（非 mouseMoved）
  });
});
