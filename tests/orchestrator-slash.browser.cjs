// R-collab-08：编排会话的斜杠菜单只展示文本展开类命令（skill/prompt 模板），
// 扩展命令被过滤（后端会拒绝，点了才报错违背「编排对编辑器无感」）；普通会话不受影响。
// Vite at :5175; playwright-cli -s=orchslash run-code --filename tests/orchestrator-slash.browser.cjs
// 破坏-恢复：去掉 PiReplicaApp slashCommands memo 的 visibleSlashCommands 分支，本测试必挂。
async (page) => {
  await page.route('http://127.0.0.1:5175/orchestrator-slash', route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5175/orchestrator-slash');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { default: App, usePiStore } = await import('/pi/PiReplicaApp.tsx');
    await import('/pi/replica-app.css');
    await import('/replica/tokens.css');
    await import('/replica/chat/chat.css');
    const preferences = { behavior: 'followUp', permission: 'ask', shortcuts: {}, projects: [] };
    const catalog = { providers: [{ id: 'local', models: [{ id: 'plain', name: 'Plain' }] }], defaultProvider: 'local', defaultModel: 'plain' };
    const run = {
      key: 'run', cwd: '/a', file: '/synthetic', generation: 'g', status: 'idle',
      models: [{ provider: 'local', id: 'plain', name: 'Plain' }], model: { provider: 'local', id: 'plain' },
      pending: 0,
      commands: [
        { name: 'goal', description: '目标管理', source: 'extension' },
        { name: 'skill:demo', description: '演示技能', source: 'skill' },
      ],
      orchestratorPair: { planner: { provider: 'local', modelId: 'plain' }, executor: { provider: 'local', modelId: 'plain' }, reworkLimit: 2 },
    };
    window.localPi = {
      settingsSnapshot: async () => ({ preferences, ai: {} }), saveDesktopSettings: async () => ({}),
      environment: async () => ({ supported: true, sessionDirs: [] }), sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
      modelCatalog: async () => catalog, onEvent: () => () => {}, resources: async () => [], packageList: async () => [],
      updateStatus: async () => ({}), onUpdateStatus: () => () => {}, projectBranch: async () => null,
      listFiles: async () => [], externalApps: async () => [], projectFiles: async () => [], composerSkills: async () => [],
      voiceConfig: async () => ({ models: [] }), gitStatus: async () => ({ isRepo: false, files: [] }),
      onAgyApproval: () => () => {}, agyUsage: async () => ({ status: 'ok', groups: [] }),
      connect: async () => run, history: async () => ({ branch: [], leaves: [] }), recoverSubagents: async () => [], refreshCommands: async () => [],
      prompt: async () => 'started', model: async () => ({}),
    };
    usePiStore.getState().init();
    window.__storeRef = { usePiStore };
    createRoot(document.getElementById('root')).render(React.createElement(App));
    // init 后异步回写（settingsSnapshot/modelCatalog resolve）会重置 runs：延迟到稳定后再注入编排会话
    setTimeout(() => {
      usePiStore.setState({ selectedKey: run.key, runs: [run], draftCwd: '/a', lang: 'zh', connecting: false, error: undefined });
    }, 400);
  });
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.waitForTimeout(1200);
  await page.locator('textarea').first().waitFor({ timeout: 15000 });
  await page.click('textarea');
  await page.keyboard.type('/');
  await page.locator('.pi-composer__popup').waitFor({ timeout: 5000 });
  const items = await page.evaluate(() => [...document.querySelectorAll('.pi-composer__popup .pi-composer__optname')].map(b => b.textContent.trim()));
  // 编排会话：/new、/compact、/reload + 技能；扩展命令 goal 必须被过滤
  if (!items.includes('/skill:demo')) throw new Error('编排会话应展示技能命令 /skill:demo，实际: ' + JSON.stringify(items));
  if (items.some(n => n === '/goal')) throw new Error('编排会话应过滤扩展命令 /goal，实际: ' + JSON.stringify(items));
  // 普通会话：同一命令表不过滤（切回普通 run 快照）
  await page.evaluate(() => {
    const { usePiStore } = window.__storeRef;
    const normal = { ...usePiStore.getState().runs[0], key: 'normal', orchestratorPair: undefined, orchestrator: undefined };
    usePiStore.setState({ runs: [normal], selectedKey: 'normal' });
  });
  await page.click('textarea');
  await page.keyboard.type('/');
  await page.locator('.pi-composer__popup').waitFor({ timeout: 5000 });
  const normalItems = await page.evaluate(() => [...document.querySelectorAll('.pi-composer__popup .pi-composer__optname')].map(b => b.textContent.trim()));
  if (!normalItems.includes('/goal')) throw new Error('普通会话应保留扩展命令 /goal，实际: ' + JSON.stringify(normalItems));
  if (errors.length) throw new Error('page errors: ' + errors.join(' | ').slice(0, 400));
}
