import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// secrets.ts 依赖 electron safeStorage；与 tunnel-service-save.test.ts 同款明文回退。
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b,
  },
}));

const { WorkbenchService } = await import('../../src/main/workbench/workbench-service');

const fakeTimers = () => {
  const handles = new Set<ReturnType<typeof setInterval>>();
  return {
    setInterval: ((fn: () => void) => { const h = {} as ReturnType<typeof setInterval>; handles.add(h); return h; }) as unknown as typeof setInterval,
    clearInterval: ((h: ReturnType<typeof setInterval>) => { handles.delete(h); }) as unknown as typeof clearInterval,
    pending: handles,
  };
};
const okFetch = (routes: Record<string, unknown>) => (async (url: string, init?: { method?: string; body?: string }) => {
  for (const [key, value] of Object.entries(routes)) {
    if (url.includes(key)) return { status: 200, json: async () => value };
  }
  return { status: 500, json: async () => ({}) };
}) as never;

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-svc-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('WorkbenchService', () => {
  it('缺省禁用；首次读取生成并持久化稳定 deviceId', () => {
    const dir = tmp();
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: okFetch({}) as never, timers: fakeTimers() });
    const view = svc.current();
    expect(view.enabled).toBe(false);
    expect(view.deviceId).toBeTruthy();
    // 重新构造（模拟重启）：同一文件恢复同一 deviceId
    const svc2 = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: okFetch({}) as never, timers: fakeTimers() });
    expect(svc2.current().deviceId).toBe(view.deviceId);
  });

  it('令牌加密落盘，current/status 只暴露 hasToken，不含明文', async () => {
    const dir = tmp();
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: okFetch({ '/register': { ok: true, cursor: 0 } }) as never, timers: fakeTimers() });
    const view = await svc.configure({ baseUrl: 'https://hub.example.com', token: 'sekret', deviceName: '笔记本' });
    expect(view.hasToken).toBe(true);
    expect((view as unknown as Record<string, unknown>).token).toBeUndefined();
    expect((view as unknown as Record<string, unknown>).tokenEncrypted).toBeUndefined();
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'workbench.json'), 'utf8')) as Record<string, unknown>;
    expect(raw.tokenEncrypted).toBeTruthy();
    expect(JSON.stringify(raw)).not.toContain('sekret');
  });

  it('启用后注册进入 online；停用停止轮询并转 offline', async () => {
    const dir = tmp();
    const timers = fakeTimers();
    const states: string[] = [];
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), {
      fetch: okFetch({ '/register': { ok: true, cursor: 0 }, '/inbox': { notifications: [], nextCursor: 0 } }) as never,
      timers,
      onStatus: s => states.push(s.state),
    });
    await svc.configure({ baseUrl: 'https://hub.example.com', token: 'sekret', enabled: true });
    expect(svc.status().state).toBe('online');
    expect(timers.pending.size).toBe(1);
    await svc.configure({ enabled: false });
    expect(svc.status().state).toBe('offline');
    expect(timers.pending.size).toBe(0);
    expect(states).toContain('online');
  });

  it('未配置地址/令牌时启用直接报错，不静默兜底', async () => {
    const dir = tmp();
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: okFetch({}) as never, timers: fakeTimers() });
    await expect(svc.configure({ enabled: true })).rejects.toThrow();
  });

  it('decide 透传审批决策；未启用时报错', async () => {
    const dir = tmp();
    const calls: { url: string; init?: { method?: string; body?: string } }[] = [];
    const fetchImpl = (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, init });
      if (url.includes('/register')) return { status: 200, json: async () => ({ ok: true, cursor: 0 }) };
      if (url.includes('/decide')) return { status: 200, json: async () => ({ ok: true, replayed: false }) };
      return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers: fakeTimers() });
    await expect(svc.decide('ap_1', 'approved', '同意')).rejects.toThrow();
    await svc.configure({ baseUrl: 'https://hub.example.com', token: 'sekret', enabled: true });
    const res = await svc.decide('ap_1', 'approved', '同意');
    expect(res.ok).toBe(true);
    const decideCall = calls.find(c => c.url.includes('/approvals/ap_1/decide'));
    expect(decideCall?.init?.method).toBe('POST');
    expect(JSON.parse(decideCall!.init!.body!)).toEqual({ decision: 'approved', reason: '同意' });
  });

  it('startup 仅在 enabled 时自动连接（冒烟/禁用不连）', async () => {
    const dir = tmp();
    let registers = 0;
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) { registers++; return { status: 200, json: async () => ({ ok: true, cursor: 0 }) }; }
      return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
    }) as never;
    const disabled = new WorkbenchService(path.join(dir, 'a.json'), { fetch: fetchImpl, timers: fakeTimers() });
    await disabled.startup();
    expect(registers).toBe(0);
    await disabled.configure({ baseUrl: 'https://hub.example.com', token: 'sekret', enabled: true });
    const enabled = new WorkbenchService(path.join(dir, 'a.json'), { fetch: fetchImpl, timers: fakeTimers() });
    await enabled.startup();
    expect(enabled.status().state).toBe('online');
    expect(registers).toBeGreaterThanOrEqual(2);
  });
});
