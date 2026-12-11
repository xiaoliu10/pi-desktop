// 流式/落盘把同一条回复切成多个相邻 text 块（切点可落在行内 Markdown 链接中间）。
// 2026-12-11 用户实报：`[核对写入` | `顺序](…:1279)` 被劈开，界面只剩「顺序 + 路径」孤行。
// 修复：投影层（historyToMessages/liveToMessages）把同一条助手消息内相邻 text 块合并后再渲染。
// 本测试走真实路径：PiEntry → historyToMessages → executionTurns → ChatView（真实 Chromium）。
// Vite at :5175 (bind 127.0.0.1): npx vite --port 5175 --host 127.0.0.1
// playwright-cli -s=tbm open about:blank; run-code --filename tests/adjacent-text-blocks.browser.cjs
// 破坏-恢复：去掉 adapter 两处 coalesceTextParts 调用，本测试必挂（链接裂成裸文本 + 孤行）。
async (page) => {
  const assert = (ok, label) => { if (!ok) throw new Error(label); };
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.goto('about:blank'); // 清掉上一次 run 留下的页面与路由
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  await page.route('http://127.0.0.1:5175/adjacent-text-blocks', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' }));
  await page.goto('http://127.0.0.1:5175/adjacent-text-blocks');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { ChatView } = await import('/replica/chat/ChatView.tsx');
    const { historyToMessages } = await import('/pi/adapter.ts');
    await import('/replica/tokens.css');
    await import('/replica/chat/chat.css');
    const PATH = '/Users/jason/projects/zj-nontax/zj-nontaxpay-prod-balance/zj-nontaxpay-service-data/src/main/java/com/hundsun/yq/zj/nontaxpay/api/service/data/rpc/common/business/impl/IRPCAgencyAccountDayBusinessImpl.java';
    // 2026-12-11 真实转录形态（截取）：同一条答案消息的 content 有两个相邻 text 块，链接被劈开
    const entries = [
      { id: 'e-u1', type: 'message', message: { role: 'user', content: '是不是应该把这个 redis 细粒度的锁续期到核对结束之后再释放？' } },
      { id: 'e-a1', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '我核对一下现有锁的释放条件。' }, { type: 'toolCall', id: 'call-1', name: 'codemode', arguments: { code: '…' } }] } },
      { id: 'e-r1', type: 'message', message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'codemode', content: 'done' } },
      { id: 'e-a2', type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [
        { type: 'thinking', thinking: '先看释放位置' },
        { type: 'text', text: '**是。建议同一轮精准对账从首次清理前持锁，持续到结果回写提交后再释放。**\n\n关键写入要让存储层拒绝旧轮次。 [核对写入' },
        { type: 'text', text: `顺序](${PATH}:1279)` },
      ] } },
      // 同轮下一条独立回复：不得与上一条消息粘连（跨消息合并守卫）
      { id: 'e-a3', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '补充说明：区划级文件生成需要单独协调。' }] } },
    ];
    const messages = historyToMessages(entries);
    window.__root ??= createRoot(document.getElementById('root'));
    window.__root.render(React.createElement('div', { className: 'pireplica', style: { display: 'flex', flexDirection: 'column', height: '100vh', minHeight: 0 } }, React.createElement(ChatView, {
      messages, conversationKey: 'tbm', running: false, queued: 0, demo: false,
      labels: { you: '你', assistant: '助手', working: '工作中', queued: '排队', jumpToMessage: '跳转' },
      onJumpToMessage() {}, onOpenToolFile() {}, onOpenFile() {}, onEditUserMessage() {}, onDownloadImage() {}, onRefreshProcess() {},
    })));
  });
  await page.waitForSelector('[data-msg]', { timeout: 15000 });
  await page.waitForTimeout(300);

  // 1) 被劈开的链接合为一个完整链接（按钮或 <a>，由 remarkFileReferences 决定形态）
  // 形态由 remarkFileReferences/URL 处理决定：file 预览可用时是带行号按钮，否则是普通 <a>。
  // 此处只断言「两半合并 + 目标可寻址到该文件」，不绑死渲染形态。
  const link = await page.evaluate(() => {
    const el = document.querySelector('button.pi-md__file-link, .pi-md a[href*="IRPCAgencyAccountDayBusinessImpl"]');
    return el ? { text: el.textContent, target: el.getAttribute('data-file-path') ?? el.getAttribute('href') } : null;
  });
  assert(link, '被劈开的链接合并为一个完整链接（修前：裸文本 + 孤行残片）');
  assert(link.text === '核对写入顺序', `链接文字完整（实际 ${JSON.stringify(link.text)}）`);
  assert((link.target ?? '').includes('IRPCAgencyAccountDayBusinessImpl.java'), `链接目标定位到文件（实际 ${link.target}）`);
  // 2) 全文无 Markdown 残片
  const all = await page.evaluate(() => document.body.textContent);
  assert(!all.includes('[核对写入'), `无裸文本残片（实际 …${all.slice(-160)}）`);
  assert(!all.includes('顺序]('), `无未解析 Markdown（实际 …${all.slice(-160)}）`);
  // 3) 同轮下一条独立回复在独立段落，不与上一条消息粘连
  const sep = await page.evaluate(() => {
    const linkEl = document.querySelector('button.pi-md__file-link, .pi-md a[href*="IRPCAgencyAccountDayBusinessImpl"]');
    const linkMd = linkEl?.closest('.pi-md');
    const suppMd = [...document.querySelectorAll('.pi-md')].find(el => el.textContent.includes('补充说明'));
    return { separate: Boolean(linkMd && suppMd && linkMd !== suppMd), linkEnds: linkMd?.textContent.slice(-14) };
  });
  assert(sep.separate, `同轮下一条回复在独立 .pi-md 段落（未被粘连；linkEnds=${JSON.stringify(sep.linkEnds)}）`);
  assert(errors.length === 0, `无页面错误（${errors.join(' | ').slice(0, 200)}）`);
}
