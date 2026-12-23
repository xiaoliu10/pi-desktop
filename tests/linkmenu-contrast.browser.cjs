// 外链 / 本地文件右键菜单（共享 .pi-linkmenu）的可读性、布局与交互回归（R-render-10，用户
// 实报「字体颜色太浅看不清」）。两层根因，都要守住：
//   1) 宿主：菜单曾挂 document.body，而 --pi-text/--pi-bg 只在 .pireplica 作用域有值、
//      --pi-surface 这个变量根本不存在 → 浅字压白底，604b532 实测明暗两套主题都只有 1.21:1。
//   2) 优先级：挂进 .pireplica 后，通用 `.pireplica button` 重置会压掉未 scoped 的单类名规则
//      （padding 归零、字号/字重回到继承值）→ `.pi-linkmenu*` 规则必须带 .pireplica 前缀。
// 菜单一律通过真实 ChatMarkdown 右键入口打开（不直接调 openLinkMenu/openFileLinkMenu）：
//  - 明/暗主题逐菜单项 computed 前景 vs 真实背景 WCAG 对比度 ≥ 4.5，且文字色随主题变化；
//  - 宿主是 .pireplica、position:fixed、内边距 7px 10px、字号 13px、主项字重 500、
//    hover 取 --pi-bg-hover；
//  - 菜单是 React 托管节点里手工插入的外来子节点：流式重渲染后必须仍在原位、仍可读；
//  - 交互不变：点菜单项执行动作并收起、外部按下收起、Esc 收起、切视图广播（
//    closeTransientPopovers）收起；`file://` 菜单的「在侧栏预览」仍走预览通道。
// 破坏-恢复必挂：menuHost 退回 document.body / 取消规则 .pireplica 前缀 / 还原旧容器颜色规则。
// 跑法：npx vite --host 127.0.0.1 --port 5175 --strictPort（后台）
//       playwright-cli run-code --filename tests/linkmenu-contrast.browser.cjs
async (page) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  const url = 'http://127.0.0.1:5175/linkmenu-contrast-harness';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  // pageerror 必须注册在 goto 之前，否则挂载期异常漏捕、断言会假绿。
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);

  let checks = 0;
  const assert = (ok, message) => { if (!ok) throw Error(message); checks++; };
  const lum = (rgb) => {
    const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map(Number).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (fg, bg) => { const l1 = lum(fg), l2 = lum(bg); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

  // 生产形态：.pireplica 是 React 渲染出来的根 div（PiReplicaApp rootClass），菜单是手工
  // 追加进它的外来子节点——所以这里也由 React 渲染 .pireplica，才能测出「React 重渲染把
  // 菜单抹掉」这类真问题。
  await page.evaluate(async () => {
    window.__opens = [];        // 系统浏览器通道
    window.__sidebar = [];      // 侧栏浏览器通道
    window.__previewed = [];    // 侧栏文件预览通道
    window.__local = [];        // 系统默认应用通道
    window.open = (u) => { window.__opens.push(String(u)); return null; };
    window.localPi = { openLocalFile: (p) => { window.__local.push(String(p)); return Promise.resolve({}); } };
    window.addEventListener('pi:open-in-browser', (e) => { window.__sidebar.push(String(e.detail.url)); e.preventDefault(); });
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css'); await import('/replica/tokens.css'); await import('/replica/chat/chat.css');
    const { MarkdownWithPreview } = await import('/replica/chat/ChatView.tsx');
    const { closeTransientPopovers } = await import('/replica/popovers.ts');
    window.__closePopovers = () => closeTransientPopovers();
    const root = createRoot(document.getElementById('root'));
    window.__render = (dark, text) => root.render(
      React.createElement('div', { className: 'pireplica' + (dark ? ' pireplica--dark' : '') },
        React.createElement('div', { className: 'pi-chat' },
          React.createElement(MarkdownWithPreview, { text, zh: true, onOpenFile: (p) => window.__previewed.push(p) }))));
    window.__render(false, '文档见 https://example.com/docs 页面。');
  });

  // 量测当前打开的菜单：宿主、定位、逐项 computed 前景/真实背景/布局，以及 :hover 规则文本。
  const measure = () => page.evaluate(() => {
    const bgOf = (el) => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !bg.startsWith('rgba(0, 0, 0, 0)') && bg !== 'transparent') return bg; n = n.parentElement; } return 'rgb(255, 255, 255)'; };
    const host = document.querySelector('.pireplica');
    const menu = document.querySelector('.pi-linkmenu');
    if (!menu) return { missing: true };
    const box = menu.getBoundingClientRect();
    return {
      parent: menu.parentElement === host,
      position: getComputedStyle(menu).position,
      visible: box.width > 40 && box.height > 20,
      items: [...menu.querySelectorAll('.pi-linkmenu__item')].map(it => {
        const cs = getComputedStyle(it);
        return { label: (it.textContent || '').trim(), color: cs.color, bg: bgOf(it), pad: cs.paddingTop + '/' + cs.paddingLeft, font: cs.fontSize, weight: cs.fontWeight };
      }),
      hover: [...document.styleSheets].flatMap(ss => { try { return [...ss.cssRules]; } catch { return []; } })
        .filter(r => (r.selectorText ?? '').endsWith('.pi-linkmenu__item:hover')).map(r => r.style.background).join(''),
    };
  });
  const openMenu = async (selector) => { await page.waitForSelector(selector, { timeout: 15000 }); await page.click(selector, { button: 'right' }); await page.waitForSelector('.pi-linkmenu', { timeout: 5000 }); };
  const closeMenu = () => page.evaluate(() => document.querySelector('.pi-linkmenu')?.remove());

  // ---- 1) 外链菜单 · 亮色 ----
  await openMenu('.pi-md a[href^="https://"]');
  const light = await measure();
  assert(light.parent === true, `亮色：菜单挂在 .pireplica 子树内（实际 parent=${light.parent}）`);
  assert(light.visible, `亮色：菜单真实可见（截图里必须看得到，实际尺寸 ${JSON.stringify(light.visible)}）`);
  assert(light.position === 'fixed', `亮色：菜单定位 fixed（实际 ${light.position}）`);
  assert(light.items.length === 2, `亮色：两个菜单项（实际 ${JSON.stringify(light.items.map(i => i.label))}）`);
  const lightRatios = light.items.map(i => ratio(i.color, i.bg));
  assert(Math.min(...lightRatios) >= 4.5, `亮色：每个菜单项对比度 ≥ 4.5（实际 ${lightRatios.map(r => r.toFixed(2)).join(', ')}，fg=${light.items[0].color} bg=${light.items[0].bg}）`);
  assert(light.items.every(i => i.pad.startsWith('7px') && i.pad.includes('10px')), `亮色：菜单项内边距 7px 10px 生效（实际 ${light.items.map(i => i.pad).join(', ')}）`);
  assert(light.items.every(i => i.font === '13px'), `亮色：菜单项字号 13px 生效（实际 ${light.items.map(i => i.font).join(', ')}）`);
  assert(light.items[0].weight === '500', `亮色：主项字重 500 生效（实际 ${light.items[0].weight}）`);
  assert(light.hover.includes('--pi-bg-hover'), `亮色：hover 取 --pi-bg-hover（实际规则 ${light.hover || '（无匹配规则）'}）`);
  await page.screenshot({ path: 'output/playwright/linkmenu-contrast-light.png' });
  await page.locator('.pi-linkmenu').screenshot({ path: 'output/playwright/linkmenu-menu-light.png' });

  // ---- 2) 菜单是 React 托管容器里的外来节点：流式重渲染后必须仍在 ----
  await page.evaluate(() => window.__render(false, '文档见 https://example.com/docs 页面。补充一句说明。'));
  await page.waitForTimeout(80);
  // 先证明 React 真的重渲染了（否则「菜单存活」断言可能是空转）
  assert(await page.evaluate(() => document.querySelector('.pi-chat')?.textContent?.includes('补充一句说明') === true),
    '重渲染确实发生（正文已更新），菜单存活断言才有效');
  const afterRerender = await measure();
  assert(afterRerender.missing !== true, '流式重渲染后菜单仍在 DOM（React 不得抹掉手工插入的浮层）');
  assert(afterRerender.parent === true && afterRerender.position === 'fixed', `重渲染后菜单宿主与定位不变（parent=${afterRerender.parent} position=${afterRerender.position}）`);
  const rerenderRatios = (afterRerender.items || []).map(i => ratio(i.color, i.bg));
  assert(rerenderRatios.length > 0 && Math.min(...rerenderRatios) >= 4.5, `重渲染后仍可读（实际 ${rerenderRatios.map(r => r.toFixed(2)).join(', ')}）`);

  // ---- 3) 交互：点非主项走系统浏览器并收起 ----
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('.pi-linkmenu__item')].find(e => (e.textContent || '').includes('系统浏览器'));
    el.click();
  });
  await page.waitForTimeout(120);
  const clicked = await page.evaluate(() => ({ opens: window.__opens, sidebar: window.__sidebar, gone: !document.querySelector('.pi-linkmenu') }));
  assert(clicked.opens.length === 1 && clicked.opens[0] === 'https://example.com/docs', `点「用系统浏览器打开」走 window.open（实际 ${JSON.stringify(clicked.opens)}）`);
  assert(clicked.sidebar.length === 0, `系统浏览器项不重复进侧栏（实际 ${clicked.sidebar.length}）`);
  assert(clicked.gone, '点击后菜单收起');

  // ---- 4) 交互：外部按下 / Esc / 切视图广播都收起 ----
  await openMenu('.pi-md a[href^="https://"]');
  await page.mouse.click(1040, 760);
  await page.waitForTimeout(80);
  assert(await page.evaluate(() => !document.querySelector('.pi-linkmenu')), '外部按下收起菜单');
  await openMenu('.pi-md a[href^="https://"]');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(80);
  assert(await page.evaluate(() => !document.querySelector('.pi-linkmenu')), 'Esc 收起菜单');
  await openMenu('.pi-md a[href^="https://"]');
  await page.evaluate(() => window.__closePopovers());
  await page.waitForTimeout(80);
  assert(await page.evaluate(() => !document.querySelector('.pi-linkmenu')), '切视图广播 closeTransientPopovers 收起菜单');

  // ---- 5) 外链菜单 · 暗色：文字色必须随主题变化且仍可读 ----
  await page.evaluate(() => window.__render(true, '文档见 https://example.com/docs 页面。'));
  await openMenu('.pi-md a[href^="https://"]');
  const dark = await measure();
  assert(dark.parent === true, `暗色：菜单挂在 .pireplica 子树内（实际 parent=${dark.parent}）`);
  assert(dark.visible, `暗色：菜单真实可见（实际 ${dark.visible}）`);
  const darkRatios = dark.items.map(i => ratio(i.color, i.bg));
  assert(Math.min(...darkRatios) >= 4.5, `暗色：每个菜单项对比度 ≥ 4.5（实际 ${darkRatios.map(r => r.toFixed(2)).join(', ')}，fg=${dark.items[0].color} bg=${dark.items[0].bg}）`);
  assert(dark.items[0].color !== light.items[0].color, `文字颜色跟随主题（亮 ${light.items[0].color} / 暗 ${dark.items[0].color}）`);
  assert(dark.items.every(i => i.pad.startsWith('7px') && i.font === '13px') && dark.items[0].weight === '500', `暗色：布局同样不被 button 重置压掉（${dark.items[0].pad}, ${dark.items[0].font}, w${dark.items[0].weight}）`);
  await page.screenshot({ path: 'output/playwright/linkmenu-contrast-dark.png' });
  await page.locator('.pi-linkmenu').screenshot({ path: 'output/playwright/linkmenu-menu-dark.png' });
  await closeMenu();

  // ---- 6) 共享样式的 file:// 菜单：真实右键入口，暗色下同样可读 ----
  await page.evaluate(() => window.__render(true, '交付文件：[说明](file:///tmp/deliver.md)。'));
  await openMenu('.pi-md a[href^="file://"]');
  const file = await measure();
  assert(file.parent === true, `file 菜单也挂在 .pireplica 子树内（实际 parent=${file.parent}）`);
  assert(file.visible, `file 菜单真实可见（实际 ${file.visible}）`);
  assert(file.position === 'fixed', `file 菜单定位仍为 fixed（实际 ${file.position}）`);
  assert(file.items.length === 2 && file.items.some(i => i.label.includes('侧栏预览')) && file.items.some(i => i.label.includes('系统默认应用')), `file 菜单含预览 + 系统应用两项（实际 ${JSON.stringify(file.items.map(i => i.label))}）`);
  const fileRatios = file.items.map(i => ratio(i.color, i.bg));
  assert(Math.min(...fileRatios) >= 4.5, `file 菜单（暗色）逐项对比度 ≥ 4.5（实际 ${fileRatios.map(r => r.toFixed(2)).join(', ')}，fg=${file.items[0].color} bg=${file.items[0].bg}）`);
  assert(file.items.every(i => i.pad.startsWith('7px') && i.pad.includes('10px') && i.font === '13px'), `file 菜单项布局未失样（实际 ${file.items.map(i => i.pad + ' ' + i.font).join(', ')}）`);
  await page.screenshot({ path: 'output/playwright/linkmenu-contrast-file-dark.png' });
  await page.evaluate(() => {
    const el = [...document.querySelectorAll('.pi-linkmenu__item')].find(e => (e.textContent || '').includes('侧栏预览'));
    el.click();
  });
  await page.waitForTimeout(120);
  const fileAction = await page.evaluate(() => ({ previewed: window.__previewed, local: window.__local, gone: !document.querySelector('.pi-linkmenu') }));
  assert(fileAction.previewed.length === 1 && fileAction.previewed[0] === '/tmp/deliver.md', `点「在侧栏预览」走预览通道（实际 ${JSON.stringify(fileAction.previewed)}）`);
  assert(fileAction.local.length === 0 && fileAction.gone, '预览后不再调系统应用且菜单收起');

  if (errors.length) throw Error('page errors: ' + errors.join('; '));
  return `PASS linkmenu-contrast (${checks} checks): worst light ${Math.min(...lightRatios).toFixed(1)}:1 / dark ${Math.min(...darkRatios).toFixed(1)}:1 / file ${Math.min(...fileRatios).toFixed(1)}:1 · 布局 7px 10px·13px·w500 · 重渲染存活 · 点击/外部/Esc/切视图收起`;
}
