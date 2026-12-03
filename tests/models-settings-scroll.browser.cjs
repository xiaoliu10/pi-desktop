// Start Vite on :5200, then run with playwright-cli run-code --filename tests/models-settings-scroll.browser.cjs.
// R-ui-05：模型配置页必须可滚动——头部区块较高时整页滚动，供应商列表与模型明细各自内部滚动。
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 760 });
  const url = 'http://127.0.0.1:5200/models-settings-scroll';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica" style="height:100vh;display:flex;flex-direction:column;overflow:hidden"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"]*)"/)[1])).default;
    const client = await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"]*)"/)[1]);
    const createRoot = client.createRoot ?? client.default.createRoot;
    const { SettingsPage } = await import('/replica/settings/SettingsPage.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    await import('/styles.css');
    const manyModels = Array.from({ length: 60 }, (_, i) => ({ id: 'model-' + i, name: 'Model ' + i, reasoning: true }));
    const providers = Array.from({ length: 18 }, (_, i) => ({ id: 'provider-' + i, name: 'Provider ' + i, baseUrl: '', modelCount: i === 0 ? 60 : 3, isDefault: i === 0, enabled: true, source: 'models.json', auth: 'api_key', models: i === 0 ? manyModels : manyModels.slice(0, 3) }));
    const pair = { planner: { provider: 'ccr', modelId: 'ccr-opus' }, executor: { provider: 'ccr', modelId: 'ccr-sonnet' }, reworkLimit: 2 };
    const projectPairs = { '/projects/example/work': pair };
    createRoot(document.querySelector('#root')).render(React.createElement(SettingsPage, {
      page: 'models', query: '', providers, providerForm: { open: false }, labels: replicaLabels('zh').settings,
      orchestratorPair: pair, onSaveOrchestratorPair: async () => {},
      orchestratorProjects: [{ path: '/projects/example/work', name: 'billing-service' }],
      orchestratorProjectPairs: projectPairs, orchestratorProject: '/projects/example/work',
      onPickOrchestratorProject: async () => {}, onSaveProjectPair: async () => {},
    }));
  });
  const assert = (c, m) => { if (!c) throw Error(m); };
  await page.getByRole('heading', { name: '模型配置' }).waitFor({ timeout: 5000 });
  await page.locator('.pi-models-split__item').first().waitFor();
  const metrics = () => page.evaluate(() => {
    const content = document.querySelector('.pi-settings__content');
    const nav = document.querySelector('.pi-models-split__nav');
    const detail = document.querySelector('.pi-models-split__detail');
    const split = document.querySelector('.pi-models-split');
    return {
      contentOverflow: getComputedStyle(content).overflowY,
      contentScrollable: content.scrollHeight > content.clientHeight + 4,
      contentHeight: content.clientHeight, contentScrollHeight: content.scrollHeight,
      navScrollable: nav.scrollHeight > nav.clientHeight + 4,
      detailScrollable: detail.scrollHeight > detail.clientHeight + 4,
      splitHeight: split.getBoundingClientRect().height,
      splitBottom: split.getBoundingClientRect().bottom,
      lastProviderVisible: (() => { const items = document.querySelectorAll('.pi-models-split__item'); const last = items[items.length - 1]; const navRect = nav.getBoundingClientRect(); const r = last.getBoundingClientRect(); return r.bottom <= navRect.bottom + 1 && r.top >= navRect.top - 1; })(),
    };
  });
  const before = await metrics();
  console.log('METRICS=' + JSON.stringify(before));
  // ① 整页必须能滚动：头部（默认项 + 项目编排配对 + 全局编排）把 master-detail 顶出首屏。
  assert(before.contentOverflow === 'auto' || before.contentOverflow === 'scroll', '模型配置页 overflowY 必须允许滚动，实际=' + before.contentOverflow);
  assert(before.contentScrollable, '页面内容高度应超过可视高度（头部 + 列表）');
  await page.evaluate(() => { const c = document.querySelector('.pi-settings__content'); c.scrollTop = c.scrollHeight; });
  await page.waitForTimeout(200);
  const scrolled = await page.evaluate(() => document.querySelector('.pi-settings__content').scrollTop);
  assert(scrolled > 0, '整页必须能滚动到底部（scrollTop=' + scrolled + '）');
  // ② 明细区模型列表内部滚动（默认选中第一个供应商，60 个模型）。
  const detail = await page.evaluate(() => { const d = document.querySelector('.pi-models-split__detail'); return { scrollable: d.scrollHeight > d.clientHeight + 4, rows: d.querySelectorAll('tbody tr').length }; });
  console.log('DETAIL=' + JSON.stringify(detail));
  assert(detail.scrollable, '模型明细区必须内部滚动（60 个模型）');
  // ③ 供应商列表内部滚动：18 个供应商不能被压死，最后一个必须能滚到并选中。
  assert(before.navScrollable, '供应商列表必须内部滚动（18 项）');
  await page.locator('.pi-models-split__item').last().scrollIntoViewIfNeeded();
  await page.locator('.pi-models-split__item').last().click();
  await page.waitForFunction(() => document.querySelector('.pi-models-split__item--on')?.textContent?.includes('Provider 17'));
  assert(errors.length === 0, 'page errors: ' + errors.join('; '));
  return 'PASS models settings page scrolls; provider nav and model detail scroll independently';
}
