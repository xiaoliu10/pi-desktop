// 本地 Vite --port 5198，playwright-cli run-code --filename tests/goal-command-feedback.browser.cjs
async (page) => {
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const url = 'http://127.0.0.1:5198/goal-command-feedback';
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script>' }));
  await page.goto(url);
  await page.waitForFunction(() => window.__vite_plugin_react_preamble_installed__);
  await page.evaluate(async () => {
    const entry = await (await fetch('/main.tsx')).text();
    const React = (await import(entry.match(/"([^"\n]*\/react\.js\?[^"\n]*)"/)[1])).default;
    const { createRoot } = (await import(entry.match(/"([^"\n]*\/react-dom_client\.js\?[^"\n]*)"/)[1])).default;
    await import('/styles.css');
    const { default: App, usePiStore } = await import('/pi/PiReplicaApp.tsx');
    const run = {key:'test', generation:'g', cwd:'/demo', file:'/demo/test', status:'idle', models:[], pending:0,
      commands:['goal-list','goal-focus'].map(name => ({name, description:name}))};
    let emit, resolveSelection;
    const ui = request => emit({type:'ui', key:run.key, generation:run.generation, request});
    window.localPi = {
      onEvent: fn => { emit=fn; return () => {}; }, onUpdateStatus: () => () => {},
      settingsSnapshot: async () => ({preferences:{permission:'ask', projects:[], shortcuts:{}}, ai:{}}),
      environment: async () => ({supported:true,sessionDirs:[]}), sessions:async()=>[], runs:async()=>[run], archivedSessions:async()=>[],
      modelCatalog:async()=>({providers:[]}), resources:async()=>[], packageList:async()=>[], updateStatus:async()=>({}), projectBranch:async()=>null,
      listFiles:async()=>[], externalApps:async()=>[], projectFiles:async()=>[], composerSkills:async()=>[], voiceConfig:async()=>({models:[]}), gitStatus:async()=>({isRepo:false,files:[]}),
      history:async()=>({branch:[],leaves:[]}), recoverSubagents:async()=>[], refreshCommands:async()=>run.commands,
      prompt: async (_key, text) => {
        if (text === '/goal-list') ui({id:'list',method:'notify',message:'Open goals: 2\nFirst objective\nSecond objective'});
        else if (text === '/goal-focus') {
          const choice = await new Promise(resolve => {resolveSelection=resolve; ui({id:'pick',method:'select',title:'Focus open goal',options:['First objective','Second objective']});});
          ui({id:'focus',method:'notify',message:'Focused goal: '+choice});
        } else throw Error('Unexpected command '+text);
        return 'handled';
      },
      respond:async (_key,_gen,answer)=>resolveSelection(answer.value),
    };
    usePiStore.getState().init();
    usePiStore.setState({view:'chat', selectedKey:run.key, runs:[run], lang:'zh'});
    createRoot(document.getElementById('root')).render(React.createElement(App));
  });
  const input = page.locator('textarea.pi-composer__input');
  await input.fill('/goal-list');
  await page.getByRole('option',{name:/goal-list/}).waitFor();
  await input.press('Enter');
  const result = page.getByRole('status').filter({hasText:'Open goals: 2'});
  await result.waitFor({timeout:3500});
  if (!(await result.innerText()).includes('Second objective') || await input.inputValue()) throw Error('Missing list or stale command');
  await input.fill('/goal-focus');
  await input.press('Enter');
  await page.getByText('Second objective',{exact:true}).click({timeout:3500});
  await page.getByRole('status').filter({hasText:'Focused goal: Second objective'}).waitFor({timeout:3500});
  if (await input.inputValue() || errors.length) throw Error(errors.join('\n') || 'stale focus command');
  return 'PASS list and focus through the composer';
}
