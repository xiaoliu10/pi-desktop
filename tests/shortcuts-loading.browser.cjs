// Run with Vite on port 5175 and playwright-cli run-code --filename.
async (page) => {
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('http://127.0.0.1:5175/settings-shortcuts', route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></body></html>' }));
  await page.goto('http://127.0.0.1:5175/settings-shortcuts');
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"]*)"/)[1])).default;
    const { SettingsFeatures } = await import('/pi/SettingsFeatures.tsx');
    const { usePiStore } = await import('/pi/adapter.ts');
    const shortcuts = { search: 'Mod+Shift+K', newSession: 'Mod+Shift+N', settings: 'Mod+,', workbench: 'Mod+Shift+R', sidebar: 'Mod+B', stop: 'Mod+Shift+X' };
    window.__settingsCalls = { snapshot: 0, preferences: 0, save: 0 };
    window.__shortcuts = shortcuts;
    window.__readActiveSearch = () => usePiStore.getState().desktopPreferences?.shortcuts?.search;
    window.localPi = {
      onEvent: () => () => {},
      settingsSnapshot: () => { window.__settingsCalls.snapshot++; return new Promise(() => {}); },
      readDesktopPreferences: async () => { window.__settingsCalls.preferences++; return { shortcuts: { ...shortcuts } }; },
      saveDesktopSettings: async patch => { window.__settingsCalls.save++; Object.assign(shortcuts, patch.shortcuts); },
    };
    createRoot(document.getElementById('root')).render(React.createElement(SettingsFeatures, { page: 'shortcuts', query: '', workspace: null }));
  });
  await page.waitForFunction(() => window.__settingsCalls.preferences + window.__settingsCalls.snapshot > 0);
  const initial = await page.evaluate(() => window.__settingsCalls);
  if (initial.snapshot !== 0 || initial.preferences !== 1) throw new Error('Shortcuts mount must only read preferences: ' + JSON.stringify(initial));
  const searchRow = page.getByRole('row').filter({ hasText: '全局搜索' });
  await searchRow.getByText('K', { exact: true }).waitFor();
  await page.getByRole('button', { name: '修改「全局搜索」快捷键' }).click();
  await page.keyboard.press('Control+Shift+L');
  await searchRow.getByText('L', { exact: true }).waitFor();
  await page.waitForFunction(() => window.__readActiveSearch() === 'Mod+Shift+L');
  await page.evaluate(() => { window.__shortcuts.search = 'Mod+Shift+J'; });
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await searchRow.getByText('J', { exact: true }).waitFor();
  const calls = await page.evaluate(() => window.__settingsCalls);
  if (calls.snapshot !== 0 || calls.preferences !== 3 || calls.save !== 1 || errors.length) throw new Error(JSON.stringify({ calls, errors }));
  return 'PASS shortcuts mount, edit, and refresh without requesting a settings snapshot';
}
