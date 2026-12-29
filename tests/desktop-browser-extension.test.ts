// desktop_browser 浏览器自动化工具（扩展侧）：
// ① 源契约：backend 拦截 desktop-browser 通道、-e 注入、extraResources 打包、shared 事件、adapter 分发；
// ② 扩展侧：9 个动作的载荷编码（list/open/navigate/snapshot/click/type/scroll/evaluate/screenshot）、
//    参数校验 fail-fast、取消语义、Desktop 失败透传、screenshot 图片块直传。
// 铁律：本工具的一切输入都注入到工作台 webview 内部——绝不调用全局鼠标/键盘 API。
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

it('source contract: backend 拦截 + -e 注入 + extraResources + shared 事件 + adapter 分发全部就位', () => {
  const backend = fs.readFileSync('src/main/pi/backend.ts', 'utf8');
  expect(backend).toContain("req.title === 'desktop-browser'");
  expect(backend).toContain('normalizeBrowserPayload');
  expect(backend).toContain('...browserArgs');
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  expect(JSON.stringify(pkg.build.extraResources)).toContain('desktop-browser');
  const shared = fs.readFileSync('src/shared/pi.ts', 'utf8');
  expect(shared).toContain("type: 'browser-agent'");
  const adapter = fs.readFileSync('src/renderer/pi/adapter.ts', 'utf8');
  expect(adapter).toContain("case 'browser-agent'");
  const bridge = fs.readFileSync('src/main/pi/browser-bridge.ts', 'utf8');
  expect(bridge).toContain('normalizeBrowserPayload');
});

it('extension ships with the guardrail description (no global mouse/keyboard)', async () => {
  const mod = await import('../extensions/desktop-browser/index.mjs');
  const tools: Record<string, any> = {};
  (mod.default as any)({ registerTool: (t: any) => { tools[t.name] = t; } });
  const tool = tools['desktop_browser'];
  expect(tool).toBeTruthy();
  const desc = String(tool.description);
  expect(desc).toContain('不碰系统鼠标');
  expect(desc).toContain('工作台浏览器');
});

describe('desktop_browser extension payloads', () => {
  async function loadTool() {
    const mod = await import('../extensions/desktop-browser/index.mjs');
    const tools: Record<string, any> = {};
    (mod.default as any)({ registerTool: (t: any) => { tools[t.name] = t; } });
    return tools['desktop_browser'] as any;
  }
  function fakeCtx(reply: string | undefined) {
    const captured: { title: string; payload: string }[] = [];
    const ui = { input: vi.fn(async (title: string, payload: string) => { captured.push({ title, payload }); return reply; }) };
    return { captured, ctx: { ui } };
  }

  it('list sends the reserved channel title and encodes {v:1, action}', async () => {
    const tool = await loadTool();
    const { captured, ctx } = fakeCtx(JSON.stringify({ ok: true, action: 'list', tabs: [{ id: 'tab-1', url: 'https://a.com', title: 'A', active: true }] }));
    const result = await tool.execute('c1', { action: 'list' }, undefined, undefined, ctx);
    expect(captured[0].title).toBe('desktop-browser');
    expect(JSON.parse(captured[0].payload)).toMatchObject({ v: 1, action: 'list' });
    expect(result.content[0].text).toContain('tab-1');
    expect(result.content[0].text).toContain('A');
  });

  it.each([
    ['open', { action: 'open', url: 'https://example.com' }, { url: 'https://example.com' }],
    ['navigate', { action: 'navigate', url: 'https://example.com/x', target: 'tab-1' }, { url: 'https://example.com/x', target: 'tab-1' }],
    ['snapshot', { action: 'snapshot', maxElements: 50 }, { maxElements: 50 }],
    ['click', { action: 'click', ref: 'e3' }, { ref: 'e3' }],
    ['type', { action: 'type', ref: 'e5', text: '你好 world', clear: true }, { ref: 'e5', text: '你好 world', clear: true }],
    ['scroll', { action: 'scroll', deltaY: 600 }, { deltaY: 600 }],
    ['evaluate', { action: 'evaluate', code: 'document.title' }, { code: 'document.title' }],
    ['screenshot', { action: 'screenshot' }, {}],
  ])('%s encodes its params into the payload', async (_name, params, expected) => {
    const tool = await loadTool();
    const { captured, ctx } = fakeCtx(JSON.stringify({ ok: true, action: (_name as string) }));
    await tool.execute('c2', params, undefined, undefined, ctx);
    const sent = JSON.parse(captured[0].payload);
    expect(sent).toMatchObject({ v: 1, ...expected });
    expect(Object.keys(sent)).toContain('action');
  });

  it('open passes newTab and navigate/snapshot defaults are omitted when unset', async () => {
    const tool = await loadTool();
    const { captured, ctx } = fakeCtx(JSON.stringify({ ok: true }));
    await tool.execute('c3', { action: 'open', url: 'https://example.com', newTab: true }, undefined, undefined, ctx);
    expect(JSON.parse(captured[0].payload).newTab).toBe(true);
    const { captured: c2, ctx: ctx2 } = fakeCtx(JSON.stringify({ ok: true }));
    await tool.execute('c4', { action: 'snapshot' }, undefined, undefined, ctx2);
    const sent = JSON.parse(c2[0].payload);
    expect(sent.maxElements).toBeUndefined(); // 默认值由 Desktop 侧裁决，扩展不越权
    expect(sent.timeoutMs).toBeUndefined();
  });

  it('validates before contacting Desktop: missing url/ref/text/code and unknown action all throw', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx(JSON.stringify({ ok: true }));
    await expect(tool.execute('c5', { action: 'open' }, undefined, undefined, ctx)).rejects.toThrow(/url/);
    await expect(tool.execute('c6', { action: 'navigate', target: 't' }, undefined, undefined, ctx)).rejects.toThrow(/url/);
    await expect(tool.execute('c7', { action: 'click' }, undefined, undefined, ctx)).rejects.toThrow(/ref/);
    await expect(tool.execute('c8', { action: 'type', ref: 'e1' }, undefined, undefined, ctx)).rejects.toThrow(/text/);
    await expect(tool.execute('c9', { action: 'evaluate' }, undefined, undefined, ctx)).rejects.toThrow(/code/);
    await expect(tool.execute('c10', { action: 'drag', ref: 'e1' } as any, undefined, undefined, ctx)).rejects.toThrow();
    await expect(tool.execute('c11', { action: 'click', ref: 'button#go' }, undefined, undefined, ctx)).rejects.toThrow(/ref/); // ref 形状必须是 e<数字>
  });

  it('timeoutMs is clamped client-side; out-of-range throws', async () => {
    const tool = await loadTool();
    const { captured, ctx } = fakeCtx(JSON.stringify({ ok: true }));
    await tool.execute('c12', { action: 'snapshot', timeoutMs: 8000 }, undefined, undefined, ctx);
    expect(JSON.parse(captured[0].payload).timeoutMs).toBe(8000);
    await expect(tool.execute('c13', { action: 'snapshot', timeoutMs: 5 }, undefined, undefined, ctx)).rejects.toThrow(/timeout/i);
    await expect(tool.execute('c14', { action: 'snapshot', timeoutMs: 99999 }, undefined, undefined, ctx)).rejects.toThrow(/timeout/i);
  });

  it('cancellation surfaces as cancelled details without throwing', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx(undefined);
    const result = await tool.execute('c15', { action: 'list' }, undefined, undefined, ctx);
    expect(result.details).toMatchObject({ cancelled: true });
  });

  it('Desktop-side failures are surfaced as text, not exceptions', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx(JSON.stringify({ ok: false, error: '浏览器面板未打开' }));
    const result = await tool.execute('c16', { action: 'list' }, undefined, undefined, ctx);
    expect(result.content[0].text).toContain('浏览器面板未打开');
  });

  it('screenshot replies keep the image block for the model (base64 png passthrough)', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx(JSON.stringify({ ok: true, action: 'screenshot', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSU', url: 'https://a.com' }));
    const result = await tool.execute('c17', { action: 'screenshot' }, undefined, undefined, ctx);
    const image = (result.content as any[]).find((c) => c.type === 'image');
    expect(image).toMatchObject({ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSU' });
    expect(result.content[0].text).toContain('截图');
  });

  it('evaluate replies carry the serialized result text', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx(JSON.stringify({ ok: true, action: 'evaluate', result: '页面标题' }));
    const result = await tool.execute('c18', { action: 'evaluate', code: 'document.title' }, undefined, undefined, ctx);
    expect(result.content[0].text).toContain('页面标题');
  });

  it('malformed Desktop replies fail soft with a retry hint', async () => {
    const tool = await loadTool();
    const { ctx } = fakeCtx('not-json');
    const result = await tool.execute('c19', { action: 'list' }, undefined, undefined, ctx);
    expect(result.content[0].text).toContain('无法解析');
  });
});
