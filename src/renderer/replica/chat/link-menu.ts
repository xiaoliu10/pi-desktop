/**
 * 聊天外链的右键菜单：默认动作是「在侧栏浏览器打开」，可选项是「用系统浏览器打开」。
 *
 * 为什么用命令式 DOM 而不是 React 组件：菜单由一个鼠标事件即时触发，挂在
 * ChatMarkdown 组件树里要额外维护 openPos/openUrl 状态，且 memo 的 ChatMarkdown
 * 会因为菜单开关重渲染整段 markdown（大会话实测有数千段）。这里直接建一个
 * 定长节点的浮层，样式走 chat.css 的 .pi-linkmenu*，行为与 popovers.ts 一致
 * （点击外部 / Esc / 切视图统一关闭）。
 */
import { closeTransientPopovers, onCloseTransientPopovers } from '../popovers';
import { requestOpenInBrowser } from '../workbench/browser-events';

interface MenuOptions {
  x: number;
  y: number;
  url: string;
  zh: boolean;
}

let cleanup: (() => void) | null = null;

/** 关掉当前菜单（若有）。 */
export function closeLinkMenu(): void {
  cleanup?.();
  cleanup = null;
}

export function openLinkMenu({ x, y, url, zh }: MenuOptions): void {
  closeLinkMenu();
  // 挂进 .pireplica 子树而不是 document.body：明暗主题的 --pi-text/--pi-bg 等变量都
  // 定义在 .pireplica 作用域，挂在 body 上取不到，只能靠 CSS fallback——而单一 fallback
  // 无法同时满足明暗两套主题（用户实报：菜单文字颜色太浅看不清）。挂进子树后变量天然可用。
  // .pireplica 是 app 根节点（main.tsx createRoot 的 #root）；查不到时退回 body，行为同旧版。
  const host = document.querySelector('.pireplica') ?? document.body;
  const menu = document.createElement('div');
  menu.className = 'pi-linkmenu';
  menu.setAttribute('role', 'menu');

  const mk = (label: string, action: () => void, primary: boolean) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `pi-linkmenu__item${primary ? ' pi-linkmenu__item--primary' : ''}`;
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.addEventListener('click', () => { closeLinkMenu(); action(); });
    return item;
  };

  menu.appendChild(mk(zh ? '在侧栏浏览器中打开' : 'Open in sidebar browser', () => {
    if (!requestOpenInBrowser(url)) window.open(url, '_blank');
  }, true));
  menu.appendChild(mk(zh ? '用系统浏览器打开' : 'Open in system browser', () => window.open(url, '_blank'), false));
  host.appendChild(menu);

  // 贴边修正：菜单默认出现在光标右下，超出视口则翻转。
  const rect = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  // 先广播收起其他浮层，再注册自己的订阅——否则 closeTransientPopovers 会让
  // 自己刚注册的 handler 立即把菜单关掉。
  closeTransientPopovers();

  const onPointer = (event: MouseEvent) => { if (!menu.contains(event.target as Node)) closeLinkMenu(); };
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); closeLinkMenu(); } };
  const offPopovers = onCloseTransientPopovers(closeLinkMenu);
  // 捕获阶段：菜单项自己的 click 先执行完（关闭 → 动作），外部点击直接收。
  window.addEventListener('mousedown', onPointer, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', closeLinkMenu);
  window.addEventListener('scroll', closeLinkMenu, true);

  cleanup = () => {
    menu.remove();
    offPopovers();
    window.removeEventListener('mousedown', onPointer, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', closeLinkMenu);
    window.removeEventListener('scroll', closeLinkMenu, true);
  };
}

interface FileMenuOptions {
  x: number;
  y: number;
  /** file:// 链接解析出的本地绝对路径。 */
  path: string;
  zh: boolean;
  /** 有预览通道时提供「在侧栏预览」（默认项）；无通道时（replica 单独渲染）不显示。 */
  openInPreview?: ((path: string) => void) | undefined;
}

/**
 * `file://` 交付链接的右键菜单：侧栏预览（默认）/ 用系统默认应用打开。
 * 与 openLinkMenu 同一套浮层实现（点击外部 / Esc / 切视图统一关闭）。
 */
export function openFileLinkMenu({ x, y, path, zh, openInPreview }: FileMenuOptions): void {
  closeLinkMenu();
  const menu = document.createElement('div');
  menu.className = 'pi-linkmenu';
  menu.setAttribute('role', 'menu');

  const mk = (label: string, action: () => void, primary: boolean) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `pi-linkmenu__item${primary ? ' pi-linkmenu__item--primary' : ''}`;
    item.setAttribute('role', 'menuitem');
    item.textContent = label;
    item.addEventListener('click', () => { closeLinkMenu(); action(); });
    return item;
  };

  if (openInPreview) {
    menu.appendChild(mk(zh ? '在侧栏预览' : 'Preview in sidebar', () => openInPreview(path), true));
  }
  menu.appendChild(mk(zh ? '用系统默认应用打开' : 'Open in default app', () => {
    void (window as unknown as { localPi?: { openLocalFile(p: string): Promise<unknown> } })
      .localPi?.openLocalFile(path).catch(() => undefined);
  }, !openInPreview));
  document.body.appendChild(menu);

  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;

  closeTransientPopovers();

  const onPointer = (event: MouseEvent) => { if (!menu.contains(event.target as Node)) closeLinkMenu(); };
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); closeLinkMenu(); } };
  const offPopovers = onCloseTransientPopovers(closeLinkMenu);
  window.addEventListener('mousedown', onPointer, true);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', closeLinkMenu);
  window.addEventListener('scroll', closeLinkMenu, true);
  cleanup = () => {
    menu.remove();
    offPopovers();
    window.removeEventListener('mousedown', onPointer, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', closeLinkMenu);
    window.removeEventListener('scroll', closeLinkMenu, true);
  };
}
