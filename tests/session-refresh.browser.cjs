// 手动刷新单个会话（浏览器端，真实 Chromium + 真实 PiReplicaApp 挂载）：
// 1. 侧栏会话右键菜单提供「刷新会话 / Refresh chat」；点击走真实 store.refreshSession。
// 2. 刷新后 ChatView 显示新消息、视图回到底部（贴底跟随恢复）、瞬态 live 清理、historyEpoch 自增。
// 跑法：npx vite --host 127.0.0.1 --port 5176 --strictPort（后台）
//       playwright-cli -s=sessionrefresh open about:blank; run-code --filename tests/session-refresh.browser.cjs
// 破坏-恢复：去掉 Sidebar 的「刷新会话」菜单项或 store.refreshSession 的 force 语义，本测试必挂。
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  let checks = 0;
  const ok = () => { checks += 1; };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto('about:blank');
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  await page.route('http://127.0.0.1:5176/session-refresh', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root" class="pireplica"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' }));
  await page.goto('http://127.0.0.1:5176/session-refresh');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);

  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"]*)"/)[1])).default;
    // usePiStore 必须取自 PiReplicaApp 同一模块图（vite HMR ?t= 会拆出多个 adapter 实例）
    const PiReplicaApp = (await import('/pi/PiReplicaApp.tsx')).default;
    const { usePiStore } = await import('/pi/PiReplicaApp.tsx');
    await import('/styles.css'); await import('/replica/tokens.css'); await import('/replica/chat/chat.css');
    await import('/replica/shell/sidebar.css');

    // —— 可控历史页：未 arm 的读恒返回旧对话 P0；arm 后每次读依序返回 P1/P2（各多一批新消息）——
    const e = (id, parentId, role, text) => ({
      type: 'message', id, ...(parentId ? { parentId } : {}), timestamp: new Date().toISOString(),
      message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...(role === 'assistant' ? { stopReason: 'stop' } : {}) },
    });
    const P0 = [e('u0', null, 'user', '旧问题'), e('a0', 'u0', 'assistant', '旧回答')];
    const P1 = [...P0, e('u1', 'a0', 'user', '手动刷新后才出现的新问题'), e('a1', 'u1', 'assistant', '手动刷新后才出现的新答复')];
    const P2 = [...P1, e('u2', 'a1', 'user', '快捷键刷新后才出现的问题'), e('a2', 'u2', 'assistant', '快捷键刷新后才出现的答复')];
    const pages = [P0, P1, P2];
    window.__historyCalls = 0;
    window.__arm = () => { window.__armed = true; };
    const historyMock = async () => {
      window.__historyCalls += 1;
      let page_ = P0;
      if (window.__armed) { window.__pageIdx = (window.__pageIdx ?? 0) + 1; page_ = pages[Math.min(window.__pageIdx, pages.length - 1)]; }
      return { session: { key: 'k1', path: '/tmp/probe/a.jsonl', size: 10, updatedAt: Date.now() }, entries: page_, branch: page_, leaves: [], leafId: page_.at(-1)?.id ?? null, syncedAt: Date.now() };
    };
    const explicit = {
      onEvent: () => () => undefined,
      settingsSnapshot: async () => ({ preferences: { behavior: 'followUp', permission: 'ask', shortcuts: { refreshSession: 'Mod+Shift+U' }, projects: [{ path: '/tmp/probe', name: 'probe' }] }, ai: {}, resources: [], mcp: [], mcpRevisions: {}, diagnostics: [], projects: [], loadedExtensions: [] }),
      environment: async () => ({ supported: true, version: '0.87.0', requestedRuntime: 'auto', customExecutable: '', agentDir: '/tmp/probe/.pi', sessionDirs: [] }),
      sessions: async () => [{ key: 'k1', id: '01-aa', cwd: '/tmp/probe', path: '/tmp/probe/a.jsonl', name: 'litellm 会话', size: 10, updatedAt: Date.now(), owned: true, source: 'desktop', warnings: [] }],
      runs: async () => [{ key: 'k1', generation: 'g1', cwd: '/tmp/probe', file: '/tmp/probe/a.jsonl', status: 'idle', models: [], pending: 0 }],
      archivedSessions: async () => [],
      recoverSubagents: async () => ({ unchanged: true }),
      history: historyMock,
      modelCatalog: async () => ({ providers: [] }),
    };
    // 未显式 mock 的方法一律异步兜底 undefined：bootstrap 里的 .catch 会兜住
    window.localPi = new Proxy({}, {
      get(_t, prop) { if (prop in explicit) return explicit[prop]; return () => Promise.resolve([]); },
    });

    createRoot(document.getElementById('root')).render(React.createElement(PiReplicaApp));
    window.__store = usePiStore;
  });

  // 等真实 app 就绪：侧栏出现会话行（bootstrap 自动展开首个项目）
  await page.waitForSelector('.pi-sidebar__session', { timeout: 20000 });
  const boot = await page.evaluate(() => { const s = window.__store.getState(); return { ready: s.ready, err: s.error ?? null }; });
  assert(boot.ready === true, `app 未就绪 ready=${boot.ready}`);
  assert(!boot.err, `bootstrap 不应有错误，实际 ${boot.err}`);
  ok('真实 PiReplicaApp 挂载，侧栏渲染会话行');

  // 真实 selectSession（未 arm → P0）
  await page.evaluate(() => { void window.__store.getState().selectSession('k1'); });
  await page.waitForFunction(() => (window.__store.getState().history?.branch ?? []).some(x => x.id === 'u0'), undefined, { timeout: 10000 });
  await page.evaluate(() => { window.__store.setState({ live: { k1: { phase: 'thinking' } } }); });
  const before = await page.evaluate(() => { const s = window.__store.getState(); return { ids: (s.history?.branch ?? []).map(x => x.id), epoch: s.historyEpoch?.k1 ?? 0, live: Object.keys(s.live ?? {}) }; });
  assert(before.ids.join(',') === 'u0,a0', `初始应为旧对话 P0，实际 ${before.ids.join(',')}`);
  assert(before.live.includes('k1'), '种子 live 瞬态应存在');
  ok('selectSession 加载旧对话 P0，瞬态 live 存在');

  // —— 断言 1：右键菜单含「刷新会话」入口 ——
  const row = await page.evaluate(() => { const el = [...document.querySelectorAll('.pi-sidebar__session')].find(li => li.textContent?.includes('litellm 会话')); const r = el?.querySelector('.pi-sidebar__row')?.getBoundingClientRect(); if (!r) throw new Error('row not found'); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.click(row.x, row.y, { button: 'right' });
  await page.waitForSelector('.pi-sidebar__sessionmenu', { timeout: 5000 });
  const items = await page.evaluate(() => [...document.querySelectorAll('.pi-sidebar__sessionmenu [role="menuitem"]')].map(b => (b.textContent ?? '').trim()));
  assert(items.some(t => t.includes('刷新会话')), `右键菜单缺「刷新会话」入口，实际菜单 ${JSON.stringify(items)}`);
  ok('右键菜单含「刷新会话」入口');

  // —— 断言 2：点击菜单 → 真实 refreshSession → 新消息上屏 + live 清理 + epoch 自增 ——
  await page.evaluate(() => { window.__arm(); });
  await page.evaluate(() => { [...document.querySelectorAll('.pi-sidebar__sessionmenu [role="menuitem"]')].find(b => (b.textContent ?? '').includes('刷新会话')).click(); });
  await page.waitForFunction(() => (window.__store.getState().history?.branch ?? []).some(x => x.id === 'a1'), undefined, { timeout: 15000 });
  const after1 = await page.evaluate(() => { const s = window.__store.getState(); return { ids: (s.history?.branch ?? []).map(x => x.id), epoch: s.historyEpoch?.k1 ?? 0, live: Object.keys(s.live ?? {}), err: s.error ?? null, calls: window.__historyCalls }; });
  assert(after1.ids.includes('a1'), `刷新后分支应含 a1，实际 ${after1.ids.join(',')}`);
  assert(!after1.live.includes('k1'), '刷新后 live 瞬态应被清理');
  assert(after1.epoch === 1, `historyEpoch.k1 应自增到 1，实际 ${after1.epoch}`);
  assert(!after1.err, `刷新不应产生错误，实际 ${after1.err}`);
  assert(after1.calls >= 2, `刷新应发起新的历史读取，实际仅 ${after1.calls} 次`);
  ok('刷新会话（右键）→ 新消息上屏 + 瞬态清理 + epoch 自增');

  // —— 断言 3：ChatView 显示 a1 且视图贴底 ——
  await page.waitForFunction(() => document.querySelector('.pi-chat__scroll')?.textContent?.includes('手动刷新后才出现的新答复'), undefined, { timeout: 10000 });
  const stick = await page.evaluate(() => { const el = document.querySelector('.pi-chat__scroll'); if (!el) return false; return Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight) < 40; });
  assert(stick, '刷新后视图应贴底（贴底跟随恢复）');
  ok('ChatView 显示新答复且贴底');

  // —— 断言 4：快捷键 Mod+Shift+U 再次刷新（第二次强读，P2）——
  await page.keyboard.press('ControlOrMeta+Shift+KeyU');
  await page.waitForFunction(() => (window.__store.getState().history?.branch ?? []).some(x => x.id === 'a2'), undefined, { timeout: 15000 });
  const after2 = await page.evaluate(() => { const s = window.__store.getState(); return { ids: (s.history?.branch ?? []).map(x => x.id), epoch: s.historyEpoch?.k1 ?? 0, calls: window.__historyCalls }; });
  assert(after2.ids.includes('a2'), `快捷键刷新后分支应含 a2，实际 ${after2.ids.join(',')}`);
  assert(after2.epoch === 2, `historyEpoch.k1 应自增到 2，实际 ${after2.epoch}`);
  assert(after2.calls >= 3, `快捷键刷新应发起新读取，实际仅 ${after2.calls} 次`);
  ok('快捷键 Mod+Shift+U 刷新 → 第二批新消息上屏 + epoch 2');

  // —— 断言 6：贴近视口底部的会话，菜单（含「刷新会话」）必须完整落在视口内 ——
  // 回归：菜单定位只预留底部 100px，7 项菜单（~260px）在窗口底部的会话上会把新增项挤出视口。
  await page.setViewportSize({ width: 1280, height: 400 });
  const row2 = await page.evaluate(() => { const el = [...document.querySelectorAll('.pi-sidebar__session')].find(li => li.textContent?.includes('litellm 会话')); const r = el?.querySelector('.pi-sidebar__row')?.getBoundingClientRect(); if (!r) throw new Error('row not found'); return { x: r.x + r.width / 2, y: r.y + r.height / 2, bottom: r.bottom }; });
  assert(row2.bottom < 395, `小视口下行应可见（row.bottom=${row2.bottom}）`);
  await page.mouse.click(row2.x, row2.y, { button: 'right' });
  await page.waitForSelector('.pi-sidebar__sessionmenu', { timeout: 5000 });
  const geo = await page.evaluate(() => { const m = document.querySelector('.pi-sidebar__sessionmenu')?.getBoundingClientRect(); const item = [...document.querySelectorAll('.pi-sidebar__sessionmenu [role="menuitem"]')].find(b => (b.textContent ?? '').includes('刷新会话'))?.getBoundingClientRect(); return { menuBottom: m?.bottom ?? -1, menuHeight: m?.height ?? 0, itemTop: item?.top ?? -1, itemBottom: item?.bottom ?? -1, vh: window.innerHeight }; });
  assert(geo.menuHeight >= 150, `菜单应完整渲染（height=${geo.menuHeight}）`);
  assert(geo.menuBottom <= geo.vh + 1, `菜单底边 ${geo.menuBottom} 不得超出视口 ${geo.vh}`);
  assert(geo.itemTop >= 0 && geo.itemTop < geo.vh && geo.itemBottom <= geo.vh + 1, `「刷新会话」须落在视口内（top=${geo.itemTop}, bottom=${geo.itemBottom}, vh=${geo.vh}）`);
  ok('贴近视口底部时菜单完整可见（含「刷新会话」）');
  await page.keyboard.press('Escape');

  // —— 断言 5：无页面错误 ——
  const realErrors = errors.filter(e => !e.includes('react-devtools'));
  assert(realErrors.length === 0, `页面错误 ${JSON.stringify(realErrors.slice(0, 3))}`);
  ok('无页面错误');

  console.log(`\n共 ${checks} 项断言通过`);
}
