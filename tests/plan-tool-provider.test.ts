import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiBackend } from '../src/main/pi/backend';
import { SessionIndex } from '../src/main/pi/session-index';
import { PiRpcClient } from '../src/main/pi/rpc-client';
import { detectPlanPackage } from '../src/main/pi/plan-package';
import { registerDesktopPlan, registerAnswerTool, PLAN_TOOL_NAME, ANSWER_TOOL_NAME } from '../extensions/desktop-policy/plan.mjs';

// v0.1.47 回归（用户实测「启动报错」）：desktop_update_plan 被双注册 →
// pi 在扩展加载阶段抛同名冲突直接退出，每个会话都起不来，渲染层只剩
// 「Cannot read properties of null (reading 'id')」。
//
// 根因是**加载顺序**：desktop-policy 是 backend 传入的第一个 -e 扩展，
// registerDesktopPlan 靠「运行时探测同名工具是否已注册」让位给 npm 包，
// 但探测发生在包加载之前，必然落空。而 #193 起 pi-plan-tool 进了
// BUILTIN_PACKAGES（必定被注册），冲突从偶发变成必然。
//
// 修法：让位判定提到 launch 层（与 detectThirdPartyAsk 同模式），
// 由 backend 探测「谁会提供这个工具」并通过 PI_DESKTOP_PLAN_PACKAGE 告知扩展。
// 保留的必须是 npm 包——TUI 与 GUI 共用同一份实现（用户 2026-11-09 裁定）。
const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true })); vi.unstubAllEnvs(); });

function agentDirWith(layout: { packages?: unknown[]; installed?: string[]; extensions?: string[]; autoload?: string[] }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-provider-')));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, 'npm'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ packages: layout.packages ?? [] }, null, 2));
  for (const name of layout.installed ?? []) {
    const pkgDir = path.join(dir, 'npm', 'node_modules', name);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'index.mjs'), 'export default function () {}\n');
  }
  for (const name of layout.extensions ?? []) fs.mkdirSync(path.join(dir, 'extensions', name), { recursive: true });
  for (const name of layout.autoload ?? []) {
    const pkgDir = path.join(dir, 'npm', 'node_modules', name);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, pi: { extensions: ['./index.mjs'] } }));
  }
  return dir;
}

/** 记录 registerTool 调用的最小 pi 桩。 */
function fakePi(registered: string[] = []) {
  const calls: string[] = [];
  return {
    calls,
    pi: {
      registerTool: (tool: { name: string }) => { calls.push(tool.name); },
      getTools: () => registered.map(name => ({ name })),
    },
  };
}

describe('detectPlanPackage: 谁会提供 desktop_update_plan', () => {
  it('声明且真的装好了 → 由 npm 包提供', () => {
    const dir = agentDirWith({ packages: ['npm:@wengine-ai/pi-plan-tool@^0.0.1'], installed: ['@wengine-ai/pi-plan-tool'] });
    expect(detectPlanPackage(dir)).toEqual({ detected: true, source: 'npm:@wengine-ai/pi-plan-tool@^0.0.1' });
  });

  it('不带版本范围的声明同样识别', () => {
    const dir = agentDirWith({ packages: ['npm:@wengine-ai/pi-plan-tool'], installed: ['@wengine-ai/pi-plan-tool'] });
    expect(detectPlanPackage(dir).detected).toBe(true);
  });

  it('接受 {source} 对象形态的注册项', () => {
    const dir = agentDirWith({ packages: [{ source: 'npm:@wengine-ai/pi-plan-tool' }], installed: ['@wengine-ai/pi-plan-tool'] });
    expect(detectPlanPackage(dir).detected).toBe(true);
  });

  // 让位后如果包其实加载不了，desktop_update_plan 会整个消失（侧栏「进程」空掉、
  // --tools 里列了个不存在的工具）——比冲突更难排查。所以「声明了但没装」必须
  // 判为未检测到，让内置副本顶上（fail-open，与 plan.mjs 原设计意图一致）。
  it('声明了但没装进 node_modules → 不让位（内置副本兜底）', () => {
    const dir = agentDirWith({ packages: ['npm:@wengine-ai/pi-plan-tool@^0.0.1'] });
    expect(detectPlanPackage(dir)).toEqual({ detected: false });
  });

  it('识别手装到 extensions/ 目录的形态', () => {
    const dir = agentDirWith({ extensions: ['pi-plan-tool'] });
    expect(detectPlanPackage(dir)).toEqual({ detected: true, source: 'pi-plan-tool' });
  });

  it('识别 autoload 形态（无 settings.packages，靠 pi.extensions 清单）', () => {
    const dir = agentDirWith({ autoload: ['@wengine-ai/pi-plan-tool'] });
    expect(detectPlanPackage(dir).detected).toBe(true);
  });

  it('desktop-* 自己的扩展不算第三方提供方', () => {
    const dir = agentDirWith({ packages: ['npm:desktop-plan-tool'], extensions: ['desktop-plan-tool'], autoload: ['desktop-plan-tool'] });
    expect(detectPlanPackage(dir)).toEqual({ detected: false });
  });

  it('无关包不误判', () => {
    const dir = agentDirWith({ packages: ['npm:@wengine-ai/pi-subagents@^0.79.1'], installed: ['@wengine-ai/pi-subagents'] });
    expect(detectPlanPackage(dir)).toEqual({ detected: false });
  });

  it('settings.json 缺失或损坏时静默判无', () => {
    const dir = agentDirWith({});
    expect(detectPlanPackage(dir)).toEqual({ detected: false });
    fs.writeFileSync(path.join(dir, 'settings.json'), '{not json');
    expect(detectPlanPackage(dir)).toEqual({ detected: false });
    expect(detectPlanPackage(path.join(dir, 'nope'))).toEqual({ detected: false });
  });
});

describe('registerDesktopPlan: 内置副本让位', () => {
  it('launch 层判定包提供时不注册（PI_DESKTOP_PLAN_PACKAGE=1）', () => {
    vi.stubEnv('PI_DESKTOP_PLAN_PACKAGE', '1');
    const { calls, pi } = fakePi();
    registerDesktopPlan(pi);
    expect(calls).toEqual([]);
  });

  it('没有包时照常注册内置副本', () => {
    vi.stubEnv('PI_DESKTOP_PLAN_PACKAGE', '');
    const { calls, pi } = fakePi();
    registerDesktopPlan(pi);
    expect(calls).toEqual([PLAN_TOOL_NAME]);
  });

  it('运行时探测仍作为第二道防线：工具已注册就不重复注册', () => {
    vi.stubEnv('PI_DESKTOP_PLAN_PACKAGE', '');
    const { calls, pi } = fakePi([PLAN_TOOL_NAME]);
    registerDesktopPlan(pi);
    expect(calls).toEqual([]);
  });
});

describe('registerAnswerTool: 答完声明的批次早停判定', () => {
  // 早停只属于编排会话：显式给出编排环境，别依赖进程默认值（本文件单独跑时 env 可能没设）。
  beforeEach(() => { vi.stubEnv('PI_DESKTOP_ORCHESTRATOR', '1'); });

  /**
   * 造一套「注册即抓取」的假 pi：同时收工具定义与 tool_execution_end 监听器。
   * 早停由监听器就地改 event.result（pi 批次判定读的是同一个对象引用），所以测试必须驱动
   * 事件，而不是只看 execute() 的返回值。
   */
  function harness(branch: unknown[]) {
    const tools: Array<{ name: string; execute: (...a: any[]) => Promise<any> }> = [];
    const handlers: Array<(event: any, ctx: any) => void> = [];
    registerAnswerTool({
      registerTool: (t: any) => tools.push(t),
      on: (event: string, handler: any) => { if (event === 'tool_execution_end') handlers.push(handler); },
    } as any);
    const ctx = { sessionManager: { getBranch: () => branch } };
    const end = (toolName: string, toolCallId: string, result: any = {}, isError = false) => {
      const event: any = { toolName, toolCallId, result, isError };
      handlers.forEach(h => h(event, ctx));
      return event.result;
    };
    return { tools, handlers, ctx, end };
  }
  const assistant = (parts: unknown[]) => ({ type: 'message', message: { role: 'assistant', content: parts } });
  const user = (text: string) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
  const call = (id: string, name: string) => ({ type: 'toolCall', id, name, arguments: {} });
  const say = (text: string) => ({ type: 'text', text });

  it('声明工具本身无副作用：只回确认文本，不带 terminate 标记（早停由事件授权）', async () => {
    const h = harness([user('q'), assistant([say('答完了。'), call('c1', ANSWER_TOOL_NAME)])]);
    const result = await h.tools.find(t => t.name === ANSWER_TOOL_NAME)!.execute();
    expect(result.details).toEqual({ answered: true });
    expect(result.content).toEqual([{ type: 'text', text: '已声明：问题已答完，无需派发执行。' }]);
    expect('terminate' in result).toBe(false);
    expect('isError' in result).toBe(false); // 不能把收口声明当失败上报（会误进错误卡与重试组）
  });

  // 正文 + 独立声明：这条结果拿到 terminate，pi 就不会再发一轮工具结果请求。
  it('编排会话里正文后的独立声明 → 授权早停', async () => {
    const h = harness([user('q'), assistant([say('正因数是 1、2、7、14、49、98。'), call('c1', ANSWER_TOOL_NAME)])]);
    expect(h.end(ANSWER_TOOL_NAME, 'c1', { content: [], details: { answered: true } }).terminate).toBe(true);
  });

  // 同批混入顺手记的清单：清单结果也必须拿到 terminate，否则 pi 的 shouldTerminateToolBatch
  // 判到「有非终止结果」→ 整批不早停 → 多一次旧上下文请求（2026-12-23 复核指出的 P1）。
  it('同批的清单结果一起授权，混批也能收口', async () => {
    const h = harness([user('q'), assistant([say('约 20-30%。'), call('p1', PLAN_TOOL_NAME), call('a1', ANSWER_TOOL_NAME)])]);
    expect(h.end(PLAN_TOOL_NAME, 'p1', { content: [], details: { plan: [] } }).terminate).toBe(true);
    expect(h.end(ANSWER_TOOL_NAME, 'a1', { content: [], details: { answered: true } }).terminate).toBe(true);
  });

  // 清单先于声明结束也要成立：判定只看「发起这次调用的那条消息」，不依赖事件顺序。
  it('清单在声明之前结束同样授权', async () => {
    const h = harness([user('q'), assistant([call('p1', PLAN_TOOL_NAME), say('答案。'), call('a1', ANSWER_TOOL_NAME)])]);
    expect(h.end(PLAN_TOOL_NAME, 'p1', { content: [], details: { plan: [] } }).terminate).toBe(true);
  });

  // 阶段隔离：编排续跑回合（执行/复核/接管/结论）里误调声明不得截断该回合。
  it('编排续跑回合开启的批次不授权（执行者不得被一句声明掐掉）', async () => {
    const branch = [
      user('task'),
      { type: 'custom_message', customType: 'desktop-orchestrator-continue', content: '按计划执行', details: { role: 'executor', reason: 'plan-written' } },
      assistant([say('我顺手声明一下。'), call('a1', ANSWER_TOOL_NAME)]),
    ];
    const h = harness(branch);
    expect(h.end(ANSWER_TOOL_NAME, 'a1', { content: [], details: { answered: true } }).terminate).toBeUndefined();
    expect(h.end(PLAN_TOOL_NAME, 'p1', { content: [], details: { plan: [] } }).terminate).toBeUndefined();
  });

  // 续跑之后用户又发了新问题：新回合由用户开启，收口能力必须恢复（不能被旧续跑消息永久挡掉）。
  it('续跑之后的新用户提问恢复授权', async () => {
    const branch = [
      user('task'),
      { type: 'custom_message', customType: 'desktop-orchestrator-continue', content: '复核', details: { role: 'planner' } },
      user('那它们的和呢？'),
      assistant([say('和是 171。'), call('a2', ANSWER_TOOL_NAME)]),
    ];
    expect(harness(branch).end(ANSWER_TOOL_NAME, 'a2', { content: [], details: { answered: true } }).terminate).toBe(true);
  });

  it('非编排会话不授权（普通会话误调不得截断用户回合）', async () => {
    vi.stubEnv('PI_DESKTOP_ORCHESTRATOR', '0');
    const h = harness([user('q'), assistant([say('答完了。'), call('c1', ANSWER_TOOL_NAME)])]);
    expect(h.end(ANSWER_TOOL_NAME, 'c1', { content: [], details: { answered: true } }).terminate).toBeUndefined();
  });

  it('无正文的声明保留续跑（模型还没回答，不能掐掉）', async () => {
    const h = harness([user('q'), assistant([call('c1', ANSWER_TOOL_NAME)])]);
    expect(h.end(ANSWER_TOOL_NAME, 'c1', { content: [], details: { answered: true } }).terminate).toBeUndefined();
  });

  it('空白正文不算已回答', async () => {
    const h = harness([user('q'), assistant([say('   \n '), call('c1', ANSWER_TOOL_NAME)])]);
    expect(h.end(ANSWER_TOOL_NAME, 'c1', { content: [], details: { answered: true } }).terminate).toBeUndefined();
  });

  // 声明必须与这次调用同属一条消息：旧回合的声明不能替本批清单收口。
  it('只认同一条消息里的声明，不认上一回合的', async () => {
    const h = harness([
      user('q'),
      assistant([say('上一轮答案。'), call('old', ANSWER_TOOL_NAME)]),
      assistant([call('p2', PLAN_TOOL_NAME)]),
    ]);
    expect(h.end(PLAN_TOOL_NAME, 'p2', { content: [], details: { plan: [] } }).terminate).toBeUndefined();
    // 反过来：本条消息自带声明 → 授权（即使它不是分支最后一条）
    const pair = harness([
      user('q'),
      assistant([say('正因数是 1、2、7、14、49、98。'), call('a2', ANSWER_TOOL_NAME)]),
      assistant([call('other', 'read')]),
    ]);
    expect(pair.end(ANSWER_TOOL_NAME, 'a2', { content: [], details: { answered: true } }).terminate).toBe(true);
  });

  it('失败结果与无关工具一律不授权', async () => {
    const h = harness([user('q'), assistant([say('答完了。'), call('a1', ANSWER_TOOL_NAME)])]);
    expect(h.end(ANSWER_TOOL_NAME, 'a1', { content: [], isError: true }, true).terminate).toBeUndefined();
    expect(h.end('read', 'r1', { content: [] }).terminate).toBeUndefined();
  });

  // fail-safe：读不到转写宁可多发一次请求（旧行为），也不能静默吞掉回答。
  it('转写不可用时保留续跑', () => {
    const handlers: Array<(event: any, ctx: any) => void> = [];
    registerAnswerTool({
      registerTool: () => {},
      on: (event: string, handler: any) => { if (event === 'tool_execution_end') handlers.push(handler); },
    } as any);
    const grant = (ctx: any) => {
      const event: any = { toolName: ANSWER_TOOL_NAME, toolCallId: 'c1', result: {}, isError: false };
      handlers.forEach(h => h(event, ctx));
      return event.result.terminate;
    };
    expect(grant(undefined as any)).toBeUndefined();
    expect(grant({ sessionManager: { getBranch: () => { throw new Error('transcript unavailable'); } } })).toBeUndefined();
  });

  // 嵌套调用（ctx.executeTool / codemode 脚本内部发起）也会发 tool_execution_end，并带
  // parentToolCallId（pi 1.11.0 nested-tool-calls.js:157 → agent-session.js:512 原样转发）。
  // 它不是模型直接发起的声明、也不进转写，因此绝不能替外层批次收口：守卫必须是显式的，
  // 不能依赖「嵌套 id 不在转写里」这个巧合（外层若真有同形 id 就会误授权）。
  it('嵌套调用结束事件一律不授权（子调用不得掐掉外层批次）', async () => {
    const handlers: Array<(event: any, ctx: any) => void> = [];
    registerAnswerTool({
      registerTool: () => {},
      on: (event: string, handler: any) => { if (event === 'tool_execution_end') handlers.push(handler); },
    } as any);
    // 外层消息本身满足「正文 + 声明」——嵌套的清单/声明结果仍不得拿到 terminate
    const branch = [
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } },
      { type: 'message', message: { role: 'assistant', content: [
        { type: 'text', text: '答案。' },
        { type: 'toolCall', id: 'a1', name: ANSWER_TOOL_NAME, arguments: {} },
      ] } },
    ];
    const ctx = { sessionManager: { getBranch: () => branch } };
    const grant = (event: any) => { handlers.forEach(h => h(event, ctx)); return event.result.terminate; };
    // 嵌套声明：形状与顶层声明一致（同 id、同批有正文），只有 parentToolCallId 能区分
    expect(grant({ toolName: ANSWER_TOOL_NAME, toolCallId: 'a1', parentToolCallId: 'outer', result: {}, isError: false })).toBeUndefined();
    // 嵌套清单：同样拒绝
    expect(grant({ toolName: PLAN_TOOL_NAME, toolCallId: 'p1', parentToolCallId: 'outer', result: {}, isError: false })).toBeUndefined();
    // 顶层声明自身仍然授权（守卫不得误伤正常路径）
    expect(grant({ toolName: ANSWER_TOOL_NAME, toolCallId: 'a1', result: {}, isError: false })).toBe(true);
  });

  it('监听器注册在 tool_execution_end（早停必须赶在 pi 批次判定前落定）', () => {
    const events: string[] = [];
    registerAnswerTool({ registerTool: () => {}, on: (event: string) => events.push(event) } as any);
    expect(events).toContain('tool_execution_end');
  });
});

describe('backend launch: 把提供方判定传给子进程', () => {
  async function launchEnv(layout: { packages?: unknown[]; installed?: string[] }) {
    const dir = agentDirWith(layout);
    const owned = path.join(dir, 'desktop'); fs.mkdirSync(owned);
    const backend = new PiBackend(
      { executable: process.execPath, version: '0.85.1', supported: true, agentDir: dir, sessionDirs: [dir], diagnostics: [] },
      new SessionIndex([owned], owned), owned,
      path.resolve('extensions/desktop-policy/index.mjs'), () => {},
    );
    let captured: NodeJS.ProcessEnv | undefined;
    backend.clientFactory = (_command, args, cwd, env) => {
      captured = env;
      return new PiRpcClient(process.execPath, [path.resolve('tests/fixtures/fake-pi.mjs'), ...args], cwd, env);
    };
    try {
      await backend.connect({ cwd: dir, trustProject: false, permission: 'ask' });
      return captured!;
    } finally { backend.dispose(); }
  }

  it('包已装 → 置 PI_DESKTOP_PLAN_PACKAGE=1，内置副本让位', async () => {
    const env = await launchEnv({ packages: ['npm:@wengine-ai/pi-plan-tool@^0.0.1'], installed: ['@wengine-ai/pi-plan-tool'] });
    expect(env.PI_DESKTOP_PLAN_PACKAGE).toBe('1');
  });

  it('没有包 → 不置标记，内置副本注册', async () => {
    const env = await launchEnv({ packages: [] });
    expect(env.PI_DESKTOP_PLAN_PACKAGE).toBeUndefined();
  });

  // env 从 process.env 展开而来：Desktop 若从某个已置该变量的 pi 会话里启动，
  // 陈旧值会让「没有包」的会话也跳过注册 → 清单工具整个消失。必须显式清掉。
  it('清掉继承来的陈旧标记', async () => {
    vi.stubEnv('PI_DESKTOP_PLAN_PACKAGE', '1');
    const env = await launchEnv({ packages: [] });
    expect(env.PI_DESKTOP_PLAN_PACKAGE).toBeUndefined();
  });
});
