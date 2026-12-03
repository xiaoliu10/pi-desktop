// Start Vite on :5201, then run with playwright-cli run-code --filename tests/orchestrator-transparency.browser.cjs.
// R-collab-05：编排对用户透明——对话里不再出现「角色切换时间线」，即使消息带编排续跑标记。
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5201/orchestrator-transparency';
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
    await import('/styles.css');
    const messages = [
      { id: 'u1', role: 'user', parts: [{ kind: 'text', id: 'u1t', text: '继续，工具都回来了' }] },
      { id: 'm1', role: 'assistant', parts: [{ kind: 'text', id: 'm1t', text: '好的，继续排查。' }] },
    ];
    const live = { taskId: 'T', phase: 'planning', activeRole: 'planner', planRevision: 1, reworks: 0,
      handoffs: [{ id: 'h1', seq: 1, from: 'user', to: 'planner', at: Date.now(), reason: 'plan-written', planRevision: 0 }], startedAt: Date.now() };
    createRoot(document.querySelector('#root')).render(React.createElement('main', { className: 'pireplica', style: { height: '100vh' } },
      React.createElement(ChatView, { messages, orchestrator: live, running: false, queued: 0, demo: false, labels: replicaLabels('zh').chat, onJumpToMessage: () => {} })));
  });
  await page.getByText('继续，工具都回来了').waitFor({ timeout: 5000 });
  const body = await page.evaluate(() => document.body.textContent || '');
  if (body.includes('角色切换时间线') || body.includes('Role timeline')) throw Error('编排角色时间线不应再展示（应对用户透明）');
  await page.getByText('好的，继续排查。').waitFor({ timeout: 5000 });
  if (errors.length) throw Error('page errors: ' + errors.join('; '));
  return 'PASS no role-switch timeline is rendered while normal messages still render';
}
