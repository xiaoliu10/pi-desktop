/**
 * Desktop 浏览器自动化工具：agent 直接驱动工作台内置浏览器。
 * 与 desktop_schedule / desktop-ask 同模式：把动作编码进保留 ui.input 载荷，
 * Desktop 主进程拦截后转交渲染层 browser-agent 执行器（输入注入 webview guest），
 * 应答走 extension_ui_response。
 *
 * 铁律（R-browser-01）：一切输入注入 webview guest 内部
 * （executeJavaScript / insertText / sendInputEvent / capturePage），
 * 不碰系统鼠标/键盘，不需要屏幕录制权限。
 * click/type 作用于最近一次 snapshot 的元素 ref；SPA 重渲染后 ref 会失效，需重新 snapshot。
 */

import fs from 'node:fs';

function requireFields(args, fields) {
  for (const [name, what] of fields) {
    const value = args?.[name];
    if (name === 'url') {
      if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) throw new Error(`${what}必填且以 http(s):// 开头`);
      continue;
    }
    if (name === 'ref') {
      if (typeof value !== 'string' || !/^e\d+$/.test(value)) throw new Error('ref 必填且形如 e<数字>（来自最近一次 snapshot）');
      continue;
    }
    if (name === 'text') {
      if (typeof value !== 'string' || !value) throw new Error('text 必填（要写入输入框的文本）');
      continue;
    }
    if (name === 'code') {
      if (typeof value !== 'string' || !value) throw new Error('code 必填（guest 内执行的 JS 表达式/语句）');
      continue;
    }
    void what;
  }
}

function clampTimeout(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('timeoutMs 必须是数字');
  if (value < 1000 || value > 30000) throw new Error('timeoutMs 必须在 1000–30000 毫秒之间');
  return value;
}

function buildPayload(args) {
  const payload = { v: 1, action: args.action };
  const put = (key, value) => { if (value !== undefined) payload[key] = value; };
  switch (args.action) {
    case 'list': break;
    case 'open': requireFields(args, [['url', 'url']]); put('url', args.url.trim()); put('newTab', args.newTab); break;
    case 'navigate': requireFields(args, [['url', 'url']]); put('url', args.url.trim()); put('target', args.target); break;
    case 'snapshot': put('target', args.target); put('maxElements', args.maxElements); break;
    case 'click': requireFields(args, [['ref', '']]); put('ref', args.ref); put('target', args.target); break;
    case 'type': requireFields(args, [['ref', ''], ['text', '']]); put('ref', args.ref); put('text', args.text); put('clear', args.clear); put('target', args.target); break;
    case 'scroll': put('deltaY', args.deltaY); put('ref', args.ref); put('target', args.target); break;
    case 'evaluate': requireFields(args, [['code', '']]); put('code', args.code); put('userGesture', args.userGesture); put('target', args.target); break;
    case 'screenshot': put('target', args.target); put('path', args.path); break;
    default: throw new Error(`未知动作：${args?.action}（支持 list / open / navigate / snapshot / click / type / scroll / evaluate / screenshot）`);
  }
  put('timeoutMs', clampTimeout(args.timeoutMs));
  return payload;
}

function renderList(result) {
  const tabs = Array.isArray(result.tabs) ? result.tabs : [];
  if (!tabs.length) return '工作台浏览器当前没有打开的标签页。';
  const lines = tabs.map((t) => `- ${t.id}${t.active ? '（激活）' : ''} ${t.title || '(无标题)'} — ${t.url ?? '(空白页)'}${t.loading ? '（加载中）' : ''}`);
  return `当前共 ${tabs.length} 个标签页：\n${lines.join('\n')}`;
}

function renderSnapshot(result) {
  const elements = Array.isArray(result.elements) ? result.elements : [];
  const header = `页面「${result.title || '(无标题)'}」(${result.url}) scrollY=${result.scrollY}，可交互元素 ${elements.length} 个：`;
  const lines = elements.map((e) =>
    `[${e.ref}] ${e.tag}${e.role ? ` role=${e.role}` : ''}${e.secret ? ' [密码框，值不回传]' : ''} ${e.name || '(无名)'} @ (${e.bounds.x},${e.bounds.y} ${e.bounds.w}×${e.bounds.h})${e.inViewport ? '' : '（视口外）'}${e.disabled ? ' [disabled]' : ''}`,
  );
  let body = lines.join('\n');
  if (body.length > 4000) body = `${body.slice(0, 4000)}\n…（元素过多已截断，请用 maxElements 收窄或按视口分批浏览）`;
  return `${header}\n${body}\n\n操作说明：click/type 用上面的 [ref]；页面重渲染后 ref 会失效，请重新 snapshot。`;
}

export default function desktopBrowser(pi) {
  pi.registerTool({
    name: 'desktop_browser',
    label: '工作台浏览器',
    description: [
      'Drive the Desktop built-in workbench browser directly (list/open/navigate/snapshot/click/type/scroll/evaluate/screenshot).',
      '驱动工作台浏览器：所有输入都注入工作台 webview 内部执行——不碰系统鼠标/键盘、不需要屏幕录制权限，用户当前窗口不受影响。',
      'Rules: 先 snapshot 拿到元素 ref（形如 e<数字>），再 click/type；SPA 重渲染后 ref 失效需重新 snapshot。',
      'navigate/open 仅允许 http(s) URL；evaluate 默认不带用户手势（userGesture），只用于读取与核对，副作用操作走 click/type；',
      'screenshot 返回 PNG（可另存 path）。页面加载/网络慢时用 timeoutMs（1000–30000ms）放宽。',
    ].join(' '),
    parameters: {
      type: 'object', required: ['action'], additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'open', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'evaluate', 'screenshot'], description: '动作：列出标签页 / 打开 / 导航 / 快照枚举元素 / 点击 / 输入 / 滚动 / 执行 JS / 截图' },
        url: { type: 'string', description: 'open/navigate：目标地址（仅 http/https）' },
        newTab: { type: 'boolean', description: 'open：true 强制新开标签（默认同 URL 聚焦、不同则新开）' },
        target: { type: 'string', description: '标签页 id 或 URL 子串（默认当前激活标签）' },
        ref: { type: 'string', description: 'click/type：snapshot 返回的元素 ref（形如 e<数字>）' },
        text: { type: 'string', description: 'type：要写入的文本' },
        clear: { type: 'boolean', description: 'type：true 先清空原内容再输入' },
        deltaY: { type: 'number', description: 'scroll：纵向滚动量（正数向下）' },
        code: { type: 'string', description: 'evaluate：guest 内执行的 JS 表达式/语句' },
        userGesture: { type: 'boolean', description: 'evaluate：true 时带用户手势（默认 false）' },
        path: { type: 'string', description: 'screenshot：可选绝对路径，另存 PNG' },
        maxElements: { type: 'number', description: 'snapshot：最多枚举元素数（1–500，默认 200）' },
        timeoutMs: { type: 'number', description: '超时毫秒（1000–30000，默认 15000）' },
      },
    },
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      const cancelled = { content: [{ type: 'text', text: '已取消，未执行浏览器操作。' }], details: { cancelled: true } };
      let payload;
      payload = buildPayload(args); // fail-fast：参数有误直接抛错，不联系 Desktop
      if (signal?.aborted) return cancelled;
      const reply = await ctx.ui.input('desktop-browser', JSON.stringify(payload), { signal });
      if (reply === undefined || ctx?.signal?.aborted) return cancelled;
      let result;
      try { result = JSON.parse(reply); } catch { return { content: [{ type: 'text', text: 'Desktop 返回了无法解析的结果，请重试。' }] }; }
      if (!result?.ok) return { content: [{ type: 'text', text: `浏览器操作失败：${result?.error ?? '未知错误'}` }], details: result };

      if (result.action === 'screenshot' && typeof result.data === 'string') {
        if (signal?.aborted) return cancelled; // 写盘前复查取消：中止后不留半截截图文件
        let savedTo;
        if (payload.path) {
          try {
            fs.writeFileSync(payload.path, Buffer.from(result.data, 'base64'));
            savedTo = payload.path;
          } catch (error) {
            savedTo = undefined;
            result.saveError = String(error?.message || error);
          }
        }
        const note = [`已截图工作台浏览器页面（${result.url ?? ''}）。`, savedTo ? `已保存到 ${savedTo}。` : '', result.saveError ? `另存失败：${result.saveError}` : ''].filter(Boolean).join(' ');
        return { content: [{ type: 'text', text: note }, { type: 'image', mimeType: result.mimeType || 'image/png', data: result.data }], details: { url: result.url } };
      }
      let text;
      switch (result.action) {
        case 'list': text = renderList(result); break;
        case 'snapshot': text = renderSnapshot(result); break;
        case 'evaluate': text = `求值结果：${result.result}`; break;
        case 'click': text = `已点击 ${result.ref}（guest 坐标 ${result.clicked?.x ?? '?'},${result.clicked?.y ?? '?'}）。若页面已重渲染，请重新 snapshot 再操作。`; break;
        case 'type': text = `已向 ${result.ref} 写入文本${payload.clear ? '（先清空）' : ''}。`; break;
        case 'scroll': text = `已滚动（scrollY=${result.scrollY}）。`; break;
        case 'open': text = `已在工作台浏览器打开 ${result.tab?.url ?? payload.url}（标签 ${result.tab?.id ?? '?'}）。`; break;
        case 'navigate': text = `已导航到 ${result.url ?? payload.url}。`; break;
        default: text = JSON.stringify(result);
      }
      return { content: [{ type: 'text', text }], details: result };
    },
  });
}
