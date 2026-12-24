// 「进程」区块的轮次边界回归（R-plan-01，用户 2026-12-24 实报「结果已交付却仍显示 1/8」）。
// 贯通真实数据链：主进程 SessionIndex 解析真实会话文件（tests/fixtures/plan-turn.vite.config.ts
// 用 ssrLoadModule 加载 src/main/pi/session-index.ts，把 history.plan 经 /plan-turn-data.json 下发）
// → 真实 ConversationStatusPanel 在真实 Chromium 渲染 → 断言 DOM。
// 三个场景缺一不可：
//  1) 跨轮残留：上一轮写了 8 步（1 completed）后用户又发了没建清单的新问题 → 面板必须是
//     空状态（0/0 + 提示文案），不得复活旧「1/8」；
//  2) 同轮持久：同一轮内主进程仍下发清单 → 面板显示 1/8、8 行、状态类名逐行正确
//     （跨 tail 窗口的持久能力不能因为修 1 被一起砍掉）；
//  3) 实时优先：渲染窗口里有当前轮清单时，必须显示实时解析结果而不是 fallback。
// 破坏-恢复必挂：lastPlan 退回「只清除全 completed 的旧清单」/ 过期判定固化进 memo 不随新边界重算。
// 跑法：npx vite --config tests/fixtures/plan-turn.vite.config.ts --host 127.0.0.1 --port 5203 --strictPort
//       playwright-cli -s=planturn run-code --filename tests/plan-turn-boundary.browser.cjs
async (page) => {
  const errors = [];
  // pageerror 必须注册在 goto 之前，否则挂载期异常漏捕、断言假绿。
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1100, height: 850 });
  const url = 'http://127.0.0.1:5203/plan-turn-boundary-harness';
  await page.goto('about:blank').catch(() => {});
  await page.route(url, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>',
  }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);

  let checks = 0;
  const assert = (ok, message) => { if (!ok) throw Error(message); checks++; };

  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css');
    await import('/replica/tokens.css');
    await import('/pi/replica-app.css');
    await import('/pi/conversation-status.css');
    const { ConversationStatusPanel } = await import('/pi/ConversationStatusPanel.tsx');
    // 真实主进程解析结果（非手抄 fixture）：stale 应为 null，current 应为 8 步。
    const data = await (await fetch('/plan-turn-data.json')).json();
    if (data.error) throw new Error('主进程解析端点失败：' + data.error);
    window.__plans = data.plans;
    localStorage.removeItem('pi-status-collapsed');
    const root = createRoot(document.getElementById('root'));
    window.__render = (messages, planFallback) => root.render(
      React.createElement('div', { className: 'pireplica', style: { minHeight: '100vh', padding: 24 } },
        React.createElement(ConversationStatusPanel, {
          messages, running: false, onReview() {}, onRequest() {}, onOpenTerminal() {},
          onOpenSubagent() {}, onOpenPlan() {}, planAvailable: false, planFallback,
        })),
    );
  });

  const read = () => page.evaluate(() => {
    const section = document.querySelector('.pi-status-plan');
    const head = section?.querySelector('.pi-status-plan-head b');
    const rows = [...(section?.querySelectorAll('ol li') ?? [])];
    return {
      head: head?.textContent ?? null,
      hint: section?.querySelector('.pi-status-hint')?.textContent ?? null,
      rows: rows.map((li) => ({ text: li.querySelector('span:not(.pi-status-sr)')?.textContent ?? '', cls: li.className, sr: li.querySelector('.pi-status-sr')?.textContent ?? '' })),
    };
  });

  // 前置：主进程侧确实按新口径工作（否则这个浏览器用例只是在测一个空数据集）。
  const plans = await page.evaluate(() => window.__plans);
  assert(plans && plans.stale === null, `主进程应把跨轮旧清单判为过期，实际 ${JSON.stringify(plans?.stale)}`);
  assert(Array.isArray(plans.current) && plans.current.length === 8, `同轮清单应仍下发 8 步，实际 ${JSON.stringify(plans.current?.length)}`);

  // 场景 1：跨轮残留 → 空状态
  await page.evaluate(() => window.__render([], window.__plans.stale ?? undefined));
  await page.locator('.pi-status-plan-head b').waitFor();
  let view = await read();
  assert(view.head === '0/0', `跨轮旧清单不得复活：进程计数应为 0/0，实际 ${view.head}`);
  assert(view.rows.length === 0, `跨轮旧清单不得复活：不应渲染任何步骤行，实际 ${view.rows.length} 行`);
  assert(view.hint === 'Agent 创建任务清单后，进度会显示在这里。', `空状态应给出提示文案，实际 ${JSON.stringify(view.hint)}`);
  assert(!JSON.stringify(view).includes('步骤 2'), '旧清单的步骤文本不得出现在 DOM 中');

  // 场景 2：同轮清单 → 1/8 且逐行状态正确
  await page.evaluate(() => window.__render([], window.__plans.current));
  view = await read();
  assert(view.head === '1/8', `同轮清单应显示 1/8，实际 ${view.head}`);
  assert(view.rows.length === 8, `应渲染 8 行，实际 ${view.rows.length}`);
  assert(view.rows[0].cls.includes('is-completed') && view.rows[0].sr === '已完成', `首行应为已完成：${view.rows[0].cls}/${view.rows[0].sr}`);
  assert(view.rows[1].cls.includes('is-in_progress') && view.rows[1].sr === '进行中', `次行应为进行中：${view.rows[1].cls}/${view.rows[1].sr}`);
  assert(view.rows.slice(2).every((r) => r.cls.includes('is-pending') && r.sr === '待处理'), '第 3-8 行应为待处理');
  assert(view.rows[0].text === '步骤 1' && view.rows[7].text === '步骤 8', `步骤文本应完整渲染：${view.rows[0].text}…${view.rows[7].text}`);
  assert(view.hint === null, '有清单时不应显示空状态提示');
  await page.locator('.pi-status-plan').screenshot({ path: 'output/playwright/plan-turn-boundary-current.png' });

  // 场景 3：渲染窗口的实时清单优先于 fallback（fallback 不得覆盖当前轮）
  await page.evaluate(() => {
    const live = [{ step: '实时步骤 A', status: 'in_progress' }, { step: '实时步骤 B', status: 'pending' }];
    window.__render([{
      id: 'm-live', role: 'assistant',
      parts: [{ kind: 'tool', id: 't-live', callId: 't-live', tool: 'desktop_update_plan', phase: 'result', status: 'done', detailLines: [JSON.stringify({ plan: live })] }],
    }], window.__plans.current);
  });
  view = await read();
  assert(view.head === '0/2' && view.rows.length === 2 && view.rows[0].text === '实时步骤 A', `实时清单应优先于 fallback，实际 ${view.head}/${view.rows.length}/${view.rows[0]?.text}`);

  assert(errors.length === 0, `页面异常：${errors.join('\n')}`);
  await page.locator('.pi-status-rail').screenshot({ path: 'output/playwright/plan-turn-boundary.png' });
  return { checks, head: view.head, errors };
}
