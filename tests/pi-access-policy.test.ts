import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error Runtime pi extensions are native JS modules.
import { classify, approvalMessage } from '../extensions/desktop-policy/policy.mjs';
// @ts-expect-error Runtime pi extensions are native JS modules.
import desktopPolicy from '../extensions/desktop-policy/index.mjs';
let root: string, cwd: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-policy-')); cwd = path.join(root, 'project'); fs.mkdirSync(cwd); });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });
const decision = (mode: string, tool: string, input = {}, builtin = true) => classify({ mode, tool, input, builtin, cwd });
describe('access policy matrix', () => {
 it('permits native project reads, asks for shell and unknown tools, gates writes by mode', () => {
  for (const mode of ['plan', 'ask', 'autoEdit', 'fullAccess']) {
   expect(decision(mode, 'read', { path: 'app.ts' }).action).toBe('allow');
   expect(decision(mode, 'write', { path: 'app.ts' }).action).toBe(mode === 'plan' ? 'deny' : mode === 'ask' ? 'ask' : 'allow');
   expect(decision(mode, 'bash', { command: 'npm test' }).action).toBe(mode === 'plan' ? 'deny' : mode === 'fullAccess' ? 'allow' : 'ask');
   expect(decision(mode, 'read', { path: 'app.ts' }, false).action).toBe(mode === 'fullAccess' ? 'allow' : 'ask');
  }
 });
 it('does not auto-allow escapes, sensitive files or symlinks outside the project', () => {
  fs.symlinkSync(root, path.join(cwd, 'outside'));
  // AGENTS.md 已移出敏感名单（说明文件），由独立用例钉住可读；其余凭据/执行配置路径仍受控。
  for (const target of ['../secret', 'outside/new.txt', '.env', '.pi/extensions/new.ts', '.git/config']) {
   expect(decision('autoEdit', 'write', { path: target }).action).toBe('ask');
   expect(decision('plan', 'read', { path: target }).action).toBe('ask');
   expect(decision('plan', 'write', { path: target }).action).toBe('deny');
  }
  expect(decision('garbage', 'read').action).toBe('deny');
 });
 it('plan keeps project research read-only but offers an approval exit for outside reads and extension tools', () => {
  // 2026-12-03 实报：plan 回合里 read('~/.pi/agent/AGENTS.md') 被硬拒、create_goal 被当「未知工具」拒绝，
  // 连只读复核都做不了。工作区只是默认范围：plan 下项目外读取与扩展工具改为走审批（ctx.ui.select 存在即可授权），
  // 写工具仍拒绝，保证规划回合本身不落盘。
  const home = path.join(root, 'home', '.pi', 'agent'); fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'AGENTS.md'), 'x');
  expect(decision('plan', 'read', { path: path.join(home, 'AGENTS.md') }).action).toBe('ask');
  expect(decision('plan', 'create_goal', { objective: 'x' }, false).action).toBe('ask');
  for (const mode of ['ask', 'autoEdit']) expect(decision(mode, 'read', { path: path.join(home, 'AGENTS.md') }).action, mode).toBe('ask');
  expect(decision('fullAccess', 'read', { path: path.join(home, 'AGENTS.md') }).action).toBe('allow');
  expect(decision('plan', 'write', { path: path.join(home, 'AGENTS.md') }).action).toBe('deny');
  expect(decision('plan', 'write', { path: 'app.ts' }).action).toBe('deny');
 });
 it('keeps AGENTS.md readable in place: instructions are not execution configuration', () => {
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# rules');
  for (const mode of ['plan', 'ask', 'autoEdit', 'fullAccess']) expect(decision(mode, 'read', { path: 'AGENTS.md' }).action, mode).toBe('allow');
 });
 it('previews exact replacement text with the target and work directory', () => {
  const target = path.join(cwd, 'a.txt'); fs.writeFileSync(target, 'old');
  const event = { toolName: 'write', input: { path: 'a.txt', content: 'new' } };
  const preview = approvalMessage(event, decision('ask', 'write', event.input), cwd);
  expect(preview).toContain('- old'); expect(preview).toContain('+ new'); expect(preview).toContain(target);
 });
});
function harness(mode = 'ask', select = vi.fn().mockResolvedValue('拒绝')) {
 vi.stubEnv('PI_DESKTOP_PERMISSION', mode);
 // 隔离外部 Desktop 连接的模式控制文件（如从 Desktop 内发起测试时继承的 PI_DESKTOP_MODE_FILE）。
 vi.stubEnv('PI_DESKTOP_MODE_FILE', '');
 const handlers: Record<string, Function> = {};
 const pi = { registerTool: vi.fn(), registerCommand: vi.fn(), on: (name: string, fn: Function) => { handlers[name] = fn; }, getAllTools: () => ['read', 'write', 'bash'].map(name => ({ name, sourceInfo: { source: 'builtin' } })), getActiveTools: () => ['read', 'write', 'bash'], setActiveTools: vi.fn(), appendEntry: vi.fn() };
 desktopPolicy(pi);
 const ctx = { cwd, signal: new AbortController().signal, ui: { select, setStatus: vi.fn() } };
 return { handlers, pi, ctx, select };
}
it('denied writes never reach execution; approvals are not reused', async () => {
 const { handlers, ctx, select } = harness();
 const event = { toolName: 'write', toolCallId: 'one', input: { path: 'blocked.txt', content: 'bad' } };
 for (let i = 0; i < 2; i++) { const result = await handlers.tool_call(event, ctx); if (!result?.block) fs.writeFileSync(path.join(cwd, 'blocked.txt'), 'bad'); }
 expect(fs.existsSync(path.join(cwd, 'blocked.txt'))).toBe(false); expect(select).toHaveBeenCalledTimes(2);
});
it('approved writes execute, but file changes during confirmation invalidate approval', async () => {
 const target = path.join(cwd, 'a.txt'); fs.writeFileSync(target, 'old');
 const h = harness('ask', vi.fn().mockResolvedValue('允许'));
 const event = { toolName: 'write', toolCallId: 'one', input: { path: 'a.txt', content: 'new' } };
 expect(await h.handlers.tool_call(event, h.ctx)).toBeUndefined();
 h.select.mockImplementation(async () => { fs.writeFileSync(target, 'concurrent change'); return '允许'; });
 expect((await h.handlers.tool_call(event, h.ctx)).block).toBe(true);
 expect(fs.readFileSync(target, 'utf8')).toBe('concurrent change');
});
it('parameter changes and cancellation invalidate the approval', async () => {
 const event = { toolName: 'bash', toolCallId: 'one', input: { command: 'pwd' } };
 const h = harness('ask', vi.fn(async () => { event.input.command = 'rm something'; return '允许'; }));
 expect((await h.handlers.tool_call(event, h.ctx)).block).toBe(true);
 const controller = new AbortController(); controller.abort();
 expect((await h.handlers.tool_call(event, { ...h.ctx, signal: controller.signal })).block).toBe(true);
});
it('plan mode restricts active tools and adds planning instructions', () => {
 const h = harness('plan'); h.handlers.session_start({}, h.ctx);
 expect(h.pi.setActiveTools).toHaveBeenCalledWith(['read', 'ask_user_question', 'desktop_update_plan', 'desktop_answer_complete']); // 结论回合在 plan 模式下需能声明/调用
 expect(h.handlers.before_agent_start({ systemPrompt: 'base' }).systemPrompt).toContain('计划模式');
 expect(h.pi.appendEntry).toHaveBeenCalledWith('desktop-policy-audit', expect.objectContaining({ mode: 'plan' }));
});

it('plan session: outside read asks the user, allow executes and is audited; write stays denied without asking', async () => {
  // 交接验收：未授权维持拦截（审批即入口），授权后同会话 read('~/.pi/agent/AGENTS.md') 成功。
  const outside = path.join(root, 'home', 'AGENTS.md'); fs.mkdirSync(path.dirname(outside), { recursive: true }); fs.writeFileSync(outside, '# rules');
  const h = harness('plan', vi.fn().mockResolvedValue('允许'));
  const read = { toolName: 'read', toolCallId: 'r1', input: { path: outside } };
  expect(await h.handlers.tool_call(read, h.ctx)).toBeUndefined();
  expect(h.select).toHaveBeenCalledTimes(1);
  expect(h.select.mock.calls[0][0].split(String.fromCharCode(10))[0]).toBe('Desktop 审批 · read');
  expect(h.pi.appendEntry).toHaveBeenCalledWith('desktop-policy-audit', expect.objectContaining({ type: 'tool', tool: 'read', decision: 'allow' }));
  // 规划回合不落盘：项目外写不弹审批直接拒绝
  const write = { toolName: 'write', toolCallId: 'w1', input: { path: outside, content: 'x' } };
  expect(await h.handlers.tool_call(write, h.ctx)).toEqual({ block: true, reason: '计划模式不允许修改文件' });
  expect(h.select).toHaveBeenCalledTimes(1);
});

it('keeps approval pending beyond two minutes and approves only after the user responds', async () => {
 vi.useFakeTimers();
 try {
  let resolve!: (choice:string)=>void;
  const select=vi.fn((_title,_options,opts)=>new Promise<string>(r=>{
   resolve=r;
   if(opts?.timeout) setTimeout(()=>r(false),opts.timeout);
   opts?.signal?.addEventListener('abort',()=>r(false),{once:true});
  }));
  const h=harness('ask',select);
  let settled=false;
  const waiting=h.handlers.tool_call({toolName:'write',toolCallId:'long',input:{path:'later.txt',content:'approved'}},h.ctx).then((result:any)=>{settled=true;return result;});
  await vi.advanceTimersByTimeAsync(24*60*60*1000);
  expect(settled).toBe(false);
  expect(select.mock.calls[0][2]).toEqual({signal:h.ctx.signal});
  resolve('允许');expect(await waiting).toBeUndefined();
 } finally { vi.useRealTimers(); }
});
it('cancels a pending approval through the task abort signal',async()=>{
 const controller=new AbortController();
 const h=harness('ask',vi.fn((_title,_options,opts)=>new Promise(resolve=>opts.signal.addEventListener('abort',()=>resolve(undefined),{once:true}))));
 const waiting=h.handlers.tool_call({toolName:'write',toolCallId:'stop',input:{path:'stop.txt',content:'never'}},{...h.ctx,signal:controller.signal});
 controller.abort();expect((await waiting).block).toBe(true);
});
