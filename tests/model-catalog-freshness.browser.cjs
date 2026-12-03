// Start Vite on :5199, then run with playwright-cli run-code --filename tests/model-catalog-freshness.browser.cjs.
// R-model-05：模型配置被外部改写后，Orchestrator 配对下拉必须自动出现新模型（不点「刷新模型目录」）。
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5199/model-catalog-freshness';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"]*)"/)[1])).default;
    const client = await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"]*)"/)[1]);
    const createRoot = client.createRoot ?? client.default.createRoot;
    const { usePiStore } = await import('/pi/adapter.ts');
    const { SettingsPage } = await import('/replica/settings/SettingsPage.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    await import('/styles.css');
    window.__catalogReady = false;
    window.__catalogCalls = 0;
    const emptyCatalog = { providers: [], defaultProvider: '', defaultModel: '' };
    const fullCatalog = { providers: [{ id: 'ccr', name: 'CCR', source: 'models.json', auth: 'api_key', models: [{ id: 'ccr-opus', name: 'CCR Opus', reasoning: true }, { id: 'ccr-sonnet', name: 'CCR Sonnet', reasoning: true }] }], defaultProvider: 'ccr', defaultModel: 'ccr-opus' };
    window.localPi = {
      onEvent: cb => { window.__emit = cb; },
      settingsSnapshot: async () => { throw Error('fixture'); },
      environment: async () => ({ agentDir: '/mock/agent', sessionDirs: ['/mock'], requestedRuntime: 'auto', customExecutable: '' }),
      sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
      resources: async () => [], packageList: async () => [],
      modelCatalog: async () => { window.__catalogCalls++; return window.__catalogReady ? fullCatalog : emptyCatalog; },
      saveDesktopSettings: async () => {},
    };
    usePiStore.getState().init();
    await usePiStore.getState().loadCatalog();
    function Fixture() {
      const catalog = usePiStore(s => s.catalog);
      const providers = (catalog?.providers ?? []).map(p => ({ id: p.id, name: p.name || p.id, baseUrl: '', modelCount: p.models.length, isDefault: false, enabled: true, source: p.source, auth: p.auth, models: p.models.map(m => ({ ...m })) }));
      return React.createElement(SettingsPage, { page: 'models', query: '', providers, providerForm: { open: false }, labels: replicaLabels('zh').settings, orchestratorPair: undefined, onSaveOrchestratorPair: async () => {} });
    }
    createRoot(document.querySelector('#root')).render(React.createElement(Fixture));
  });
  const assert = (c, m) => { if (!c) throw Error(m); };
  await page.getByRole('button', { name: '配置编排配对' }).click({ timeout: 5000 });
  const dialog = page.getByRole('dialog', { name: '编排配对' });
  const planner = dialog.getByLabel('规划者模型');
  await planner.waitFor();
  assert(await planner.getByRole('option', { name: 'ccr / ccr-opus' }).count() === 0, '初始目录为空时不应有 ccr 模型');
  const callsBefore = await page.evaluate(() => window.__catalogCalls);
  // 外部改写 models.json → 主进程发 models-changed；渲染层必须自动重载目录。
  await page.evaluate(() => { window.__catalogReady = true; window.__emit({ type: 'models-changed' }); });
  await planner.getByRole('option', { name: 'ccr / ccr-opus' }).waitFor({ state: 'attached', timeout: 5000 });
  const callsAfter = await page.evaluate(() => window.__catalogCalls);
  assert(callsAfter > callsBefore, 'models-changed 必须触发目录重载');
  // 第二条通道：run 上报目录里没有的模型（扩展 registerProvider / pi 侧新发现）也要自动重载。
  const baseline = await page.evaluate(() => window.__catalogCalls);
  await page.evaluate(() => {
    window.__emit({ type: 'run', run: { key: 'k', generation: 'g', cwd: '/mock', file: '/mock/a', status: 'idle', models: [{ provider: 'ccr-project-x', id: 'ccr-opus', name: 'CCR Opus', reasoning: true }], commands: [], pending: 0 } });
  });
  await page.waitForFunction(b => window.__catalogCalls > b, baseline, { timeout: 5000 });
  // 已在目录里的模型不得触发重载（避免 run 事件风暴）。
  const settled = await page.evaluate(() => window.__catalogCalls);
  await page.evaluate(() => {
    window.__emit({ type: 'run', run: { key: 'k', generation: 'g', cwd: '/mock', file: '/mock/a', status: 'idle', models: [{ provider: 'ccr', id: 'ccr-opus', name: 'CCR Opus', reasoning: true }], commands: [], pending: 0 } });
  });
  await page.waitForTimeout(300);
  assert(await page.evaluate(() => window.__catalogCalls) === settled, '已知模型不应触发目录重载');
  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  return 'PASS orchestrator picker refreshes on models-changed and on run-reported models';
}
