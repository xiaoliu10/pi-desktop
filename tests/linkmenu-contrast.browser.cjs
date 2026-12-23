// 外链 / 本地文件右键菜单（共享 .pi-linkmenu）的可读性与布局回归（R-render-10，用户实报
// 「字体颜色太浅看不清」）。两层根因，都需要守住：
//   1) 宿主：菜单曾挂 document.body，而 --pi-text/--pi-bg 只在 .pireplica 作用域有值、
//      --pi-surface 这个变量根本不存在 → 浅字压白底，604b532 实测明暗两套主题都只有 1.21:1。
//   2) 优先级：挂进 .pireplica 后，通用 `.pireplica button` 重置会压掉未 scoped 的单类名规则
//      （padding 归零、字号/字重回到继承值）→ `.pi-linkmenu*` 规则必须带 .pireplica 前缀。
// 通过真实 ChatMarkdown 右键打开菜单，逐项断言：宿主是 .pireplica、每个菜单项 computed
// 前景与真实背景的 WCAG 对比度 ≥ 4.5、文字颜色随主题变化、内边距 7px 10px / 字号 13px /
// 主项字重 500 / hover 取 --pi-bg-hover；共享同类同宿主的 file:// 菜单也必须在子树内、
// position:fixed 未丢、且在暗色主题下同样可读。
// 破坏-恢复必挂：menuHost 退回 document.body / 取消规则的 .pireplica 前缀 / 还原旧容器颜色规则。
// 跑法：playwright-cli run-code --filename tests/linkmenu-contrast.browser.cjs（Vite 需 --host 127.0.0.1 --port 5175）
async (page) => {
  const url = 'http://127.0.0.1:5175/linkmenu-harness';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"><div class="pi-md"><a href="https://example.com/docs">link</a></div></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css'); await import('/replica/tokens.css'); await import('/replica/chat/chat.css');
    const { ChatMarkdown } = await import('/replica/chat/ChatView.tsx');
    createRoot(document.querySelector('.pireplica')).render(
      React.createElement(ChatMarkdown, { text: '看下 https://example.com/docs 页面。', zh: true }));
  });
  await page.waitForSelector('.pi-md a', { timeout: 15000 });
  await page.click('.pi-md a', { button: 'right' });
  await page.waitForSelector('.pi-linkmenu', { timeout: 5000 });
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  const probe = (dark) => {
    const lum = (rgb) => { const [r,g,b] = rgb.match(/\d+/g).slice(0,3).map(Number).map(v => { v/=255; return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }); return 0.2126*r+0.7152*g+0.0722*b; };
    const contrast = (a,b) => { const l1=lum(a), l2=lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
    const bgOf = (el) => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !bg.startsWith('rgba(0, 0, 0, 0)') && bg !== 'transparent') return bg; n = n.parentElement; } return 'rgb(255,255,255)'; };
    const host = document.querySelector('.pireplica');
    if (dark) host.classList.add('pireplica--dark'); else host.classList.remove('pireplica--dark');
    const menu = document.querySelector('.pi-linkmenu');
    const items = [...menu.querySelectorAll('.pi-linkmenu__item')];
    const worst = Math.min(...items.map(it => {
      const cs = getComputedStyle(it);
      return contrast(cs.color, bgOf(it));
    }));
    const primary = menu.querySelector('.pi-linkmenu__item--primary');
    const cs = getComputedStyle(primary);
    const out = { items: items.map(it => it.textContent.trim()), parent: menu.parentElement === host,
      worst, fg: getComputedStyle(items[0]).color, bg: bgOf(items[0]),
      pad: cs.paddingTop + '/' + cs.paddingLeft, font: cs.fontSize,
      primaryWeight: cs.fontWeight, color: cs.color,
      cssText: [...document.styleSheets].flatMap(ss => { try { return [...ss.cssRules]; } catch { return []; } })
        .find(r => (r.selectorText ?? '').endsWith('.pi-linkmenu__item'))?.style?.cssText ?? '' };
    out.hoverVar = [...document.styleSheets].flatMap(ss => { try { return [...ss.cssRules]; } catch { return []; } })
      .filter(r => (r.selectorText ?? '').endsWith('.pi-linkmenu__item:hover')).map(r => r.style.background).join('');
    return out;
  };
  const light = await page.evaluate(probe, false);
  const dark = await page.evaluate(probe, true);
  assert(light.parent, `菜单应挂在 .pireplica 子树内（实际 parent=${light.parent}）`);
  assert(light.items.length === 2 && dark.items.length === 2, `两个菜单项都在（实际 ${JSON.stringify(light.items)} / ${JSON.stringify(dark.items)}）`);
  assert(light.worst >= 4.5, `亮色主题最差项对比度 ${light.worst.toFixed(2)} < 4.5（fg=${light.fg} bg=${light.bg}）`);
  assert(dark.worst >= 4.5, `暗色主题最差项对比度 ${dark.worst.toFixed(2)} < 4.5（fg=${dark.fg} bg=${dark.bg}）`);
  assert(light.fg !== dark.fg, `文字颜色应跟随主题（亮 ${light.fg} / 暗 ${dark.fg} 不应相同）`);
  assert(light.pad.startsWith('7px') && light.pad.includes('10px'), `菜单项内边距应保持 7px 10px（实际 ${light.pad}）`);
  assert(light.font === '13px', `菜单项字号应为 13px（实际 ${light.font}）`);
  assert(light.primaryWeight === '500', `主项字重应为 500（实际 ${light.primaryWeight}）`);
  assert(light.hoverVar.includes('--pi-bg-hover'), `hover 背景应取 --pi-bg-hover（实际规则：${light.hoverVar}）`);
  // 共享 .pi-linkmenu 的 file:// 菜单也必须挂进主题子树（否则收窄后的样式全丢，连定位都失效）
  const fileProbe = await page.evaluate(() => {
    const lum = (rgb) => { const [r,g,b] = rgb.match(/\d+/g).slice(0,3).map(Number).map(v => { v/=255; return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }); return 0.2126*r+0.7152*g+0.0722*b; };
    const contrast = (a,b) => { const l1=lum(a), l2=lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
    const bgOf = (el) => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !bg.startsWith('rgba(0, 0, 0, 0)') && bg !== 'transparent') return bg; n = n.parentElement; } return 'rgb(255, 255, 255)'; };
    const host = document.querySelector('.pireplica');
    const menu0 = document.querySelector('.pi-linkmenu');
    menu0?.remove();
    return import('/replica/chat/link-menu.ts').then(m => {
      m.openFileLinkMenu({ x: 40, y: 40, path: '/tmp/deliver.md', zh: true });
      const menu = document.querySelector('.pi-linkmenu');
      const item = menu.querySelector('.pi-linkmenu__item');
      const cs = getComputedStyle(item);
      const out = { parent: menu.parentElement === host, items: [...menu.querySelectorAll('.pi-linkmenu__item')].map(i => i.textContent.trim()),
        position: getComputedStyle(menu).position, color: cs.color,
      worst: Math.min(...[...menu.querySelectorAll('.pi-linkmenu__item')]
        .map(i => contrast(getComputedStyle(i).color, bgOf(i)))) };
      m.closeLinkMenu();
      return out;
    });
  });
  assert(fileProbe.parent, `文件菜单也必须挂在 .pireplica 子树内（实际 parent=${fileProbe.parent}）`);
  assert(fileProbe.worst >= 4.5, `文件菜单（暗色）最差项对比度 ${fileProbe.worst.toFixed(2)} < 4.5（fg=${fileProbe.color}）`);
  assert(fileProbe.position === 'fixed', `文件菜单定位应仍为 fixed（实际 ${fileProbe.position}）`);
  assert(fileProbe.items.length >= 1, `文件菜单项存在（实际 ${JSON.stringify(fileProbe.items)}）`);
  if (errors.length) throw Error('page errors: ' + errors.join('; '));
  await page.screenshot({ path: 'output/playwright/linkmenu-contrast.png' });
  return 'PASS linkmenu-contrast: worst light '+light.worst.toFixed(1)+':1 / dark '+dark.worst.toFixed(1)+':1, both items themed, layout kept ('+light.pad+', '+light.font+', w'+light.primaryWeight+')';
}
