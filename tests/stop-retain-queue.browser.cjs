// R-session-09：停止只取消当前回合，追问队列（含图片）保留；草稿不被回退覆盖；可逐条取回/立即。
// Vite at :5176; playwright-cli run-code --filename tests/stop-retain-queue.browser.cjs
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.route('http://127.0.0.1:5176/stop-retain', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto('http://127.0.0.1:5176/stop-retain');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { Composer } = await import('/replica/chat/ChatView.tsx');
    const { ContextChips } = await import('/pi/ComposerTools.tsx');
    const { usePiStore } = await import('/pi/adapter.ts');
    await import('/replica/tokens.css');
    await import('/replica/chat/chat.css');
    await import('/pi/replica-app.css');
    const img = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' };
    const queue = [
      { text: '排队一：带截图的追问', behavior: 'followUp', images: [img] },
      { text: '排队二：纯文本追问', behavior: 'steer' },
    ];
    usePiStore.setState({
      connecting: false, error: undefined, env: { supported: true },
      selectedKey: 'run-1', draftText: '', contextItems: [], pendingSteer: undefined, notifications: [],
      runs: [{ key: 'run-1', generation: 'g1', status: 'running', cwd: '/tmp/proj', file: '/tmp/s.jsonl', accessMode: 'ask', executionMode: 'ask', models: [], commands: [], pending: 2, queue }],
    });
    const state = { stopCalls: [], editCalls: [] };
    window.__state = state;
    window.localPi = {
      projectFiles: async () => [], composerSkills: async () => [], pickDocuments: async () => [],
      resourceRead: async () => ({ text: '' }), projectContext: async () => ({}),
      voiceConfig: async () => ({ activeId: null, models: [] }), voiceTranscribe: async () => '',
      stop: async (...a) => {
        state.stopCalls.push(a);
        // 模拟后端 stop(retainQueue=true) 完成后的 run 事件：idle + 队列（含图）原样保留
        const runs = usePiStore.getState().runs.map(r => r.key === 'run-1' ? { ...r, status: 'idle', queue, pending: 2 } : r);
        usePiStore.setState({ runs });
        return { steering: ['排队二：纯文本追问'], followUp: ['排队一：带截图的追问'] };
      },
      queueEdit: async (...a) => { state.editCalls.push(a); },
    };
    const zh = {
      placeholderSession: '随便问点什么', placeholderHome: '输入 / 使用命令',
      send: '发送', stop: '停止', queued: '已排队', queueNow: '立即', queueEdit: '编辑', queueRemove: '删除',
      agentMode: 'Agent', modeAgent: 'Agent', modePlan: 'Plan', modeGoal: 'Goal',
      permissionAsk: '每次询问', permissionAutoedit: '自动应用编辑', permissionFull: '完全访问',
      model: '模型', reasoning: '推理强度', demoBadge: '演示',
    };
    function Shell() {
      const s = usePiStore();
      const run = s.runs.find(r => r.key === 'run-1');
      return React.createElement('main', { className: 'pireplica', style: { display: 'block', height: '100vh', overflow: 'auto' } },
        React.createElement('div', { style: { padding: '24px' } },
          React.createElement(Composer, {
            draftText: s.draftText, onDraftChange: s.setDraftText, sessionActive: true,
            modelId: 'test/fake', modelGroups: [{ provider: 'test', models: [{ id: 'test/fake', name: 'Fake' }] }],
            reasoning: 'off', agentMode: 'agent', permissionMode: 'ask',
            slashCommands: [], files: [], demo: false, labels: zh, hideReasoning: true,
            running: run.status === 'running' || run.status === 'stopping',
            queued: run.queue.length, queue: run.queue,
            contextSlot: React.createElement(ContextChips, { items: s.contextItems, remove: () => {} }),
            onSend: () => {}, onStop: () => s.stop(),
            onQueueNow: i => s.queueEdit({ type: 'now', index: i }),
            onQueueRecall: i => s.queueRecall(i),
            onQueueRemove: i => s.queueEdit({ type: 'remove', index: i }),
            onPickModel: () => {}, onPickReasoning: () => {}, onPickAgentMode: () => {}, onPickPermission: () => {},
          })));
    }
    createRoot(document.getElementById('root')).render(React.createElement(Shell));
  });

  await page.locator('.pi-prompt-queue__row').first().waitFor();
  assert(await page.locator('.pi-prompt-queue__row').count() === 2, '初始队列 2 行');
  assert(await page.locator('.pi-prompt-queue__thumb').count() === 1, '初始队列带 1 张缩略图');

  // 运行中且输入框为空 → 按钮是「停止」（有草稿时按钮变发送属既有 UX）
  await page.locator('.pi-composer__send--stop').click();
  await page.waitForFunction(() => window.__state.stopCalls.length === 1);
  const retain = await page.evaluate(() => window.__state.stopCalls[0][1]);
  assert(retain === true, `stop 必须带 retainQueue=true，实际 ${JSON.stringify(retain)}`);
  await page.waitForFunction(() => document.querySelectorAll('.pi-prompt-queue__row').length === 2);
  assert(await page.locator('.pi-prompt-queue__thumb').count() === 1, '停止后队列缩略图仍在（图片不丢）');
  const noteBody = await page.evaluate(async () => {
    const { usePiStore } = await import('/pi/adapter.ts');
    return (usePiStore.getState().notifications ?? []).map(n => n.body).join('|');
  });
  assert(noteBody.includes('保留'), `通知说明队列已保留，实际 ${noteBody}`);
  assert(!noteBody.includes('恢复到输入框'), '不再宣称回退到输入框');

  // 用户补充新 prompt 后再次触发 stop：草稿绝不被队列文本覆盖（旧行为 set draftText=restored）
  await page.locator('.pi-composer__input').fill('我正在补充的新指令');
  await page.evaluate(async () => {
    const { usePiStore } = await import('/pi/adapter.ts');
    const s = usePiStore.getState();
    const runs = s.runs.map(r => r.key === 'run-1' ? { ...r, status: 'running' } : r);
    usePiStore.setState({ runs });
    s.stop();
  });
  await page.waitForFunction(() => window.__state.stopCalls.length === 2);
  const draft = await page.locator('.pi-composer__input').inputValue();
  assert(draft === '我正在补充的新指令', `停止后草稿不被队列回退覆盖，实际 ${JSON.stringify(draft)}`);

  // 逐条取回（含图片）：文字进输入框、图片进附件 chips、队列减一
  await page.locator('.pi-prompt-queue__row').first().getByRole('button', { name: '编辑' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.pi-prompt-queue__row').length === 1);
  const recalled = await page.locator('.pi-composer__input').inputValue();
  assert(recalled.includes('排队一：带截图的追问'), `取回文字进输入框，实际 ${JSON.stringify(recalled)}`);
  const chips = await page.evaluate(async () => {
    const { usePiStore } = await import('/pi/adapter.ts');
    return usePiStore.getState().contextItems.map(c => c.kind);
  });
  assert(chips.includes('image'), `取回图片进附件 chips，实际 ${JSON.stringify(chips)}`);

  // 剩余一条可「立即」发出
  await page.locator('.pi-prompt-queue__now').click();
  await page.waitForFunction(() => window.__state.editCalls.some(c => c[1]?.type === 'now'));

  assert(errors.length === 0, `无 pageerror，实际 ${errors.join(';')}`);
  await page.screenshot({ path: 'output/playwright/stop-retain-queue.png' });
  return 'PASS stop-retain-queue: stop cancels only current turn; queue (with image) retained; draft untouched; recall returns text+image; now re-sends';
}
