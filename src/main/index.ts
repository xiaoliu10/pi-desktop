import { subagentCapabilityStatus, cleanupSubagents } from './pi/official-subagent';
import { startDingTalkRegistration, pollDingTalkRegistration } from './pi/dingtalk-registration';
import { syncBuiltinSkills, syncBuiltinPrompts } from './pi/builtin-skills';
import { applyContinuations, continuationChainKeys, loadContinuations } from './pi/session-continuations';
import { detectAgy } from './pi/agy-service';
import { loadAgyUsage } from './pi/agy-usage';

/** 待应答的 Antigravity 权限审批：id → 结算函数（模块级，IPC 与桥回调共用）。 */
const agyApprovals = new Map<string, (decision: 'allow' | 'deny') => void>();
import { listMemoryFiles, migrateLegacyMemoryFile, moveMemoryFileToProject, memoryAssistStatus, readMemoryFileContent, detectMemoryPlugin, builtinMemoryDir, DEFAULT_MEMORY_SOURCE } from './pi/memory-bridge';
import { TerminalService } from './pi/terminal-service';
import { filePreview } from './pi/file-preview';
import { gitStatusCached } from './pi/git-status';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { HandoffService } from './pi/handoff-bridge';
import { AutomationService } from './pi/automation-service';
import { importAttachments, clipboardAttachments, readAttachment, downloadImage } from './pi/attachments';
import { createProjectWorktree } from './pi/project-worktree';
import { openMemoryFile } from './pi/memory-open';
import { authorizeProjectCwd, listExternalApps, openWithApp } from './pi/open-with';
import { openLocalFile } from './pi/open-local-file';
import { canonical, fileKey } from './pi/session-index';
import { RendererHistory } from './pi/renderer-history';
import { bundleIcon } from './pi/app-icon';
import { createDockBadge } from './pi/dock-badge';
import { SessionArchive } from './pi/session-archive';
import { autoArchiveKeys } from './pi/auto-archive';
import { autoDeleteArchivedKeys, deleteArchivedSession } from './pi/auto-delete';
import { projectFiles, projectContext, readContext, projectBranch, skillChoices } from './pi/composer-service';
import { createIpcHandle, type IpcEntryEvent } from './ipc-entry';
import { isAccessMode } from '../shared/access-mode';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, powerMonitor, powerSaveBlocker } from 'electron';
import path from 'node:path';
import nodePath from 'node:path';
import nodeOs from 'node:os';
import { spawn } from 'node:child_process';
import { SettingsService } from './pi/settings-service';
import { VoiceService } from './pi/voice-service';
import { MeetingService } from './pi/meeting-service';
import { runMeetingLlm } from './pi/meeting-llm';
import { PiHost } from './pi/host';
import { RemoteServer } from './pi/remote-server';
import { HISTORY_PAGE_SIZE } from './pi/history-window';
import { ImBot } from './pi/im-bot';
import { TunnelService } from './pi/tunnel-service';
import { createBotActions } from './pi/bot/actions';
import { startUpdateChecker, downloadUpdateZip, type UpdateChecker, type UpdateStatus } from './update-check';
import { swapAppBundle, cleanupOldBundle, cleanupSwapResidue } from './update-apply';
import type { PiEvent } from '../shared/pi';
import { ensureGuiPath } from './path-env';

// 必须在任何子进程 spawn 之前执行：Finder/Dock 启动的 GUI 进程只有系统最小 PATH
//（实测 /usr/bin:/bin:/usr/sbin:/sbin），pi-lens 按 `#!/usr/bin/env node` 拉起
// typescript-language-server 等语言服务器会因找不到 node 而全程 unavailable。
// 补齐后 process.env.PATH 被所有 pi RPC / utility worker / 包管理子进程继承。
ensureGuiPath();

const APP_ICON = path.join(app.getAppPath(), 'resources/icon.png');
const remote = new RemoteServer({
  sessions: () => host.index.scan(),
  // 与桌面侧栏同口径：归档会话、已移除/隐藏项目不在手机端出现（手机端项目视图按 cwd 聚合，漏过滤等于「已归档删除的项目又能展示」）。
  archivedSessions: () => archive.list(),
  hiddenProjects: () => settings.preferences().hiddenProjects ?? [],
  runs: () => host.backend.runs().filter(r => r.sidecarOf === undefined), // 副驾不出现在手机端会话列表（可被误 stop/误路由）
  // 分页窗口在 worker 内算好（historyWindow）：主进程拿到的已是裁好的一页；不可读/
  // 超限/会话不存在时 worker 返回 null，与旧 try/catch 回 null 同形（HTTP 404）。
  historyPage: (key, before) => host.index.remotePage(key, before, HISTORY_PAGE_SIZE),
  version: () => host.environment.version,
  // Desktop 应用自身版本：手机端据它分辨连的是哪个版本的桌面（与 pi 内核版本分开显示）。
  desktopVersion: () => app.getVersion(),
  // 写操作直转 backend：与桌面 IPC 同一套校验（会话连接、generation、可发送状态、图片数量/MIME/总长）。
  prompt: async (key, text, images) => { await host.backend.prompt(key, text, 'followUp', images); },
  // 编辑重发：fork 截断到该条目（后端 forkTo 收尾：延续关系记录 + 链尾指正），
  // 再以普通发送链路重发新文本。运行中/有待审批时 backend 拒绝，错误原样回手机。
  // fork 成功后发送失败 = 半提交：历史已截断但消息没发出。错误消息加前缀标记，
  // 手机端据此与「fork 前被拒」区分（前者不能对着旧 entry 重试，需引导恢复发送）。
  editResend: async (key, entryId, text) => {
    try { await host.backend.editResend(key, entryId, text); }
    catch (e) {
      const marked = e as Error & { editResendStage?: string };
      if (marked.editResendStage === 'forked-send-failed') throw new Error('EDIT_RESEND_SEND_FAILED_AFTER_FORK:' + String(marked.message ?? marked));
      throw e;
    }
  },
  stop: key => host.backend.stop(key),
  // desktop-browser 是桌面渲染层的内部通道（R-browser-01）：远端不得抢答——本应答
  // 只服务远控 /api/respond，桌面主窗口的应答走 preload 直连 backend.respond。
  respond: (key, generation, response) => { host.backend.assertNotBrowserDialog(key, response.id); host.backend.respond(key, generation, response); },
  pendingDialogs: key => host.backend.pendingDialogs(key),
});
const imBot = new ImBot(path.join(app.getPath('userData'), 'im-bot.json'), undefined, () => {
  if (!host || !settings) throw new Error('pi 尚未就绪');
  return createBotActions(host, settings);
});
// 远程隧道（方案 D）：桌面主动外连 relay；terminal 的 HTTP 帧在本机还原为对
// remote-server 的调用。lazy 拉起 LAN remote：tunnel 开启而 LAN 未开时自动补启。
const tunnel = new TunnelService(path.join(app.getPath('userData'), 'tunnel.json'), {
  localBase: () => {
    if (!remote.status().running) throw new Error('LAN 远控未运行');
    return remote.lanEndpoint()!.base;
  },
  localToken: () => remote.lanEndpoint()!.token,
  // 启动恢复用：隧道启用后重启 app，自动补启 LAN remote（转发目标）
  ensureLocal: async () => { if (!remote.status().running) await remote.start(); },
  log: msg => console.log(msg),
});

let mainWindow: BrowserWindow | null = null;
let host: PiHost;
let settings: SettingsService;
let archive: SessionArchive;
let automations: AutomationService | undefined;
let terminals: TerminalService;
let voice: VoiceService;
let meetings: MeetingService;
let meetingPowerBlocker: number | null = null;
// Each background session with a completion contributes one badge until the user returns.
const dockBadge = createDockBadge(text => {
  try { app.setBadgeCount(text ? Number(text) : 0); } catch { /* 未 ready 或平台不支持时忽略 */ }
});
// 应用更新检查：启动后延迟一次 + 每 6 小时静默复查；有新版本时把状态推给渲染层（侧栏绿色下载标）。
let updateChecker: UpdateChecker | undefined;
let updateUrl: string | undefined;
let updateInFlight = false;

/**
 * IPC 来源判定：只有主窗口的顶层文档能调用 `local-pi:*`。
 * 三项缺一不可——窗口存在（启动中/已关闭时拒绝）、sender 是主窗口 webContents（挡其他窗口/
 * 内置浏览器 guest）、senderFrame 是主 frame（挡子 frame）。判定式必须在业务执行前跑完，
 * 见 ipc-entry.ts 顶部注释（旧实现把校验写在业务之后，同步双跑、异步直接绕过）。
 */
function assertMainWindowSender(event: IpcEntryEvent) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('非法 IPC 来源');
}

function broadcast(event: PiEvent) {
  const eventKey = event.type === 'run' ? event.run.key : 'key' in event ? event.key : undefined;
  // closed 优先读事件自带 sidecarOf（事发时 active 已删，runs() 事后快照查不到）；
  // 其余事件类型退回 runs() 快照（事件期间 run 仍活跃，可靠）。
  const isSidecar = eventKey === undefined ? false
    : event.type === 'run' ? event.run.sidecarOf !== undefined
    : event.type === 'closed' ? event.sidecarOf !== undefined
    : (host?.backend.runs().some(r => r.key === eventKey && r.sidecarOf !== undefined) ?? false);
  // Mark sessions on agent settlement, excluding synthetic idle checks.
  if (!isSidecar && event.type === 'rpc'
    && (event.event as { type?: string }).type === 'agent_settled'
    && (event.event as { source?: string }).source !== 'desktop-wait-for-idle') {
    dockBadge.taskDone(event.key, Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()));
  }
  if (!isSidecar) automations?.onPiEvent(event);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('local-pi:event', event);
  if (isSidecar) return; // Auxiliary conversations do not create main-session notifications.
  remote.publish(event);
  void imBot.onPiEvent(event, key => {
    try {
      const run = host.backend.runs().find(r => r.key === key);
      const session = host.index.scan().find(s => s.key === key);
      return session?.name ?? run?.cwd.split(/[\\/]/).at(-1) ?? '会话';
    } catch {
      return '会话';
    }
  });
}
function registerIpc() {
  // 旧 string[] 索引迁移时仅扫描一次；缺失文件由 SessionArchive 回退到迁移当下时间。
  let migrationUpdatedAt: Map<string, number> | undefined;
  archive = new SessionArchive(path.join(app.getPath('userData'), 'archived-sessions.json'), key => {
    migrationUpdatedAt ??= new Map(host.index.scan().map(s => [s.key, s.updatedAt]));
    return migrationUpdatedAt.get(key);
  });
  // 内置终端：pty 事件广播到渲染进程（批量后的数据 + 退出通知）。终端 IPC 处理器在下方 handle 定义后注册。
  terminals = new TerminalService(event => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(event.type === 'terminalData' ? 'local-pi:terminalData' : 'local-pi:terminalExit', event);
  });
  // 统一 IPC 入口（唯一注册点）：授权先于业务、业务严格一次、同步/Promise/throw/rejection 语义原样透传。
  // 慢调用观测：>100ms 落盘到 main-perf.log（与 event-loop 监控互补——尖峰时直接看到是哪条通道在阻塞
  // 主进程）。计时每次调用恰记录一次（含失败路径）；记录失败被 ipc-entry 就地吞掉，不影响业务。
  const perfLog = (line: string) => { try { fsSync.appendFileSync(nodePath.join(nodeOs.homedir(), 'Library', 'Logs', 'PI Desktop', 'main-perf.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* 不可见不影响主流程 */ } };
  const handle = createIpcHandle({
    register: (channel, listener) => ipcMain.handle(channel, listener),
    authorize: assertMainWindowSender,
    record: (name, ms) => { if (ms > 100) perfLog(`ipc ${name} ${ms}ms`); },
  });
  handle('automationSnapshot',()=>automations!.snapshot());
  handle('terminalCreate', input => terminals.create(input ?? {}));
  handle('terminalWrite', (id, data) => terminals.write(id, data));
  handle('terminalResize', (id, cols, rows) => terminals.resize(id, cols, rows));
  handle('terminalKill', id => terminals.kill(id));
  handle('automationSaveTask',input=>automations!.saveTask(input));
  handle('automationDeleteTask',id=>automations!.deleteTask(id));
  handle('automationToggle',id=>automations!.toggle(id));
  handle('automationRunTask',id=>automations!.runTask(id));
  handle('automationSaveWorkflow',input=>automations!.saveWorkflow(input));
  handle('automationDeleteWorkflow',id=>automations!.deleteWorkflow(id));
  handle('automationRunWorkflow',input=>automations!.runWorkflow(input));
  handle('automationStop',id=>automations!.stop(id));
  handle('automationExport',async id=>{
    const workflow=automations!.snapshot().workflows.find(w=>w.id===id);if(!workflow)throw Error('工作流不存在');
    const result=await dialog.showSaveDialog(mainWindow!,{defaultPath:'workflow.pi.json',filters:[{name:'PI 工作流',extensions:['json']}]});
    if(result.canceled||!result.filePath)return false;
    await fs.writeFile(result.filePath,JSON.stringify({format:'pi-desktop-workflow-v1',workflow},null,2),'utf8');return true;
  });
  handle('automationImport',async()=>{
    const result=await dialog.showOpenDialog(mainWindow!,{properties:['openFile'],filters:[{name:'PI 工作流',extensions:['json']}]});
    if(result.canceled)return null;const file=result.filePaths[0];if((await fs.stat(file)).size>2*1024*1024)throw Error('工作流文件过大');
    const data=JSON.parse(await fs.readFile(file,'utf8'));if(data.format!=='pi-desktop-workflow-v1')throw Error('请选择 PI Desktop 工作流文件，ZCode 脚本需要转换为 pi 步骤');
    return automations!.saveWorkflow({...data.workflow,id:'',scope:'global',cwd:''});
  });
  handle('settingsSnapshot', cwd => settings.snapshot(cwd));
  handle('readDesktopPreferences', () => settings.preferences());
  handle('saveDesktopSettings', async patch => {
    settings.savePreferences(patch);
    if (patch && typeof patch === 'object' && ('orchestratorProjectPair' in patch || 'orchestratorPair' in patch)) {
      await host.backend.onOrchestratorPreferencesChanged();
    }
    // 归档/自动删除相关设置保存后立刻扫描一次，否则最长要等 30 分钟定时器才生效。
    if (patch && typeof patch === 'object' && ('autoArchive' in patch || 'archiveRetentionDays' in patch || 'autoDeleteArchived' in patch || 'autoDeleteArchivedDays' in patch)) setTimeout(archiveCleanupPass, 200);
  });
  handle('saveAiSettings', value => settings.saveAi(value));
  handle('setCodemode', enabled => settings.setCodemode(enabled));
  handle('resourceRead', (id, cwd) => settings.readResource(id, cwd));
  handle('resourceSave', input => settings.saveResource(input));
  handle('resourceCreate', input => settings.createResource(input));
  handle('resourceToggle', (id, enabled, cwd) => settings.toggleResource(id, enabled, cwd));
  handle('revealResource', (id, cwd) => shell.showItemInFolder(settings.resourcePath(id, cwd)));
  handle('mcpSave', input => settings.mcpSave(input));
  handle('mcpConfig', (id, cwd) => settings.mcpConfig(id, cwd));
  handle('mcpTest', (id, cwd) => settings.mcpTest(id, cwd));
  // projectSave 会改 hiddenProjects（移除项目即隐藏）：成功后广播 sessions-changed，
  // 让手机端查看器立刻按新口径刷新（归档路径早已广播，移除项目此前没有）。
  handle('projectSave', value => { settings.projectSave(value); broadcast({ type: 'sessions-changed' }); });
  const knownProject = (cwd:string) => {
    if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw new Error('项目路径无效');
    const real=canonical(cwd);
    if(![...settings.preferences().projects.map(p=>p.path),...host.index.scan().map(s=>s.cwd)].some(p=>canonical(p)===real))throw new Error('项目不存在，请刷新。');
    return real;
  };
  handle('projectReveal', cwd => shell.showItemInFolder(knownProject(cwd)));
  // 更新检查：查询最近一次状态 / 打开 release 页（url 由主进程存留，渲染层不传参，免校验）。
  handle('updateStatus', (): UpdateStatus => updateChecker?.status() ?? { available: false, current: app.getVersion(), state: 'idle', checkedAt: 0 });
  handle('updateOpen', () => { if (updateUrl) return shell.openExternal(updateUrl); });
  // 自动换包（ZCode 模式）：确认 → 流式下载（Dock 进度 + 角标 title）→ ditto 解压换位 → 重启。
  // 非 mac / dev 态 / release 无 zip 资产时降级为打开 release 页（旧行为）。
  handle('updateApply', async () => {
    if (!mainWindow) return;
    const status = updateChecker?.status();
    if (!status?.available) return;
    const bundle = path.resolve(app.getPath('exe'), '..', '..', '..');
    if (process.platform !== 'darwin' || !app.isPackaged || !status.zipUrl) { if (updateUrl) await shell.openExternal(updateUrl); return; }
    if (updateInFlight) return;
    updateInFlight = true;
    try {
      const push = updateChecker!.setApplyState.bind(updateChecker);
      const zipPath = path.join(app.getPath('temp'), `pi-desktop-update-${status.latest}.zip`);
      if (status.state !== 'ready') {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'info',
          message: `发现新版本 ${status.latest}`,
          detail: `当前版本 ${status.current}。下载更新包并重启安装？`,
          buttons: ['下载并重启', '以后再说'], defaultId: 0, cancelId: 1,
        });
        if (response !== 0) return;
        push('downloading', 0);
        try {
          await downloadUpdateZip(status.zipUrl, zipPath, pct => {
            push('downloading', pct);
            try { mainWindow!.setProgressBar(pct / 100); } catch { /* 非 macOS 无 Dock 进度，忽略 */ }
          }, { size: status.zipSize, digest: status.zipDigest });
        } catch (e) {
          push('idle');
          try { mainWindow!.setProgressBar(-1); } catch { /* ignore */ } // -1 清除 Dock 进度，0 会常驻空进度条
          throw e;
        }
        push('ready');
        try { mainWindow!.setProgressBar(-1); } catch { /* ignore */ }
      }
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        message: '更新包已就绪',
        detail: `重启 PI Desktop 以完成更新到 ${status.latest}？`,
        buttons: ['立即重启', '稍后'], defaultId: 0, cancelId: 1,
      });
      if (response !== 0) return;
      const newBundle = await swapAppBundle({ zipPath, bundlePath: bundle });
      fsSync.rmSync(zipPath, { force: true }); // ~200MB 不滞留 temp
      // 延迟启动：等旧实例退出释放单实例锁，否则新实例会撞 second-instance 直接退出。
      // argv 传路径不经 shell 转义（路径含空格/单引号都安全）；"$1" 由 bash 位置参数展开。
      spawn('/bin/bash', ['-c', 'sleep 2; exec /usr/bin/open -n "$1"', 'bash', newBundle], { detached: true, stdio: 'ignore' }).unref();
      app.quit();
    } catch (e) {
      try {
        const failure = await dialog.showMessageBox(mainWindow, {
          type: 'error',
          message: '更新失败',
          detail: `${String((e as Error).message || e)}\n当前版本不受影响；可稍后重试，或到 release 页手动下载。`,
          buttons: ['好', ...(updateUrl ? ['打开 release 页'] : [])], defaultId: 0, cancelId: 0,
        });
        if (updateUrl && failure.response === 1) await shell.openExternal(updateUrl);
      } catch { /* 窗口已关 */ }
    } finally {
      updateInFlight = false;
    }
  });
  handle('projectWorktree', async value => {
    knownProject(value?.projectPath);
    const project=await createProjectWorktree(value);
    try{settings.projectSave(project);}catch{throw new Error(`工作树已创建于 ${project.path}，但未能添加到 Desktop，请手动添加该目录。`);}
    return project;
  });
  handle('projectArchive', cwd => {
    const real=knownProject(cwd);
    const runs=host.backend.runs().filter(r=>canonical(r.cwd)===real);
    if(runs.some(r=>r.status!=='idle'||r.pending>0||host.backend.hasPendingDialogs(r.key)))throw new Error('项目中有运行或等待确认的任务，请先停止后归档。');
    const keys=[...new Set([...host.index.scan().filter(s=>canonical(s.cwd)===real).map(s=>s.key),...runs.map(r=>r.key)])];
    const result=archive.setMany(keys,true);broadcast({type:'sessions-changed'});return result;
  });
  handle('runSubagent', (id, cwd, task, parentKey) => settings.runSubagent(id, cwd, task, parentKey));
  handle('importSession', async () => {
    const chosen = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile'], filters: [{ name: 'pi session', extensions: ['jsonl'] }] });
    if (chosen.canceled || !chosen.filePaths[0]) return null;
    const result = settings.importFile(chosen.filePaths[0]); broadcast({ type: 'sessions-changed' }); return result;
  });
  handle('environment', () => host.environment);
  handle('configure', value => host.configure(value));
  handle('refreshEnvironment', () => host.refreshEnvironment());
  handle('upgradeLocalPi', () => host.upgradeLocalPi());
  handle('archivedSessions', () => archive.list());
  handle('setSessionArchived', (key, archived) => {
    const run = host.backend.runs().find(r=>r.key===key);
    if(archived && !host.index.scan().some(s=>s.key===key) && !run) throw new Error('会话不存在，请刷新列表。');
    // F-3（PR148 复审）：fork 链把一条逻辑会话拆成 runtime key + 链尾文件，侧栏合并成
    // 一行；归档/恢复按链整体生效，否则链尾仍以独立行出现（或恢复后缺半截）。
    // 只沿延续链取端点，且仅收索引里真实存在的文件——不碰项目级或无关会话。
    const self = host.index.sessionsView(true).find(s=>s.key===key)?.path;
    const chain = self ? continuationChainKeys(self, loadContinuations(host.dataDir)).filter(p => host.index.sessionsView(true).some(s=>s.path===p)).map(fileKey) : [];
    const keys = [...new Set([key, ...chain])];
    const busy = !!run && (run.status!=='idle' || run.pending>0 || host.backend.hasPendingDialogs(key));
    if (archived && busy) throw new Error('任务仍在运行或等待确认，请先停止任务再归档。');
    const result = archive.setMany(keys, archived);
    broadcast({type:'sessions-changed'});
    return result;
  });
  // 手动删除归档会话：文件移到系统废纸篓（可恢复）；文件已不存在时只清理索引条目。
  handle('deleteArchivedSession', async key => {
    const result = await deleteArchivedSession({
      key, archive, sessions: host.index.scan(), runs: host.backend.runs(),
      hasPendingDialogs: k => host.backend.hasPendingDialogs(k),
      trash: file => shell.trashItem(file), exists: file => fsSync.existsSync(file), keyOf: fileKey,
    });
    broadcast({ type: 'sessions-changed' });
    return result;
  });
  handle('sessions', async () => {
    // 首屏保持 renderer 现有 loading（ready=false），窗口本身不等索引冷扫。
    // waiter 在就绪/fatal/close 必 settle，首次快照同时广播 sessions-changed。
    await host.ready();
    // cache 视图而非全量 scan：流式期间 signature 每 120ms 变化触发 renderer 重拉，
    // 每次 scan 全量 walk（244ms 同步）会把主进程打满（实测 text-input 排队 616ms）。
    const sessions = host.index.sessionsView();
    // 延续合并：被「编辑重发」fork 的旧快照不进列表；延续条目顶层化并继承链头名字
    // （用户 rename 优先）。subagent 内部会话仍由渲染层按 parentSession 过滤。
    try {
      const renames = settings.preferences().sessionRenames ?? {};
      return applyContinuations(sessions, loadContinuations(host.dataDir), renames, s => s.key, '未命名 pi 会话');
    } catch { return sessions; }
  });
  handle('sidecarEnsure', async mainKey => {
    const run = await host.sidecar.ensure(mainKey);
    return { key: run.key, run };
  });
  handle('sidecarBinding', mainKey => host.sidecar.bindingOf(mainKey));
  const rendererHistory = new RendererHistory();
  handle('resolveSession', key => host.backend.resolveSessionKey(key));
  handle('history', async (key, leaf, opts) => rendererHistory.project(await host.index.historyAsync(key, leaf, opts)));
  handle('searchSession', (key, query, opts) => host.index.searchAsync(key, query, opts));
  handle('sessionOutline', key => host.index.outlineAsync(key));
  handle('resources', cwd => host.resources(cwd));
  handle('connect', input => {
    if (!input || typeof input.trustProject !== 'boolean' || !isAccessMode(input.permission)) throw new Error('连接参数无效');
    return host.backend.connectInteractive(input);
  });
  handle('enableOrchestrator', (key, generation, pair) => host.backend.enableOrchestrator(key, generation, pair));
  handle('approveOrchestratorPlan', (key, task, revision, feedback) => host.backend.approveOrchestratorPlan(key, task, revision, feedback));
  handle('setAccessMode', (key, mode) => host.backend.setAccessMode(key, mode));
  handle('runs', () => host.backend.runs());
  handle('prompt', (key, text, behavior, images, firstPrompt) => { if (typeof text !== 'string' || !['steer', 'followUp'].includes(behavior)) throw new Error('输入无效'); return host.backend.prompt(key, text, behavior, images, false, firstPrompt); });
  handle('refreshCommands', key => { if (typeof key !== 'string' || !key) throw new Error('输入无效'); return host.backend.refreshCommands(key); });
  handle('refreshModels', key => { if (typeof key !== 'string' || !key) throw new Error('输入无效'); return host.backend.refreshModels(key); });
  handle('compact', (key, customInstructions) => { if (customInstructions !== undefined && typeof customInstructions !== 'string') throw new Error('输入无效'); return host.backend.compact(key, customInstructions || undefined); });
  handle('sessionReload', key => { if (typeof key !== 'string' || !key) throw new Error('输入无效'); return host.backend.reloadSession(key); });
  handle('stop', (key, retainQueue) => host.backend.stop(key, retainQueue));
  handle('queueEdit', (key, op) => {
    if (!op || typeof op !== 'object' || !['remove', 'edit', 'now'].includes((op as { type?: string }).type ?? '')) throw new Error('队列操作无效');
    return host.backend.queueEdit(key, op);
  });
  handle('packageList', () => host.packageList());
  handle('packageSearch', q => { if (typeof q !== 'string' || q.length > 100) throw new Error('搜索词无效'); return host.packageSearch(q); });
  handle('packageCovers', names => {
    if (!Array.isArray(names) || names.length > 64 || names.some(n => typeof n !== 'string' || n.length > 214)) throw new Error('包名列表无效');
    return host.packageCovers(names);
  });
  handle('packageInstall', (source, action) => {
    if (typeof source !== 'string' || !['install', 'remove'].includes(action)) throw new Error('包操作无效');
    return host.packageInstall(source, action);
  });
  handle('packageRegister', spec => { if (typeof spec !== 'string') throw new Error('包来源无效'); return host.packageRegister(spec); });
  handle('close', key => host.backend.close(key));
  handle('refresh', key => host.backend.refresh(key));
  handle('model', (key, provider, id, generation) => host.backend.model(key, provider, id, generation));
  handle('respond', (key, generation, response) => host.backend.respond(key, generation, response));
  handle('forkMessage', (key, entryId) => host.backend.forkTo(key, entryId));
  handle('review', cwd => host.review(cwd));
  handle('gitStatus', cwd => gitStatusCached(cwd));
  handle('filePreview', (cwd, file) => filePreview(cwd, file));
  // 只读状态：内置 subagent 已删（2026-10-18），这里只报告第三方包的供给情况，
  // 供设置页展示「当前哪个扩展在提供子代理能力」。无写入入口。
  handle('subagentCapabilityStatus', () => subagentCapabilityStatus(host.environment.agentDir));
  // F-2（PR148 复审）：fork 后子代理指针只存在于链尾文件；renderer 只持稳定 runtime
  // key。查询前按延续链只读归一到真实文件 key——identity 锚定（status.sessionId ===
  // history.session.path）与 containment 校验都在归一后的链尾上原样执行，不放松。
  handle('recoverSubagents', (key: string, leaf?: string, pinned?: string[], knownSignature?: string) => host.index.recoverSubagents(host.environment.agentDir, host.backend.resolveHistoryKey(key), leaf, pinned, knownSignature));
  handle('subagentChildTranscript', (key: string, callId: string, childId: string) => host.index.subagentChildTranscript(host.environment.agentDir, host.backend.resolveHistoryKey(key), callId, childId));
  handle('subagentChildThinking', (key: string, callId: string, childId: string, entryId: string, blockIndex: number) => host.index.subagentChildThinking(host.environment.agentDir, host.backend.resolveHistoryKey(key), callId, childId, entryId, blockIndex));
  handle('cleanupSubagents', (key: string) => cleanupSubagents(host.environment.agentDir, key));
  // 记忆衔接层：探测 CLI 记忆插件（如 pi-memory），未启用时回退 Desktop 内置桥
  const memoryProject = (cwd: unknown) => cwd === undefined || cwd === '' ? undefined : authorizeProjectCwd(cwd,
    [...settings.preferences().projects.map(p => p.path), ...host.index.scan().map(s => s.cwd), ...host.backend.runs().map(r => r.cwd)]);
  const knownMemoryProjects = () => {
    // 旧版 projects/ 映射文件的归属识别：登记项目 + 会话扫描路径都算已知项目。
    const known = new Map<string, string>();
    for (const p of settings.preferences().projects) known.set(path.resolve(p.path), p.name || path.basename(p.path));
    for (const s of host.index.scan()) if (!known.has(path.resolve(s.cwd))) known.set(path.resolve(s.cwd), path.basename(s.cwd));
    return [...known].map(([p, name]) => ({ path: p, name }));
  };
  handle('memoryAssistStatus', (enabled: unknown, cwd?: unknown) => memoryAssistStatus(host.environment.agentDir, Boolean(enabled), memoryProject(cwd)));
  // 本地 Antigravity 子代理：探测 CLI + 审批应答（卡片由渲染层弹出）。
  handle('agyStatus', async () => ({ ...(await detectAgy()), enabled: settings.preferences().agySubagents === true }));
  handle('agyUsage', () => loadAgyUsage());
  handle('agyApprovalRespond', (id: unknown, decision: unknown) => {
    const settle = agyApprovals.get(String(id));
    if (!settle) return false;
    settle(decision === 'allow' ? 'allow' : 'deny');
    return true;
  });
  handle('memoryList', (cwd: unknown) => listMemoryFiles(host.environment.agentDir, memoryProject(cwd), knownMemoryProjects()));
  handle('memoryMigrateLegacy', (rel: unknown) => migrateLegacyMemoryFile(host.environment.agentDir, rel, knownMemoryProjects()));
  handle('memoryMoveToProject', (rel: unknown, projectPath: unknown) => moveMemoryFileToProject(host.environment.agentDir, rel, projectPath));
  handle('memoryRead', (rel: unknown, cwd: unknown) => readMemoryFileContent(host.environment.agentDir, rel, memoryProject(cwd)));
  // 一键启用内置默认记忆插件：已装未登记 → 补注册；未装 → pi install 后注册。
  handle('memoryEnableDefault', async () => {
    const detected = detectMemoryPlugin(host.environment.agentDir);
    if (detected.kind === 'extension') return { installed: true, registered: true };
    const nodeFs = await import('node:fs');
    const onDisk = nodeFs.existsSync(path.join(host.environment.agentDir, 'npm', 'node_modules', 'pi-memory'));
    if (!onDisk) await host.packageInstall(DEFAULT_MEMORY_SOURCE, 'install');
    await host.packageRegister(DEFAULT_MEMORY_SOURCE);
    return { installed: true, registered: true };
  });
  handle('modelCatalog', () => host.modelCatalog());
  handle('accountLogin', provider => host.accounts.start(provider));
  handle('accountStatus', id => host.accounts.status(id));
  handle('accountAnswer', (id,promptId,value) => host.accounts.answer(id,promptId,value));
  handle('accountCancel', id => host.accounts.cancel(id));
  handle('accountOpen', id => shell.openExternal(host.accounts.url(id)));
  handle('planQuota', provider => host.accounts.quota(String(provider)));
  handle('imageGenerate', (provider, model, prompt) => host.accounts.generate(String(provider), String(model), String(prompt)));
  handle('modelDefaultSave', input => host.modelDefaultSave(input));
  handle('modelProjectDefault', cwd => host.modelProjectDefault(cwd));
  handle('modelProviderSave', draft => host.modelProviderSave(draft));
  handle('modelProviderAuthSave', input => host.modelProviderAuthSave(input));
  handle('modelProviderRemove', id => host.modelProviderRemove(id));
  handle('modelProviderFetchModels', input => host.modelProviderFetchModels(input));
  handle('usageStats', () => host.usageStats());
  handle('revealPath', p => {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('路径无效');
    shell.showItemInFolder(p);
  });
  // 聊天 file:// 交付文件链接：文档型用系统默认应用打开，其余仅在 Finder 显示。
  handle('openLocalFile', p => openLocalFile(p, { openPath: target => shell.openPath(target), showItemInFolder: target => shell.showItemInFolder(target) }));
  // 外部应用打开当前项目：真实系统图标（best effort），白名单探测 + argv 启动。
  // app.getFileIcon 在 macOS 26 对 .app 一律返回通用占位图，优先走 bundle 内 icns 提取。
  const fileIcon = async (p: string) => {
    const bundled = await bundleIcon(p);
    if (bundled) return bundled;
    try { const icon = await app.getFileIcon(p, { size: 'normal' }); return icon.isEmpty() ? undefined : icon.toDataURL(); } catch { return undefined; }
  };
  handle('externalApps', () => listExternalApps({ fileIcon }));
  handle('memoryOpen', (rel, cwd, appId) => openMemoryFile(host.environment.agentDir, rel, cwd, appId,
    [...settings.preferences().projects.map(p => p.path), ...host.index.scan().map(s => s.cwd), ...host.backend.runs().map(r => r.cwd)],
    { reveal: file => shell.showItemInFolder(file) }));
  handle('openWith', (cwd, appId) => {
    const known = [...settings.preferences().projects.map(p => p.path), ...host.index.scan().map(s => s.cwd), ...host.backend.runs().map(r => r.cwd)];
    const real = authorizeProjectCwd(cwd, known);
    return openWithApp(real, appId, {
      openPath: async target => { const failed = await shell.openPath(target); if (failed) throw new Error(failed); },
    });
  });
  handle('remoteStart', () => remote.start());
  handle('remoteStop', () => remote.stop());
  handle('remoteStatus', () => remote.status());
  // 远程隧道（方案 D）：relay 中转。启用前确保 LAN remote-server 在跑（tunnel-client
  // 把 terminal 的 HTTP 帧转给本机 remote-server；不开 LAN 就没有可转发的目标）。
  handle('tunnelGet', () => {
    const c = tunnel.current;
    return { enabled: c.enabled, relayUrl: c.relayUrl, deviceName: c.deviceName, hasKey: !!c.keyEncrypted };
  });
  handle('tunnelSave', async patch => {
    if (patch.enabled === true && !remote.status().running) await remote.start().catch(() => undefined);
    const c = await tunnel.save(patch);
    return { enabled: c.enabled, relayUrl: c.relayUrl, deviceName: c.deviceName, hasKey: !!c.keyEncrypted };
  });
  handle('tunnelStatus', () => tunnel.status());
  // 手机端配对二维码：桌面调 relay 换 60s 一次性 token + view_url（relay 托管页）
  handle('tunnelPair', () => tunnel.pair());
  handle('imConfig', () => imBot.current);
  // 钉钉扫码一键配置：应用注册 device flow（init→begin 出二维码，poll 出凭据）。
  handle('dingtalkRegister:start', () => startDingTalkRegistration());
  handle('dingtalkRegister:poll', deviceCode => pollDingTalkRegistration(String(deviceCode)));
  handle('imSave', patch => imBot.save(patch));
  handle('imTest', () => imBot.send('PI Desktop 通知测试：配置成功 ✅'));
  handle('composerSkills', cwd => skillChoices(settings.resources(cwd)));
  // 语音输入：ASR 模型列表（密钥只留主进程）+ 云端转写。
  voice = new VoiceService(() => app.getPath('userData'));
  meetings = new MeetingService(() => app.getPath('userData'), {
    transcribe: (bytes, mime, options) => voice.transcribe(bytes, mime, options),
    onChange: meeting => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('local-pi:meeting-changed', meeting); },
    power: {
      acquire: () => {
        if (meetingPowerBlocker === null || !powerSaveBlocker.isStarted(meetingPowerBlocker)) {
          meetingPowerBlocker = powerSaveBlocker.start('prevent-app-suspension');
        }
      },
      release: () => {
        if (meetingPowerBlocker !== null && powerSaveBlocker.isStarted(meetingPowerBlocker)) powerSaveBlocker.stop(meetingPowerBlocker);
        meetingPowerBlocker = null;
      },
    },
    minutesCall: async input => {
      const runtime = host.environment;
      let cli = runtime.launchArgs?.[0] || runtime.executable || '';
      try { cli = fsSync.realpathSync(cli); } catch { /* 保持原路径，worker 会给出明确错误 */ }
      return await runMeetingLlm({ ...input, cli, agentDir: runtime.agentDir });
    },
  });
  powerMonitor.on('suspend', () => meetings.systemSuspend());
  powerMonitor.on('resume', () => meetings.systemResume());
  handle('voiceConfig', () => voice.config());
  handle('voiceSaveModel', input => voice.saveModel(input ?? {}));
  handle('voiceRemoveModel', id => voice.removeModel(String(id)));
  handle('voiceSetActive', id => voice.setActive(String(id)));
  handle('voiceTranscribe', (bytes, mime) => {
    if (!(bytes instanceof Uint8Array)) throw new Error('录音数据格式无效');
    if (typeof mime !== 'string' || mime.length > 100) throw new Error('音频类型无效');
    return voice.transcribe(bytes, mime);
  });
  handle('meetingList', () => meetings.list());
  handle('meetingCreate', (input: { title?: string }) => meetings.create(input || {}));
  handle('meetingGet', (id: string) => meetings.get(id));
  handle('meetingPause', (id: string) => meetings.pause(id));
  handle('meetingResume', (id: string) => meetings.resume(id));
  handle('meetingStop', (id: string) => meetings.stop(id));
  handle('meetingAppendSegment', async (id: string, clientSegmentId: string, bytes: Uint8Array, meta: Record<string, unknown>) =>
    await meetings.appendSegment(id, bytes, { ...meta, clientSegmentId } as import('../shared/meeting').MeetingSegmentInput));
  handle('meetingRetrySegment', (id: string, segmentId: string) => meetings.retrySegment(id, segmentId));
  handle('meetingGenerateMinutes', (id: string, input: import('../shared/meeting').MeetingMinutesInput) => meetings.startMinutes(id, input));
  handle('meetingMinutesText', async (id: string) => {
    const file = meetings.get(id).minutes.path;
    if (!file || !fsSync.existsSync(file)) return null;
    return await fs.readFile(file, 'utf8');
  });
  handle('meetingExport', async (id: string) => {
    const file = meetings.get(id).minutes.path;
    if (!file || !fsSync.existsSync(file)) return null;
    const picked = await dialog.showSaveDialog(mainWindow!, { title: '导出会议纪要', defaultPath: `${meetings.get(id).title.replace(/[\\/:*?"<>|]/g, '-')}.md`, filters: [{ name: 'Markdown', extensions: ['md'] }] });
    if (picked.canceled || !picked.filePath) return null;
    await fs.copyFile(file, picked.filePath);
    return { path: picked.filePath };
  });
  handle('meetingDelete', (id: string) => meetings.delete(id));
  handle('projectFiles', cwd => projectFiles(cwd));
  handle('projectContext', (cwd, relative) => projectContext(cwd, relative));
  handle('projectBranch', cwd => projectBranch(cwd));
  handle('thinking', (key, level) => host.backend.thinking(key, level));
  handle('importAttachments', files => importAttachments(files));
  handle('clipboardAttachments', () => clipboardAttachments());
  handle('downloadImage', (name, dataUrl) => downloadImage(name, dataUrl));
  handle('pickDocuments', async () => {
    const chosen = await dialog.showOpenDialog(mainWindow!, { properties: ['openFile', 'multiSelections'], filters: [{name:'文档与文本',extensions:['png','jpg','jpeg','webp','gif','pdf','docx','txt','md','csv','json','yaml','yml','log','ts','tsx','js','py']},{name:'所有文件',extensions:['*']}] });
    if(chosen.canceled) return [];
    if(chosen.filePaths.length > 10) throw new Error('一次最多添加 10 个文档。');
    return Promise.all(chosen.filePaths.map(file => readAttachment(file)));
  });
  handle('pickDirectory', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory'] });
    // 归一为真实路径：项目配对按 canonical(cwd) 存储，渲染层拿到别名会查表失败，
    // 误显示为继承全局配对（符号链接场景）。canonical 在目录不存在时也能安全回退。
    return result.canceled ? null : canonical(result.filePaths[0] || '') || null;
  });
}

function autoArchivePass() {
  if (!archive || !settings || !host) return;
  try {
    const alreadyArchived = new Set(archive.list());
    const keys = autoArchiveKeys({ preferences: settings.preferences(), sessions: host.index.scan(), runs: host.backend.runs(), hasPendingDialogs: key => host.backend.hasPendingDialogs(key) })
      .filter(key => !alreadyArchived.has(key));
    if (keys.length) { archive.setMany(keys, true); broadcast({ type: 'sessions-changed' }); }
  } catch { /* 单次扫描失败不影响下次定时重试 */ }
}

/** 自动删除超期归档会话：永久删除（fs.unlink，不进废纸篓）。单条失败不影响其它。 */
function autoDeletePass() {
  if (!archive || !settings || !host) return;
  try {
    const preferences = settings.preferences();
    if (!preferences.autoDeleteArchived) return;
    const sessions = host.index.scan();
    const keys = autoDeleteArchivedKeys({ preferences, entries: archive.entries(), sessions, runs: host.backend.runs(), hasPendingDialogs: key => host.backend.hasPendingDialogs(key) });
    if (!keys.length) return;
    const removed: string[] = [];
    for (const key of keys) {
      try {
        // 每条删除前重新检查索引、活跃连接与最后操作时间，避免扫描期间变动导致误删。
        const currentEntries = archive.entries();
        const currentSessions = host.index.scan();
        const currentPreferences = settings.preferences();
        if (!autoDeleteArchivedKeys({ preferences: currentPreferences, entries: currentEntries, sessions: currentSessions,
          runs: host.backend.runs(), hasPendingDialogs: k => host.backend.hasPendingDialogs(k) }).includes(key)) continue;
        const session = currentSessions.find(s => s.key === key)!;
        if (!session.path.endsWith('.jsonl') || fileKey(session.path) !== key) throw new Error('会话文件路径校验失败');
        try { fsSync.unlinkSync(session.path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        archive.remove([key]);
        removed.push(key);
      } catch (error) {
        console.warn('[auto-delete] 删除归档会话失败，已跳过：', key, error);
      }
    }
    if (removed.length) {
      console.log(`[auto-delete] 已永久删除 ${removed.length} 个超期归档会话`);
      broadcast({ type: 'sessions-changed' });
    }
  } catch (error) { console.warn('[auto-delete] 本轮扫描失败，下次重试：', error); }
}

function archiveCleanupPass() {
  autoArchivePass(); // 先归档：新归档条目的 archivedAt 记为当前时间，不会立刻被删除
  autoDeletePass();
}

// -- window ---------------------------------------------------------------------

function createWindow(): void {
  if(!process.env.PI_SMOKE)automations?.start();
  // 语音输入（getUserMedia）无需安装权限 handler：Electron 未设置 handler 时默认放行，
  // 麦克风授权由 macOS TCC（NSMicrophoneUsageDescription）在首次使用时提示。
  // 自定义 handler 反而会把剪贴板等现有能力一并接管，得不偿失。
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'PI Desktop',
    icon: nativeImage.createFromPath(APP_ICON),
    backgroundColor: '#11141a',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 工作台内置浏览器（BrowserPanel）使用 <webview>。guest 的导航/弹窗限制见下方
      // web-contents-created 守卫；webview 本身不挂 preload，任意网页拿不到 window.localPi。
      webviewTag: true,
    },
  });

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      // macOS 应用菜单必须显式提供（含 Quit ⌘Q）：自定义模板若缺 appMenu，
      // 第一个子菜单会被当作应用菜单，⌘Q 没有加速器、按了无反应。
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      { label: 'File', submenu: process.platform === 'darwin' ? [{ role: 'close' }] : [{ role: 'quit' }] },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
          { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
          { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        ],
      },
      {
        label: 'Help',
        submenu: [
          {
            label: 'Check for Updates…',
            click: () => void updateChecker?.checkNow(),
          },
          {
            label: 'Project Repository',
            click: () => shell.openExternal('https://github.com/vastsa/PI-Desktop'),
          },
        ],
      },
    ]),
  );

  const devUrl = process.env.PI_VITE_URL;
  const entryPath = path.join(__dirname, '../renderer/index.html');
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(entryPath);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // 黑屏防护 + 留痕：2026-10-05 用户偶发「启动窗口显示 bundle 源码文本页」（黑底代码，
  // 复现=Electron 把 .js 资源当纯文本渲染），随后自愈无法取证。将渲染层异常与任何
  // 偏离 app 入口的顶层导航全部写入 ~/Library/Logs/PI Desktop/renderer.log：
  // 再发生时日志直接给出根因；跑飞的顶层导航立即拉回入口，用户无需手动 Cmd+R。
  const rendererLog = path.join(app.getPath('logs'), 'renderer.log');
  try { fsSync.mkdirSync(path.dirname(rendererLog), { recursive: true }); } catch { /* 忽略 */ }
  logLine(windowEverCreated ? `--- window recreated pid=${process.pid} dev=${Boolean(devUrl)} ---` : `--- launch pid=${process.pid} dev=${Boolean(devUrl)} ---`);
  windowEverCreated = true;
  const isAppEntry = (url: string) => (devUrl ? url.startsWith(devUrl) : url.startsWith('file://') && url.includes('renderer/index.html'));

  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    logLine(`[will-navigate blocked] ${url}`);
  });
  mainWindow.webContents.on('did-navigate', (_event, url) => {
    if (!isAppEntry(url)) {
      logLine(`[did-navigate off-entry] ${url} -> reloading entry`);
      void mainWindow?.loadFile(entryPath).catch((e) => logLine(`[entry reload failed] ${String(e)}`));
    }
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    // ERR_ABORTED(-3) 是被 will-navigate 拦截的正常回声；子 frame/资源失败与取证无关，均忽略
    if (code === -3 || !isMainFrame) return;
    logLine(`[did-fail-load] ${code} ${desc} ${url}`);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logLine(`[render-process-gone] ${JSON.stringify(details)}`);
  });
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) logLine(`[console:${level}] ${sourceId}:${line} ${message.slice(0, 500)}`);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.on('focus', () => dockBadge.clear());
}

// -- lifecycle ---------------------------------------------------------------
app.setName('PI Desktop');
// 内置浏览器（工作台 browser tab 的 <webview> guest）安全边界：
// - 仅允许 http/https 导航；file:、javascript:、data: 等协议一律拦截
//   （渲染层 normalizeUrl 先行拦截，这里兜底防页面内跳转绕过）；
// - 外链（target=_blank / window.open）一律 deny 并转交系统默认浏览器，
//   绝不新建可能带 node 权限的 Electron 窗口。
// 渲染层取证日志（模块级，所有窗口/webContents 共用）：0.1.35 换包代际窗口再现
// 「整页渲染 bundle 源码文本页」却零 will-navigate/did-navigate 痕迹——取证钩子
// 必须覆盖全部窗口与导航起点，否则 heisenbug 永远拿不到根因。首次建窗记 launch，
// 之后记 window recreated（同 pid 双 launch 行曾误导排查）。
let rendererLogPath: string | null = null;
let windowEverCreated = false;
const logLine = (msg: string) => {
  try {
    if (!rendererLogPath) { rendererLogPath = path.join(app.getPath('logs'), 'renderer.log'); fsSync.mkdirSync(path.dirname(rendererLogPath), { recursive: true }); }
    fsSync.appendFileSync(rendererLogPath, `${new Date().toISOString()} ${msg}\n`);
  } catch { /* 日志失败不影响运行 */ }
};

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') {
    // 非 webview（BrowserWindow 窗口）也留导航痕：heisenbug 复发时至少能拿到
    // 「导航到了哪、是否 main frame、渲染进程是否死亡」三件事。
    contents.on('did-start-navigation', (_e, url) => { if (!url.startsWith('devtools:')) logLine(`[nav start] type=${contents.getType()} url=${url}`); });
    contents.on('did-navigate-in-page', (_e, url) => logLine(`[nav in-page] type=${contents.getType()} url=${url}`));
    contents.on('render-process-gone', (_e, details) => logLine(`[render-gone type=${contents.getType()}] ${JSON.stringify(details)}`));
    return;
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!/^https?:\/\//i.test(url)) event.preventDefault();
  });
});
if (process.env.PI_DESKTOP_DATA_DIR) app.setPath('userData', path.resolve(process.env.PI_DESKTOP_DATA_DIR));
// One scheduler per data directory; opening the app again focuses the existing window.
let primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) {
  // 自动更新换包重启的时序：新实例可能早于旧实例完全退出。未拿到锁时小间隔重试，
  // 8s 内拿到则照常启动；超时才放弃（维持旧的单实例语义退出）。
  const lockRetry = setInterval(() => {
    primaryInstance = app.requestSingleInstanceLock();
    if (primaryInstance) clearInterval(lockRetry);
  }, 500);
  setTimeout(() => { if (!primaryInstance) { clearInterval(lockRetry); app.quit(); } }, 8_000);
}
app.on('second-instance',()=>{if(mainWindow&&!mainWindow.isDestroyed()){if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();}else if(host)createWindow();});
// 主进程 event-loop 阻塞监控：5s 窗口内 max>400ms 落盘（与 IPC 计时互补：
// 非 IPC 的同步长任务（fs 同步/大计算）只有它能看见）。
// 单位陷阱：monitorEventLoopDelay 的 max 是**纳秒**。旧写法拿它直接和 400 比，
// 于是每个 5s 窗口都必然命中（哪怕只阻塞了几十 ms），日志既淹没有价值的尖峰，
// 也让人误读成「每 5 秒卡一次」。阈值必须换算成纳秒再比。
const EVENT_LOOP_BLOCK_NS = 400 * 1e6;
const __eld = monitorEventLoopDelay({ resolution: 20 });
__eld.enable();
setInterval(() => {
  if (__eld.max > EVENT_LOOP_BLOCK_NS) {
    try { fsSync.appendFileSync(nodePath.join(nodeOs.homedir(), 'Library', 'Logs', 'PI Desktop', 'main-perf.log'), `${new Date().toISOString()} event-loop 阻塞 ${(__eld.max / 1e6).toFixed(0)}ms\n`); } catch { /* ignore */ }
  }
  __eld.reset();
}, 5000).unref();

void app.whenReady().then(async () => {
  if(!primaryInstance)return;
  // 启动恢复：上次启用了隧道 → 自动补启 LAN 并重连 relay，重启后无需手动再点。
  // 冒烟测试不恢复（CI 不应外连真实 relay）；失败不阻断启动。
  if (!process.env.PI_SMOKE && !process.env.PI_SMOKE_SETTINGS && !process.env.PI_SMOKE_REMOTE) {
    void tunnel.startup().catch(e => console.error('[tunnel] startup failed:', e));
  }
  const policy = app.isPackaged ? path.join(process.resourcesPath, 'desktop-policy/index.mjs') : path.join(app.getAppPath(), 'extensions/desktop-policy/index.mjs');
  host = new PiHost(app.getPath('userData'), policy, broadcast, process.env.PI_SMOKE_SETTINGS ? path.join(app.getPath('userData'), 'shared-skills') : undefined, app.getVersion());
  // 内置资源：办公技能（pptx/docx/xlsx/pdf）+ 提示词模板（/周报、/报错定位等，
  // 同步进 <agentDir>/prompts 被 pi 转成斜杠命令）。打包取 extraResources，dev 取仓库 resources。
  // 必须在 PiHost 构造之后：environment（含 agentDir 偏好覆盖）在构造期急切解析。
  const builtinResourcesSource = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  try {
    const skills = syncBuiltinSkills(host.environment.agentDir, path.join(builtinResourcesSource, 'builtin-skills'));
    if (skills.synced.length || skills.removed.length) console.log('[builtin-resources] skills:', skills.synced.join(', ') || skills.removed.join(', '));
  } catch (e) { console.warn('[builtin-resources] skills sync failed:', e); }
  try {
    const prompts = syncBuiltinPrompts(host.environment.agentDir, path.join(builtinResourcesSource, 'builtin-prompts'));
    if (prompts.synced.length || prompts.removed.length) console.log('[builtin-resources] prompts:', prompts.synced.join(', ') || prompts.removed.join(', '));
  } catch (e) { console.warn('[builtin-resources] prompts sync failed:', e); }
  settings = new SettingsService(host, app.getPath('userData'), path.dirname(policy));
  // 记忆衔接：launch 时现取 memoryAssist 开关与生效记忆插件目录（desktop-memory 扩展由此注入）。
  host.backend.memoryOptions = () => ({
    enabled: settings.preferences().memoryAssist === true,
    dir: builtinMemoryDir(host.environment.agentDir),
  });
  // 本地 Antigravity 子代理：开关现取；权限请求转成桌面审批卡片，用户选择后回桥。
  host.backend.agyOptions = () => ({
    enabled: settings.preferences().agySubagents === true,
    fallbackAgent: 'worker',
  });
  host.backend.agyApproval = (request) => new Promise<'allow' | 'deny'>((resolve) => {
    if (!mainWindow || mainWindow.isDestroyed()) { resolve('deny'); return; }
    const timer = setTimeout(() => { agyApprovals.delete(request.id); resolve('deny'); }, 120000);
    agyApprovals.set(request.id, (decision) => { clearTimeout(timer); agyApprovals.delete(request.id); resolve(decision); });
    mainWindow.webContents.send('local-pi:agy-approval', request);
  });
  automations = new AutomationService(path.join(app.getPath('userData'),'automations.json'),()=>host.backend,()=>host.index,()=>{
    if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('local-pi:automations-changed');
  });
  host.backend.automations = automations; // desktop_schedule 工具的调度通道
  // desktop_handoff 跨会话交接：目标会话记忆的访问模式从桌面偏好取（重连时沿用）。
  host.backend.handoff = new HandoffService({
    index: host.index,
    archivedKeys: () => archive.list(),
    backend: host.backend,
    rememberedMode: key => settings.preferences().sessionAccessModes?.[key],
  });
  // 编辑重发 fork 后把用户对原条目的改名迁移到延续条目（复制不删：renderer 内存副本会整体回写）。
  host.backend.onContinuation = (fromKey, toKey) => {
    const prefs = settings.preferences();
    const renamed = prefs.sessionRenames?.[fromKey];
    if (renamed && !prefs.sessionRenames?.[toKey]) settings.savePreferences({ sessionRenames: { ...prefs.sessionRenames, [toKey]: renamed } });
  };
  registerIpc();
  // P0-1/P1-5：窗口创建不再压在索引就绪之后。冷扫（真实数据集实测 6.7s/1.1GB）期间
  // 渲染层用加载态承担首屏；更关键的是 worker 启动失败（打包丢 entry/冷扫期 OOM）时，
  // 旧写法 await host.ready() 永久挂起 → 应用只有 dock 图标、永不建窗、无任何提示。
  // ready() 现保证必 settle（P0-1 waiter 列表），这里只做「就绪后补广播」：镜像就绪后
  // 已加载的侧栏拉到真实列表（客户端首个快照也经 changed → sessions-changed，这里幂等兜底）。
  void host.ready().then(() => broadcast({ type: 'sessions-changed' })).catch(() => undefined);
  // 更新检查不跑 smoke：smoke 快速退出，无需网络请求。状态推送进 registerIpc 里注册的回调闭包。
  if (!process.env.PI_SMOKE) {
    updateChecker = startUpdateChecker({
      currentVersion: app.getVersion(),
      onStatus: status => {
        updateUrl = status.available ? status.url : undefined;
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('local-pi:update-status', status satisfies UpdateStatus);
      },
    });
  }
  if(!process.env.PI_SMOKE)automations.start();
  // 上次更新中断残留的旧 bundle 兜底清理（正常换包已自删；延迟避让启动 IO）。
  // 同时清掉历史版本留在 bundle 父目录里的 `.pi-update-work-*` 暂存残渣。
  if (!process.env.PI_SMOKE) setTimeout(() => {
    const bundlePath = path.resolve(app.getPath('exe'), '..', '..', '..');
    cleanupOldBundle(bundlePath);
    cleanupSwapResidue(bundlePath);
  }, 10_000).unref();
  setTimeout(archiveCleanupPass, 15_000).unref(); // 启动后先扫一次
  setInterval(archiveCleanupPass, 30 * 60 * 1000).unref(); // 每 30 分钟定时扫描
  // resume a configured two-way bot。此前 .catch(() => undefined) 把启动期
  // 失败（host 未就绪等）静默吞掉且无重试——通道永久不启动、日志零条。
  // 现在：失败打日志，并挂一个延迟补启动（host 此时必已就绪）。
  void imBot.syncTransport().catch(e => console.error('[im-bot] 启动失败：', (e as Error)?.message ?? e));
  // Dev mode runs from the default Electron bundle, so the Dock/⌘Tab icon must
  // be set explicitly; a packaged build takes the icon from icon.icns instead.
  if (process.platform === 'darwin' && app.dock) {
    const dockIcon = nativeImage.createFromPath(APP_ICON);
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
  }
  if (process.env.PI_SMOKE === '1') {
    // smoke 日志断言会话数：保持旧行为等首个快照（P0-1 修复后 ready() 必 settle，不会永久挂起）。
    await host.ready();
    console.log('[smoke] pi host booted; version:', host.environment.version, 'sessions:', host.index.scan().length);
    host.dispose(); app.exit(0); return;
  }
  createWindow();
  if (process.env.PI_SMOKE === '2') {
    const win = mainWindow!;
    win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) console.error('[renderer]', message); });
    win.webContents.on('did-fail-load', (_e, code, desc) => { console.error(code, desc); app.exit(1); });
    win.webContents.on('did-finish-load', async () => {
      try {
        await new Promise(resolve => setTimeout(resolve, 1200));
        if (process.env.PI_SMOKE_CLICK) {
          for (const selector of process.env.PI_SMOKE_CLICK.split('||')) {
            await win.webContents.executeJavaScript(
              `document.querySelector(${JSON.stringify(selector)})?.click(); true`,
            );
            await new Promise(resolve => setTimeout(resolve, 600));
          }
        }
        if (process.env.PI_SMOKE_SETTINGS === '1') {
          const { settingsSmoke } = await import('./pi/settings-smoke');
          console.log('[settings-smoke]', JSON.stringify(await settingsSmoke(win, process.env.PI_SMOKE_OUTPUT || path.join(app.getPath('userData'), 'settings-smoke'))));
        }
        if (process.env.PI_SMOKE_EXECUTION === '1') {
          const { executionSmoke } = await import('./pi/execution-smoke');
          console.log('[execution-smoke]', JSON.stringify(await executionSmoke(win, process.env.PI_SMOKE_OUTPUT || path.join(app.getPath('userData'), 'execution-smoke'))));
        }
        const result = await win.webContents.executeJavaScript(`(() => {
          const back = document.querySelector('.pi-settings__back');
          const r = back && back.getBoundingClientRect();
          const send = document.querySelector('.pi-composer__send');
          const ss = send && getComputedStyle(send);
          const scard = document.querySelector('.pi-shortcuts');
          return { title: document.title, ready: !!document.querySelector('[data-pi-ready]'), text: document.body.innerText.slice(0, 1400),
            backRect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
            send: ss ? { radius: ss.borderRadius, w: ss.width, h: ss.height, bg: ss.backgroundColor, disabled: send.disabled } : null,
            pills: [...document.querySelectorAll('.pi-composer__pill')].map(p => p.textContent.trim()).slice(0, 6),
            shortcuts: scard ? {
              rows: scard.querySelectorAll('tbody tr').length,
              headers: [...scard.querySelectorAll('th')].map(th => th.textContent.trim()),
              firstKeys: [...scard.querySelectorAll('tbody tr')][0] ? [...(scard.querySelectorAll('tbody tr')[0].querySelectorAll('.pi-kbd'))].map(k => k.textContent) : [],
              footButtons: [...scard.querySelectorAll('.pi-shortcuts__foot button, .pi-shortcuts__ops button')].length
            } : null,
            bot: (() => {
              const form = document.querySelector('.pi-providerform');
              return {
                channels: [...document.querySelectorAll('.pi-remote__channelname')].map(c => c.textContent.trim()),
                formFields: form ? [...form.querySelectorAll('label > span')].map(l => l.textContent.trim()) : [],
                hasTwoWay: !!document.querySelector('.pi-remote__channel--on'),
              };
            })(),
            inlineEdit: 'disabled-probe' };
        })()`);
        console.log('[smoke2]', JSON.stringify(result));
        if (process.env.PI_SMOKE_SCREENSHOT) {
          const fs = await import('node:fs');
          fs.writeFileSync(process.env.PI_SMOKE_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        }
        if (process.env.PI_SMOKE_REMOTE) {
          const status = await remote.start(Number(process.env.PI_SMOKE_REMOTE) || 0);
          console.log('[remote]', JSON.stringify(status));
          await new Promise(resolve => setTimeout(resolve, 12000)); // keep the viewer reachable for curl checks
        }
        host.dispose(); app.exit(result.ready ? 0 : 1);
      } catch (err) { console.error(err); host.dispose(); app.exit(1); }
    });
    setTimeout(() => { host.dispose(); app.exit(1); }, process.env.PI_SMOKE_SETTINGS || process.env.PI_SMOKE_REMOTE ? 60000 : 20000).unref();
  }
  app.on('activate', () => { dockBadge.clear(); if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('before-quit', () => {
  automations?.dispose();
  meetings?.dispose();
  host?.dispose();
  terminals?.dispose();
  updateChecker?.dispose();
  void remote.stop();
  void tunnel.stop();
  void imBot.stopTransport();
});
app.on('window-all-closed', () => { host?.accounts.dispose(); automations?.suspend(); host?.backend.dispose(); if (process.platform !== 'darwin') app.quit(); });
