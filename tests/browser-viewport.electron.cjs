// Run with Electron: electron tests/browser-viewport.electron.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-browser-viewport-'));
app.setPath('userData', profile);
app.dock?.hide();
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));
const timer = setTimeout(() => { console.error('Browser viewport probe timed out'); app.exit(1); }, 15000);

async function measure({ fixed, width, height, stageHeight }) {
  const view = document.querySelector('webview');
  const frame = view.parentElement;
  const stage = frame.parentElement;
  stage.style.height = stageHeight + 'px';
  stage.classList.toggle('pi-browser__stage--fixed', fixed);
  frame.style.width = fixed ? width + 'px' : '';
  frame.style.height = fixed ? height + 'px' : '';
  const rect = view.getBoundingClientRect();
  let guest;
  for (let i = 0; i < 30; i++) {
    guest = await view.executeJavaScript('[innerWidth, innerHeight]');
    if (guest[0] === rect.width && guest[1] === rect.height) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  return { host: [rect.width, rect.height], guest };
}

async function run() {
  const win = new BrowserWindow({ show: false, width: 1000, height: 850, webPreferences: { webviewTag: true } });
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/replica/workbench/workbench.css'), 'utf8');
  const html = '<style>' + css + '</style><div class="pireplica" style="--pi-border:#ddd"><div class="pi-browser__stage" style="box-sizing:border-box;width:913px;height:744px"><div class="pi-browser__frame" style="box-sizing:border-box"><webview class="pi-browser__view"></webview></div></div></div>';
  await win.loadURL('data:text/html,' + encodeURIComponent(html));
  await win.webContents.executeJavaScript(
    "new Promise(resolve => { const view = document.querySelector('webview'); view.addEventListener('dom-ready', () => resolve(), { once: true }); view.src = 'data:text/html,<main style=height:200vh>Scrollable fixture</main>'; })"
  );
  for (const [mode, width, height, stageHeight] of [['fit', 913, 744, 744], ['resize', 913, 500, 500], ['fixed', 390, 700, 500], ['fit again', 913, 500, 500]]) {
    const fixed = mode === 'fixed';
    const sizes = await win.webContents.executeJavaScript('(' + measure + ')(' + JSON.stringify({ fixed, width, height, stageHeight }) + ')');
    console.log(mode, JSON.stringify(sizes));
    const border = fixed ? 2 : 0;
    assert.deepEqual(sizes.host, [width - border, height - border]);
    assert.deepEqual(sizes.guest, sizes.host, 'Embedded webpage fills its host in ' + mode);
  }
}

app.whenReady().then(run).then(() => { clearTimeout(timer); app.exit(0); }, error => { console.error(error); app.exit(1); });
