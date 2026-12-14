
// 2026-12-12 用户要求：去掉首页「闲时任务」快捷入口（它只是预填一句"慢慢做"的提示词，并不排队/延后执行，
// 容易让人误以为有调度能力；真正的定时执行走「自动化」）。其余三个入口保持不变。
// 走全真实路径：PiReplicaApp 挂载 → 首页 HomeView 从 DEFAULT_AGENT_PRESETS 取 presets → 渲染 .pi-home__presets。
// Vite at :5175 (bind 127.0.0.1, --strictPort): npx vite --host 127.0.0.1 --port 5175 --strictPort
// playwright-cli -s=idlepreset open about:blank; run-code --filename tests/home-presets.browser.cjs
// 破坏-恢复：① 把 idle-task 条目加回 DEFAULT_AGENT_PRESETS，本测试必挂（「闲时任务」重新出现）；
// ② 把 page.on('pageerror') 挪回 page.evaluate 之后，挂载期抛错将漏捕（探针验证过）。
async (page) => {
  // 错误监听必须先于 goto / 挂载注册：注册在挂载之后会漏捕挂载期抛错，
  // 让「控制台无错误」变成假覆盖（pi-waker PR #10 独立审查发现的同类问题）。
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + String(e).split('\n')[0]));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('http://127.0.0.1:5175/home-presets', route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5175/home-presets');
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
    window.localPi = {
      settingsSnapshot: async () => ({ preferences, ai: {} }), saveDesktopSettings: async () => ({}),
      environment: async () => ({ supported: true, sessionDirs: [] }), sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
      modelCatalog: async () => catalog, onEvent: () => () => {}, resources: async () => [], packageList: async () => [],
      updateStatus: async () => ({}), onUpdateStatus: () => () => {}, projectBranch: async () => null,
      listFiles: async () => [], externalApps: async () => [], projectFiles: async () => [], composerSkills: async () => [],
      voiceConfig: async () => ({ models: [] }), gitStatus: async () => ({ isRepo: false, files: [] }),
      onAgyApproval: () => () => {}, agyUsage: async () => ({ status: 'ok', groups: [] }),
      connect: async () => ({ key: 'none' }), history: async () => ({ branch: [], leaves: [] }), recoverSubagents: async () => [], refreshCommands: async () => [],
      prompt: async () => 'started', model: async () => ({}),
    };
    usePiStore.getState().init();
    window.__storeRef = { usePiStore };
    createRoot(document.getElementById('root')).render(React.createElement(App));
  });
  // 首页 greeting/预设行在 init 异步回写稳定后出现
  await page.locator('.pi-home__presets').waitFor({ timeout: 20000 });
  const labels = await page.evaluate(() => [...document.querySelectorAll('.pi-home__presets .pi-home__preset')].map(b => (b.getAttribute('title') || b.textContent || '').trim()));
  if (labels.includes('闲时任务')) throw new Error('首页不应再有「闲时任务」入口，实际: ' + JSON.stringify(labels));
  for (const want of ['周报总结', '报错修复', 'PPT 制作']) {
    if (!labels.includes(want)) throw new Error('首页应保留入口「' + want + '」，实际: ' + JSON.stringify(labels));
  }
  if (labels.length !== 3) throw new Error('首页快捷入口应为 3 个，实际 ' + labels.length + ': ' + JSON.stringify(labels));
  // 点击保留的入口仍能预填草稿（行为不回归）
  await page.locator('.pi-home__presets .pi-home__preset[title="PPT 制作"]').click();
  const draft = await page.evaluate(() => window.__storeRef.usePiStore.getState().draftText);
  if (!String(draft || '').includes('制作一份 PPT')) throw new Error('点击「PPT 制作」应预填草稿，实际: ' + JSON.stringify(draft));
  if (errors.length) throw new Error('page errors: ' + errors.join(' | ').slice(0, 400));
}
