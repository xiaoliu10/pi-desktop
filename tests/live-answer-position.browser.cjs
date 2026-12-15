// R-render-13 回归：运行中「模型正文 + 尾随工具」时，最新正文必须钉在本轮末尾，
// 贴底跟随的用户要能直接看到模型在说什么（2026-12-15 用户实报：正文被 26 步工具顶出视口）。
// 同时守住三条既有语义：留痕/压缩行仍在工具之前、手动上翻不被抢滚动、整轮折叠仍可还原。
// Vite at :5175; playwright-cli -s=lap run-code --filename tests/live-answer-position.browser.cjs
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = [];
  page.on('pageerror', e => errors.push(String(e))); // 必须早于 goto，否则挂载期错误漏捕
  await page.setViewportSize({ width: 1000, height: 620 });
  await page.route('http://127.0.0.1:5175/live-answer-position', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' }));
  await page.goto('http://127.0.0.1:5175/live-answer-position');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    const { historyToMessages } = await import('/pi/adapter.ts');
    await import('/replica/tokens.css');
    await import('/replica/chat/chat.css');
    const labels = { you: '你', assistant: 'pi', simulatedRun: '演示', toolRunning: '运行中', toolDone: '完成', toolError: '失败', details: '详情', queued: '排队', working: '执行中' };
    // 复刻截图形态：扩展留痕 + 模型正文，之后 26 步工具（最后一步仍在执行）
    const tools = Array.from({ length: 26 }, (_, i) => {
      const callId = 'lap-c' + i, name = i % 2 ? 'read' : 'bash';
      return [
        { id: 'lap-t' + i, type: 'message', message: { role: 'assistant', timestamp: 100 + i, content: [{ type: 'toolCall', id: callId, name, arguments: name === 'bash' ? { command: 'step ' + i } : { path: 'f' + i + '.ts' } }] } },
        { id: 'lap-out' + i, type: 'message', message: { role: 'toolResult', toolCallId: callId, toolName: name, content: 'out ' + i } },
      ];
    }).flat();
    window.lapBranch = [
      { id: 'lap-u1', type: 'message', timestamp: '2026-12-15T06:00:00Z', message: { role: 'user', content: '继续核对' } },
      { id: 'lap-x1', type: 'custom', customType: 'codemode-store', timestamp: '2026-12-15T06:00:10Z' },
      { id: 'lap-a0', type: 'message', message: { role: 'assistant', timestamp: '2026-12-15T06:00:20Z', content: [{ type: 'text', text: '我会继续核对客户端的委托和成交两个页签。' }] } },
      ...tools,
    ];
    window.lapMount = (branch, running) => {
      const root = (window.lapRoot = window.lapRoot || createRoot(document.getElementById('root')));
      root.render(React.createElement('div', { className: 'pireplica', style: { height: '100vh', display: 'flex', flexDirection: 'column' } },
        React.createElement(ChatView, { messages: historyToMessages(branch), running, queued: 0, demo: false, labels, onJumpToMessage: () => {} })));
    };
    window.lapMount(window.lapBranch, true);
  });
  await page.locator('.pi-msg__runninghead').waitFor({ timeout: 20000 });
  await page.waitForTimeout(400);

  const order = await page.evaluate(() => {
    const article = document.querySelector('.pi-msg--assistant');
    const kids = [...article.children];
    const idx = (pred) => kids.findIndex(pred);
    const notice = idx(k => k.textContent.includes('扩展记录 · codemode-store'));
    const group = idx(k => k.classList.contains('pi-execution'));
    const narration = idx(k => k.textContent.includes('我会继续核对客户端'));
    return { notice, group, narration, kids: kids.length, answers: article.querySelectorAll('.pi-msg__answer').length, instances: (article.textContent.match(/我会继续核对客户端/g) || []).length, lastIsNarration: kids.at(-1)?.textContent.includes('我会继续核对客户端') };
  });
  assert(order.notice >= 0 && order.group >= 0 && order.narration >= 0, '三类区块都在 DOM，实际 ' + JSON.stringify(order));
  assert(order.narration > order.group, '最新正文排在工具组之后，实际 ' + JSON.stringify(order));
  assert(order.notice < order.group, '扩展留痕仍在工具之前（时序语义不动），实际 ' + JSON.stringify(order));
  assert(order.instances === 1, '正文只渲染一次，实际 ' + order.instances);
  assert(order.lastIsNarration, '正文是本轮最后一个区块');

  // 贴底跟随：正文必须真的落在视口内（用户核心诉求「看得到模型在说话」）
  const list = page.locator('.pi-chat__scroll');
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(250);
  const visible = await page.evaluate(() => {
    const box = document.querySelector('.pi-chat__scroll').getBoundingClientRect();
    const el = [...document.querySelectorAll('.pi-msg--assistant .pi-msg__answer')].find(e => e.textContent.includes('我会继续核对客户端'));
    const r = el.getBoundingClientRect();
    return { inView: r.top >= box.top - 1 && r.bottom <= box.bottom + 1, gap: Math.round(box.bottom - r.bottom) };
  });
  assert(visible.inView, '贴底时正文在视口内可见，距底 ' + visible.gap + 'px');
  await page.screenshot({ path: 'output/playwright/live-answer-position-bottom.png' });

  // 流式追加新正文：上一段回到时序位，新正文成为末尾可见块（不重复、不丢字）
  await page.evaluate(() => {
    window.lapBranch.push({ id: 'lap-a99', type: 'message', message: { role: 'assistant', timestamp: '2026-12-15T06:01:00Z', content: [{ type: 'text', text: '两个页签都核对完了，继续看观察链。' }] } });
    window.lapMount(window.lapBranch, true);
  });
  await page.waitForFunction(() => document.querySelector('.pi-msg--assistant')?.textContent.includes('两个页签都核对完了'), null, { timeout: 15000 });
  const afterNew = await page.evaluate(() => {
    const article = document.querySelector('.pi-msg--assistant');
    const kids = [...article.children];
    const group = kids.findIndex(k => k.classList.contains('pi-execution'));
    const first = kids.findIndex(k => k.textContent.includes('我会继续核对客户端'));
    const last = kids.findIndex(k => k.textContent.includes('两个页签都核对完了'));
    return { group, first, last, count: kids.length, dup: (article.textContent.match(/我会继续核对客户端/g) || []).length };
  });
  assert(afterNew.first < afterNew.group, '上一段正文回到工具之前的时序位，实际 ' + JSON.stringify(afterNew));
  assert(afterNew.last === afterNew.count - 1, '新正文成为本轮末尾块，实际 ' + JSON.stringify(afterNew));
  assert(afterNew.dup === 1, '重排不复制正文，实际 ' + afterNew.dup);

  // 手动上翻：钉底重排不得把用户拽回底部
  await page.evaluate(() => { const el = document.querySelector('.pi-chat__scroll'); el.scrollTop = 0; el.dispatchEvent(new WheelEvent('wheel', { deltaY: -240 })); });
  await page.waitForTimeout(150);
  const readingTop = await list.evaluate(el => el.scrollTop);
  await page.evaluate(() => {
    window.lapBranch.push({ id: 'lap-a98', type: 'message', message: { role: 'assistant', timestamp: '2026-12-15T06:02:00Z', content: [{ type: 'text', text: '再补一段说明。' }] } });
    window.lapMount(window.lapBranch, true);
  });
  await page.waitForFunction(() => document.querySelector('.pi-msg--assistant')?.textContent.includes('再补一段说明'), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  assert(Math.abs(await list.evaluate(el => el.scrollTop) - readingTop) < 5, '上翻阅读不被钉底重排抢滚动');

  // 整轮折叠 / 还原：钉底块不干扰汇总条与恢复
  await page.locator('details.pi-execution').first().locator('summary.pi-execution__summary').click();
  await page.waitForTimeout(350);
  const folded = await page.evaluate(() => {
    const article = document.querySelector('.pi-msg--assistant');
    // 折叠态按「正文是否仍在」断言，不按块数：相邻 text 段会合并成同一个 .pi-msg__answer
    const texts = ['我会继续核对客户端', '两个页签都核对完了', '再补一段说明'];
    return { groups: article.querySelectorAll('details.pi-execution').length, narration: texts.filter(s => article.textContent.includes(s)).length, head: !!article.querySelector('.pi-msg__runninghead') };
  });
  assert(folded.groups === 1, '折叠后收成一条汇总，实际 ' + folded.groups);
  assert(folded.narration >= 3, '折叠不藏正文，实际 ' + folded.narration);
  await page.locator('details.pi-execution').first().locator('summary.pi-execution__summary').click();
  await page.waitForTimeout(350);
  const restored = await page.evaluate(() => {
    const article = document.querySelector('.pi-msg--assistant');
    const kids = [...article.children];
    return { groups: article.querySelectorAll('details.pi-execution').length, lastIsNarration: kids.at(-1)?.textContent.includes('再补一段说明') };
  });
  assert(restored.groups >= 1 && restored.lastIsNarration, '还原后仍保持正文钉底，实际 ' + JSON.stringify(restored));
  await page.screenshot({ path: 'output/playwright/live-answer-position-streaming.png' });

  // 完成态：结论仍在折叠块之后（既有语义不变）
  await page.evaluate(() => window.lapMount(window.lapBranch, false));
  await page.waitForTimeout(350);
  const done = await page.evaluate(() => {
    const article = document.querySelector('.pi-msg--assistant');
    const kids = [...article.children];
    const group = kids.findIndex(k => k.classList.contains('pi-execution'));
    const answer = kids.findIndex(k => k.textContent.includes('再补一段说明'));
    return { group, answer, open: article.querySelector('details.pi-execution')?.open };
  });
  assert(done.group >= 0 && done.answer > done.group, '完成态结论在过程块之后，实际 ' + JSON.stringify(done));
  assert(done.open === false, '完成态过程块默认折叠');
  assert(errors.length === 0, 'no page errors: ' + errors.join(' | '));
  return 'PASS live-answer-position: newest narration pinned below trailing tools, visible at bottom; audit notice stays in chronological spot; earlier narration returns to place; no scroll hijack; fold/restore and completed mode intact';
}
