import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WorkbenchClient, type WorkbenchStorage } from '../../src/main/workbench/workbench-client.js';

function memStorage(seed: Record<string, string> = {}): WorkbenchStorage {
  const map = new Map(Object.entries(seed));
  return { get: (k) => map.get(k), set: (k, v) => void map.set(k, v) };
}

interface Call { url: string; init?: { method?: string; body?: string } }
function fakeFetch(routes: Record<string, unknown> | ((call: Call) => { status: number; json: () => Promise<unknown> })) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: Call['init']) => {
    const call = { url, init };
    calls.push(call);
    if (typeof routes === 'function') return routes(call);
    for (const [key, value] of Object.entries(routes)) {
      if (url.includes(key)) return { status: 200, json: async () => value };
    }
    return { status: 500, json: async () => ({}) };
  });
  return { fetchImpl: fetchImpl as never, calls };
}

const fakeTimers = () => {
  const handles = new Set<ReturnType<typeof setInterval>>();
  return {
    setInterval: ((fn: () => void) => { const h = { } as ReturnType<typeof setInterval>; handles.add(h); return h; }) as unknown as typeof setInterval,
    clearInterval: ((h: ReturnType<typeof setInterval>) => { handles.delete(h); }) as unknown as typeof clearInterval,
    pending: handles,
  };
};

const cfg = () => ({ baseUrl: 'http://127.0.0.1:8790', token: 'tok', deviceId: 'dev-1', deviceName: '笔记本', pollIntervalMs: 999999 });

describe('WorkbenchClient', () => {
  beforeEach(() => vi.clearAllMocks());

  it('拒绝写死/非法服务端地址', () => {
    expect(() => new WorkbenchClient({ ...cfg(), baseUrl: 'not-a-url' }, memStorage())).toThrow(/http\(s\)/);
  });

  it('baseUrl 尾斜杠被规范化，不拼出双斜杠路径', async () => {
    const urls: string[] = [];
    const timers = fakeTimers();
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return { status: 200, json: async () => ({ ok: true, cursor: 0 }) };
    }) as never;
    const c = new WorkbenchClient({ ...cfg(), baseUrl: 'http://127.0.0.1:8790///' }, memStorage(), {}, { fetch: fetchImpl, timers });
    await c.start();
    expect(urls[0]).toBe('http://127.0.0.1:8790/api/workbench/register');
    c.stop();
  });

  it('注册成功进入 online，并启动轮询', async () => {
    const { fetchImpl, calls } = fakeFetch({ '/register': { ok: true, cursor: 0 }, '/inbox': { notifications: [], nextCursor: 0 } });
    const timers = fakeTimers();
    const states: string[] = [];
    const c = new WorkbenchClient(cfg(), memStorage(), { onStateChange: (s) => states.push(s) }, { fetch: fetchImpl, timers });
    await c.start();
    expect(c.getState()).toBe('online');
    expect(states).toEqual(['registering', 'online']);
    expect(calls.some((x) => x.url.includes('/register'))).toBe(true);
    expect(timers.pending.size).toBe(1);
    c.stop();
  });

  it('换网/重启后凭持久化游标继续，重复轮询不重复消费', async () => {
    const storage = memStorage();
    const received: unknown[] = [];
    const { fetchImpl } = fakeFetch({ '/register': { ok: true, cursor: 0 }, '/inbox': { notifications: [{ seq: 7, kind: 'approval', title: '待审批' }], nextCursor: 7 } });
    const c = new WorkbenchClient(cfg(), storage, { onNotifications: (n) => received.push(...n) }, { fetch: fetchImpl, timers: fakeTimers() });
    await c.start();
    await c.poll(); // 显式首屏拉取
    expect(c.getCursor()).toBe(7);
    expect(storage.get('workbench:dev-1:cursor')).toBe('7');
    expect(received).toHaveLength(1);
    // 模拟新进程：同一 storage 恢复，游标不回退；同游标服务端返回空批次
    const c2 = new WorkbenchClient(cfg(), storage, {}, {
      fetch: (async (url: string) => ({
        status: 200,
        json: async () => url.includes('/register') ? { ok: true, cursor: 0 } : { notifications: [], nextCursor: 7 },
      })) as never, timers: fakeTimers(),
    });
    await c2.start();
    expect(c2.getCursor()).toBe(7);
    const again = await c2.poll();
    expect(again).toHaveLength(0);
  });

  it('网络不可达进入 offline，恢复后重新注册', async () => {
    let up = false;
    const timers = fakeTimers();
    const fetchImpl = (async (url: string) => {
      if (!up) throw new Error('network down');
      return { status: 200, json: async () => url.includes('/register') ? { ok: true, cursor: 0 } : { notifications: [], nextCursor: 0 } };
    }) as never;
    const errors: unknown[] = [];
    const c = new WorkbenchClient(cfg(), memStorage(), { onError: (e) => errors.push(e) }, { fetch: fetchImpl, timers });
    await expect(c.start()).rejects.toThrow(/network down/);
    expect(c.getState()).toBe('offline');
    expect(errors).toHaveLength(1);
    up = true;
    await c.start();
    expect(c.getState()).toBe('online');
    c.stop();
  });

  it('inbox 返回 404（设备注册失效）自动重新注册', async () => {
    const timers = fakeTimers();
    let arm404 = false;
    let registers = 0;
    const fetchImpl = (async (url: string) => {
      if (url.includes('/register')) { registers++; return { status: 200, json: async () => ({ ok: true, cursor: 0 }) }; }
      if (url.includes('/inbox')) {
        if (arm404) return { status: 404, json: async () => ({}) };
        return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
      }
      return { status: 500, json: async () => ({}) };
    }) as never;
    const c = new WorkbenchClient(cfg(), memStorage(), {}, { fetch: fetchImpl, timers });
    await c.start();
    expect(registers).toBe(1);
    arm404 = true;
    // 显式拉取：404 触发重新注册
    const again = await c.poll();
    expect(again).toEqual([]);
    expect(registers).toBe(2);
    c.stop();
  });

  it('审批提交调用决策接口并透传结果', async () => {
    const { fetchImpl, calls } = fakeFetch({ '/register': { ok: true }, '/inbox': { notifications: [], nextCursor: 0 }, '/approvals': { ok: true } });
    const c = new WorkbenchClient(cfg(), memStorage(), {}, { fetch: fetchImpl, timers: fakeTimers() });
    await c.start();
    const res = await c.decide('ap_1', 'approved', '同意') as { ok: boolean };
    const decideCall = calls.find((x) => x.url.includes('/approvals/ap_1/decide'));
    expect(decideCall?.init?.method).toBe('POST');
    expect(JSON.parse(decideCall!.init!.body!)).toEqual({ decision: 'approved', reason: '同意' });
    expect(res).toBeTruthy();
    c.stop();
  });

  it('stop 时尽力发送离线心跳（失败不影响退出）', async () => {
    const { fetchImpl, calls } = fakeFetch({ '/register': { ok: true, cursor: 0 } });
    const c = new WorkbenchClient(cfg(), memStorage(), {}, { fetch: fetchImpl, timers: fakeTimers() });
    await c.start();
    c.stop();
    await new Promise((r) => setTimeout(r, 0));
    const hb = calls.find((x) => x.url.includes('/heartbeat'));
    expect(hb?.init?.method).toBe('POST');
    expect(JSON.parse(hb!.init!.body!)).toEqual({ deviceId: 'dev-1', online: false });
    expect(c.getState()).toBe('offline');
    // 心跳抛错也不应影响 stop
    const failing = (async () => { throw new Error('down'); }) as never;
    const c2 = new WorkbenchClient(cfg(), memStorage(), {}, { fetch: failing, timers: fakeTimers() });
    expect(() => c2.stop()).not.toThrow();
    expect(c2.getState()).toBe('offline');
  });

  it('并发 poll 不重叠（inflight 去重）', async () => {
    let active = 0, maxActive = 0;
    const timers = fakeTimers();
    const fetchImpl = (async (url: string) => {
      if (url.includes('/inbox')) {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return { status: 200, json: async () => ({ notifications: [], nextCursor: 0 }) };
      }
      return { status: 200, json: async () => ({ ok: true, cursor: 0 }) };
    }) as never;
    const c = new WorkbenchClient(cfg(), memStorage(), {}, { fetch: fetchImpl, timers });
    await c.start();
    await Promise.all([c.poll(), c.poll(), c.poll()]);
    expect(maxActive).toBeLessThanOrEqual(1);
    c.stop();
  });
});
