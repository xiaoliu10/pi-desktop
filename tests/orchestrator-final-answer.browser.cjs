// Start Vite on :5202, then run with playwright-cli run-code --filename tests/orchestrator-final-answer.browser.cjs.
// R-plan-02（2026-12-21 用户实报）：编排会话对用户的最后一条消息必须是规划者对原问题的直接回答，
// 不能是复核者的「验收通过 + 复验表」。用真实转录投影（historyToMessages + conversationMessages）
// 复现用户看到的会话：规划者已答 → 执行 → 复核表 → 结论。断言 DOM 末尾是结论。
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5202/orchestrator-final-answer';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"]*)"/)[1])).default;
    const client = await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"]*)"/)[1]);
    const createRoot = client.createRoot ?? client.default.createRoot;
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    const { historyToMessages } = await import('/pi/adapter.ts');
    await import('/styles.css');
    const Q = '如果缓存命中率下降百分之5打破10的话，按缓存命中的价格是未命中的十分之一计算，大概成本要上浮多少？';
    const t = (i, text) => ({ id: 'a' + i, type: 'message', message: { role: 'assistant', timestamp: i, content: [{ type: 'text', text }] } });
    const cont = (i, role, reason) => ({ id: 'c' + i, type: 'custom', customType: 'desktop-orchestrator-continue', timestamp: 100 + i, details: { taskId: 'T', role, reason } });
    // 真实时序：用户问 → 规划者直接回答 → 执行者落记忆 → 复核表（旧行为到此结束）→ 结论（新增收口回合）
    const branch = [
      { id: 'u1', type: 'message', message: { role: 'user', timestamp: 1, content: Q } },
      t(2, '按「命中价 = 未命中价 × 1/10」计算，命中率每下降 5 个百分点，成本大约上浮 20%–30%。'),
      cont(3, 'executor', 'plan-written'),
      t(4, '执行完毕，已把测算写入项目记忆，停下等待复核。'),
      cont(5, 'planner', 'executor-done'),
      t(6, '复核完成，验收通过。逐项复验：锚点 82 行 ✅；输入 +24.9% ✅；对照表 6 行 ✅。'),
      cont(7, 'planner', 'review-passed'),
      t(8, '结论：缓存命中率每下降 5 个百分点，输入侧成本约上浮 20%–30%；当前 91% 命中率下等效成本为全价 18.1%，跌破 10% 则接近全价。'),
    ];
    const messages = historyToMessages(branch);
    createRoot(document.querySelector('#root')).render(React.createElement('main', { className: 'pireplica', style: { height: '100vh' } },
      React.createElement(ChatView, { messages, running: false, queued: 0, demo: false, labels: replicaLabels('zh').chat, onJumpToMessage: () => {} })));
  });
  await page.getByText('结论：缓存命中率每下降').waitFor({ timeout: 5000 });
  // 同一模型的相邻消息在渲染层并入同一轮（article）；用户看到的「最后内容」= 轮内最末文字。
  // 同一模型相邻文本块合并渲染（R-render-12），整轮正文在同一 .pi-msg__answer 里：
  // 用户读到的「最后一句」= 该块的文本末尾。
  const tail = await page.evaluate(() => {
    const article = [...document.querySelectorAll('.pi-chat__inner > article')].at(-1);
    return (article?.querySelector('.pi-msg__answer')?.textContent ?? '').slice(-120);
  });
  assert(tail.includes('结论：缓存命中率每下降'), `轮内最后一段应是规划者的结论，实际：${tail.slice(0, 80)}`);
  assert(!tail.includes('逐项复验'), `轮内最后一段不应是复核表，实际：${tail.slice(0, 80)}`);
  // 规划者的首次直接回答仍在时间线原位（未被移走/删除）
  await page.getByText('成本大约上浮 20%–30%。', { exact: false }).first().waitFor({ timeout: 5000 });
  if (errors.length) throw Error('page errors: ' + errors.join('; '));
  await page.screenshot({ path: 'output/playwright/orchestrator-final-answer.png' });
  return 'PASS orchestrator-final-answer: the last assistant message is the planner conclusion, not the review report; earlier direct answer stays in place';
}
