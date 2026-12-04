// Start Vite on :5264, then run with playwright-cli run-code --filename tests/agy-usage.browser.cjs.
// oxlint-disable-next-line no-unused-expressions -- Playwright CLI evaluates this function expression.
async (page) => {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const url = 'http://127.0.0.1:5264/agy-usage-test';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { SettingsFeatures } = await import('/pi/SettingsFeatures.tsx');
    const { usePiStore } = await import('/pi/adapter.ts');
    await import('/pi/replica-app.css');
    await import('/pi/settings-features.css');
    usePiStore.setState({ lang: 'zh', desktopPreferences: { agySubagents: false } });
    window.__queries = 0;
    window.localPi = {
      settingsSnapshot: async () => ({ preferences: { agySubagents: false }, resources: [], projects: [] }),
      onEvent: () => () => {},
      subagentCapabilityStatus: async () => ({ available: true }),
      agyStatus: async () => ({ available: true, version: '1.5.22', enabled: false }),
      agyUsage: () => {
        window.__queries++;
        return new Promise(resolve => { window.__reply = resolve; });
      },
    };
    createRoot(document.getElementById('root')).render(React.createElement('main', { className: 'pireplica' },
      React.createElement(SettingsFeatures, { page: 'subagents' })));
  });
  const assert = (ok, message) => { if (!ok) throw new Error(message); };
  const panel = page.getByRole('region', { name: 'Antigravity 用量' });
  await panel.waitFor({ timeout: 5000 });
  const refresh = panel.getByRole('button', { name: /查询额度|刷新额度|查询中/ });
  assert(await page.evaluate(() => window.__queries) === 0, 'Opening settings must not query automatically');
  assert(!await page.getByTestId('agy-toggle').isChecked(), 'Quota is available with the subagent preference off');
  await refresh.click();
  await panel.getByText('正在查询额度…').waitFor();
  assert(await refresh.isDisabled(), 'Queries must not overlap');
  await page.evaluate(() => window.__reply({ status: 'ok', checkedAt: Date.now(), groups: [{ name: 'Gemini Models', buckets: [
    { name: '5 hour limit', window: '5h', remainingFraction: 0.42, resetAt: Date.parse('2026-12-03T12:00:00Z') },
    { name: 'Weekly limit', window: 'weekly', remainingFraction: 0 },
  ] }] }));
  await panel.getByText('Gemini Models').waitFor();
  await panel.getByText('剩余 42%').waitFor();
  await panel.getByText('剩余 0%').waitFor();
  await panel.getByText('5 小时').waitFor();
  await panel.getByText('每周').waitFor();
  assert(await panel.locator('time[datetime="2026-12-03T12:00:00.000Z"]').count() === 1, 'Expected one quota reset time');
  await refresh.click();
  await page.waitForFunction(() => window.__queries === 2);
  await page.evaluate(() => window.__reply({ status: 'signed-out' }));
  await panel.getByRole('status').filter({ hasText: '请在终端登录' }).waitFor();
  assert(await panel.getByText('剩余 42%').count() === 0, 'Failed refresh must not show quota from the previous account');
  await refresh.click();
  await page.waitForFunction(() => window.__queries === 3);
  await page.evaluate(() => window.__reply({ status: 'unsupported' }));
  await panel.getByText(/升级 Antigravity CLI/).waitFor();
  assert(errors.length === 0, errors.join('\n'));
  return 'PASS: manual quota lookup, remaining amounts and reset time, refresh, sign-in and update states';
}
