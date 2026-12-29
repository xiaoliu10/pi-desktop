/**
 * desktop-browser 通道（工作台浏览器 agent 桥）：
 * 扩展把动作编码进保留 ui.input 载荷（与 desktop-automation / desktop-ask 同模式），
 * backend 在 extension_ui_request 处按 title 拦截：这里只做 fail-closed 校验——
 * 合法载荷以 {type:'browser-agent'} 事件转交渲染层执行器；不合法一律回
 * {ok:false,error}，绝不进渲染层、绝不弹卡片。
 *
 * 铁律（R-browser-01）：一切输入注入工作台 webview guest 内部
 * （executeJavaScript / insertText / sendInputEvent / capturePage），
 * 绝不调用全局鼠标/键盘 API，也不需要屏幕录制权限；
 * 坐标点击（sendInputEvent）只落在 guest 视口内。
 */

export const BROWSER_CHANNEL = 'desktop-browser';
/** 渲染层执行兜底超时：超过即回超时错误，工具调用绝不悬挂。 */
export const BROWSER_DIALOG_TIMEOUT_MS = 60000;

const ACTIONS = ['list', 'open', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'evaluate', 'screenshot'] as const;
export type BrowserAction = (typeof ACTIONS)[number];

export interface BrowserChannelRequest { ok: true; action: BrowserAction; params: Record<string, unknown> }
export interface BrowserChannelReject { ok: false; error: string }

const REF_PATTERN = /^e\d+$/;
const MAX_CODE_LENGTH = 100000;
const MAX_TEXT_LENGTH = 20000;

function fail(error: string): BrowserChannelReject { return { ok: false, error }; }

function clampInt(value: unknown, lo: number, hi: number): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** backend 拦截判定：只认保留 title（method 固定 input）。 */
export function isBrowserChannel(title: string | undefined): boolean {
  return typeof title === 'string' && title === BROWSER_CHANNEL;
}

export function normalizeBrowserPayload(raw: string): BrowserChannelRequest | BrowserChannelReject {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw);
  } catch {
    return fail('载荷不是有效 JSON');
  }
  if (!payload || typeof payload !== 'object') return fail('载荷必须是对象');
  const action = String((payload as Record<string, unknown>).action ?? '');
  if (!(ACTIONS as readonly string[]).includes(action)) {
    return fail(`action 只支持 ${ACTIONS.join(' / ')}`);
  }
  const params: Record<string, unknown> = { v: 1, action };
  const put = (key: string, value: unknown): void => { if (value !== undefined) params[key] = value; };

  if (action === 'open' || action === 'navigate') {
    const url = httpUrl(payload.url);
    if (!url) return fail('url 必填且仅允许 http/https（file:/javascript:/data: 等一律拒绝）');
    params.url = url;
    put('newTab', typeof payload.newTab === 'boolean' ? payload.newTab : undefined);
  }
  if (action === 'click' || action === 'type') {
    const ref = typeof payload.ref === 'string' ? payload.ref : '';
    if (!REF_PATTERN.test(ref)) return fail('ref 必填且形如 e<数字>（来自最近一次 snapshot）');
    params.ref = ref;
  }
  if (action === 'type') {
    const text = typeof payload.text === 'string' ? payload.text : '';
    if (!text || text.length > MAX_TEXT_LENGTH) return fail(`text 必填且长度 ≤ ${MAX_TEXT_LENGTH}`);
    params.text = text;
    put('clear', typeof payload.clear === 'boolean' ? payload.clear : undefined);
  }
  if (action === 'evaluate') {
    const code = typeof payload.code === 'string' ? payload.code : '';
    if (!code || code.length > MAX_CODE_LENGTH) return fail(`code 必填且长度 ≤ ${MAX_CODE_LENGTH}`);
    params.code = code;
    put('userGesture', typeof payload.userGesture === 'boolean' ? payload.userGesture : undefined);
  }
  if (action === 'snapshot') {
    if (payload.maxElements !== undefined) {
      const max = clampInt(payload.maxElements, 1, 500);
      if (max === null) return fail('maxElements 必须是数字');
      params.maxElements = max;
    }
  }
  if (action === 'scroll') {
    if (payload.ref !== undefined) {
      // scroll.ref 与 click/type 同规：无效 ref 直接拒绝，不静默降级成整页滚动（行为 surprises）。
      if (typeof payload.ref !== 'string' || !REF_PATTERN.test(payload.ref)) return fail('scroll ref 必须形如 e<数字>（来自最近一次 snapshot）');
      params.ref = payload.ref;
    }
    if (payload.deltaY !== undefined) {
      const dy = typeof payload.deltaY === 'number' ? payload.deltaY : Number.NaN;
      if (!Number.isFinite(dy)) return fail('deltaY 必须是数字');
      params.deltaY = dy;
    }
  }
  if (action === 'screenshot') {
    if (payload.path !== undefined) {
      const savePath = typeof payload.path === 'string' ? payload.path : '';
      if (!savePath.startsWith('/') || savePath.includes('\0')) return fail('path 必须是绝对路径');
      params.path = savePath;
    }
  }
  if (typeof payload.target === 'string' && payload.target.trim()) {
    params.target = payload.target.trim().slice(0, 500);
  }
  if (payload.timeoutMs !== undefined) {
    const timeoutMs = clampInt(payload.timeoutMs, 1000, 30000);
    if (timeoutMs === null) return fail('timeoutMs 必须是数字');
    params.timeoutMs = timeoutMs;
  }
  return { ok: true, action: action as BrowserAction, params };
}
