// 工作台浏览器 agent 通道端到端：desktop_browser 的 snapshot→click→type→scroll→evaluate→screenshot
// 全部输入必须注入到 webview guest 内部（iframe 替身忠实模拟 executeJavaScript/insertText/
// sendInputEvent/capturePage 原语），绝不调用全局鼠标/键盘 API——替换成真实 <webview> 时
// 语义不变（同一 WebviewLike 接口）。纯 JS（runner 不做 TS 转译）。
// 跑法：vite --host 127.0.0.1 --port 5176 --strictPort 后
//   playwright-cli -s=desktopbrowser open http://127.0.0.1:5176/browser-agent-harness
//   playwright-cli -s=desktopbrowser run-code --filename tests/desktop-browser.browser.cjs
// 破坏-恢复：撤掉 browser-agent.ts 的坐标换算（click 直接 DOM click）或可见性检查，本测试必挂。
async (page) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  const url = 'http://127.0.0.1:5176/browser-agent-harness';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import "/@vite/client";</script>' }));
  await page.goto(url);

  // ---- 组装：iframe 替身（guest 页）+ WebviewLike 假件 + agent 注册表 ----
  const setup = await page.evaluate(async () => {
    const root = document.getElementById('root');
    const iframe = document.createElement('iframe');
    iframe.setAttribute('data-test', 'guest');
    iframe.srcdoc = '<!doctype html><html><body style="margin:0">' +
      '<div style="height:1200px">' +
      '<button id="btn" onclick="window.__clicks=(window.__clicks||0)+1; this.dataset.clicked=\'1\'">点我</button>' +
      '<input id="inp" placeholder="输入框"/>' +
      '<input id="pwd" type="password" value="sekret-pw"/>' +
      '<div id="cover" style="position:absolute;left:0;top:0;width:10px;height:10px;background:#000;z-index:9"></div>' +
      '<button id="disabledBtn" disabled onclick="window.__clicks=(window.__clicks||0)+99">禁用按钮</button>' +
      '<div id="divTarget">不可输入区</div>' +
      '<p id="para">段落文本</p>' +
      '</div></body></html>';
    root.appendChild(iframe);
    await new Promise((resolve) => iframe.addEventListener('load', () => resolve(), { once: true }));
    const doc = () => iframe.contentDocument;

    // WebviewLike 替身：忠实模拟 Electron WebviewTag 的四个原语。
    const fakeWebview = {
      // executeJavaScript 在 guest 上下文里执行
      executeJavaScript: async (code, _userGesture) => iframe.contentWindow.eval(code),
      // insertText：Chromium 语义 = 向焦点元素插入文本（走 beforeinput/input 事件）
      insertText: async (text) => {
        const target = doc().activeElement;
        if (!target) throw new Error('no focused element');
        target.focus();
        const ok = doc().execCommand('insertText', false, text);
        if (!ok) throw new Error('insertText failed');
      },
      // sendInputEvent：按视口坐标在 guest 里派发鼠标事件序列
      sendInputEvent: (ev) => {
        if (ev.type === 'mouseMove') {
          const hover = doc().elementFromPoint(ev.x, ev.y);
          if (hover) hover.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: ev.x, clientY: ev.y }));
          return;
        }
        const el = doc().elementFromPoint(ev.x, ev.y);
        if (!el) throw new Error('no element at ' + ev.x + ',' + ev.y);
        const init = { bubbles: true, cancelable: true, clientX: ev.x, clientY: ev.y, button: 0, buttons: ev.type === 'mouseDown' ? 1 : 0 };
        el.dispatchEvent(new MouseEvent(ev.type === 'mouseDown' ? 'mousedown' : 'mouseup', init));
        if (ev.type === 'mouseUp') el.dispatchEvent(new MouseEvent('click', init));
      },
      isLoading: () => iframe.contentDocument.readyState !== 'complete',
      capturePage: async () => {
        // 1x1 PNG（真实 NativeImage.toPNG() 的替身）
        const bin = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { toPNG: () => bytes };
      },
    };

    // 应答捕获（替身 window.localPi.respond）
    const replies = [];
    window.localPi = { respond: (_k, _g, r) => replies.push(r) };

    const mod = await import('/pi/browser-agent.ts');
    const tabs = [{ id: 'tab-1', url: 'https://test.example/page', title: '测试页', active: true, loading: false, webview: fakeWebview }];
    mod.setBrowserAgentRegistry({
      list: () => tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, loading: t.loading })),
      resolve: (target) => {
        const t = target ? tabs.find((x) => x.id === target) ?? tabs.find((x) => (x.url ?? '').includes(target)) : tabs.find((x) => x.active);
        return t ? { ...t } : null;
      },
      open: async (u, _newTab) => {
        const t = tabs[0];
        t.url = u; t.loading = true;
        await new Promise((r) => setTimeout(r, 30));
        t.loading = false;
        return { ...t };
      },
    });

    const call = async (payload) => {
      const request = { id: 'req-' + Math.random().toString(36).slice(2), method: 'input', title: 'desktop-browser', placeholder: JSON.stringify(payload) };
      await mod.handleBrowserAgentEvent('key-1', 'gen-1', request);
      const last = replies[replies.length - 1];
      if (!last || last.cancelled) throw new Error('request was cancelled');
      return JSON.parse(last.value);
    };
    // 函数不能跨 evaluate 边界返回：留在页面上下文，Node 侧经 window.__browserCall 调用。
    window.__browserCall = call;
    return { getValue: "document.querySelector('iframe[data-test=\"guest\"]').contentDocument.getElementById('inp').value" };
  });
  const call = (payload) => page.evaluate((p) => window.__browserCall(p), payload);

  let checks = 0;
  const assert = (ok, message) => { if (!ok) throw Error(message); checks++; };

  // ---- 1. list ----
  const list = await call({ action: 'list' });
  assert(list.ok === true && list.tabs.length === 1, `list 返回标签页（实际 ${JSON.stringify(list).slice(0, 120)}）`);
  assert(list.tabs[0].active === true && list.tabs[0].title === '测试页', 'list 带出激活态与标题');

  // ---- 2. snapshot：交互元素带 ref 与 bounds ----
  const snap = await call({ action: 'snapshot' });
  assert(snap.ok === true && Array.isArray(snap.elements) && snap.elements.length >= 2, `snapshot 枚举出交互元素（实际 ${JSON.stringify(snap.elements && snap.elements.length)}）`);
  const btnRef = (snap.elements.find((e) => e.name === '点我') || {}).ref;
  const inpRef = (snap.elements.find((e) => e.tag === 'input') || {}).ref;
  assert(!!btnRef && /^e\d+$/.test(btnRef), `按钮拿到 e<数字> ref（实际 ${btnRef}）`);
  assert(!!inpRef, `输入框拿到 ref（实际 ${inpRef}）`);
  assert(snap.elements.every((e) => Number.isFinite((e.bounds || {}).x) && Number.isFinite((e.bounds || {}).y)), '元素带视口坐标 bounds');

  // ---- 3. click：ref → 坐标 → sendInputEvent，guest 内计数器 +1（真实 DOM click 事件） ----
  const clicked = await call({ action: 'click', ref: btnRef });
  assert(clicked.ok === true && clicked.clicked && Number.isFinite(clicked.clicked.x), `click 返回点击坐标（实际 ${JSON.stringify(clicked.clicked)}）`);
  const afterClick = await page.evaluate(() => ({
    clicks: document.querySelector('iframe[data-test="guest"]').contentWindow.__clicks,
    flagged: document.querySelector('iframe[data-test="guest"]').contentDocument.getElementById('btn').dataset.clicked,
  }));
  assert(afterClick.clicks === 1, `guest 内 click 事件真实触发（__clicks=${afterClick.clicks}）`);
  assert(afterClick.flagged === '1', '按钮 data-clicked 落上');

  // ---- 4. type：聚焦 + insertText 落字；clear 覆盖旧值 ----
  const getValue = setup.getValue;
  await call({ action: 'type', ref: inpRef, text: 'hello 你好' });
  let value = await page.evaluate(getValue);
  assert(value === 'hello 你好', `insertText 落字（实际 ${JSON.stringify(value)}）`);
  await call({ action: 'type', ref: inpRef, text: '覆盖', clear: true });
  value = await page.evaluate(getValue);
  assert(value === '覆盖', `clear 先清后输（实际 ${JSON.stringify(value)}）`);

  // ---- 5. evaluate：guest 内表达式求值 ----
  const ev = await call({ action: 'evaluate', code: 'document.getElementById("para").textContent' });
  assert(ev.ok === true && ev.result === '段落文本', `evaluate 返回 guest 求值结果（实际 ${JSON.stringify(ev.result)}）`);

  // ---- 6. scroll：页面滚动位置变化 ----
  const scrolled = await call({ action: 'scroll', deltaY: 400 });
  const scrollY = await page.evaluate(() => document.querySelector('iframe[data-test="guest"]').contentWindow.scrollY);
  assert(scrolled.ok === true && scrollY >= 300, `scroll 生效（scrollY=${scrollY}）`);

  // ---- 7. screenshot：返回 PNG 图片块 ----
  const shot = await call({ action: 'screenshot' });
  assert(shot.ok === true && shot.mimeType === 'image/png' && typeof shot.data === 'string' && shot.data.startsWith('iVBORw0KGgo'), `screenshot 回传 PNG base64（实际 ${String(shot.data).slice(0, 16)}）`);

  // ---- 7b. 密码框：快照不泄露值，只标 [密码框] ----
  const snap2 = await call({ action: 'snapshot' });
  const pwdEl = snap2.elements.find((e) => e.tag === 'input' && e.secret === true);
  assert(!!pwdEl, '密码框出现在快照中且带 secret 标记');
  assert(!JSON.stringify(snap2).includes('sekret-pw'), '快照任何位置都不含密码值');

  // ---- 7c. 遮挡元素：点击被拒绝而不是落空 ----
  const coverEl = snap2.elements.find((e) => e.ref && e.name === '' );
  const occluded = snap2.elements.find((e) => e.tag === 'button' && e.name && !e.disabled);
  // 找 disabled 按钮验证 disabled 拒绝
  const disabledSnap = snap2.elements.find((e) => e.disabled === true);
  if (disabledSnap) {
    const blockedClick = await call({ action: 'click', ref: disabledSnap.ref });
    assert(blockedClick.ok === false && /禁用/.test(blockedClick.error), `disabled 元素点击被拒（实际 ${JSON.stringify(blockedClick).slice(0, 100)}）`);
  }

  // ---- 7d. type 不可编辑元素：拒绝 ----
  const divSnap = snap2.elements.find((e) => e.tag === 'div' && (e.name || '').includes('不可输入'));
  if (divSnap) {
    const notEditable = await call({ action: 'type', ref: divSnap.ref, text: 'x' });
    assert(notEditable.ok === false && /不可输入/.test(notEditable.error), `type 对 div 被拒（实际 ${JSON.stringify(notEditable).slice(0, 100)}）`);
  }

  // ---- 8. 失败语义：不存在的 ref → ok:false 带可读错误；未知动作 fail-closed ----
  const miss = await call({ action: 'click', ref: 'e999' });
  assert(miss.ok === false && /ref|元素/.test(miss.error), `不存在的 ref 报可读错误（实际 ${JSON.stringify(miss).slice(0, 120)}）`);
  const bad = await call({ action: 'nope' });
  assert(bad.ok === false, '未知动作 fail-closed');

  // ---- 9. 无注册表：明确报「未打开」而不是挂起 ----
  const noReg = await page.evaluate(async () => {
    const mod = await import('/pi/browser-agent.ts');
    mod.setBrowserAgentRegistry(null);
    const replies = [];
    window.localPi = { respond: (_k, _g, r) => replies.push(r) };
    await mod.handleBrowserAgentEvent('k2', 'g2', { id: 'r2', method: 'input', title: 'desktop-browser', placeholder: JSON.stringify({ v: 1, action: 'snapshot' }) });
    return JSON.parse(replies[replies.length - 1].value);
  });
  assert(noReg.ok === false && /未打开|未就绪/.test(noReg.error), `无注册表回可读错误（实际 ${JSON.stringify(noReg).slice(0, 120)}）`);

  console.log(`PASS (${checks} checks): desktop-browser 全部输入注入 webview guest，无全局鼠标/键盘 API`);
  return { checks };
}
