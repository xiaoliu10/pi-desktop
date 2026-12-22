// 真实浏览器回归：孤儿 workflow 脚本守卫的用户可见结果。
//  1) 纠正进行中（后端保持 running、不收口）：不得出现错误横幅——避免「还没纠正就报失败」；
//  2) 纠正失败收口（fail-closed）：错误横幅出现、文案说明脚本从未执行，且不因 idle 自动消失；
//  3) 手点关闭兜底可用（与既有错误呈现一致）。
// 跑法：npx vite --host 127.0.0.1 --port 5175 --strictPort（本 worktree）+
//   playwright-cli -s=wfguard run-code --filename tests/orphan-workflow-guard.browser.cjs
async (page) => {
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1180, height: 860 });
  const url = 'http://127.0.0.1:5175/orphan-wf-guard-harness';
  // 同 URL 再导航会被 Chromium 判成同文档切换并 abort：先退回空白页。
  await page.goto('about:blank').catch(() => {});
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)/)[1])).default;
    await import('/styles.css'); await import('/replica/tokens.css');
    await import('/pi/replica-app.css'); await import('/replica/chat/chat.css');
    const { usePiStore, sentConversationMessages } = await import('/pi/adapter.ts');
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    // vite 把仓库内依赖以 /@fs<绝对路径> 暴露：从 /main.tsx 的模块源码里反推仓库根，
    // 再用同一机制加载共享常量，避免把本机绝对路径硬编码进测试。
    const moduleSrc = await (await fetch('/main.tsx')).text();
    const rooted = moduleSrc.match(/\/\/?(?:@fs)([^"']*?)\/node_modules\//);
    if (!rooted?.[1]) throw new Error('无法从 vite 模块 URL 反推仓库根');
    const guard = await import('/@fs' + rooted[1] + '/src/shared/workflow-script-guard.ts');
    if (!guard?.ORPHAN_WORKFLOW_SCRIPT_ERROR) throw new Error('守卫文案常量未加载');
    window.guardError = guard.ORPHAN_WORKFLOW_SCRIPT_ERROR;
    window.store = usePiStore;
    window.branch = [{ id: 'u-0', type: 'message', message: { role: 'user', content: '起两个子代理复核' } }];
    let emit = null;
    window.localPi = {
      onEvent: (fn) => { emit = fn; window.__emitReady = true; },
      prompt: () => Promise.resolve('started'),
      history: () => Promise.resolve({ branch: [...window.branch] }),
      runs: () => Promise.resolve([]), sessions: () => Promise.resolve([]), archivedSessions: () => Promise.resolve([]),
      recoverSubagents: () => Promise.resolve({ unchanged: true }),
      // init() 的异步链会用这些调用的失败写 store.error；给良性值，避免与守卫横幅互相污染。
      settingsSnapshot: () => Promise.resolve({}), environment: () => Promise.resolve({}),
    };
    // 后端 run 事件的真实入口：adapter 收到 {type:'run', run} 后写 store.error/errorKey。
    window.emitRun = (patch) => emit({ type: 'run', run: { key: 'mock', generation: 'g', cwd: '/mock', file: '/mock/a', status: 'running', models: [], commands: [], pending: 0, ...patch } });
    usePiStore.setState({
      selectedKey: 'mock', lang: 'zh', view: 'chat', connecting: false, draftText: '', contextItems: [],
      runs: [{ key: 'mock', status: 'running', generation: 'g', pending: 0 }],
      history: { branch: window.branch }, sends: [], live: {}, toolProgress: {}, pendingSteer: {},
      error: undefined, errorKey: undefined,
    });
    usePiStore.getState().init();
    await new Promise(r => setTimeout(r, 0));
    function App() {
      const s = usePiStore();
      return React.createElement('main', { className: 'pireplica', style: { height: '100vh', display: 'flex', flexDirection: 'column' } },
        React.createElement('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          s.error && (!s.errorKey || s.errorKey === s.selectedKey) && React.createElement('div', { className: 'pi-banner pi-banner--error', role: 'alert' },
            React.createElement('span', null, s.error),
            React.createElement('button', { 'aria-label': '关闭错误', onClick: () => s.dismissError() }, '×')),
          React.createElement('div', { style: { marginTop: 'auto' } },
            React.createElement(ChatView, {
              messages: sentConversationMessages(s.history?.branch || [], s.live.mock, s.toolProgress.mock, s.sends || []),
              scrollRequest: undefined, sending: s.runs.find(r => r.key === s.selectedKey)?.status === 'running',
              labels: replicaLabels('zh').chat, demo: false,
            }))));
    }
    createRoot(document.getElementById('root')).render(React.createElement(App));
  });
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const banner = page.locator('.pi-banner--error');
  // adapter 的 init() 异步注册事件回调：必须等它就绪再驱动，否则测的是「没接线」。
  await page.waitForFunction(() => window.__emitReady === true, { timeout: 10000 });
  await page.waitForTimeout(300);

  // 1) 纠正进行中：后端只保持 running（结算被 hold），不得出现错误横幅。
  // 先清掉 mock 依赖（settingsSnapshot 拒绝等）在 init 期写入的无关 error。
  await page.evaluate(() => { window.store.setState({ error: undefined, errorKey: undefined }); window.emitRun({ status: 'running' }); });
  await page.waitForTimeout(400);
  assert(await banner.count() === 0, '纠正进行中不得出现错误横幅');
  const running = await page.evaluate(() => window.store.getState().runs.find(r => r.key === 'mock')?.status);
  assert(running === 'running', `纠正期间 run 应保持 running（实测 ${running}）`);

  // 2) fail-closed 收口：错误横幅出现且文案指出「脚本从未执行」
  const message = await page.evaluate(() => {
    window.emitRun({ status: 'idle', error: window.guardError + '（自动纠正失败：Desktop workflow-script context changed）' });
    return window.guardError;
  });
  await banner.waitFor({ timeout: 8000 });
  const text = (await banner.locator('span').first().innerText()).replace(/\s+/g, '');
  assert(text.includes('子代理未启动'), `错误横幅应说明子代理未启动：${text}`);
  assert(text.includes('不会被执行'), `错误横幅应说明脚本不会被执行：${text}`);
  assert(text.includes('自动纠正失败'), `错误横幅应带失败原因：${text}`);
  // 收口后不得被 idle 事件自行抹掉（否则用户看不到失败原因）
  await page.waitForTimeout(500);
  assert(await banner.count() === 1, '失败原因必须留在用户面前，不随 idle 消失');

  // 3) 手点关闭兜底可用
  await page.locator('.pi-banner--error button').click();
  await page.waitForFunction(() => document.querySelectorAll('.pi-banner--error').length === 0, { timeout: 5000 });
  assert(await banner.count() === 0, '手点关闭兜底可用');
  assert(errors.length === 0, 'browser errors: ' + errors.join('\n'));
  await page.screenshot({ path: 'output/playwright/orphan-workflow-guard.png' });
  console.log('PASS: 纠正期间不误报错，失败收口后错误卡留存且可关闭（' + message.slice(0, 8) + '…）');
}
