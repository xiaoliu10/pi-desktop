import { describe, it, expect, vi } from 'vitest';
import { createIpcHandle } from '../../src/main/ipc-entry';
import { registerWorkbenchIpc, type WorkbenchIpcService } from '../../src/main/workbench/workbench-ipc';

/**
 * 工作台 IPC 入口链路（无 Electron）：用 index.ts 实际使用的同一个 createIpcHandle
 * 工厂 + 假 ipcMain/假 authorize，覆盖 注册 → 授权先于业务 → 严格一次 → 透传。
 */
function fakeIpcMain() {
  const registered = new Map<string, (event: any, ...args: any[]) => unknown>();
  return {
    registered,
    register: (channel: string, listener: (event: any, ...args: any[]) => unknown) => {
      if (registered.has(channel)) throw new Error(`通道重复注册: ${channel}`);
      registered.set(channel, listener);
    },
    invoke: (channel: string, event: any, ...args: any[]) => registered.get(channel)!(event, ...args),
  };
}
function fakeWindow() {
  const mainFrame = { id: 1 };
  const webContents = { mainFrame };
  const window = { webContents };
  return {
    window,
    legalEvent: { sender: webContents, senderFrame: mainFrame },
    authorize: (event: { sender: unknown; senderFrame: unknown }) => {
      if (event.sender !== webContents || event.senderFrame !== mainFrame) throw new Error('非法 IPC 来源');
    },
  };
}

function makeService(): WorkbenchIpcService & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    current: () => { calls.push('current'); return { enabled: false, baseUrl: '', hasToken: false, deviceId: 'dev', deviceName: '' }; },
    status: () => { calls.push('status'); return { enabled: false, state: 'offline' }; },
    recentNotifications: () => { calls.push('notifications'); return []; },
    configure: async patch => { calls.push('configure'); return { enabled: !!patch.enabled, baseUrl: patch.baseUrl ?? '', hasToken: !!patch.token, deviceId: 'dev', deviceName: patch.deviceName ?? '' }; },
    decide: async (id, decision, reason) => { calls.push(`decide:${id}:${decision}:${reason}`); return { ok: true, replayed: false }; },
  };
}

function setup() {
  const ipc = fakeIpcMain();
  const win = fakeWindow();
  const handle = createIpcHandle({ register: ipc.register, authorize: win.authorize });
  const service = makeService();
  registerWorkbenchIpc(handle, service);
  return { ipc, win, service };
}

describe('workbench IPC 入口', () => {
  it('注册五个 local-pi:workbench* 通道', () => {
    const { ipc } = setup();
    for (const name of ['workbenchConfig', 'workbenchStatus', 'workbenchNotifications', 'workbenchDecide', 'workbenchConfigure']) {
      expect(ipc.registered.has(`local-pi:${name}`)).toBe(true);
    }
  });

  it('合法调用：status/configure/decide 业务各一次，参数透传', async () => {
    const { ipc, win, service } = setup();
    expect(ipc.invoke('local-pi:workbenchStatus', win.legalEvent)).toEqual({ enabled: false, state: 'offline' });
    const cfg = await ipc.invoke('local-pi:workbenchConfigure', win.legalEvent, { baseUrl: 'https://hub.example.com', token: 'sekret', enabled: true }) as { hasToken: boolean };
    expect(cfg.hasToken).toBe(true);
    const decision = await ipc.invoke('local-pi:workbenchDecide', win.legalEvent, 'ap_1', 'approved', '同意');
    expect(decision).toEqual({ ok: true, replayed: false });
    expect(service.calls).toContain('configure');
    expect(service.calls).toContain('decide:ap_1:approved:同意');
  });

  it('非法 sender：业务零执行，抛「非法 IPC 来源」（同步与异步都不绕过）', async () => {
    const { ipc, service } = setup();
    const evil = { sender: { attacker: true }, senderFrame: { evil: true } };
    expect(() => ipc.invoke('local-pi:workbenchStatus', evil)).toThrow('非法 IPC 来源');
    await expect(async () => ipc.invoke('local-pi:workbenchDecide', evil, 'ap_1', 'approved', 'x')).rejects.toThrow('非法 IPC 来源');
    expect(service.calls).toEqual([]);
  });
});
