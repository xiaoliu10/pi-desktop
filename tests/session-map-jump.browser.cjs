// 会话地图点击定位：entryId（裸 pi entry id）→ ChatMessage.id 形如 history:<entryId>（adapter.ts），
// jump()/pendingJump 旧实现直接拿裸 id 去 messageIds / [data-msg] 比对，永远不匹配 → 点击任何一章都没反应。
// 另：目标在尾部渲染窗口（TAIL_WINDOW=60）之外、或还在盘上未载入时，旧实现同样静默无操作。
// 本测试用生产形态的 id（history:<entryId>）钉住四条路径：
//   S1 窗口内已渲染的轮次；S2 已载入但在渲染窗口外；S3 盘上未载入（需 onLoadEarlier 补拉）；S4 pendingJump 裸 id（全局搜索同链路）；
//   S5「更早的消息」扩窗；S6 assistant 命中落到 execution 轮（DOM id 是 execution-… 而非 history:<entryId>）；
//   S7 不存在的目标必须消费且不调补拉；S8 放弃路径不得关掉贴底跟随（流式增长仍贴底）。
// Vite at :5176 (bind 127.0.0.1): npx vite --port 5176 --host 127.0.0.1 --strictPort
// playwright-cli -s sessionmap-jump open about:blank; run-code --filename <abs>/tests/session-map-jump.browser.cjs
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.route('http://127.0.0.1:5176/session-map-jump', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' }));
  await page.goto('http://127.0.0.1:5176/session-map-jump');
  await page.evaluate(() => localStorage.removeItem('pi.sidecarDraft:main-1'));
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    await import('/replica/tokens.css');
    await import('/replica/chat/chat.css');
    // 生产形态：ChatMessage.id = `history:${entryId}`（adapter.ts:748），user entry 一条一轮。
    const msg = (entryId, i) => ({ id: `history:${entryId}`, role: 'user', parts: [{ kind: 'text', id: `history:${entryId}`, text: `第 ${i} 轮\n${'内容行。'.repeat(6)}` }] });
    const all = Array.from({ length: 300 }, (_, i) => msg(`e-${i}`, i));
    // user+assistant 交替（生产真实形态）：user 轮 id=history:e-i，assistant 执行轮 id=execution-history:e-i
    const allUA = Array.from({ length: 300 }, (_, i) => [
      { id: `history:e-${i}`, role: 'user', parts: [{ kind: 'text', id: `history:e-${i}`, text: `第 ${i} 轮\n${'内容行。'.repeat(3)}` }] },
      { id: `history:a-${i}`, role: 'assistant', parts: [{ kind: 'text', id: `history:a-${i}`, text: `回答 ${i}\n${'回答内容。'.repeat(3)}` }] },
    ]).flat();
    const outline = (entryId, title) => ({ entryId, title, at: 0, toolCount: 0, hasImages: false });
    window.__scenario = null;
    window.__root ??= createRoot(document.getElementById('root'));
    // 迷你 store：onJumpRequest → pendingJump → 重渲染（模拟 s.jumpToMessage / s.clearPendingJump）
    window.__store = { pendingJump: null, loadEarlierCalls: 0, consumed: 0 };
    window.mount = (scenario) => {
      // 每个「新打开的会话」用独立 conversationKey：切会话会重置尾部窗口；同 key 重挂载则保留窗口（修复后语义）
      window.__scenario = { key: 'smj-1', messages: all, earlierTotal: undefined, earlierLoading: false, outline: [], ...scenario };
      window.render();
    };
    window.render = () => {
      const sc = window.__scenario;
      const el = document.getElementById('root');
      window.__root.render(React.createElement('div', { className: 'pireplica', style: { display: 'flex', flexDirection: 'column', height: '100vh', minHeight: 0 } }, React.createElement(ChatView, {
        messages: sc.messages, conversationKey: sc.key, running: false, queued: 0, demo: false,
        labels: { you: '你', assistant: '助手', working: '工作中', queued: '排队', jumpToMessage: '跳转' },
        onJumpToMessage() {}, onOpenToolFile() {}, onEditUserMessage() {}, onDownloadImage() {}, onRefreshProcess() {},
        sessionMapOpen: true, outline: sc.outline, outlineLoading: false, onCloseSessionMap() {},
        pendingJump: window.__store.pendingJump,
        onJumpRequest: (entryId) => { window.__store.pendingJump = entryId; window.render(); },
        onJumpConsumed: () => { window.__store.pendingJump = null; window.__store.consumed += 1; window.render(); },
        onLoadEarlier: () => {
          window.__store.loadEarlierCalls += 1;
          // 模拟主进程分页：先进入 loading，再在头部补上更早的 150 轮，truncated 消失
          window.__scenario.earlierLoading = true; window.render();
          setTimeout(() => {
            window.__scenario = { ...window.__scenario, messages: all, earlierLoading: false, earlierTotal: undefined };
            window.render();
          }, 60);
        },
        earlierLoading: sc.earlierLoading, earlierTotal: sc.earlierTotal,
      })));
      return el;
    };
    window.__all = all; window.__outline = outline; window.__allUA = allUA;
  });
  const visibleTop = (id) => page.evaluate((msgId) => {
    const list = document.querySelector('.pi-chat__scroll');
    const el = list && list.querySelector(`[data-msg="${msgId}"]`);
    if (!el) return null;
    return { lt: list.getBoundingClientRect().top, et: el.getBoundingClientRect().top, top: list.scrollTop, rendered: true };
  }, id);
  const assertJumpedTo = async (entryId, label) => {
    await assertJumpedToMsg(`history:${entryId}`, label);
  };
  const assertJumpedToMsg = async (msgId, label) => {
    await page.waitForFunction((m) => {
      const list = document.querySelector('.pi-chat__scroll');
      const el = list && list.querySelector(`[data-msg="${m}"]`);
      if (!el) return false;
      const lt = list.getBoundingClientRect().top, et = el.getBoundingClientRect().top;
      return et >= lt - 1 && et < lt + 120;
    }, msgId, { timeout: 10000 });
    const v = await visibleTop(msgId);
    assert(v && v.et >= v.lt - 1 && v.et < v.lt + 120, `${label}: target not at the viewport top (et=${v && v.et} lt=${v && v.lt} scrollTop=${v && v.top})`);
  };

  // S1：窗口内（尾部 60 轮 e-240..e-299）已渲染的轮次 → 点击即滚到位
  await page.evaluate(() => mount({ outline: [window.__outline('e-260', '第 260 轮')] }));
  await page.waitForFunction(() => document.querySelector('[data-outline="e-260"]') !== null, undefined, { timeout: 5000 });
  await page.waitForTimeout(300);
  assert((await visibleTop('history:e-260'))?.rendered === true, 'S1 precondition: e-260 is inside the tail window and rendered');
  await page.click('[data-outline="e-260"]');
  await assertJumpedTo('e-260', 'S1 in-window chapter click');
  const s1loads = await page.evaluate(() => window.__store.loadEarlierCalls);
  assert(s1loads === 0, `S1 must not need onLoadEarlier (calls=${s1loads})`);

  // S2：已载入但在渲染窗口外（e-20）→ 点击后必须被渲染并滚到位
  await page.evaluate(() => { window.__scenario.outline = [window.__outline('e-20', '第 20 轮')]; window.render(); });
  await page.waitForFunction(() => document.querySelector('[data-outline="e-20"]') !== null, undefined, { timeout: 5000 });
  assert((await visibleTop('history:e-20')) === null, 'S2 precondition: e-20 is outside the tail window (not rendered yet)');
  await page.click('[data-outline="e-20"]');
  await assertJumpedTo('e-20', 'S2 out-of-window (loaded) chapter click');
  assert((await visibleTop('history:e-20'))?.rendered === true, 'S2: target got rendered after the click');

  // S3：盘上未载入（首屏只有后 150 轮，earlierTotal=300）→ 点击触发 onLoadEarlier 补拉，补拉后渲染并滚到位
  await page.evaluate(() => mount({ key: 'smj-3', messages: window.__all.slice(150), earlierTotal: 300, outline: [window.__outline('e-30', '第 30 轮')] }));
  await page.waitForFunction(() => document.querySelector('[data-outline="e-30"]') !== null, undefined, { timeout: 5000 });
  await page.waitForTimeout(200);
  const loadsBefore = await page.evaluate(() => window.__store.loadEarlierCalls);
  assert((await visibleTop('history:e-30')) === null, 'S3 precondition: e-30 is not loaded yet');
  await page.click('[data-outline="e-30"]');
  await assertJumpedTo('e-30', 'S3 on-disk (not loaded) chapter click');
  const loadsAfter = await page.evaluate(() => window.__store.loadEarlierCalls);
  assert(loadsAfter > loadsBefore, `S3 must call onLoadEarlier (before=${loadsBefore} after=${loadsAfter})`);

  // S4：pendingJump 裸 entryId（全局搜索 onSelectEntry → s.jumpToMessage 同链路）→ 同样必须滚到位
  await page.evaluate(() => mount({ key: 'smj-4', outline: [] }));
  await page.waitForFunction(() => document.querySelectorAll('[data-msg]').length > 0, undefined, { timeout: 5000 });
  await page.waitForTimeout(200);
  await page.evaluate(() => { window.__store.pendingJump = 'e-270'; window.render(); });
  await assertJumpedTo('e-270', 'S4 pendingJump with a bare entryId (global search path)');
  const consumed = await page.evaluate(() => window.__store.consumed);
  assert(consumed >= 4, `pendingJump must be consumed after each jump (consumed=${consumed})`);

  // S5（存量 bug 回归）：「更早的消息」必须真的扩窗。旧实现把扩窗改了 turns[0] 误判成切会话并打回 60，
  // 0.1.80 实测点按钮 60→60 完全无效。
  await page.evaluate(() => mount({ key: 'smj-5', outline: [] }));
  await page.waitForFunction(() => document.querySelectorAll('[data-msg]').length > 0, undefined, { timeout: 5000 });
  await page.waitForTimeout(300);
  const counts = () => page.evaluate(() => ({ n: document.querySelectorAll('[data-msg]').length, first: document.querySelector('[data-msg]') && document.querySelector('[data-msg]').dataset.msg }));
  const c0 = await counts();
  assert(c0.n === 60 && c0.first === 'history:e-240', `S5 precondition: tail window of 60 (n=${c0.n} first=${c0.first})`);
  await page.click('.pi-chat__earlier');
  await page.waitForFunction(() => document.querySelectorAll('[data-msg]').length > 60, undefined, { timeout: 5000 });
  await page.waitForTimeout(500);
  const c1 = await counts();
  assert(c1.n === 120 && c1.first === 'history:e-180', `S5: 「更早的消息」 must grow the window to 120 and keep it (n=${c1.n} first=${c1.first})`);
  assert(await page.locator('.pi-chat__earlier').count() === 1, 'S5: the earlier-messages button stays available while more is hidden');

  // S6：assistant 命中 → 落到 execution 轮（DOM id=execution-history:e-20），不得悬挂
  const consumedBeforeS6 = await page.evaluate(() => window.__store.consumed);
  await page.evaluate(() => mount({ key: 'smj-6', messages: window.__allUA, outline: [window.__outline('a-20', '回答 20')] }));
  await page.waitForFunction(() => document.querySelector('[data-outline="a-20"]') !== null, undefined, { timeout: 5000 });
  await page.waitForTimeout(300);
  assert((await visibleTop('history:a-20')) === null && (await visibleTop('execution-history:e-20')) === null, 'S6 precondition: assistant turn e-20 not rendered yet');
  await page.click('[data-outline="a-20"]');
  await assertJumpedToMsg('execution-history:e-20', 'S6 assistant hit lands on its execution turn');
  const consumedS6 = await page.evaluate(() => window.__store.consumed);
  assert(consumedS6 === consumedBeforeS6 + 1, `S6 must consume once (before=${consumedBeforeS6} after=${consumedS6})`);

  // S7：不存在的目标必须消费且不调补拉（不得悬挂）
  await page.evaluate(() => mount({ key: 'smj-78', messages: window.__allUA, outline: [window.__outline('nope-9', '不存在')] }));
  await page.waitForFunction(() => document.querySelector('[data-outline="nope-9"]') !== null, undefined, { timeout: 5000 });
  await page.waitForTimeout(300);
  const consumedBeforeS7 = await page.evaluate(() => window.__store.consumed);
  const loadsBeforeS7 = await page.evaluate(() => window.__store.loadEarlierCalls);
  await page.click('[data-outline="nope-9"]');
  await page.waitForFunction((b) => window.__store.consumed === b + 1, consumedBeforeS7, { timeout: 5000 });
  const consumedS7 = await page.evaluate(() => window.__store.consumed);
  const loadsS7 = await page.evaluate(() => window.__store.loadEarlierCalls);
  assert(consumedS7 === consumedBeforeS7 + 1, `S7 must consume the impossible target (before=${consumedBeforeS7} after=${consumedS7})`);
  assert(loadsS7 === loadsBeforeS7, `S7 must not call onLoadEarlier (before=${loadsBeforeS7} after=${loadsS7})`);

  // S8：放弃路径不得关掉贴底跟随——流式增长（append 一条新消息）后仍应贴底
  await page.evaluate(() => {
    window.__scenario.messages = [...window.__allUA, { id: 'history:e-300', role: 'user', parts: [{ kind: 'text', id: 'history:e-300', text: '新到达的一条消息' }] }];
    window.render();
  });
  await page.waitForFunction(() => document.querySelector('[data-msg="history:e-300"]') !== null, undefined, { timeout: 5000 });
  await page.waitForTimeout(400);
  const s8 = await page.evaluate(() => { const el = document.querySelector('.pi-chat__scroll'); return { gap: el.scrollHeight - el.scrollTop - el.clientHeight }; });
  assert(s8.gap < 80, `S8: auto-follow must survive the abandoned jump (gap=${s8.gap}px)`);

  assert(errors.length === 0, 'no page errors: ' + errors.join(' | '));
  await page.screenshot({ path: 'output/playwright/session-map-jump.png' });
  return 'PASS session-map-jump: clicking a chapter (and pendingJump) lands on history:<entryId> in-window, out-of-window, and on-disk; assistant hits land on their execution turn; abandoned jumps do not kill auto-follow';
}
