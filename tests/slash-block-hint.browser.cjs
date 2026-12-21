// #243：编排任务活跃时斜杠命令被拒要有「可停留」反馈。
// 现状缺陷（修前）：backend 拒绝会写 error 横幅，但活跃任务的 agent_start/turn_start
// 会自动清同 key 横幅——拦截原因在任务收口前一直成立，横幅却被立刻抹掉，表现为「发送没反应」。
// 修后：拦截拒绝额外落 slashBlockHint（composer 上方可停留提示 + 系统通知 + 文字退回输入框），
// 仅在任务终态（run 事件）或用户点 × 时退场；agent_start 不清。
// Vite at :5175 (bind 127.0.0.1): npx vite --port 5175 --host 127.0.0.1 --strictPort
// playwright-cli -s=slashhint run-code --filename tests/slash-block-hint.browser.cjs
async (page) => {
  await page.route('http://127.0.0.1:5175/slash-block-hint', route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5175/slash-block-hint');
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
    const BLOCK = '编排任务进行中：/goal-resume 会插入执行者的回合；请等任务结束后再发送，或先停止任务。';
    const run = {
      key: 'run', cwd: '/a', file: '/synthetic', generation: 'g', status: 'running',
      models: [{ provider: 'local', id: 'plain', name: 'Plain' }], model: { provider: 'local', id: 'plain' },
      pending: 0,
      commands: [{ name: 'goal-resume', description: '恢复目标', source: 'extension' }],
      orchestratorPair: { planner: { provider: 'local', modelId: 'plain' }, executor: { provider: 'local', modelId: 'plain' }, reworkLimit: 2 },
      orchestrator: { taskId: 't1', phase: 'executing', planRevision: 1 },
    };
    window.localPi = {
      settingsSnapshot: async () => ({ preferences, ai: {} }), saveDesktopSettings: async () => ({}),
      environment: async () => ({ supported: true, sessionDirs: [] }), sessions: async () => [], runs: async () => [], archivedSessions: async () => [],
      modelCatalog: async () => catalog, resources: async () => [], packageList: async () => [],
      updateStatus: async () => ({}), onUpdateStatus: () => () => {}, projectBranch: async () => null,
      listFiles: async () => [], externalApps: async () => [], projectFiles: async () => [], composerSkills: async () => [],
      voiceConfig: async () => ({ models: [] }), gitStatus: async () => ({ isRepo: false, files: [] }),
      onAgyApproval: () => () => {}, agyUsage: async () => ({ status: 'ok', groups: [] }),
      connect: async () => run, history: async () => ({ branch: [], leaves: [] }), recoverSubagents: async () => [], refreshCommands: async () => [],
      // 模拟 backend 的编排拦截拒绝（活跃任务 fail-closed）
      prompt: async () => { throw new Error(BLOCK); }, model: async () => ({}),
      onEvent: (cb) => { window.__pushEvent = cb; return () => {}; },
    };
    usePiStore.getState().init();
    window.__storeRef = { usePiStore, run };
    createRoot(document.getElementById('root')).render(React.createElement(App));
    setTimeout(() => {
      usePiStore.setState({ selectedKey: run.key, runs: [run], draftCwd: '/a', lang: 'zh', connecting: false, error: undefined });
    }, 400);
  });
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.waitForTimeout(1200);
  await page.locator('textarea').first().waitFor({ timeout: 15000 });

  // 1) 发送被拦截的扩展命令：提示可见 + 文字退回输入框 + 通知
  await page.click('textarea');
  await page.keyboard.type('/goal-resume');
  await page.keyboard.press('Enter');
  await page.locator('[data-testid="slash-block-hint"]').waitFor({ timeout: 5000 });
  const hintText = await page.locator('[data-testid="slash-block-hint"]').textContent();
  if (!hintText.includes('编排任务进行中') || !hintText.includes('/goal-resume')) throw new Error('拦截提示文案不对: ' + hintText);
  const draft = await page.locator('textarea').first().inputValue();
  if (draft !== '/goal-resume') throw new Error('拦截后文字应退回输入框，实际: ' + JSON.stringify(draft));
  const notifications = await page.evaluate(() => window.__storeRef.usePiStore.getState().notifications?.length ?? 0);
  if (notifications < 1) throw new Error('拦截应推送系统通知');

  // 2) #243 核心：活跃任务的 agent_start 到达，普通 error 横幅会被自动清除，拦截提示必须留下
  await page.evaluate(() => {
    const { usePiStore, run } = window.__storeRef;
    usePiStore.setState({ error: '旧的错误横幅', errorKey: run.key });
    window.__pushEvent({ type: 'rpc', key: run.key, generation: run.generation, event: { type: 'agent_start' } });
  });
  await page.waitForTimeout(200);
  const errorBannerGone = await page.evaluate(() => !document.querySelector('.pi-banner--error:not(.pi-slash-block-hint)'));
  if (!errorBannerGone) throw new Error('agent_start 应清除普通错误横幅（对照基线）');
  const hintSurvives = await page.locator('[data-testid="slash-block-hint"]').count();
  if (hintSurvives !== 1) throw new Error('#243 核心：agent_start 不得清除编排拦截提示');

  // 3) 任务收口（run 事件 phase=done）：提示退场
  await page.evaluate(() => {
    const { usePiStore, run } = window.__storeRef;
    const done = { ...usePiStore.getState().runs[0], status: 'idle', orchestrator: { ...run.orchestrator, phase: 'done' } };
    window.__pushEvent({ type: 'run', run: done });
  });
  await page.waitForTimeout(200);
  const hintGone = await page.evaluate(() => !document.querySelector('[data-testid="slash-block-hint"]'));
  if (!hintGone) throw new Error('任务终态后编排拦截提示应退场');

  if (errors.length) throw new Error('page errors: ' + errors.join(' | ').slice(0, 400));
}
