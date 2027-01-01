// 手动刷新单个会话（refreshSession）：大会话渲染层状态卡死（刷新结果被代际守卫静默
// 丢弃、不重试也无提示）后，用户只能重启整个应用恢复——用户 2027-01-01 实报（litellm
// 186MB 会话，消息已落盘但界面永远不显示）。refreshSession 必须：
// 1. force 读历史：作废在途读取、跳过 run generation/historyKey 校验（仍校验选中会话）；
// 2. 清掉该会话的瞬态覆盖（live / toolProgress / pendingSteer / compactionAfter）；
// 3. 成功后 historyEpoch[key] 自增（ChatView 借 conversationKey 重置尾部窗口并恢复贴底）；
// 4. 失败保留旧历史并给出可见 error+errorKey，不得静默。
// 普通 refreshConversation 的守卫语义保持不变（对照测试）。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePiStore } from '../src/renderer/pi/adapter';
import { DEFAULT_SHORTCUTS, shortcutMatches } from '../src/shared/settings';
import type { PiEntry, PiRun } from '../src/shared/pi';

const entry = (id: string, parentId: string | undefined, role: 'user' | 'assistant', text: string): PiEntry => ({
  type: 'message',
  id,
  ...(parentId ? { parentId } : {}),
  timestamp: new Date().toISOString(),
  message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...(role === 'assistant' ? { stopReason: 'stop' } : {}) },
} as PiEntry);

const B0 = [entry('u0', undefined, 'user', '旧问题'), entry('a0', 'u0', 'assistant', '旧回答')];
const B1 = [...B0, entry('u1', 'a0', 'user', '新问题：刷新后必须可见'), entry('a1', 'u1', 'assistant', '新回答：刷新后必须可见')];

let emit: ((e: unknown) => void) | undefined;
const pendingReads: Array<{ key: string; resolve: (v: unknown) => void }> = [];
let failNext = false;
let historyCalls = 0;

const run = (generation: string): PiRun => ({ key: 'k1', generation, cwd: '/tmp/probe', file: '/tmp/probe/a.jsonl', status: 'running', models: [], pending: 0 });

const snapshot = (branch: PiEntry[]) => ({
  session: { key: 'k1', path: '/tmp/probe/a.jsonl', size: 1, updatedAt: Date.now() },
  entries: branch,
  branch,
  leaves: [],
  leafId: branch.at(-1)?.id ?? null,
  syncedAt: Date.now(),
});

const resolveNext = (branch: PiEntry[]) => {
  const read = pendingReads.shift();
  if (!read) throw new Error('没有在途 history 读取可解析');
  read.resolve(snapshot(branch));
};
/** 解析指定序号的在途读取（乱序回包用）。 */
const resolveAt = (index: number, branch: PiEntry[]) => {
  const read = pendingReads[index];
  if (!read) throw new Error(`没有序号为 ${index} 的在途读取`);
  pendingReads.splice(index, 1);
  read.resolve(snapshot(branch));
};

/** refreshHistory 有 400ms 防抖合并：等在途读取真正出现再解析。 */
const waitRead = async () => {
  await vi.waitFor(() => expect(pendingReads.length).toBeGreaterThan(0), { timeout: 2500 });
};

beforeAll(async () => {
  const api = {
    onEvent: (fn: (e: unknown) => void) => { emit = fn; return () => undefined; },
    settingsSnapshot: vi.fn(async () => ({ preferences: { behavior: 'followUp', permission: 'ask', shortcuts: {}, projects: [] }, ai: {}, resources: [], mcp: [], mcpRevisions: {}, diagnostics: [], projects: [], loadedExtensions: [] })),
    environment: vi.fn(async () => ({ supported: true, version: '0.87.0' })),
    sessions: vi.fn(async () => []),
    runs: vi.fn(async () => []),
    archivedSessions: vi.fn(async () => []),
    recoverSubagents: vi.fn(async () => ({ unchanged: true })),
    resolveSession: vi.fn(async (key: string) => key),
    history: vi.fn((key: string) => new Promise((resolve, reject) => {
      historyCalls += 1;
      if (failNext) { failNext = false; reject(new Error('索引 worker 读取失败（模拟）')); return; }
      pendingReads.push({ key, resolve });
    })),
  };
  (globalThis as Record<string, unknown>).window = { localPi: api };
  (globalThis as Record<string, unknown>).localStorage = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined };
  usePiStore.getState().init();
  await vi.waitFor(() => expect(emit).toBeTruthy());
});

afterAll(() => { vi.unstubAllGlobals?.(); });

const resetStore = () => usePiStore.setState({
  selectedKey: 'k1',
  runs: [run('g1')],
  history: snapshot(B0),
  sends: [],
  live: {},
  toolProgress: {},
  pendingSteer: {},
  compactionAfter: {},
  historyEpoch: {},
  leaf: undefined,
  error: undefined,
  errorKey: undefined,
  sentAt: undefined,
} as never);

beforeEach(() => {
  historyCalls = 0;
  failNext = false; // TypeError 中断的用例可能留下未消费的失败标记
  while (pendingReads.length) resolveNext(B0); // 清空上一条用例遗留的在途读取
  resetStore();
});

describe('refreshSession：单个会话的手动强制刷新', () => {
  it('读取期间 run 换代（g1→g2）也不丢弃结果：新消息上屏、瞬态清理、historyEpoch 自增', async () => {
    usePiStore.setState({ live: { k1: { t1: { role: 'assistant', content: [{ type: 'text', text: '卡死的流式残影' }] } } }, toolProgress: { k1: [{ name: 'bash', text: '残留进度' }] } } as never);
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    expect(usePiStore.getState().history?.branch.map(e => e.id)).toEqual(['u0', 'a0']); // 读在途：仍是旧历史
    usePiStore.setState({ runs: [run('g2')] } as never); // 读取期间换代——普通刷新会在这里丢弃结果
    resolveNext(B1);
    expect(await done).toBe(true);
    const s = usePiStore.getState() as unknown as {
      history?: { branch: PiEntry[] }; live: Record<string, unknown>; toolProgress: Record<string, unknown>;
      historyEpoch: Record<string, number>; error?: string;
    };
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(s.live['k1']).toBeUndefined();
    expect(s.toolProgress['k1']).toBeUndefined();
    expect(s.historyEpoch['k1']).toBe(1);
    expect(s.error).toBeUndefined();
  });

  it('读取失败：保留旧历史、返回 false、设置可见 error+errorKey（不静默）', async () => {
    failNext = true;
    expect(await usePiStore.getState().refreshSession('k1')).toBe(false);
    const s = usePiStore.getState() as unknown as { history?: { branch: PiEntry[] }; error?: string; errorKey?: string };
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0']);
    expect(s.error).toContain('刷新会话失败');
    expect(s.errorKey).toBe('k1');
  });

  it('非当前会话：先切换再强制刷新（侧栏入口可直接传任意会话 key）', async () => {
    usePiStore.setState({ selectedKey: 'other' } as never);
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead(); // 第一条在途读：强制读（无防抖）或切换触发的普通读，顺序不敏感
    resolveNext(B1); // 喂最新页：无论哪条被采的，终态都是 B1（普通读若后到会被 seq 作废）
    await waitRead();
    resolveNext(B1);
    expect(await done).toBe(true);
    const s = usePiStore.getState() as unknown as { selectedKey?: string; history?: { branch: PiEntry[] }; historyEpoch: Record<string, number> };
    expect(s.selectedKey).toBe('k1');
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(s.historyEpoch['k1']).toBe(1);
  });

  it('强读在途时事件刷新被延后调度：不竞争读取序号、强读结果不被丢弃，等待者直接复用结果', async () => {
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    expect(pendingReads.length).toBe(1);
    emit({ type: 'sessions-changed' }); // 事件触发的普通刷新请求（强读在途 → 必须延后）
    await new Promise(r => setTimeout(r, 500)); // 跨过 400ms 防抖：延后期内不得真的发起读取
    expect(pendingReads.length).toBe(1); // 普通刷新被强读延后，没有发起第二条读取
    usePiStore.setState({ runs: [run('g2')] } as never); // 读取期间换代
    resolveNext(B1);
    expect(await done).toBe(true);
    await new Promise(r => setTimeout(r, 120)); // 强读成功后：延后的等待者复用结果，不再重读
    expect(pendingReads.length).toBe(0);
    const s = usePiStore.getState() as unknown as { history?: { branch: PiEntry[] }; historyEpoch: Record<string, number> };
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(s.historyEpoch['k1']).toBe(1);
  });

  it('补拉更早历史与强读重叠：补拉的旧快照不得覆盖强读的新 history', async () => {
    usePiStore.setState({ history: { ...snapshot(B0), truncated: { total: 4 } } } as never);
    const earlier = usePiStore.getState().loadEarlierHistory();
    await waitRead();
    expect(pendingReads.length).toBe(1);
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    expect(pendingReads.length).toBe(2);
    resolveAt(1, B1); // 先回强读
    expect(await done).toBe(true);
    const OLDER = [entry('x1', undefined, 'user', '更早的问题'), entry('x2', 'x1', 'assistant', '更早的回答'), ...B0]; // 旧快照更长：能通过「更长才收」守卫
    resolveAt(0, OLDER); // 补拉的旧快照后到——不得覆盖强读结果
    await new Promise(r => setTimeout(r, 30));
    const s = usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } };
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    await earlier;
  });

  it('刷新清理后，未发布的流式缓存（pendingLive）不得把瞬态残影写回 store', async () => {
    emit({ type: 'rpc', key: 'k1', generation: 'g1', event: { type: 'message_update', message: { role: 'assistant', timestamp: 'ghost-1' }, assistantMessageEvent: { type: 'text_delta', delta: '卡死的流式残影', contentIndex: 0 } } });
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    resolveNext(B1);
    expect(await done).toBe(true);
    expect((usePiStore.getState() as unknown as { live: Record<string, unknown> }).live['k1']).toBeUndefined();
    await new Promise(r => setTimeout(r, 250)); // 跨过 150ms flushStreamEvents 定时器
    expect((usePiStore.getState() as unknown as { live: Record<string, unknown> }).live['k1']).toBeUndefined(); // 不得复活
  });

  it('外部会话重定向（resolveSession A→B）：瞬态清理与 historyEpoch 落在实际读取身份 B 上', async () => {
    ((globalThis as Record<string, unknown>).window as unknown as { localPi: { resolveSession: (k: string) => Promise<string> } }).localPi.resolveSession = async () => 'B';
    usePiStore.setState({
      selectedKey: 'A',
      runs: [],
      sessions: [{ key: 'A', id: 'A', cwd: '/tmp/probe', path: '/tmp/probe/a.jsonl', name: '外部快照', size: 1, updatedAt: Date.now(), owned: false, warnings: [] }],
      history: snapshot(B0),
      live: { A: { g: {} }, B: { ghost: {} } },
    } as never);
    const done = usePiStore.getState().refreshSession('A');
    await waitRead();
    expect(pendingReads[0].key).toBe('B'); // 强读以重定向后的身份发起
    resolveNext(B1);
    expect(await done).toBe(true);
    const s = usePiStore.getState() as unknown as { selectedKey?: string; history?: { branch: PiEntry[] }; historyEpoch: Record<string, number>; live: Record<string, unknown> };
    expect(s.selectedKey).toBe('B');
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(s.historyEpoch['B']).toBe(1); // epoch 记在实际会话 B，不是传入的 A
    expect(s.live['B']).toBeUndefined(); // B 的瞬态覆盖被清理
  });

  it('默认快捷键 Mod+Shift+U 绑定 refreshSession，可被 shortcutMatches 命中', () => {
    expect(DEFAULT_SHORTCUTS.refreshSession).toBe('Mod+Shift+U');
    expect(shortcutMatches({ key: 'u', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false } as KeyboardEvent, DEFAULT_SHORTCUTS.refreshSession)).toBe(true);
    expect(shortcutMatches({ key: 'u', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false } as KeyboardEvent, DEFAULT_SHORTCUTS.refreshSession)).toBe(false);
  });
});

describe('普通 refreshConversation 的守卫语义保持不变（对照）', () => {
  it('读取期间换代仍丢弃结果、history 不更新——这正是需要 refreshSession 的原因', async () => {
    const ok = await (async () => {
      const done = usePiStore.getState().refreshConversation();
      await waitRead();
      usePiStore.setState({ runs: [run('g2')] } as never); // 读取在途时换代
      resolveNext(B1);
      return done;
    })();
    expect(historyCalls).toBe(1);
    expect(ok).toBe(false);
    expect((usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } }).history?.branch.map(e => e.id)).toEqual(['u0', 'a0']);
  });

  it('无换代时正常刷新成功并上屏', async () => {
    const done = usePiStore.getState().refreshConversation();
    await waitRead();
    resolveNext(B1);
    expect(await done).toBe(true);
    expect((usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } }).history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
  });
});
