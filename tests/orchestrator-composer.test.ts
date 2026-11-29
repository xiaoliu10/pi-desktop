import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalPiApi } from '../src/shared/pi';
import { usePiStore } from '../src/renderer/pi/adapter';

const pair = {
  planner: { provider: 'one', modelId: 'same', thinkingLevel: 'low' },
  executor: { provider: 'two', modelId: 'same', thinkingLevel: 'high' }, reworkLimit: 1,
};
const preferences = { behavior: 'followUp', permission: 'ask', shortcuts: {}, projects: [], defaultThinkingLevel: 'high', orchestratorPair: pair };
const run = { key: 'session', cwd: '/a', generation: 'g', file: '/f', status: 'idle', models: [], commands: [], pending: 0 };
const api = {
  saveDesktopSettings: vi.fn(async () => {}), connect: vi.fn(async (_input: Parameters<LocalPiApi['connect']>[0]) => run),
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

  it('connects a remembered draft with the exact pair and preserves explicit plan approval', async () => {
    update({ desktopPreferences: { ...preferences, orchestratorDraftModes: { 'home:/a': true } },
      draftModels: { 'home:/a': 'other/ordinary' }, draftAccessMode: 'plan', previousExecutionMode: 'ask' });
    st().send('first');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalledTimes(1));
    expect(api.connect).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/a', permission: 'plan', executionMode: 'ask', orchestrator: pair }));
    expect(api.model).not.toHaveBeenCalled();
    expect(api.thinking).not.toHaveBeenCalled();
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
    st().pickModel('orchestrator');
    st().send('resume');
    await vi.waitFor(() => expect(api.prompt).toHaveBeenCalledTimes(1));
    expect(api.connect).toHaveBeenCalledWith(expect.objectContaining({ sourceKey: 'history' }));
    expect(api.connect.mock.calls[0][0]).not.toHaveProperty('orchestrator');
    expect(api.model).not.toHaveBeenCalled();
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
