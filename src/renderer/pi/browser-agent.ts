/**
 * browser-agent（渲染层 desktop-browser 执行器）：
 * 主进程把校验过的载荷经 {type:'browser-agent'} 事件送到这里执行；一切输入通过
 * WebviewLike 原语注入 guest（executeJavaScript / insertText / sendInputEvent /
 * capturePage），绝不调用全局鼠标/键盘 API（R-browser-01）。
 *
 * BrowserPanel 挂载时经 setBrowserAgentRegistry 注册标签页注册表（面板用
 * display:none 保活，挂载后即常驻可用）；未挂载时 open 先经 opener 钩子展开
 * 工作台再等注册表出现，其余动作回可读错误。应答统一走 window.localPi.respond
 * → 主进程 → extension_ui_response。
 */
import type { PiEvent, PiUiRequest } from '../../shared/pi';
import { requestOpenInBrowser } from '../replica/workbench/browser-events';

export interface WebviewLike {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  insertText(text: string): Promise<void> | void;
  /** 与 Electron WebviewTag 的 MouseInputEvent | MouseWheelInputEvent | KeyboardInputEvent 结构兼容。 */
  sendInputEvent(event: { type: string; x?: number; y?: number; button?: string; clickCount?: number; deltaX?: number; deltaY?: number }): void;
  isLoading?(): boolean;
  capturePage?(): Promise<{ toPNG(): Uint8Array }> | { toPNG(): Uint8Array };
  loadURL?(url: string): Promise<void> | void;
}
export interface BrowserAgentTabInfo { id: string; url: string | null; title: string; active: boolean; loading: boolean }
export interface BrowserAgentTab extends BrowserAgentTabInfo { webview: WebviewLike }
export interface BrowserAgentRegistry {
  list(): BrowserAgentTabInfo[];
  /** target 为标签 id 或 URL 子串；缺省取激活标签。找不到返回 null。 */
  resolve(target?: string): BrowserAgentTab | null;
  /** 聚焦既有同 URL 标签并导航（或新开），等待加载完成（或超时返回当前态）。 */
  open(url: string, newTab?: boolean): Promise<BrowserAgentTab>;
}

let registry: BrowserAgentRegistry | null = null;
let opener: (() => void) | null = null;

export function setBrowserAgentRegistry(r: BrowserAgentRegistry | null): void {
  registry = r;
}
/** PiReplicaApp 注册：展开工作台到浏览器 tab（面板未挂载时 open 动作先调它）。 */
export function setBrowserAgentOpener(fn: (() => void) | null): void {
  opener = fn;
}

interface ExecResult { ok: boolean; action?: string; error?: string; [key: string]: unknown }

const MAX_RESULT_JSON = 200000;
const MAX_SNAPSHOT_ELEMENTS = 200;
const SNAPSHOT_WAIT_MS = 6000;
const LOAD_WAIT_DEFAULT_MS = 15000;

function respond(key: string, generation: string, request: PiUiRequest, result: ExecResult): void {
  // SAFETY: preload 只在运行时挂 window.localPi，类型层无声明；缺省时静默丢弃（通道已断）。
  const api = (window as unknown as { localPi?: { respond(key: string, generation: string, response: { id: string; value: string }): void } }).localPi;
  if (!api) return;
  try {
    const sent = api.respond(key, generation, { id: request.id, value: JSON.stringify(result) }) as unknown;
    // SAFETY: preload 的 respond 可能返回 IPC promise；迟到应答被主进程判过期时吞掉 rejection。
    if (sent && typeof (sent as Promise<void>).catch === 'function') (sent as Promise<void>).catch(() => undefined);
  } catch {
    /* 应答通道异常不影响执行器本身 */
  }
}

async function waitForRegistry(ms: number): Promise<BrowserAgentRegistry | null> {
  const deadline = Date.now() + ms;
  while (!registry && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return registry;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)}s）`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 在 guest 里给交互元素打 ref 并枚举（含视口坐标）。 */
const SNAPSHOT_SCRIPT_SOURCE = `(maxElements) => {
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],[onclick]';
  document.querySelectorAll('[data-pi-ref]').forEach((el) => el.removeAttribute('data-pi-ref'));
  const nodes = Array.from(document.querySelectorAll(selector));
  const elements = [];
  let index = 0;
  for (const el of nodes) {
    if (elements.length >= maxElements) break;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    if (rect.width < 2 || rect.height < 2) continue;
    const ref = 'e' + (++index);
    el.setAttribute('data-pi-ref', ref);
    const attrs = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
    const value = typeof el.value === 'string' && el.value ? el.value : '';
    const text = (el.textContent || '').trim();
    const name = (attrs || value || text).slice(0, 80);
    elements.push({
      ref,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      name,
      bounds: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
      inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight && rect.left >= 0 && rect.right <= window.innerWidth,
      disabled: el.disabled === true,
    });
  }
  return { title: document.title, url: location.href, scrollY: Math.round(window.scrollY), elements };
}`;

/** 读取 ref 元素中心坐标（先滚到视口中央）。找不到返回 null。 */
const LOCATE_SCRIPT_SOURCE = `(ref) => {
  const el = document.querySelector('[data-pi-ref="' + ref + '"]');
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), tag: el.tagName.toLowerCase() };
}`;

/** 聚焦 ref 元素（clear 时全选原内容）。返回是否找到。 */
const FOCUS_SCRIPT_SOURCE = `(ref, clear) => {
  const el = document.querySelector('[data-pi-ref="' + ref + '"]');
  if (!el) return { found: false };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  if (clear) {
    if (typeof el.select === 'function') el.select();
    else document.execCommand('selectAll', false, null);
  }
  return { found: true, tag: el.tagName.toLowerCase() };
}`;

function serializeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json.length > MAX_RESULT_JSON ? json.slice(0, MAX_RESULT_JSON) + '…(截断)' : json;
  } catch { /* 循环引用等：退回 String */ }
  const text = String(value);
  return text.length > MAX_RESULT_JSON ? text.slice(0, MAX_RESULT_JSON) + '…(截断)' : text;
}

async function toBase64(png: Uint8Array): Promise<string> {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < png.length; i += chunk) {
    binary += String.fromCharCode(...png.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function executeAction(action: string, params: Record<string, unknown>, registryRef: BrowserAgentRegistry): Promise<ExecResult> {
  const target = typeof params.target === 'string' ? params.target : undefined;
  const timeoutMs = typeof params.timeoutMs === 'number' ? params.timeoutMs : LOAD_WAIT_DEFAULT_MS;
  if (action === 'list') {
    return { ok: true, action, tabs: registryRef.list() };
  }
  if (action === 'open') {
    const tab = await registryRef.open(String(params.url), params.newTab === true);
    return { ok: true, action, tab: { id: tab.id, url: tab.url, title: tab.title } };
  }
  const tab = registryRef.resolve(target);
  if (!tab || !tab.webview) return { ok: false, error: `找不到目标标签页${target ? `（${target}）` : ''}：请先 list 查看，或用 open 打开` };
  const webview = tab.webview;
  if (action === 'navigate') {
    const url = String(params.url);
    if (typeof webview.loadURL === 'function') {
      await webview.loadURL(url);
    } else {
      return { ok: false, error: '该 webview 不支持 loadURL，请改用 open' };
    }
    return { ok: true, action, url, tab: tab.id };
  }
  if (action === 'snapshot') {
    const maxElements = typeof params.maxElements === 'number' ? params.maxElements : MAX_SNAPSHOT_ELEMENTS;
    const result = await withTimeout(
      webview.executeJavaScript(`(${SNAPSHOT_SCRIPT_SOURCE})(${maxElements})`) as Promise<Record<string, unknown>>,
      timeoutMs,
      'snapshot',
    );
    return { ok: true, action, tab: tab.id, ...result };
  }
  if (action === 'click') {
    const ref = String(params.ref);
    const pos = await withTimeout(
      webview.executeJavaScript(`(${LOCATE_SCRIPT_SOURCE})(${JSON.stringify(ref)})`) as Promise<{ x: number; y: number } | null>,
      timeoutMs,
      'click 定位',
    );
    if (!pos) return { ok: false, error: `元素不存在或已重渲染（ref=${ref}）：请重新 snapshot` };
    webview.sendInputEvent({ type: 'mouseMoved', x: pos.x, y: pos.y });
    webview.sendInputEvent({ type: 'mouseDown', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    webview.sendInputEvent({ type: 'mouseUp', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
    return { ok: true, action, ref, clicked: { x: pos.x, y: pos.y } };
  }
  if (action === 'type') {
    const ref = String(params.ref);
    const focus = await withTimeout(
      webview.executeJavaScript(`(${FOCUS_SCRIPT_SOURCE})(${JSON.stringify(ref)}, ${params.clear === true})`) as Promise<{ found: boolean }>,
      timeoutMs,
      'type 定位',
    );
    if (!focus.found) return { ok: false, error: `元素不存在或已重渲染（ref=${ref}）：请重新 snapshot` };
    await webview.insertText(String(params.text));
    return { ok: true, action, ref, chars: String(params.text).length };
  }
  if (action === 'scroll') {
    const ref = typeof params.ref === 'string' ? params.ref : undefined;
    const dy = typeof params.deltaY === 'number' ? params.deltaY : 600;
    const script = ref
      ? `(ref) => { const el = document.querySelector('[data-pi-ref="' + ref + '"]'); if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' }); return { scrollY: Math.round(window.scrollY) }; }(${JSON.stringify(ref)})`
      : `(() => { window.scrollBy(0, ${dy}); return { scrollY: Math.round(window.scrollY) }; })()`;
    const result = await withTimeout(webview.executeJavaScript(script) as Promise<{ scrollY: number }>, timeoutMs, 'scroll');
    return { ok: true, action, scrollY: result.scrollY };
  }
  if (action === 'evaluate') {
    const code = String(params.code);
    const result = await withTimeout(webview.executeJavaScript(code, params.userGesture === true), timeoutMs, 'evaluate');
    return { ok: true, action, result: serializeValue(result) };
  }
  if (action === 'screenshot') {
    if (typeof webview.capturePage !== 'function') return { ok: false, error: '该 webview 不支持截图' };
    const image = await withTimeout(Promise.resolve(webview.capturePage()), timeoutMs, 'screenshot');
    const data = await toBase64(image.toPNG());
    return { ok: true, action, mimeType: 'image/png', data, url: tab.url };
  }
  return { ok: false, error: `未知动作：${action}` };
}

/** adapter 的 browser-agent 事件入口：执行并把 JSON 结果经 respond 送回主进程。 */
export async function handleBrowserAgentEvent(key: string, generation: string, request: PiUiRequest): Promise<void> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(String(request.placeholder ?? ''));
  } catch {
    respond(key, generation, request, { ok: false, error: '载荷解析失败' });
    return;
  }
  const action = String(payload.action ?? '');
  try {
    if (action === 'open') {
      const url = String(payload.url);
      let reg = registry;
      if (!reg) {
        requestOpenInBrowser(url); // 宿主钩子展开工作台（面板挂载后收到同一 URL）
        reg = await waitForRegistry(SNAPSHOT_WAIT_MS);
      }
      if (!reg) {
        respond(key, generation, request, { ok: false, error: '浏览器面板未打开，且自动展开失败：请先在工作台打开浏览器' });
        return;
      }
      const tab = await withTimeout(reg.open(url, payload.newTab === true), 20000, 'open');
      respond(key, generation, request, { ok: true, action, tab: { id: tab.id, url: tab.url, title: tab.title } });
      return;
    }
    let reg = registry;
    if (!reg) {
      opener?.();
      reg = await waitForRegistry(SNAPSHOT_WAIT_MS);
    }
    if (!reg) {
      respond(key, generation, request, { ok: false, error: `浏览器面板未打开，无法执行 ${action}：请先在工作台打开浏览器（或先用 open 动作）` });
      return;
    }
    const timeoutMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : LOAD_WAIT_DEFAULT_MS;
    const result = await withTimeout(executeAction(action, payload, reg), timeoutMs + 2000, action);
    respond(key, generation, request, result);
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    respond(key, generation, request, { ok: false, error: message });
  }
}

/** 事件类型守卫（adapter 分发用）。 */
export function isBrowserAgentEvent(event: PiEvent): event is Extract<PiEvent, { type: 'browser-agent' }> {
  return event.type === 'browser-agent';
}
