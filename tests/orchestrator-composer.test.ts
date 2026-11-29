import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalPiApi } from '../src/shared/pi';
import { usePiStore, preferredOrchestratorPair } from '../src/renderer/pi/adapter';

const pair = {
  planner: { provider: 'one', modelId: 'same', thinkingLevel: 'low' },
  executor: { provider: 'two', modelId: 'same', thinkingLevel: 'high' }, reworkLimit: 1,
};
const preferences = { behavior: 'followUp', permission: 'ask', shortcuts: {}, projects: [], defaultThinkingLevel: 'high', orchestratorPair: pair };
const run = { key: 'session', cwd: '/a', generation: 'g', file: '/f', status: 'idle', models: [], commands: [], pending: 0 };
const api = {
  saveDesktopSettings: vi.fn(async () => {}), connect: vi.fn(async (_input: Parameters<LocalPiApi['connect']>[0]) => run),
  enableOrchestrator: vi.fn(async () => ({ ...run, orchestratorPair: pair })),
  model: vi.fn(async () => {}), thinking: vi.fn(async () => {}), prompt: vi.fn(async () => 'started'),
  history: vi.fn(async () => ({ branch: [], leaves: [] })), recoverSubagents: vi.fn(async () => []),
  approveOrchestratorPlan: vi.fn(async () => {}), setAccessMode: vi.fn(async () => run),
};
const st = usePiStore.getState;
const update = (patch: Record<string, unknown>) => usePiStore.setState(patch as never);


describe('Orchestrator composer mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', { localPi: api, dispatchEvent: () => true });
    update({ desktopPreferences: preferences, draftCwd: '/a', selectedKey: null, runs: [], draftModels: {},
      connecting: false, changingAccessMode: false, sends: [], draftText: '', contextItems: [],
      env: { supported: true }, view: 'home', draftAccessMode: undefined, previousExecutionMode: undefined });
  });

  it('resolves a project pair once the IPC boundary hands it the canonical project path', () => {
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'symlink-real-')));
    // 渲染层不做文件系统解析：pickDirectory/projectSave 在主进程已把别名归一成 canonical。
    const prefs = { orchestratorProjectPairs: { [real]: pair } };
    expect(preferredOrchestratorPair(prefs, real)).toEqual(pair);
    expect(preferredOrchestratorPair(prefs, undefined)).toBeUndefined();
  });

  it('connects a remembered draft with the exact pair and preserves explicit plan approval', async () => {
    update({ desktopPreferences: { ...preferences, orchestratorDraftModes: { 'home:/a': true } },
      draftModels: { 'home:/a': 'other/ordinary' }, draftAccessMode: 'plan', previousExecutionMode: 'ask' });
    st().send('first');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalledTimes(1));
    expect(api.connect).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/a', permission: 'plan', executionMode: 'ask', orchestrator: pair }));
    expect(api.model).not.toHaveBeenCalled();
    expect(api.thinking).not.toHaveBeenCalled();
  });

  it('uses the personal pair for both a new project conversation and an existing session', async () => {
    const personal = { ...pair, planner: { provider: 'personal', modelId: 'planner' }, executor: { provider: 'personal', modelId: 'executor' } };
    update({ desktopPreferences: { ...preferences, orchestratorProjectPairs: { '/a': personal }, orchestratorDraftModes: { 'home:/a': true } } });
    st().send('first');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalled());
    expect(api.connect.mock.calls[0][0].orchestrator).toEqual(personal);
    update({ selectedKey: run.key, runs: [run], draftCwd: '/work' });
    st().pickModel('orchestrator');
    await vi.waitFor(() => expect(api.enableOrchestrator).toHaveBeenCalledWith(run.key, run.generation, personal));
  });

  it('saves the mode per draft, and ordinary selection disables only its own mode', async () => {
    update({ desktopPreferences: { ...preferences, orchestratorDraftModes: { 'home:/b': true } } });
    st().pickModel('orchestrator');
    expect(api.saveDesktopSettings).toHaveBeenCalledWith({ orchestratorDraftModes: { 'home:/a': true, 'home:/b': true } });
    st().pickModel('ordinary/model/with/slash');
    expect(st().desktopPreferences?.orchestratorDraftModes?.['home:/a']).toBeFalsy();
    expect(st().desktopPreferences?.orchestratorDraftModes?.['home:/b']).toBe(true);
    st().send('plain');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalledTimes(1));
    expect(api.connect.mock.calls[0][0]).not.toHaveProperty('orchestrator');
    expect(api.model).toHaveBeenCalledWith('session', 'ordinary', 'model/with/slash');
    expect(api.thinking).toHaveBeenCalledWith('session', 'high');
  });

  it('a stale preference without a pair opens settings and preserves the unsent draft', () => {
    update({ desktopPreferences: { ...preferences, orchestratorPair: undefined, orchestratorDraftModes: { 'home:/a': true } } });
    st().send('keep me');
    expect(st().view).toBe('settings');
    expect(st().draftText).toBe('keep me');
    expect(api.connect).not.toHaveBeenCalled();
  });

  it('resuming an ordinary session never inherits its workspace draft mode', async () => {
    update({ selectedKey: 'history', desktopPreferences: { ...preferences, orchestratorDraftModes: { 'home:/a': true } } });
    st().send('resume');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalledTimes(1));
    expect(api.connect).toHaveBeenCalledWith(expect.objectContaining({ sourceKey: 'history' }));
    expect(api.connect.mock.calls[0][0]).not.toHaveProperty('orchestrator');
    expect(api.model).not.toHaveBeenCalled();
  });

  it('enables a paired model on the selected idle session without sending or changing project preferences', async () => {
    update({selectedKey:run.key, runs:[run], draftText:'keep this'});
    st().pickModel('orchestrator');
    await vi.waitFor(() => expect(api.enableOrchestrator).toHaveBeenCalledWith(run.key, run.generation, pair));
    expect(api.prompt).not.toHaveBeenCalled();
    expect(api.saveDesktopSettings).not.toHaveBeenCalled();
    expect(st().draftText).toBe('keep this');
  });

  it('reconnects a selected history before enabling its pair', async () => {
    update({view:'chat', selectedKey:'history', runs:[], draftText:'draft'});
    st().pickModel('orchestrator');
    await vi.waitFor(() => expect(api.enableOrchestrator).toHaveBeenCalledWith(run.key, run.generation, pair));
    expect(st().selectedKey).toBe(run.key);
    expect(st().draftText).toBe('draft');
    expect(api.connect).toHaveBeenCalledWith({sourceKey:'history',trustProject:false,permission:'ask'});
    expect(api.prompt).not.toHaveBeenCalled();
    expect(api.saveDesktopSettings).not.toHaveBeenCalled();
  });

  it.each([{status:'running'}, {planReady:true}, {pending:1}])('keeps an occupied ordinary session on its model', busy => {
    update({selectedKey:run.key, runs:[{...run,...busy}]});
    st().pickModel('orchestrator');
    expect(api.enableOrchestrator).not.toHaveBeenCalled();
    expect(api.connect).not.toHaveBeenCalled();
  });

  it.each(['done', 'blocked', 'cancelled'])('can leave an idle paired session after %s', phase => {
    update({ selectedKey: run.key, runs: [{ ...run, orchestratorPair: pair, orchestrator: { phase } }] });
    st().pickModel('ordinary/next');
    expect(api.model).toHaveBeenCalledWith(run.key, 'ordinary', 'next');
    expect(api.saveDesktopSettings).not.toHaveBeenCalled();
  });

  it('a paired run holds its role model and approves only the current task and revision', () => {
    update({ selectedKey: run.key, runs: [{ ...run, accessMode: 'plan', planReady: true, orchestratorPair: pair,
      orchestrator: { taskId: 'task', phase: 'planning', planRevision: 3 } }] });
    st().pickModel('another/model');
    st().executePlan('approved detail');
    expect(api.model).not.toHaveBeenCalled();
    expect(api.approveOrchestratorPlan).toHaveBeenCalledWith(run.key, 'task', 3, 'approved detail');
    expect(api.setAccessMode).not.toHaveBeenCalled();
    expect(api.prompt).not.toHaveBeenCalled();
  });
});
