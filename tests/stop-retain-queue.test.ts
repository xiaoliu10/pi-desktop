import { describe, expect, it } from 'vitest';

// node 测试环境没有 window/localStorage（adapter 读写偏好需要）
const store = new Map<string, string>();
const ls = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
(globalThis as any).localStorage = ls;
(globalThis as any).window = { innerWidth: 1200, localStorage: ls };

const { usePiStore } = await import('../src/renderer/pi/adapter');

const imgA = { type: 'image', mimeType: 'image/png', data: 'aGk=' };
const queue = [
  { text: '第一条追问：核对部署', behavior: 'followUp', images: [imgA] },
  { text: '第二条追问：补充说明', behavior: 'steer' },
];
const seed = () => usePiStore.setState({
  connecting: false, error: undefined, env: { supported: true } as any,
  selectedKey: 'run-1', draftText: '输入框里正在写的新 prompt', contextItems: [],
  pendingSteer: undefined, notifications: [],
  runs: [{
    key: 'run-1', generation: 'g1', status: 'running', cwd: '/tmp/proj', file: '/tmp/s.jsonl',
    accessMode: 'ask', executionMode: 'ask', models: [], commands: [], pending: queue.length, queue,
  } as any],
});
const until = async (pred: () => boolean) => { for (let i = 0; i < 100 && !pred(); i++) await new Promise(r => setTimeout(r, 5)); };

describe('R-session-09 stop: cancel only the current turn, keep the follow-up queue', () => {
  it('asks the backend to retain the queue instead of clearing it', async () => {
    const calls: any[] = [];
    (globalThis as any).window.localPi = { stop: async (...a: any[]) => { calls.push(a); return { steering: [], followUp: [] }; } };
    seed();
    usePiStore.getState().stop();
    await until(() => calls.length > 0);
    expect(calls[0][0]).toBe('run-1');
    // 修前：只传 key（retainQueue 缺省 false → clear_queue 毁队列）
    expect(calls[0][1]).toBe(true);
  });

  it('never overwrites the composer draft with recalled queue text (images cannot survive that path)', async () => {
    (globalThis as any).window.localPi = {
      stop: async () => ({ steering: ['第二条追问：补充说明'], followUp: ['第一条追问：核对部署'] }),
    };
    seed();
    usePiStore.getState().stop();
    await until(() => usePiStore.getState().runs[0].status === 'stopping' || true);
    await new Promise(r => setTimeout(r, 50));
    // 修前：队列文本被 join 回退到输入框，覆盖用户正在写的新 prompt，且图片丢失
    expect(usePiStore.getState().draftText).toBe('输入框里正在写的新 prompt');
  });

  it('tells the user the queue is retained (not "restored to composer")', async () => {
    (globalThis as any).window.localPi = {
      stop: async () => ({ steering: ['第二条追问：补充说明'], followUp: ['第一条追问：核对部署'] }),
    };
    seed();
    usePiStore.getState().stop();
    await until(() => (usePiStore.getState().notifications ?? []).some((n: any) => n.title === '已停止'));
    const note = (usePiStore.getState().notifications ?? []).find((n: any) => n.title === '已停止');
    expect(note?.body).toContain('保留');
    expect(note?.body).not.toContain('恢复到输入框');
  });
});
