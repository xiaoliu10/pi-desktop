import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 审查 findings P1-1 / P2-1 / P2-2 / P2-8 的回归（源自 code-reviewer 运行探针 A–E，
// /tmp/wb-probe/race.test.ts + cursor.test.ts，修复前全部红）。
// 核心约束：configure/startup/dispose 重建 client 时，旧 client 不得复活定时器、
// 不得用旧地址/旧令牌继续轮询、不得污染新 client 状态；游标按服务端命名空间隔离。
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b,
  },
}));
const { WorkbenchService } = await import('../../src/main/workbench/workbench-service');

/** 可手动触发的 fake timers：pending 映射 handle→回调，测试显式驱动轮询。 */
const fakeTimers = () => {
  const handles = new Map<object, () => void>();
  return {
    setInterval: ((fn: () => void) => { const h = {}; handles.set(h, fn); return h; }) as unknown as typeof setInterval,
    clearInterval: ((h: object) => { handles.delete(h); }) as unknown as typeof clearInterval,
    pending: handles,
  };
};
const deferred = <T>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
type Res = { status: number; json(): Promise<unknown> };
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-life-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const settle = () => new Promise(r => setTimeout(r, 20));

describe('P1-1 服务层代际守卫', () => {
  it('A: configure 后旧 client 的 inflight poll 收 404 不得复活定时器/旧地址注册', async () => {
    const dir = tmp();
    const timers = fakeTimers();
    const oldInbox = deferred<Res>();
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      if (url.includes('old.example.com') && url.includes('/inbox')) return oldInbox.promise;
      return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers });
    await svc.configure({ baseUrl: 'https://old.example.com', token: 't1', enabled: true });
    expect(timers.pending.size).toBe(1);
    [...timers.pending.values()][0]!(); // 旧 client inflight poll 挂起
    await svc.configure({ baseUrl: 'https://new.example.com', token: 't2', enabled: true });
    expect(timers.pending.size).toBe(1);
    const urlsBefore = urls.length;
    oldInbox.resolve({ status: 404, json: async () => ({}) });
    await settle();
    expect(timers.pending.size, '旧 client 不得复活定时器').toBe(1);
    // 核心库 stop() 的 best-effort 离线心跳允许发往旧地址（已知行为，有测试钉住）；
    // 禁止的是旧 client 重新注册/继续拉取（复活轮询）。
    const revived = urls.slice(urlsBefore).filter(u => u.includes('old.example.com') && !u.includes('/heartbeat'));
    expect(revived, '切换后旧服务端不得再收到注册/拉取请求').toEqual([]);
  });

  it('B: startup 注册挂起时 configure → 旧 start 完成后不得出现第二个定时器', async () => {
    const dir = tmp();
    const cfgPath = path.join(dir, 'workbench.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ enabled: true, baseUrl: 'https://old.example.com', tokenEncrypted: 'plain:' + Buffer.from('t1').toString('base64'), deviceId: 'dev-1', deviceName: 'n' }));
    const timers = fakeTimers();
    const oldRegister = deferred<Res>();
    const fetchImpl = (async (url: string, init?: { body?: string }) => {
      if (url.includes('/register') && !String(init?.body ?? '').includes('renamed')) return oldRegister.promise;
      return { status: 200, json: async () => ({ cursor: 0, notifications: [], nextCursor: 0 }) };
    }) as never;
    const svc = new WorkbenchService(cfgPath, { fetch: fetchImpl, timers });
    const startupP = svc.startup(); // 注册挂起中
    await svc.configure({ deviceName: 'renamed' });
    expect(timers.pending.size).toBe(1);
    oldRegister.resolve({ status: 200, json: async () => ({ cursor: 0 }) });
    await startupP;
    await settle();
    expect(timers.pending.size, '旧 start 迟到完成不得双轮询').toBe(1);
  });

  it('C: 旧 client 迟到失败不得污染新 client 的 status.error', async () => {
    const dir = tmp();
    const timers = fakeTimers();
    const oldInbox = deferred<Res>();
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      if (url.includes('old.example.com') && url.includes('/inbox')) return oldInbox.promise;
      return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers });
    await svc.configure({ baseUrl: 'https://old.example.com', token: 't1', enabled: true });
    [...timers.pending.values()][0]!();
    await svc.configure({ baseUrl: 'https://new.example.com', token: 't2', enabled: true });
    expect(svc.status().error).toBeUndefined();
    oldInbox.resolve({ status: 500, json: async () => ({}) });
    await settle();
    expect(svc.status().state).toBe('online');
    expect(svc.status().error, '旧服务端错误不得挂到新会话').toBeUndefined();
  });

  it('dispose 后旧 client 的 inflight 404 不得复活定时器', async () => {
    const dir = tmp();
    const timers = fakeTimers();
    const inbox = deferred<Res>();
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      if (url.includes('/inbox')) return inbox.promise;
      return { status: 200, json: async () => ({}) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers });
    await svc.configure({ baseUrl: 'https://hub.example.com', token: 't', enabled: true });
    [...timers.pending.values()][0]!();
    svc.dispose();
    expect(timers.pending.size).toBe(0);
    inbox.resolve({ status: 404, json: async () => ({}) });
    await settle();
    expect(timers.pending.size, 'dispose 后不得复活').toBe(0);
  });
});

describe('P2-1 decide 成功判定不得乐观兜底', () => {
  it('D: 服务端 200 + 空 body（缺 ok 字段）不得视为成功', async () => {
    const dir = tmp();
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      return { status: 200, json: async () => ({}) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers: fakeTimers() });
    await svc.configure({ baseUrl: 'https://hub.example.com', token: 't', enabled: true });
    const res = await svc.decide('ap_1', 'approved', '');
    expect(res.ok, '缺 ok 字段不应视为成功').toBe(false);
  });
});

describe('P2-2 游标按服务端命名空间隔离', () => {
  it('E: 换 baseUrl 后新服务端从头拉（cursor=0），旧服务端通知不残留', async () => {
    const dir = tmp();
    const timers = fakeTimers();
    const inboxUrls: string[] = [];
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      if (url.includes('/inbox')) {
        inboxUrls.push(url);
        if (url.includes('a.example.com')) return { status: 200, json: async () => ({ notifications: [{ seq: 50, kind: 'info', title: '旧服务端通知' }], nextCursor: 50 }) };
        return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
      }
      return { status: 200, json: async () => ({}) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers });
    await svc.configure({ baseUrl: 'https://a.example.com', token: 't', enabled: true });
    [...timers.pending.values()][0]!();
    await settle();
    await svc.configure({ baseUrl: 'https://b.example.com', token: 't', enabled: true });
    [...timers.pending.values()][0]!();
    await settle();
    expect(inboxUrls[1], '新服务端必须从头拉').toContain('cursor=0');
    expect(svc.recentNotifications().map(n => n.title), '旧服务端通知不得残留').toEqual([]);
    // 换回 A：A 的游标仍在自己的命名空间里（50），不回退重复消费
    await svc.configure({ baseUrl: 'https://a.example.com', token: 't', enabled: true });
    [...timers.pending.values()][0]!();
    await settle();
    expect(inboxUrls.at(-1), '换回 A 应沿用 A 自己的游标').toContain('cursor=50');
  });
});

describe('P2-8 approvalId 输入校验', () => {
  it('空/undefined approvalId 直接报错，不发 /approvals//decide', async () => {
    const dir = tmp();
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.includes('/register')) return { status: 200, json: async () => ({ cursor: 0 }) };
      return { status: 200, json: async () => ({ ok: true }) };
    }) as never;
    const svc = new WorkbenchService(path.join(dir, 'workbench.json'), { fetch: fetchImpl, timers: fakeTimers() });
    await svc.configure({ baseUrl: 'https://hub.example.com', token: 't', enabled: true });
    await expect(svc.decide('', 'approved', '')).rejects.toThrow();
    await expect(svc.decide(undefined as unknown as string, 'approved', '')).rejects.toThrow();
    expect(urls.filter(u => u.includes('/decide'))).toEqual([]);
  });
});
