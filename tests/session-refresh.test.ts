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
import { DEFAULT_SHORTCUTS, resolveShortcutBindings, shortcutMatches } from '../src/shared/settings';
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

/** 排干前序用例遗留的定时器读取（串行补读防抖 400ms）：保证本用例计数从零开始。 */
const drainStrayReads = async () => {
  await new Promise(r => setTimeout(r, 460));
  while (pendingReads.length) resolveAt(0, B0);
};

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
    await waitRead();
    resolveNext(B1);
    expect(await done).toBe(true);
    // 切换触发的普通刷新被强读延后，由强读后的串行补读承载
    await vi.waitFor(() => expect(pendingReads.length).toBe(1), { timeout: 2500 });
    resolveAt(0, B1);
    await new Promise(r => setTimeout(r, 200));
    expect(pendingReads.length).toBe(0);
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
    usePiStore.setState({ runs: [run('g2')] } as never);
    resolveNext(B1);
    expect(await done).toBe(true);
    // 强读结束后串行补读（承载被延后的等待者）：恰好一条，不重复
    await vi.waitFor(() => expect(pendingReads.length).toBe(1), { timeout: 2500 });
    resolveAt(0, B1);
    await new Promise(r => setTimeout(r, 200));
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

  it('强读开始前已排好的防抖回调必须让位：不发起普通读取、强读结果不被丢弃', async () => {
    emit({ type: 'sessions-changed' }); // 先排入 400ms 防抖
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead(); // 强读在途
    await new Promise(r => setTimeout(r, 550)); // 跨过防抖定时器触发点
    expect(pendingReads.length).toBe(1); // 遗留防抖没有发起第二条读取
    usePiStore.setState({ runs: [run('g2')] } as never);
    resolveNext(B1);
    expect(await done).toBe(true);
    expect((usePiStore.getState() as unknown as { historyEpoch: Record<string, number> }).historyEpoch['k1']).toBe(1);
  });

  it('两次重叠强读：旧请求结束不得解除新请求的调度保护，事件刷新不得作废最新强读', async () => {
    const first = usePiStore.getState().refreshSession('k1');
    await waitRead();
    const second = usePiStore.getState().refreshSession('k1'); // 作废第一次的在途读取
    await waitRead();
    resolveAt(0, B0); // 第一次的强读回包（已被作废，结果丢弃）——模拟真实 IPC 先于强读完成
    expect(await first).toBe(false);
    emit({ type: 'sessions-changed' }); // 事件刷新请求（此时第二次强读仍在途）
    await new Promise(r => setTimeout(r, 550)); // 跨过防抖：第二次强读未结束时不得有第三条读取
    expect(pendingReads.length).toBe(1);
    usePiStore.setState({ runs: [run('g2')] } as never);
    resolveAt(0, B1); // 回最新强读
    expect(await second).toBe(true);
    // 最后一个强读结束后串行补读（承载事件刷新等待者）：恰好一条
    await vi.waitFor(() => expect(pendingReads.length).toBe(1), { timeout: 2500 });
    resolveAt(0, B1);
    await new Promise(r => setTimeout(r, 200));
    expect(pendingReads.length).toBe(0);
    const s = usePiStore.getState() as unknown as { history?: { branch: PiEntry[] }; historyEpoch: Record<string, number> };
    expect(s.history?.branch.map(e => e.id)).toEqual(['u0', 'a0', 'u1', 'a1']);
    expect(s.historyEpoch['k1']).toBe(1);
  });

  it('强读失败后的再次强读成功：上一次的「刷新会话失败」横幅必须清除（空闲会话没有事件替它退场）', async () => {
    failNext = true;
    expect(await usePiStore.getState().refreshSession('k1')).toBe(false);
    expect((usePiStore.getState() as unknown as { error?: string }).error).toContain('刷新会话失败');
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    resolveNext(B1);
    expect(await done).toBe(true);
    const s = usePiStore.getState() as unknown as { error?: string; errorKey?: string };
    expect(s.error).toBeUndefined();
    expect(s.errorKey).toBeUndefined();
  });

  it('强读失败的重试目标 = 当前选中会话，不受上一次成功结算身份（A）污染', async () => {
    usePiStore.setState({ sessions: [{ key: 'A', id: 'A', cwd: '/tmp/probe', path: '/tmp/probe/a.jsonl', name: 'A', size: 1, updatedAt: Date.now(), owned: true, warnings: [] }] } as never);
    const okA = usePiStore.getState().refreshSession('A'); // 先让 A 成功结算，制造遗留的 lastSettledHistoryKey='A'
    await waitRead();
    resolveNext(B1);
    expect(await okA).toBe(true);
    usePiStore.setState({ selectedKey: 'B' } as never); // 切到 B（无 run、无 sessions 条目：纯读取路径）
    failNext = true;
    expect(await usePiStore.getState().refreshSession('B')).toBe(false);
    // 早期窗口（0–0.9s）：排干旧用例遗留防抖定时器可能发出的读取（它们不是本次失败的重试）
    const drain = async (ms: number): Promise<string[]> => {
      const seen: string[] = [];
      const end = Date.now() + ms;
      while (Date.now() < end) {
        while (pendingReads.length) { seen.push(pendingReads[0].key); resolveAt(0, B0); }
        await new Promise(r => setTimeout(r, 50));
      }
      return seen;
    };
    await drain(900);
    // 合法重试走 scheduleHistoryReload attempt=1 → 1s 退避，应落在晚期窗口
    const late = await drain(700);
    expect(late.length).toBeGreaterThan(0); // 失败重试必须发起
    expect(late[0]).toBe('B'); // 且目标是当前选中 B，不是遗留结算身份 A
  });

  it('强读期间 historyKey 切到新链尾（同代 fork）：等待者不得复用旧快照，必须补读最新目标', async () => {
    await drainStrayReads();
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead(); // 强读（目标 T=k1）在途
    // 读取期间：同代 run 把 historyKey 切到 U（fork/延续），并有事件刷新请求排队
    usePiStore.setState({ runs: [{ ...run('g1'), historyKey: 'U' }] } as never);
    emit({ type: 'sessions-changed' });
    resolveNext(B1); // 强读回包：仍是 T 的快照
    expect(await done).toBe(true);
    // 强读结果只覆盖 T：必须出现一条以新目标 U 为身份的补读（防抖 400ms）
    await vi.waitFor(() => {
      const u = pendingReads.find(r => r.key === 'U');
      expect(u).toBeTruthy();
    }, { timeout: 2500 });
    const uIdx = pendingReads.findIndex(r => r.key === 'U');
    resolveAt(uIdx, [...B1, entry('u2', 'a1', 'user', '新链尾 U 的消息：必须可见')]);
    await vi.waitFor(() => {
      expect((usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } }).history?.branch.some(e => e.id === 'u2')).toBe(true);
    }, { timeout: 2500 });
    // 清理剩余在途读取，避免污染后续用例
    while (pendingReads.length) resolveAt(0, B0);
  });

  it('强读快照生成后落盘的新消息：强读结束必须串行补读最新尾部，不得复用成功吞掉补读', async () => {
    await drainStrayReads();
    const done = usePiStore.getState().refreshSession('k1');
    await waitRead();
    resolveNext(B1); // 强读回包：此刻的快照（目标/代际均未变化）
    expect(await done).toBe(true);
    // 快照之后新消息落盘（无需任何事件触发）：强读结束后必须有补读把它带上来
    await vi.waitFor(() => {
      expect(pendingReads.length).toBeGreaterThan(0); // 串行补读已发起（防抖 400ms）
    }, { timeout: 2500 });
    while (pendingReads.length) resolveAt(0, [...B1, entry('u2', 'a1', 'user', '快照后落盘的新消息：必须可见')]);
    await vi.waitFor(() => {
      expect((usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } }).history?.branch.some(e => e.id === 'u2')).toBe(true);
    }, { timeout: 2500 });
  });

  it('普通读先开始、强读先完成：被丢弃的普通读退出后仍必须执行串行补读', async () => {
    await drainStrayReads();
    emit({ type: 'sessions-changed' }); // 先让一条普通读经防抖在途
    await vi.waitFor(() => expect(pendingReads.length).toBe(1), { timeout: 2500 });
    const done = usePiStore.getState().refreshSession('k1'); // 强读启动（作废普通读序号）
    await vi.waitFor(() => expect(pendingReads.length).toBe(2), { timeout: 2500 });
    resolveAt(1, B1); // 强读先完成
    expect(await done).toBe(true);
    resolveAt(0, B0); // 旧普通读后完成 → 被序号守卫丢弃（补读需求不得因此丢失）
    await vi.waitFor(() => expect(pendingReads.length).toBe(1), { timeout: 3000 }); // 串行补读
    resolveAt(0, [...B1, entry('u2', 'a1', 'user', '快照后落盘的新消息：必须可见')]);
    await vi.waitFor(() => {
      expect((usePiStore.getState() as unknown as { history?: { branch: PiEntry[] } }).history?.branch.some(e => e.id === 'u2')).toBe(true);
    }, { timeout: 2500 });
    while (pendingReads.length) resolveAt(0, B0);
  });

  it('老配置持久化的 shortcuts 缺新动作键：合并默认值，面板与热键都能命中新动作', () => {
    const legacy = resolveShortcutBindings({ search: 'Mod+K' } as never);
    expect(legacy.refreshSession).toBe('Mod+Shift+U'); // 新动作回退默认，老用户升级后热键可用
    expect(legacy.search).toBe('Mod+K'); // 用户显式绑定优先
    expect(legacy.stop).toBe(DEFAULT_SHORTCUTS.stop);
    // 全部为空/未配置：整体默认
    expect(resolveShortcutBindings(undefined).refreshSession).toBe('Mod+Shift+U');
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
