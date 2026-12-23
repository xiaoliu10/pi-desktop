// 外链右键菜单的对比度回归（R-render 域，用户实报「字体颜色太浅看不清」）。
// 根因：菜单挂在 document.body 上，--pi-text/--pi-bg 等主题变量定义在 .pireplica 作用域
// 取不到 → background 落到白底 fallback、color:inherit 继承 body 浅灰字 → 明暗主题都不可读。
// 断言菜单真实渲染时的 computed color/background 对比度 ≥ 4.5（WCAG AA 正文标准），
// 并在明/暗两种主题下分别验证；破坏-恢复：把 host 改回 document.body 或 color 改回 inherit 必挂。
// 跑法：playwright-cli run-code --filename tests/linkmenu-contrast.browser.cjs（Vite 需 --host 127.0.0.1 --port 5175）
async (page) => {
  const url = 'http://127.0.0.1:5175/linkmenu-harness';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"><div class="pi-md"><a href="https://example.com/docs">link</a></div></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    await import('/styles.css'); await import('/replica/tokens.css'); await import('/replica/chat/chat.css');
    const { openLinkMenu } = await import('/replica/chat/link-menu.ts');
    window.__openMenu = () => openLinkMenu({ x: 40, y: 40, url: 'https://example.com/docs', zh: true });
  });
  const assert = (ok, msg) => { if (!ok) throw Error(msg); };
  const probe = (dark) => {
    const lum = (rgb) => { const [r,g,b] = rgb.match(/\d+/g).slice(0,3).map(Number).map(v => { v/=255; return v<=0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }); return 0.2126*r+0.7152*g+0.0722*b; };
    const contrast = (a,b) => { const l1=lum(a), l2=lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
    const bgOf = (el) => { let n = el; while (n && n !== document.documentElement) { const bg = getComputedStyle(n).backgroundColor; if (bg && !bg.startsWith('rgba(0, 0, 0, 0)') && bg !== 'transparent') return bg; n = n.parentElement; } return 'rgb(255,255,255)'; };
    window.__openMenu();
    const menu = document.querySelector('.pi-linkmenu');
    const item = menu.querySelector('.pi-linkmenu__item--primary');
    const cs = getComputedStyle(item), host = document.querySelector('.pireplica');
    if (dark) host.classList.add('pireplica--dark'); else host.classList.remove('pireplica--dark');
    const out = { fg: cs.color, bg: bgOf(item), parent: menu.parentElement === host, ratio: 0,
      menuFg: getComputedStyle(menu).color, hostFg: getComputedStyle(document.querySelector('.pireplica')).color,
      bodyFg: getComputedStyle(document.body).color, itemRule: cs.color };
    out.ratio = contrast(out.fg, out.bg);
    window.__closeMenu?.();
    return out;
  };
  const light = await page.evaluate(probe, false);
  const dark = await page.evaluate(probe, true);
  assert(light.parent, `菜单应挂在 .pireplica 子树内（实际 parent=${light.parent}）`);
  assert(light.ratio >= 4.5, `亮色主题对比度 ${light.ratio.toFixed(2)} < 4.5（fg=${light.fg} bg=${light.bg}）`);
  assert(dark.ratio >= 4.5, `暗色主题对比度 ${dark.ratio.toFixed(2)} < 4.5（fg=${dark.fg} bg=${dark.bg}）`);
  assert(light.ratio > 7, `亮色主题期望接近正文主色（实际 ${light.ratio.toFixed(2)}）`);
  if (errors.length) throw Error('page errors: ' + errors.join('; '));
  await page.screenshot({ path: 'output/playwright/linkmenu-contrast.png' });
  return `PASS linkmenu-contrast: light ${light.ratio.toFixed(1)}:1 / dark ${dark.ratio.toFixed(1)}:1, menu inside .pireplica`;
}
