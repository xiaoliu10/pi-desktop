// 真实浏览器回归：员工工作台面板（连接状态/通知/审批卡）。
// Vite at :5175；playwright-cli -s=wbpanel run-code --filename tests/workbench/workbench-panel.browser.cjs
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1100, height: 900 });
  const url = 'http://127.0.0.1:5175/workbench-panel-test';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/replica/tokens.css'); await import('/pi/settings-features.css');
    const { WorkbenchPane } = await import('/pi/WorkbenchPane.tsx');
    window.calls = { configure: [], decide: [] };
    window.statusListeners = [];
    window.noteListeners = [];
    window.localPi = {
      workbenchConfig: async () => ({ enabled: false, baseUrl: '', hasToken: false, deviceId: 'dev-1', deviceName: '' }),
      workbenchStatus: async () => ({ enabled: false, state: 'offline' }),
      workbenchNotifications: async () => ([
        { seq: 1, kind: 'approval', title: '部署到生产', body: '节点 node-3 请求人工确认', ref_id: 'ap_1' },
        { seq: 2, kind: 'info', title: '任务完成', body: '物料已产出' },
      ]),
      workbenchConfigure: async patch => { window.calls.configure.push(patch); return { enabled: !!patch.enabled, baseUrl: patch.baseUrl ?? '', hasToken: !!patch.token, deviceId: 'dev-1', deviceName: patch.deviceName ?? '' }; },
      workbenchDecide: async (id, decision, reason) => { window.calls.decide.push({ id, decision, reason }); return { ok: true, replayed: false }; },
      onWorkbenchStatus: fn => { window.statusListeners.push(fn); return () => {}; },
      onWorkbenchNotifications: fn => { window.noteListeners.push(fn); return () => {}; },
    };
    const root = createRoot(document.getElementById('root'));
    const act = async (fn, msg) => { await fn(); };
    root.render(React.createElement(WorkbenchPane, { busy: false, act }));
  });
  await page.waitForSelector('[data-testid="workbench-state"]');
  assert((await page.locator('[data-testid="workbench-state"]').textContent()) === '离线', '初始状态应为离线');
  assert(await page.locator('[data-testid="workbench-approval"]').count() === 1, '应渲染 1 张审批卡');

  // 审批通过：调 workbenchDecide(approved)，卡片转为「已通过」
  await page.locator('[data-testid="workbench-approval"] button', { hasText: '通过' }).click();
  await page.waitForFunction(() => window.calls.decide.length === 1);
  const d = await page.evaluate(() => window.calls.decide[0]);
  assert(d.id === 'ap_1' && d.decision === 'approved', '审批参数应为 ap_1/approved，实际 ' + JSON.stringify(d));
  assert(await page.locator('[data-testid="workbench-approval"]').textContent().then(t => t.includes('已通过')), '通过后应显示已通过');

  // 配置保存：填地址+令牌，点「保存并启用」，明文令牌不残留
  await page.locator('input[aria-label="服务端地址"]').fill('https://hub.example.com');
  await page.locator('input[aria-label="账号令牌"]').fill('sekret');
  await page.locator('button', { hasText: '保存并启用' }).click();
  await page.waitForFunction(() => window.calls.configure.length === 1);
  const cfg = await page.evaluate(() => window.calls.configure[0]);
  assert(cfg.baseUrl === 'https://hub.example.com' && cfg.token === 'sekret' && cfg.enabled === true, '配置参数应透传，实际 ' + JSON.stringify(cfg));
  assert((await page.locator('input[aria-label="账号令牌"]').inputValue()) === '', '保存后令牌输入框应清空');

  // 状态推送：online 后状态点更新
  await page.evaluate(() => window.statusListeners.forEach(fn => fn({ enabled: true, state: 'online' })));
  await page.waitForFunction(() => document.querySelector('[data-testid="workbench-state"]').textContent === '在线');

  // resolved 事件消费（pi-waker ac35571）：新审批 ap_2 推送后收到 approval_resolved(closed_rejected)
  // → 合并为终态卡（其他渠道收口），不出通过/驳回按钮，不当新待办。
  await page.evaluate(() => window.noteListeners.forEach(fn => fn([{ seq: 3, kind: 'approval', title: '发布确认', ref_id: 'ap_2' }])));
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="workbench-approval"]').length === 2);
  await page.evaluate(() => window.noteListeners.forEach(fn => fn([{ seq: 4, kind: 'approval_resolved', title: '发布确认', ref_id: 'ap_2', body: 'closed_rejected' }])));
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('[data-testid="workbench-approval"]')];
    const c = cards.find(x => x.textContent.includes('发布确认'));
    return c && c.querySelector('[data-testid="workbench-approval-state"]')?.textContent.includes('已驳回（其他渠道收口）') && !c.querySelector('button');
  });
  // resolved 不进普通通知列表（不当新待办/新通知刷屏）
  const infoText = await page.evaluate(() => [...document.querySelectorAll('.pi-features__card')].at(-1).textContent);
  assert(!infoText.includes('approval_resolved'), 'resolved 事件不得出现在普通通知列表');

  // 跨挂载持久：重新渲染（模拟离开设置页再回来），快照含 resolved → ap_2 仍终态、ap_1 已决态由服务端事件补齐
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { WorkbenchPane } = await import('/pi/WorkbenchPane.tsx');
    window.localPi.workbenchNotifications = async () => ([
      { seq: 1, kind: 'approval', title: '部署到生产', body: '节点 node-3 请求人工确认', ref_id: 'ap_1' },
      { seq: 2, kind: 'info', title: '任务完成', body: '物料已产出' },
      { seq: 3, kind: 'approval', title: '发布确认', ref_id: 'ap_2' },
      { seq: 4, kind: 'approval_resolved', title: '发布确认', ref_id: 'ap_2', body: 'closed_rejected' },
      { seq: 5, kind: 'approval_resolved', title: '部署到生产', ref_id: 'ap_1', body: 'approved' },
    ]);
    createRoot(document.getElementById('root')).render(React.createElement(WorkbenchPane, { busy: false, act: async fn => { await fn(); } }));
  });
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll('[data-testid="workbench-approval"]')];
    if (cards.length !== 2) return false;
    return cards.every(c => c.querySelector('[data-testid="workbench-approval-state"]') && !c.querySelector('button'));
  });

  assert(errors.length === 0, 'browser errors: ' + errors.join('\n'));
  console.log('PASS: 工作台面板 状态/审批/配置/推送/resolved 终态合并/跨挂载');
  return {};
}
