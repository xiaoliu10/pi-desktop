// 本地 Vite --port 5197，playwright-cli run-code --filename tests/orchestrator-composer.browser.cjs
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5197/orchestrator-composer';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css');
    const { default: App, usePiStore } = await import('/pi/PiReplicaApp.tsx');
    const preferences = { behavior: 'followUp', permission: 'ask', shortcuts: {}, projects: [] };
    const catalog = { providers: [{ id: 'local', models: [{ id: 'plain', name: 'Plain' }, { id: 'p', name: 'Planner' }, { id: 'e', name: 'Executor' }], imageModels: [{ id: 'image', name: 'Image fixture' }] }], defaultProvider: 'local', defaultModel: 'plain' };
    const run = { key: 'run', cwd: '/a', file: '/synthetic', generation: 'g', status: 'idle', models: [{provider:'local', id:'plain', name:'Plain'}], commands: [], pending: 0 };
    window.pair = { planner: {provider:'local',modelId:'p'}, executor: {provider:'local',modelId:'e'}, reworkLimit: 2 };
    window.store = usePiStore;
    window.localPi = {
      settingsSnapshot: async () => ({ preferences, ai: {} }), saveDesktopSettings: async patch => { window.lastSaved = patch; },
      environment: async () => ({ supported: true, sessionDirs: [] }), sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
      modelCatalog: async () => catalog, onEvent: () => () => {}, resources: async () => [], packageList: async () => [],
      updateStatus: async () => ({}), onUpdateStatus: () => () => {}, projectBranch: async () => null,
      listFiles: async () => [], externalApps: async () => [], projectFiles: async () => [], composerSkills: async () => [],
      voiceConfig: async () => ({ models: [] }), gitStatus: async () => ({ isRepo: false, files: [] }),
      connect: async input => { window.connected = input; return { ...run, status: 'running', orchestratorPair: input.orchestrator }; },
      history: async () => ({ branch: [], leaves: [] }), recoverSubagents: async () => [], refreshCommands: async () => [],
      prompt: async () => 'started', model: async (...args) => { window.picked = args; },
      enableOrchestrator: async (key, generation, pair) => {
        window.enabledExisting = [key, generation];
        window.existingPair = pair;
        const active = {...run, orchestratorPair:pair};
        usePiStore.setState({runs:[active]});
        return active;
      },
    };
    usePiStore.getState().init();
    usePiStore.setState({ draftCwd: '/a', lang: 'zh' });
    createRoot(document.getElementById('root')).render(React.createElement(App));
  });
  const pill = page.locator('.pi-composer__pill--model:visible');
  const item = page.getByRole('menuitemradio', { name: /Orchestrator/ });
  await pill.click();
  await item.waitFor({timeout: 3000});
  await item.click();
  await page.waitForFunction(() => window.store.getState().view === 'settings');
  await page.getByRole('button', { name: '配置编排配对' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('规划者模型').selectOption({ label: 'local / p' });
  await editor.getByLabel('执行者模型').selectOption({ label: 'local / e' });
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.waitFor({ state: 'hidden' });
  if (!await page.evaluate(() => JSON.stringify(window.lastSaved?.orchestratorPair) === JSON.stringify(window.pair))) throw Error('配置对话框应保存真实配对');
  await page.getByRole('button', { name: '配置项目配对' }).click();
  await editor.getByLabel('规划者模型').selectOption({ label: 'local / e' });
  await editor.getByLabel('执行者模型').selectOption({ label: 'local / e' });
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await editor.waitFor({state:'hidden'});
  if (!await page.evaluate(() => window.lastSaved?.orchestratorProjectPair?.cwd === '/a' && window.store.getState().desktopPreferences.orchestratorPair.planner.modelId === 'p')) throw Error('项目配置不能覆盖全局');
  await page.locator('.pi-settings__back').click();
  await pill.click();
  await item.click();
  if (!(await pill.innerText()).includes('Orchestrator')) throw Error('开启后模型按钮应显示 Orchestrator');
  await page.evaluate(() => window.store.setState({ draftCwd: '/b' }));
  if (!(await pill.innerText()).includes('Plain')) throw Error('不同项目草稿串用模式');
  await pill.click();
  await page.getByRole('menuitemradio', { name: /Image fixture/ }).click();
  await page.evaluate(() => window.store.setState({ draftCwd: '/a' }));
  if (!(await pill.innerText()).includes('Orchestrator')) throw Error('其他草稿的生图入口遮盖了已开启的 Orchestrator');
  const input = page.locator('.pi-composer textarea:visible');
  await input.fill('local fake prompt');
  await input.press('Enter');
  await page.waitForFunction(() => window.store.getState().selectedKey === 'run');
  if (!await pill.isDisabled() || !(await pill.innerText()).includes('Orchestrator')) throw Error('运行中的配对会话模式应为只读');
  if (!await page.evaluate(() => JSON.stringify(window.connected?.orchestrator) === JSON.stringify(window.store.getState().desktopPreferences.orchestratorProjectPairs['/a']))) throw Error('connect 缺少所选配对');
  await page.evaluate(() => window.store.setState(st => ({ runs: st.runs.map(run => ({ ...run, status: 'idle' })) })));
  await pill.click();
  await page.getByRole('menuitemradio', { name: /Plain/ }).click();
  if (!await page.evaluate(() => JSON.stringify(window.picked) === JSON.stringify(['run', 'local', 'plain']))) throw Error('空闲配对会话应能退出');
  await page.evaluate(() => window.store.setState(s => ({ runs: s.runs.map(r => ({ ...r, status:'idle', orchestratorPair:undefined, orchestrator:undefined })) })));
  await input.fill('保留草稿');
  await pill.click();
  await item.click({timeout:3000});
  await page.waitForFunction(() => window.enabledExisting?.join('/') === 'run/g');
  if (!(await pill.innerText()).includes('Orchestrator') || await input.inputValue() !== '保留草稿') throw Error('老会话切换后应保留草稿并显示 Orchestrator');
  if (!await page.evaluate(() => window.existingPair?.planner.modelId === 'e')) throw Error('已有会话没有使用项目配对');
  if (errors.length) throw Error(errors.join('\n'));
  return 'PASS 未配置引导、按项目选择、输入框发送、配对传输、活动期锁定及空闲退出';
}
