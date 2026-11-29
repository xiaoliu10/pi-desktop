// Start Vite on :5198, then run with playwright-cli run-code --filename tests/orchestrator-settings.browser.cjs.
async (page) => {
  const url = 'http://127.0.0.1:5198/orchestrator-settings';
  await page.route(url, r => r.fulfill({ contentType: 'text/html', body: '<div id="root" class="pireplica"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    const { SettingsPage } = await import('/replica/settings/SettingsPage.tsx');
    const { replicaLabels } = await import('/replica/i18n.ts');
    await import('/styles.css');
    window.writes = [];
    function Fixture() {
      const [pair, setPair] = React.useState();
      const providers = ['alpha', 'beta'].map(id => ({ id, name: id, enabled: true, source: 'models.json', auth: id === 'alpha' ? 'api_key' : 'none', modelCount: 1,
        models: [{ id: 'shared/id', name: 'Same', reasoning: id === 'alpha' }],
      }));
      return React.createElement(SettingsPage, {
        page: 'models', query: '', providers, providerForm: { open: false }, labels: replicaLabels('zh').settings,
        orchestratorPair: pair, onSaveOrchestratorPair: async next => {
          window.writes.push(next);
          await new Promise((resolve, reject) => { window.finishSave = success => success ? resolve() : reject(Error('写入失败')); });
          setPair(next ?? undefined);
        },
      });
    }
    createRoot(document.querySelector('#root')).render(React.createElement(Fixture));
  });
  const assert = (condition, message) => { if (!condition) throw Error(message); };
  const configure = page.getByRole('button', { name: '配置编排配对' });
  await configure.click({ timeout: 3000 });
  const dialog = page.getByRole('dialog', { name: '编排配对' });
  const save = dialog.getByRole('button', { name: '保存', exact: true });
  const planner = dialog.getByLabel('规划者模型'), executor = dialog.getByLabel('执行者模型');
  const pt = dialog.getByLabel('规划者思考等级'), et = dialog.getByLabel('执行者思考等级');
  const limit = dialog.getByLabel('返工上限');
  assert(await save.isDisabled() && await limit.inputValue() === '2', '未选模型不能保存，默认上限 2');
  await planner.selectOption({ label: 'alpha / shared/id' });
  assert(await executor.getByRole('option', { name: 'beta / shared/id' }).count() === 1, '目录中的本地模型可在无 API Key 时选用');
  await executor.selectOption({ label: 'beta / shared/id' });
  await dialog.getByText('同一会话的历史会发送给 alpha 和 beta。').waitFor();
  await pt.selectOption('high');
  assert(await et.isDisabled(), '非推理模型不提供思考等级');
  for (const value of ['-1', '1.5', '']) {
    await limit.fill(value);
    assert(await save.isDisabled(), `禁用非法返工上限 ${value}`);
  }
  await limit.fill('0');
  await save.click();
  assert(await planner.isDisabled() && await save.isDisabled(), '写入中不能重复提交');
  await page.evaluate(() => window.finishSave(false));
  await dialog.getByRole('alert').getByText('写入失败').waitFor();
  assert(await pt.inputValue() === 'high', '保留失败草稿');
  await save.click();
  await page.evaluate(() => window.finishSave(true));
  await dialog.waitFor({ state: 'hidden' });
  const saved = await page.evaluate(() => window.writes.at(-1));
  assert(saved.planner.provider === 'alpha' && saved.planner.modelId === 'shared/id' && saved.planner.thinkingLevel === 'high', '规划者身份和等级');
  assert(saved.executor.provider === 'beta' && saved.executor.modelId === 'shared/id' && !('thinkingLevel' in saved.executor) && saved.reworkLimit === 0, '执行者身份、可选等级和零返工');
  await configure.click();
  assert(await limit.inputValue() === '0' && await pt.inputValue() === 'high', '重开回显保存值');
  await dialog.getByRole('button', { name: '清除配对' }).click();
  await page.evaluate(() => window.finishSave(true));
  await dialog.waitFor({ state: 'hidden' });
  await configure.click();
  assert(await save.isDisabled() && await planner.inputValue() === '' && await executor.inputValue() === '', '清除后回显空配对');
  return { writes: await page.evaluate(() => window.writes), browser: '真实设置页，模拟本地保存回调' };
}
