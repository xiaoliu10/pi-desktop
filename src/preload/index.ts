import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { PiApi, UserChoice } from '../shared/api';
import type { AppEvent } from '../shared/types';

/**
 * Typed, minimal bridge. The renderer sees `window.pi` and nothing else —
 * no Node integration, no remote content.
 */

const api: PiApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),

  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),
  listDir: (dir) => ipcRenderer.invoke('fs:listDir', dir),

  listProjects: () => ipcRenderer.invoke('projects:list'),
  addProject: (p) => ipcRenderer.invoke('projects:add', p),
  removeProject: (id) => ipcRenderer.invoke('projects:remove', id),

  listSessions: (projectId) => ipcRenderer.invoke('sessions:list', projectId),
  createSession: (projectId, opts) => ipcRenderer.invoke('sessions:create', projectId, opts),
  loadSession: (projectId, sessionId) => ipcRenderer.invoke('sessions:load', projectId, sessionId),
  updateSession: (projectId, sessionId, patch) => ipcRenderer.invoke('sessions:update', projectId, sessionId, patch),
  approvePlan: (projectId, sessionId) => ipcRenderer.invoke('sessions:approvePlan', projectId, sessionId),
  deleteSession: (projectId, sessionId) => ipcRenderer.invoke('sessions:delete', projectId, sessionId),
  sessionChanges: (projectId, sessionId) => ipcRenderer.invoke('sessions:changes', projectId, sessionId),

  sendPrompt: (sessionId, text) => ipcRenderer.invoke('agent:send', sessionId, text),
  interrupt: (sessionId) => ipcRenderer.invoke('agent:interrupt', sessionId),
  status: (sessionId) => ipcRenderer.invoke('agent:status', sessionId),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  listProviders: () => ipcRenderer.invoke('providers:list'),
  saveProvider: (input) => ipcRenderer.invoke('providers:save', input),
  deleteProvider: (id) => ipcRenderer.invoke('providers:delete', id),

  respondPermission: (requestId, choice: UserChoice) => ipcRenderer.invoke('permission:respond', requestId, choice),

  onEvent: (cb) => {
    const handler = (_e: IpcRendererEvent, event: AppEvent) => cb(event);
    ipcRenderer.on('pi:event', handler);
    return () => ipcRenderer.off('pi:event', handler);
  },
};

contextBridge.exposeInMainWorld('pi', api);

// pi-backed desktop API. Legacy bridge remains for source compatibility only.
import type { LocalPiApi, PiEvent, UpdateStatus } from '../shared/pi';
import type { TerminalDataEvent, TerminalExitEvent } from '../shared/terminal';
const invoke = (name: string, ...args: unknown[]) => ipcRenderer.invoke(`local-pi:${name}`, ...args);
const localPi: LocalPiApi = {
  projectReveal: cwd => invoke('projectReveal',cwd), projectWorktree: value => invoke('projectWorktree',value), projectArchive: cwd => invoke('projectArchive',cwd),
  archivedSessions: () => invoke('archivedSessions'), setSessionArchived: (key, archived) => invoke('setSessionArchived', key, archived),
  deleteArchivedSession: key => invoke('deleteArchivedSession', key),
  composerSkills: cwd => invoke('composerSkills', cwd),
  voiceConfig: () => invoke('voiceConfig'),
  voiceSaveModel: input => invoke('voiceSaveModel', input),
  voiceRemoveModel: id => invoke('voiceRemoveModel', id),
  voiceSetActive: id => invoke('voiceSetActive', id),
  voiceTranscribe: (bytes, mime) => invoke('voiceTranscribe', bytes, mime),
  meetingList: () => invoke('meetingList'),
  meetingCreate: input => invoke('meetingCreate', input),
  meetingGet: id => invoke('meetingGet', id),
  meetingPause: id => invoke('meetingPause', id),
  meetingResume: id => invoke('meetingResume', id),
  meetingStop: id => invoke('meetingStop', id),
  meetingAppendSegment: (id, clientSegmentId, bytes, meta) => invoke('meetingAppendSegment', id, clientSegmentId, bytes, meta),
  meetingRetrySegment: (id, segmentId) => invoke('meetingRetrySegment', id, segmentId),
  meetingGenerateMinutes: (id, input) => invoke('meetingGenerateMinutes', id, input),
  meetingMinutesText: id => invoke('meetingMinutesText', id),
  meetingExport: id => invoke('meetingExport', id),
  meetingDelete: id => invoke('meetingDelete', id),
  onMeetingChanged: listener => { const fn = (_e: IpcRendererEvent, value: import('../shared/meeting').Meeting) => listener(value); ipcRenderer.on('local-pi:meeting-changed', fn); return () => ipcRenderer.removeListener('local-pi:meeting-changed', fn); },
  projectFiles: cwd => invoke('projectFiles', cwd), projectContext: (cwd, relative) => invoke('projectContext', cwd, relative),
  automationSnapshot: () => invoke('automationSnapshot'),
  automationSaveTask: input => invoke('automationSaveTask',input), automationDeleteTask:id=>invoke('automationDeleteTask',id),
  automationToggle:id=>invoke('automationToggle',id), automationRunTask:id=>invoke('automationRunTask',id),
  automationSaveWorkflow:input=>invoke('automationSaveWorkflow',input), automationDeleteWorkflow:id=>invoke('automationDeleteWorkflow',id),
  automationRunWorkflow:input=>invoke('automationRunWorkflow',input), automationStop:id=>invoke('automationStop',id),
  automationExport:id=>invoke('automationExport',id), automationImport:()=>invoke('automationImport'),
  onAutomationChanged:listener=>{ipcRenderer.on('local-pi:automations-changed',listener);return()=>ipcRenderer.removeListener('local-pi:automations-changed',listener);},
  importAttachments: files => invoke('importAttachments', files), clipboardAttachments: () => invoke('clipboardAttachments'), downloadImage: (name, dataUrl) => invoke('downloadImage', name, dataUrl),
  pickDocuments: () => invoke('pickDocuments'), projectBranch: cwd => invoke('projectBranch', cwd),
  thinking: (key, level) => invoke('thinking', key, level),
  settingsSnapshot: cwd => invoke('settingsSnapshot', cwd),
  saveDesktopSettings: patch => invoke('saveDesktopSettings', patch), saveAiSettings: value => invoke('saveAiSettings', value), setCodemode: enabled => invoke('setCodemode', enabled),
  resourceRead: (id, cwd) => invoke('resourceRead', id, cwd), resourceSave: input => invoke('resourceSave', input),
  resourceCreate: input => invoke('resourceCreate', input), resourceToggle: (id, enabled, cwd) => invoke('resourceToggle', id, enabled, cwd),
  revealResource: (id, cwd) => invoke('revealResource', id, cwd), mcpSave: input => invoke('mcpSave', input),
  mcpTest: (id, cwd) => invoke('mcpTest', id, cwd), mcpConfig: (id, cwd) => invoke('mcpConfig', id, cwd), projectSave: value => invoke('projectSave', value),
  importSession: () => invoke('importSession'), runSubagent: (id, cwd, task, parentKey) => invoke('runSubagent', id, cwd, task, parentKey),
  environment: () => invoke('environment'), configure: value => invoke('configure', value),
  refreshEnvironment: () => invoke('refreshEnvironment'), upgradeLocalPi: () => invoke('upgradeLocalPi'),
  resolveSession: key => invoke('resolveSession', key),
  sessions: () => invoke('sessions'), history: (key, leaf, opts) => invoke('history', key, leaf, opts), searchSession: (key, query, opts) => invoke('searchSession', key, query, opts), sessionOutline: key => invoke('sessionOutline', key),
  resources: cwd => invoke('resources', cwd), connect: input => invoke('connect', input),
  sidecarEnsure: mainKey => invoke('sidecarEnsure', mainKey), sidecarBinding: mainKey => invoke('sidecarBinding', mainKey),
  runs: () => invoke('runs'), prompt: (key, text, behavior, images, firstPrompt) => invoke('prompt', key, text, behavior, images, firstPrompt),
  stop: key => invoke('stop', key), queueEdit: (key, op) => invoke('queueEdit', key, op), close: key => invoke('close', key), refresh: key => invoke('refresh', key),
  packageList: () => invoke('packageList'), packageSearch: q => invoke('packageSearch', q),
  packageCovers: names => invoke('packageCovers', names),
  packageInstall: (source, action) => invoke('packageInstall', source, action), packageRegister: spec => invoke('packageRegister', spec),
  enableOrchestrator: (key, generation, pair) => invoke('enableOrchestrator', key, generation, pair),
  approveOrchestratorPlan: (key, task, revision, feedback) => invoke('approveOrchestratorPlan', key, task, revision, feedback),
  setAccessMode: (key, mode) => invoke('setAccessMode', key, mode),
  model: (key, provider, id, generation) => invoke('model', key, provider, id, generation),
  compact: (key, customInstructions) => invoke('compact', key, customInstructions),
  sessionReload: key => invoke('sessionReload', key),
  refreshCommands: key => invoke('refreshCommands', key),
  refreshModels: key => invoke('refreshModels', key),
  respond: (key, gen, response) => invoke('respond', key, gen, response), forkMessage: (key, entryId) => invoke('forkMessage', key, entryId), review: cwd => invoke('review', cwd), gitStatus: cwd => invoke('gitStatus', cwd), filePreview: (cwd, file) => invoke('filePreview', cwd, file),
  subagentCapabilityStatus: () => invoke('subagentCapabilityStatus'),
  recoverSubagents: (key: string, leaf?: string, pinned?: string[], knownSignature?: string) => invoke('recoverSubagents', key, leaf, pinned, knownSignature),
  subagentChildTranscript: (key: string, callId: string, childId: string) => invoke('subagentChildTranscript', key, callId, childId),
  subagentChildThinking: (key: string, callId: string, childId: string, entryId: string, blockIndex: number) => invoke('subagentChildThinking', key, callId, childId, entryId, blockIndex),
  memoryAssistStatus: (enabled: boolean, cwd?: string) => invoke('memoryAssistStatus', enabled, cwd),
  memoryList: (cwd?: string) => invoke('memoryList', cwd),
  memoryRead: (rel: string, cwd?: string) => invoke('memoryRead', rel, cwd),
  memoryOpen: (rel, cwd, appId) => invoke('memoryOpen', rel, cwd, appId),
  memoryMigrateLegacy: (rel: string) => invoke('memoryMigrateLegacy', rel),
  memoryMoveToProject: (rel: string, projectPath: string) => invoke('memoryMoveToProject', rel, projectPath),
  memoryEnableDefault: () => invoke('memoryEnableDefault'),
  cleanupSubagents: (key: string) => invoke('cleanupSubagents', key),
  modelCatalog: () => invoke('modelCatalog'),
  modelProjectDefault: (cwd) => invoke('modelProjectDefault', cwd),
  planQuota: provider => invoke('planQuota', provider),
  imageGenerate: (provider, model, prompt) => invoke('imageGenerate', provider, model, prompt),
  accountLogin: provider => invoke('accountLogin',provider),
  accountStatus: id => invoke('accountStatus',id),
  accountAnswer: (id,promptId,value) => invoke('accountAnswer',id,promptId,value),
  accountCancel: id => invoke('accountCancel',id),
  accountOpen: id => invoke('accountOpen',id),
  modelDefaultSave: input => invoke('modelDefaultSave', input),
  modelProviderSave: draft => invoke('modelProviderSave', draft),
  modelProviderAuthSave: input => invoke('modelProviderAuthSave', input),
  modelProviderRemove: id => invoke('modelProviderRemove', id),
  modelProviderFetchModels: (input: { id?: string; baseUrl?: string; apiKey?: string }) => invoke('modelProviderFetchModels', input),
  usageStats: () => invoke('usageStats'),
  remoteStart: () => invoke('remoteStart'), remoteStop: () => invoke('remoteStop'), remoteStatus: () => invoke('remoteStatus'),
  tunnelGet: () => invoke('tunnelGet'), tunnelSave: patch => invoke('tunnelSave', patch), tunnelStatus: () => invoke('tunnelStatus'), tunnelPair: () => invoke('tunnelPair'),
  workbenchConfig: () => invoke('workbenchConfig'), workbenchStatus: () => invoke('workbenchStatus'), workbenchNotifications: () => invoke('workbenchNotifications'),
  workbenchConfigure: patch => invoke('workbenchConfigure', patch), workbenchDecide: (approvalId, decision, reason) => invoke('workbenchDecide', approvalId, decision, reason),
  onWorkbenchStatus: listener => { const fn = (_e: IpcRendererEvent, value: import('../shared/workbench').WorkbenchStatus) => listener(value); ipcRenderer.on('local-pi:workbench-status', fn); return () => ipcRenderer.removeListener('local-pi:workbench-status', fn); },
  onWorkbenchNotifications: listener => { const fn = (_e: IpcRendererEvent, value: import('../shared/workbench').WorkbenchNotification[]) => listener(value); ipcRenderer.on('local-pi:workbench-notifications', fn); return () => ipcRenderer.removeListener('local-pi:workbench-notifications', fn); },
  imConfig: () => invoke('imConfig'), imSave: patch => invoke('imSave', patch), imTest: () => invoke('imTest'),
  // 钉钉一键配置：必须走 invoke helper（自动加 local-pi: 前缀）。曾用裸 ipcRenderer.invoke
  // 导致通道名错配（main 注册的是 local-pi:dingtalkRegister:*），点「一键配置」必报 No handler。
  dingtalkRegister: {
    start: () => invoke('dingtalkRegister:start') as Promise<{ url: string; deviceCode: string; userCode: string; intervalMs: number; expireInMs: number }>,
    poll: (deviceCode: string) => invoke('dingtalkRegister:poll', deviceCode) as Promise<{ done: boolean; status: 'waiting' | 'success' | 'fail' | 'expired'; clientId?: string; clientSecret?: string; error?: string }>,
  },
  pickDirectory: () => invoke('pickDirectory'),
  revealPath: p => invoke('revealPath', p),
  openLocalFile: (p: string) => invoke('openLocalFile', p),
  externalApps: () => invoke('externalApps'), openWith: (cwd, appId) => invoke('openWith', cwd, appId),
  terminalCreate: input => invoke('terminalCreate', input),
  terminalWrite: (id, data) => invoke('terminalWrite', id, data),
  terminalResize: (id, cols, rows) => invoke('terminalResize', id, cols, rows),
  terminalKill: id => invoke('terminalKill', id),
  onTerminalData: listener => { const handler = (_e: IpcRendererEvent, event: TerminalDataEvent) => listener(event); ipcRenderer.on('local-pi:terminalData', handler); return () => ipcRenderer.removeListener('local-pi:terminalData', handler); },
  onTerminalExit: listener => { const handler = (_e: IpcRendererEvent, event: TerminalExitEvent) => listener(event); ipcRenderer.on('local-pi:terminalExit', handler); return () => ipcRenderer.removeListener('local-pi:terminalExit', handler); },
  onEvent: callback => { const listener = (_e: IpcRendererEvent, value: PiEvent) => callback(value); ipcRenderer.on('local-pi:event', listener); return () => ipcRenderer.off('local-pi:event', listener); },
  updateStatus: () => invoke('updateStatus'),
  updateApply: () => invoke('updateApply'),
  updateOpen: () => invoke('updateOpen'),
  onUpdateStatus: callback => { const listener = (_e: IpcRendererEvent, value: UpdateStatus) => callback(value); ipcRenderer.on('local-pi:update-status', listener); return () => ipcRenderer.off('local-pi:update-status', listener); },
};
contextBridge.exposeInMainWorld('localPi', localPi);
