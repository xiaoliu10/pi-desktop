import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error Runtime pi extensions are native JS modules.
import desktopPolicy from '../extensions/desktop-policy/index.mjs';

/**
 * R-plan-07 回归：扩展/未知工具（无文件 target）的审批必须能去重。
 * #228 起这类工具在非 fullAccess 下也走审批，但 targetKey 曾为空串 →「始终允许本项目」
 * 永不生效，同一个 codemode/MCP 工具被反复追问（用户实报「一直不停的问问题」）。
 */
let root: string, cwd: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-ext-approval-')); cwd = path.join(root, 'project'); fs.mkdirSync(cwd); });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

function harness(select: ReturnType<typeof vi.fn>) {
  vi.stubEnv('PI_DESKTOP_PERMISSION', 'ask');
  vi.stubEnv('PI_DESKTOP_MODE_FILE', '');
  const handlers: Record<string, Function> = {};
  const pi = {
    registerTool: vi.fn(), registerCommand: vi.fn(),
    on: (name: string, fn: Function) => { handlers[name] = fn; },
    getAllTools: () => ['read', 'write', 'bash'].map(name => ({ name, sourceInfo: { source: 'builtin' } })),
    getActiveTools: () => ['read', 'write', 'bash'],
    setActiveTools: vi.fn(), appendEntry: vi.fn(),
  };
  desktopPolicy(pi);
  const ctx = { cwd, signal: new AbortController().signal, ui: { select, setStatus: vi.fn() } };
  return { handlers, ctx };
}

describe('extension tool approval dedupe', () => {
  it('「始终允许本项目」对同一个扩展工具只问一次', async () => {
    const select = vi.fn().mockResolvedValue('始终允许本项目');
    const { handlers, ctx } = harness(select);
    const event = { toolName: 'codemode', input: { code: 'return 1' } };
    await handlers.tool_call({ ...event, toolCallId: 'first' }, ctx);
    await handlers.tool_call({ ...event, toolCallId: 'second' }, ctx);
    await handlers.tool_call({ ...event, toolCallId: 'third' }, ctx);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('不同扩展工具各自独立审批（不会互相放行）', async () => {
    const select = vi.fn().mockResolvedValue('始终允许本项目');
    const { handlers, ctx } = harness(select);
    await handlers.tool_call({ toolName: 'codemode', toolCallId: 'a', input: { code: 'x' } }, ctx);
    await handlers.tool_call({ toolName: 'memory_write', toolCallId: 'b', input: { name: 'n' } }, ctx);
    expect(select).toHaveBeenCalledTimes(2);
  });
});
