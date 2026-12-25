// 输入框图片粘贴回归（用户 2026-12-25 实报：聊天工具复制的图片时好时坏）。
// 覆盖三类「粘贴后什么都没发生」的缺陷：
//  1) 剪贴板有 text/plain 且没有 File 对象时，旧代码一律当纯文本提前返回，
//     图片 + 文本（MIME 与 macOS UTI 形态、public.file-url）因此被整段吞掉；
//  2) 主进程读不到图片时，旧代码已 preventDefault，原文与图片一起凭空消失；
//  3) 上一次导入未完成时再粘贴，旧代码 preventDefault 后直接 return，连粘多张会丢。
// 跑法：npx vite --host 127.0.0.1 --port 5211 --strictPort（本 worktree）
//       playwright-cli -s=paste run-code --filename tests/composer-paste-attachments.browser.cjs
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 860 });
  const url = 'http://127.0.0.1:5211/composer-paste-harness';
  await page.goto('about:blank').catch(() => {});
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css');
    const { default: App, usePiStore } = await import('/pi/PiReplicaApp.tsx');
    const run = { key: 'paste-session', generation: 'g', cwd: '/mock/paste', file: '/mock/s.jsonl', status: 'idle', models: [], commands: [], pending: 0 };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSykAAAAASUVORK5CYII=';
    window.__itemSeq = 0;
    window.__imageItem = () => ({ id: 'img-' + (++window.__itemSeq), kind: 'image', name: 'paste.png', path: '', text: '', image: { type: 'image', mimeType: 'image/png', data: png } });
    window.pasteCalls = [];
    window.__clipboardResult = null;   // null → 返回一张图片；[] → 模拟主进程读不到图片
    window.__importGate = null;        // 非 null 时 importAttachments 挂起，用于连粘场景
    window.localPi = new Proxy({
      onEvent: () => () => {},
      settingsSnapshot: async () => { throw Error('synthetic'); }, environment: async () => { throw Error('synthetic'); },
      sessions: async () => [], runs: async () => [run], archivedSessions: async () => [], packageList: async () => [], resources: async () => [], recoverSubagents: async () => [],
      history: async () => ({ branch: [], entries: [], leaves: [] }),
      importAttachments: async (files) => {
        window.pasteCalls.push(['importAttachments', files.length]);
        if (window.__importGate) await window.__importGate;
        return [window.__imageItem()];
      },
      clipboardAttachments: async () => {
        window.pasteCalls.push(['clipboardAttachments']);
        return window.__clipboardResult === null ? [window.__imageItem()] : window.__clipboardResult;
      },
      projectBranch: async () => null, externalApps: async () => [], projectFiles: async () => [], composerSkills: async () => [],
      gitStatus: async () => ({ repository: false, branch: 'main', branches: [], files: [] }),
    }, { get: (t, k) => k in t ? t[k] : async () => undefined });
    usePiStore.getState().init();
    await new Promise(r => setTimeout(r, 0));
    usePiStore.setState({ ready: true, view: 'chat', lang: 'zh', selectedKey: run.key, runs: [run], sessions: [{ ...run, title: 'paste', updatedAt: 1, source: 'desktop' }], history: { branch: [], entries: [], leaves: [] }, sends: [], live: {}, toolProgress: {}, notifications: [], workbenchOpen: false, connecting: false, error: undefined });
    window.store = usePiStore;
    createRoot(document.getElementById('root')).render(React.createElement(App));
  });
  await page.locator('textarea.pi-composer__input').waitFor();

  let checks = 0;
  const failures = [];
  const assert = (ok, message) => { checks++; if (!ok) failures.push(message); };
  const reset = () => page.evaluate(() => {
    window.pasteCalls = [];
    window.__clipboardResult = null;
    window.__importGate = null;
    window.__releaseImports = null;
    window.store.setState({ contextItems: [], draftText: '', error: undefined });
  });
  const paste = (ops) => page.evaluate((operations) => {
    const ta = document.querySelector('textarea.pi-composer__input');
    const dt = new DataTransfer();
    for (const op of operations) {
      if (op.file) dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], op.file, { type: op.type }));
      else dt.setData(op.type, op.value);
    }
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    ta.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, ops);
  const state = () => page.evaluate(() => ({
    calls: window.pasteCalls.slice(),
    chips: document.querySelectorAll('.pi-context-chips > span').length,
    draft: window.store.getState().draftText,
    selectedKey: window.store.getState().selectedKey,
    contextItems: window.store.getState().contextItems.length,
    textarea: document.querySelector('textarea.pi-composer__input').value,
    banner: (document.querySelector('[role="alert"]') || {}).textContent || '',
  }));
  const settle = () => page.waitForTimeout(250);
  const callsOf = (st, name) => st.calls.length === 1 && st.calls[0][0] === name;

  // 1) 常规 File 图片粘贴
  await reset();
  let prevented = await paste([{ file: 'shot.png', type: 'image/png' }]);
  await settle();
  let st = await state();
  assert(prevented === true, 'File 图片粘贴应 preventDefault');
  assert(callsOf(st, 'importAttachments'), 'File 图片应走 importAttachments，实际 ' + JSON.stringify(st.calls));
  assert(st.chips === 1, 'File 图片应出现 1 个附件 chip，实际 ' + st.chips);

  // 2) 图片 + 文本（MIME 形态，无 File 对象）：不得被当纯文本吞掉
  await reset();
  prevented = await paste([{ type: 'image/png', value: '' }, { type: 'text/plain', value: 'https://example.com/a.png' }]);
  await settle();
  st = await state();
  assert(prevented === true, '图片+文本应 preventDefault（走附件通道）');
  assert(callsOf(st, 'clipboardAttachments'), '图片+文本应调用 clipboardAttachments，实际 ' + JSON.stringify(st.calls));
  assert(st.chips === 1, '图片+文本应出现图片 chip，实际 ' + st.chips);

  // 3) 图片 + 文本（macOS UTI 形态，无 File 对象）
  await reset();
  prevented = await paste([{ type: 'public.tiff', value: '' }, { type: 'text/plain', value: 'screenshot' }]);
  await settle();
  st = await state();
  assert(callsOf(st, 'clipboardAttachments'), 'UTI 图片+文本应调用 clipboardAttachments，实际 ' + JSON.stringify(st.calls));
  assert(st.chips === 1, 'UTI 图片+文本应出现图片 chip，实际 ' + st.chips);

  // 4) macOS 文件 URL 类型 + 文本、无 File 对象：同样不得吞掉
  await reset();
  prevented = await paste([{ type: 'public.file-url', value: 'file:///tmp/a.png' }, { type: 'text/plain', value: 'a.png' }]);
  await settle();
  st = await state();
  assert(callsOf(st, 'clipboardAttachments'), 'file-url + 文本应调用 clipboardAttachments，实际 ' + JSON.stringify(st.calls));

  // 5) 纯文本粘贴：不触发任何附件 IPC
  await reset();
  prevented = await paste([{ type: 'text/plain', value: 'hello' }]);
  await settle();
  st = await state();
  assert(prevented === false, '纯文本不应 preventDefault');
  assert(st.calls.length === 0, '纯文本不应触发附件 IPC，实际 ' + JSON.stringify(st.calls));

  // 6) 声明了图片但主进程读不到：原文回退进输入框 + 可见原因，不得人财两空
  await reset();
  await page.evaluate(() => { window.__clipboardResult = []; });
  prevented = await paste([{ type: 'image/png', value: '' }, { type: 'text/plain', value: 'hello image' }]);
  await settle();
  st = await state();
  assert(st.chips === 0, '读不到图片时不应有 chip');
  assert(st.draft === 'hello image', '读不到图片时原文必须回退进输入框，实际 draft=' + JSON.stringify(st.draft));
  assert(st.textarea === 'hello image', '输入框必须真的显示回退原文，实际 ' + JSON.stringify(st.textarea));
  assert(st.banner.includes('剪贴板里的图片'), '读不到图片时必须给出可见原因，实际 ' + JSON.stringify(st.banner));

  // 7) 连粘两张：第二张不得在上一次导入未完成时被静默丢弃
  await reset();
  await page.evaluate(() => { window.__importGate = new Promise(r => { window.__releaseImports = r; }); });
  await paste([{ file: 'one.png', type: 'image/png' }]);
  await page.waitForTimeout(120);
  await paste([{ file: 'two.png', type: 'image/png' }]);
  await page.waitForTimeout(120);
  await page.evaluate(() => { const release = window.__releaseImports; window.__importGate = null; window.__releaseImports = null; release(); });
  await page.waitForTimeout(500);
  st = await state();
  assert(st.calls.length === 2 && st.calls.every(c => c[0] === 'importAttachments'), '连粘两张应各导入一次，实际 ' + JSON.stringify(st.calls));
  assert(st.chips === 2, '连粘两张应出现 2 个 chip，实际 ' + st.chips);


  // 8) 排队期间切会话：迟到的导入结果不得落到新会话（归属在粘贴时刻定格）
  await reset();
  await page.evaluate(() => {
    window.__importGate = new Promise(r => { window.__releaseImports = r; });
    const runB = { key: 'session-B', generation: 'g', cwd: '/mock/B', file: '/mock/b.jsonl', status: 'idle', models: [], commands: [], pending: 0 };
    window.__runB = runB;
    window.store.setState({ runs: [window.store.getState().runs[0], runB], sessions: [...window.store.getState().sessions, { ...runB, title: 'B', updatedAt: 1, source: 'desktop' }] });
    const ta = document.querySelector('textarea.pi-composer__input');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'late.png', { type: 'image/png' }));
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  await page.evaluate(() => { window.store.setState({ selectedKey: window.__runB.key, draftCwd: window.__runB.cwd }); });
  await page.waitForTimeout(80);
  await page.evaluate(() => { const release = window.__releaseImports; window.__importGate = null; window.__releaseImports = null; release(); });
  await page.waitForTimeout(300);
  st = await state();
  assert(st.selectedKey === 'session-B', '切会话后应停留在 B，实际 ' + st.selectedKey);
  assert(st.chips === 0, '会话 B 不应出现迟到图片 chip，实际 ' + st.chips);
  assert(st.contextItems === 0, '会话 B 的 contextItems 应为 0，实际 ' + st.contextItems);

  assert(errors.length === 0, '页面异常：' + errors.join('\n'));
  await page.screenshot({ path: 'output/playwright/composer-paste-attachments.png' });
  if (failures.length) throw Error(failures.length + ' 处失败：\n- ' + failures.join('\n- '));
  return { checks, failures, errors };
}
