import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error Runtime pi extensions are native JS modules.
import desktopPolicy from '../extensions/desktop-policy/index.mjs';

/**
 * R-collab-04 回归：plan 收窄的工具表跨进程重启后必须能恢复。
 *
 * 场景（CCR 会话实测缺陷）：Orchestrator 编排把会话收窄到 plan 只读集（narrowToPlan
 * 记录 toolsRemoved），进程重启后 pi 内核 _restoreToolsFromTranscript 重放收窄集
 * （「Removed tools stay inactive」），而扩展的 restoreFromPlan 只认内存快照
 * (toolsBeforePlan)——重启后是 undefined，恢复永不发生：策略=fullAccess 但工具表
 * 只剩 read 类，bash/edit/write 永久丢失。
 *
 * 修复契约：
 * 1. narrowToPlan 把收窄前的工具表持久化到 transcript（desktop-plan-loadout 条目）。
 * 2. 重启后 session_start（mode !== 'plan'）发现 transcript 里有未恢复的快照 → 恢复。
 * 3. 离开 plan（运行中切模式）且内存快照缺失时同样从 transcript 恢复。
 * 4. 恢复过的快照不重复应用（desktop-plan-restored 标记）。
 * 5. plan 模式下重启：不把重放出的收窄集误存为新快照。
 */

interface ToolInfo { name: string; sourceInfo?: { source: string } }
interface Entry { type: string; customType?: string; data?: any }

function makePi(active: string[], entries: Entry[] = []) {
  const calls = { setActiveTools: [] as string[][], entries: [] as any[] };
  const handlers: Record<string, Function> = {};
  const pi = {
    registerTool: vi.fn(), registerCommand: vi.fn(),
    on: (name: string, fn: Function) => { handlers[name] = fn; },
    getAllTools: (): ToolInfo[] => ['read', 'write', 'edit', 'bash', 'desktop_update_plan', 'ask_user_question']
      .map(name => ({ name, sourceInfo: { source: 'builtin' } })),
    getActiveTools: () => active.slice(),
    setActiveTools: (names: string[]) => { calls.setActiveTools.push(names); active = names.slice(); },
    appendEntry: (type: string, data?: any) => { calls.entries.push({ type, customType: type, data }); entries.push({ type: 'custom', customType: type, data }); },
  };
  return { pi, handlers, calls };
}

const sessionManager = (entries: Entry[]) => ({ getBranch: () => entries });
const ctxOf = (entries: Entry[] = []) => ({ cwd: '/tmp', sessionManager: sessionManager(entries), ui: { setStatus: vi.fn() } });

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-loadout-')); process.env.PI_DESKTOP_MODE_FILE = ''; });
afterEach(() => { delete process.env.PI_DESKTOP_PERMISSION; delete process.env.PI_DESKTOP_MODE_FILE; fs.rmSync(root, { recursive: true, force: true }); });

describe('plan loadout 跨重启恢复', () => {
  it('narrowToPlan 持久化收窄前快照；重启后 session_start 在非 plan 模式下恢复完整工具表', () => {
    // 第一次进程：进入 plan，收窄。
    process.env.PI_DESKTOP_PERMISSION = 'plan';
    const first = makePi(['read', 'write', 'edit', 'bash']);
    desktopPolicy(first.pi);
    first.handlers.session_start({ reason: 'startup' }, ctxOf([]));
    expect(first.calls.setActiveTools.at(-1)).toEqual(expect.arrayContaining(['read', 'ask_user_question', 'desktop_update_plan']));
    // 收窄前快照必须落 transcript（修复点 1）。
    const snapshot = first.calls.entries.find(e => e.customType === 'desktop-plan-loadout');
    expect(snapshot).toBeDefined();
    expect(snapshot.data.tools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']));

    // 模拟重启：内核重放后 active 只剩收窄集；transcript 带快照；mode 已是 fullAccess。
    process.env.PI_DESKTOP_PERMISSION = 'fullAccess';
    const replayed = ['read', 'desktop_update_plan'];
    const branch: Entry[] = [
      { type: 'custom', customType: 'desktop-plan-loadout', data: { tools: ['read', 'write', 'edit', 'bash'] } },
    ];
    const second = makePi(replayed, branch);
    desktopPolicy(second.pi);
    second.handlers.session_start({ reason: 'startup' }, ctxOf(branch));
    // 修复点 2：session_start 后工具表必须包含写工具。
    expect(second.calls.setActiveTools.at(-1)).toEqual(expect.arrayContaining(['write', 'edit', 'bash']));
    // 修复点 4：恢复留痕，避免重复应用。
    expect(second.calls.entries.some(e => e.customType === 'desktop-plan-restored')).toBe(true);
  });

  it('重启后运行中切离 plan（模式文件）也能从 transcript 恢复，不再依赖内存快照', async () => {
    // 重启后的进程：以 plan 起步（收窄集已重放，transcript 带快照）。
    process.env.PI_DESKTOP_PERMISSION = 'plan';
    const modeFile = path.join(root, '.mode-test');
    fs.writeFileSync(modeFile, 'plan');
    process.env.PI_DESKTOP_MODE_FILE = modeFile;
    const replayed = ['read', 'desktop_update_plan'];
    const entries: Entry[] = [{ type: 'custom', customType: 'desktop-plan-loadout', data: { tools: ['read', 'write', 'edit', 'bash'] } }];
    const proc = makePi(replayed, entries);
    desktopPolicy(proc.pi);
    // plan 模式重启：不得把重放的收窄集误存为新快照（修复点 5）。
    proc.handlers.session_start({ reason: 'startup' }, ctxOf(entries));
    expect(proc.calls.entries.filter(e => e.customType === 'desktop-plan-loadout').length).toBe(0);

    // Desktop 切模式 = 改写模式文件；下一次 tool_call 轮询发现 plan → fullAccess。
    fs.writeFileSync(modeFile, 'fullAccess');
    await proc.handlers.tool_call({ toolName: 'read', toolCallId: 't1', input: { path: 'a.txt' } }, ctxOf(entries));
    // 修复点 3：无内存快照也必须恢复写工具。
    expect(proc.calls.setActiveTools.at(-1)).toEqual(expect.arrayContaining(['write', 'edit', 'bash']));
  });

  it('无快照条目的旧会话：按 plan 收窄签名（toolsAdded 含 desktop_update_plan + toolsRemoved 非空）恢复', () => {
    // 旧版收窄不写快照条目（0.1.62 及之前）：跨重启后只有系统消息里的 toolsRemoved。
    // 修复必须能自愈这类存量会话——本缺陷的活体会话就是这种 transcript。
    process.env.PI_DESKTOP_PERMISSION = 'fullAccess';
    const entries: Entry[] = [
      { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'read' }, { name: 'bash' }, { name: 'edit' }, { name: 'write' }] } },
      { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'read' }, { name: 'desktop_update_plan' }], toolsRemoved: [{ name: 'bash' }, { name: 'edit' }, { name: 'write' }] } },
    ];
    const replayed = ['read', 'desktop_update_plan'];
    const proc = makePi(replayed, entries);
    desktopPolicy(proc.pi);
    proc.handlers.session_start({ reason: 'startup' }, ctxOf(entries));
    // 签名兜底必须把被收窄的写工具找回来。
    expect(proc.calls.setActiveTools.at(-1)).toEqual(expect.arrayContaining(['bash', 'edit', 'write']));
  });

  it('真实转录形态：后续签名条目是扩展重注册 diff（removed 不含写工具），仍须找回更早被收窄的 bash', () => {
    // 本缺陷活体会话的实测形态：pi 记录增量 diff，最后一条匹配签名的系统消息
    // 的 removed 只有 read/create_goal 等（扩展重注册），bash/edit/write 在更早条目被移除。
    process.env.PI_DESKTOP_PERMISSION = 'fullAccess';
    const entries: Entry[] = [
      { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'read' }, { name: 'bash' }, { name: 'edit' }, { name: 'write' }, { name: 'desktop_update_plan' }] } },
      { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'read' }, { name: 'desktop_update_plan' }], toolsRemoved: [{ name: 'bash' }, { name: 'edit' }, { name: 'write' }] } },
      { type: 'message', message: { role: 'system', toolsAdded: [{ name: 'read' }, { name: 'desktop_update_plan' }, { name: 'create_goal' }], toolsRemoved: [{ name: 'read' }, { name: 'desktop_update_plan' }] } },
    ];
    const proc = makePi(['read', 'desktop_update_plan', 'create_goal'], entries);
    desktopPolicy(proc.pi);
    proc.handlers.session_start({ reason: 'startup' }, ctxOf(entries));
    expect(proc.calls.setActiveTools.at(-1)).toEqual(expect.arrayContaining(['bash', 'edit', 'write']));
  });

  it('恢复标记之后的快照不再重复应用', () => {
    process.env.PI_DESKTOP_PERMISSION = 'fullAccess';
    const entries: Entry[] = [
      { type: 'custom', customType: 'desktop-plan-loadout', data: { tools: ['read', 'write', 'bash'] } },
      { type: 'custom', customType: 'desktop-plan-restored', data: { count: 3 } },
    ];
    const proc = makePi(['read', 'write', 'bash'], entries);
    desktopPolicy(proc.pi);
    proc.handlers.session_start({ reason: 'startup' }, ctxOf(entries));
    expect(proc.calls.setActiveTools).toEqual([]); // 已恢复过：不重复 setActiveTools
  });
});
