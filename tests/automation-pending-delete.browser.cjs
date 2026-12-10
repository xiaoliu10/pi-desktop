// R-automation-03：运行中被删除的定时任务在 UI 显示「删除中」徽标，并禁用启用开关/立即运行/编辑，
// 防止标记任务被复活；删除按钮保持可用（幂等）；正常任务不受影响。Vite at :5175;
// playwright-cli -s=autopd run-code --filename tests/automation-pending-delete.browser.cjs
// 破坏-恢复：去掉 AutomationsPage 卡片的 pendingDelete 分支或按钮 disabled，本测试必挂。
async (page) => {
  await page.route('http://127.0.0.1:5175/automation-pending-delete', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5175/automation-pending-delete');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__, { timeout: 15000 });
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const AutomationsPage = (await import('/pi/AutomationsPage.tsx')).AutomationsPage;
    await import('/pi/replica-app.css');
    await import('/replica/tokens.css');
    await import('/pi/automations.css');
    const now = Date.now();
    window.localPi = {
      automationSnapshot: async () => ({
        tasks: [
          { id: 't-pending', name: '自取消示例任务', cwd: '/tmp/proj', prompt: 'detect then self-cancel', args: {}, permission: 'ask', schedule: { kind: 'interval', minutes: 5 }, enabled: false, runCount: 8, nextRunAt: now + 300000, updatedAt: now, pendingDelete: true },
          { id: 't-normal', name: '正常任务', cwd: '/tmp/proj', prompt: 'normal task', args: {}, permission: 'ask', schedule: { kind: 'interval', minutes: 5 }, enabled: true, runCount: 1, nextRunAt: now + 300000, updatedAt: now },
        ],
        workflows: [], runs: [],
      }),
      automationToggle: async () => {}, automationStop: async () => {}, automationRunTask: async () => ({}),
      automationRunWorkflow: async () => ({}), automationSaveTask: async () => ({}), automationSaveWorkflow: async () => ({}),
      automationDeleteTask: async () => {}, automationDeleteWorkflow: async () => {}, automationExport: async () => null,
      automationImport: async () => null, onAutomationChanged: () => () => {},
      modelCatalog: async () => ({ providers: [] }),
    };
    createRoot(document.getElementById('root')).render(React.createElement('main', { className: 'pireplica', style: { display: 'flex', height: '100vh' } },
      React.createElement(AutomationsPage, { projects: [], models: [], onOpenSession: () => {}, onRunTask: () => {} })));
  });
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.locator('.pi-auto__card').first().waitFor({ timeout: 15000 });
  await page.locator('[aria-label="暂停 正常任务"]').waitFor({ timeout: 10000 });

  // 1. 删除中徽标 + 说明文案
  const badge = page.locator('.pi-auto__card .pi-auto__done', { hasText: '删除中' });
  if (!await badge.isVisible()) throw new Error('应显示「删除中」徽标');
  if (!(await page.locator('.pi-auto__card').filter({ hasText: '自取消示例任务' }).innerText()).includes('本轮结束后移除')) throw new Error('应显示「本轮结束后移除，不再触发」说明');

  // 2. 删除中任务不渲染启用开关（正常任务的开关存在 → 断言按卡片隔离）
  const pendingCard = page.locator('.pi-auto__card').filter({ hasText: '自取消示例任务' });
  if (await pendingCard.locator('[role="switch"]').count()) throw new Error('删除中任务不应渲染启用开关');

  // 3. 删除中任务的 立即运行/编辑 禁用；删除按钮可用（幂等标记）
  if (!(await pendingCard.getByRole('button', { name: '立即运行' }).isDisabled())) throw new Error('删除中任务的「立即运行」应禁用');
  if (!(await pendingCard.getByRole('button', { name: '编辑 自取消示例任务' }).isDisabled())) throw new Error('删除中任务的「编辑」应禁用');
  if (await pendingCard.getByRole('button', { name: '删除 自取消示例任务' }).isDisabled()) throw new Error('删除按钮应保持可用（幂等标记）');

  // 4. 正常任务不受影响：开关可见可用、立即运行不禁用
  const normalCard = page.locator('.pi-auto__card').filter({ hasText: '正常任务' });
  if (!(await normalCard.locator('[role="switch"]').count())) throw new Error('正常任务应渲染启用开关');
  if (await normalCard.getByRole('button', { name: '立即运行' }).isDisabled()) throw new Error('正常任务的「立即运行」不应被禁用');
  if (errors.length) throw new Error('page errors: ' + errors.join(' | ').slice(0, 400));
}
