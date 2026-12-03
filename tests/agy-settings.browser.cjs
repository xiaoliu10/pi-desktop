// 「优先 agy 子代理」设置卡与 ACP 权限审批卡片的真实浏览器回归。
// Vite at :5175; playwright-cli run-code --filename tests/agy-settings.browser.cjs
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5175/agy';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);

  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { AgySubagentSetting } = await import('/pi/AgySubagentSetting.tsx');
    const { AgyApprovalCard } = await import('/pi/AgyApprovalCard.tsx');
    const { usePiStore } = await import('/pi/adapter.ts');
    await import('/pi/replica-app.css'); await import('/replica/tokens.css');
    window.__saved = [];
    window.__answered = [];
    window.__approvalListeners = [];
    window.__detection = { available: true, version: '1.5.22', enabled: false };
    usePiStore.setState({ desktopPreferences: { agySubagents: false } });
    window.localPi = {
      agyStatus: async () => window.__detection,
      saveDesktopSettings: async patch => {
        if (window.__saveShouldThrow) throw new Error('保存失败：磁盘只读');
        window.__saved.push(patch);
      },
      agyApprovalRespond: async (id, decision) => { window.__answered.push({ id, decision }); return true; },
      onAgyApproval: listener => { window.__approvalListeners.push(listener); return () => {}; },
    };
    createRoot(document.getElementById('root')).render(
      React.createElement('main', { className: 'pireplica' },
        React.createElement(AgySubagentSetting),
        React.createElement(AgyApprovalCard),
      ),
    );
  });

  const assert = (condition, message) => { if (!condition) throw new Error(message); };

  // 1. 默认关闭 + 探测到 CLI 的版本文案
  await page.locator('[data-testid="agy-toggle"]').waitFor({ timeout: 15000 });
  assert(await page.locator('[data-testid="agy-toggle"]').isChecked() === false, '开关默认应为关闭');
  await page.waitForFunction(() => document.querySelector('[data-testid="agy-detection"]').textContent.includes('1.5.22'));

  // 2. 打开开关 → 写入偏好（读写对称：只发 agySubagents 这一个键）
  await page.locator('[data-testid="agy-toggle"]').click();
  await page.waitForFunction(() => window.__saved.length === 1);
  const saved = await page.evaluate(() => window.__saved[0]);
  assert(saved.agySubagents === true && Object.keys(saved).length === 1, '保存载荷应只含 agySubagents=true，实际 ' + JSON.stringify(saved));
  assert(await page.locator('[data-testid="agy-toggle"]').isChecked() === true, '打开后开关应为选中');

  // 3. 再点一次 → 关闭并落盘 false
  await page.locator('[data-testid="agy-toggle"]').click();
  await page.waitForFunction(() => window.__saved.length === 2);
  assert(await page.evaluate(() => window.__saved[1].agySubagents) === false, '关闭应落盘 false');

  // 4. 未安装 agy → 明确安装提示，且开关仍可保存（任务直接走 Pi 子代理）
  await page.evaluate(async () => {
    window.__detection = { available: false, enabled: false };
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { AgySubagentSetting } = await import('/pi/AgySubagentSetting.tsx');
    createRoot(document.getElementById('root')).render(React.createElement('main', { className: 'pireplica' }, React.createElement(AgySubagentSetting)));
  });
  await page.waitForFunction(() => document.querySelector('[data-testid="agy-detection"]').textContent.includes('未检测到 agy'));

  // 5. 保存失败 → 错误可见，开关不被乐观置为选中
  await page.evaluate(() => { window.__saveShouldThrow = true; });
  await page.locator('[data-testid="agy-toggle"]').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="agy-error"]'));
  assert(await page.locator('[data-testid="agy-toggle"]').isChecked() === false, '保存失败时开关不得乐观选中');

  // 6. 审批卡片：主进程推来权限请求 → 卡片出现，允许/拒绝分别回桥，卡片随即消失
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { AgyApprovalCard } = await import('/pi/AgyApprovalCard.tsx');
    createRoot(document.getElementById('root')).render(React.createElement('main', { className: 'pireplica' }, React.createElement(AgyApprovalCard)));
  });
  await page.waitForFunction(() => window.__approvalListeners.length > 0);
  await page.evaluate(() => window.__approvalListeners.forEach(fn => fn({ id: 'a1', title: 'Write file', detail: '/w/a.ts', cwd: '/w' })));
  await page.locator('[data-testid="agy-approval"]').waitFor({ timeout: 10000 });
  const cardText = await page.locator('[data-testid="agy-approval"]').textContent();
  assert(cardText.includes('Write file') && cardText.includes('/w/a.ts'), '卡片应显示工具与目标: ' + cardText);
  assert(cardText.includes('仅本次调用'), '卡片必须说明只授权本次');
  await page.locator('[data-testid="agy-approval-allow"]').click();
  await page.waitForFunction(() => window.__answered.length === 1);
  assert(await page.evaluate(() => window.__answered[0].decision) === 'allow', '允许应回 allow');
  assert(await page.locator('[data-testid="agy-approval"]').count() === 0, '应答后卡片应消失');

  await page.evaluate(() => window.__approvalListeners.forEach(fn => fn({ id: 'a2', title: 'Run command', detail: 'rm -rf /w/x', cwd: '/w' })));
  await page.locator('[data-testid="agy-approval-deny"]').click();
  await page.waitForFunction(() => window.__answered.length === 2);
  assert(await page.evaluate(() => window.__answered[1].decision) === 'deny', '拒绝应回 deny');

  assert(errors.length === 0, 'browser errors: ' + errors.join('\n'));
  console.log('PASS: agy 设置开关（默认关/读写对称/未安装提示/保存失败不乐观）+ ACP 审批卡片（允许/拒绝回桥）');
  return {};
}
