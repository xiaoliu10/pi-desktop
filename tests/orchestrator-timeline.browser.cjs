// Vite --host 127.0.0.1 --port 5189; playwright-cli run-code --filename tests/orchestrator-timeline.browser.cjs
async page => {
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  const assert = (ok, label) => { if (!ok) throw Error(label); };
  await page.route('http://127.0.0.1:5189/timeline-test', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5189/timeline-test');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    const { sentConversationMessages } = await import('/pi/adapter.ts');
    await import('/replica/tokens.css');
    const root = createRoot(document.getElementById('root'));
    const content = '[orchestrator-continue] 按计划执行；完成后停下等待复核。';
    const branch = [{ type: 'message', id: 'actual-user', message: { role: 'user', content } }];
    const stamp = '2026-11-28T12:30:00Z';
    const marker = (role, planRevision, id) => ({ type: 'custom_message', customType: 'desktop-orchestrator-continue', timestamp: stamp, display: false, details: { taskId: 'T', role, planRevision }, content, id });
    const history = [...branch, marker('executor', 1, 'h1'), marker('planner', 1, 'h2'), marker('executor', 2, 'h3')];
    const render = (phase, persisted) => {
      const run = { taskId: 'T', phase, activeRole: 'planner', planRevision: 2, reworks: 1, startedAt: Date.parse(stamp)-10, handoffs: [
        { id: 'h1', seq: 1, reason: 'plan-written', from: 'planner', to: 'executor', planRevision: 1 },
        { id: 'h2', seq: 2, reason: 'executor-done', from: 'executor', to: 'planner', planRevision: 1 },
        { id: 'h3', seq: 3, reason: 'plan-revised', from: 'planner', to: 'executor', planRevision: 2 },
        { id: 'h4', seq: 4, reason: 'planner-takeover', from: 'planner', to: 'planner', planRevision: 2 },
      ] };
      root.render(React.createElement('main', { className: 'pireplica' }, React.createElement(ChatView, {
        messages: sentConversationMessages(persisted ? history : branch, undefined, undefined, []),
        orchestrator: phase ? run : undefined, running: phase === 'executing', queued: 0, labels: replicaLabels('zh').chat, demo: false,
      })));
    };
    window.renderOrchestrator = render; render('executing', false);
  });
  const timeline = page.locator('.pi-orch details');
  await page.locator('.pi-msg--user').waitFor();
  assert(await timeline.count() === 1, 'live role timeline must be available before history is saved');
  assert(await timeline.getAttribute('open') === null, 'timeline starts collapsed');
  await timeline.locator('summary').click();
  await timeline.locator('li', { hasText: '规划者 · 复核' }).first().waitFor();
  await timeline.locator('li', { hasText: '执行者 · 执行 · 计划修订 v2' }).first().waitFor();
  for (const [phase, label] of [['done', '已完成'], ['cancelled', '已停止'], ['diagnosing', '规划者接管'], ['blocked', '已阻塞']]) {
    await page.evaluate(phase => window.renderOrchestrator(phase, true), phase);
    await timeline.locator('summary', { hasText: label }).waitFor();
    assert(await timeline.count() === 1, 'live and saved task must share one timeline');
  }
  // diagnosing 摘要 + 接管步骤都必须可见（不只是没崩）
  await page.evaluate(() => window.renderOrchestrator('diagnosing', true));
  await timeline.locator('summary', { hasText: '规划者接管' }).waitFor();
  await timeline.locator('li', { hasText: '规划者接管' }).first().waitFor();
  // blocked 摘要也必须出现在步骤列表里（接管后停滞的可见终态）
  await page.evaluate(() => window.renderOrchestrator('blocked', true));
  await timeline.locator('summary', { hasText: '已阻塞' }).waitFor();
  await timeline.locator('li', { hasText: '已阻塞' }).first().waitFor();
  await page.evaluate(() => window.renderOrchestrator(null, true));
  await timeline.locator('summary', { hasText: '历史记录' }).waitFor();
  if (await timeline.getAttribute('open') === null) await timeline.locator('summary').click();
  assert((await timeline.innerText()).includes('计划修订 v2'), 'history retains revision');
  assert(!/已完成|已停止|已阻塞/.test(await timeline.innerText()), 'history does not invent terminal state');
  assert(await timeline.locator('li', { hasText: '规划者接管' }).count() === 0, 'history without takeover handoff does not invent the takeover step');
  const users = page.locator('.pi-msg--user');
  assert(await users.count() === 1 && (await users.innerText()).includes('[orchestrator-continue] 按计划执行'), 'exact-match user input survives custom messages');
  assert(await page.locator('.pi-msg--assistant').count() === 0, 'custom markers do not create empty bubbles');
  assert(errors.length === 0, errors.join('\n'));
  return 'PASS • live before persistence • handoff phases and revisions • done/stopped/blocked • no duplicate timeline or bubble • historical reconstruction • verbatim user input';
}
