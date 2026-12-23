import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingsService } from '../src/main/pi/settings-service';
import { PiRpcClient } from '../src/main/pi/rpc-client';
import { PiBackend } from '../src/main/pi/backend';
import { SessionIndex } from '../src/main/pi/session-index';
import { discoverPi } from '../src/main/pi/environment';
import type { PiEvent } from '../src/shared/pi';
import type { OrchestratorPair } from '../src/shared/orchestrator';
import { ORCHESTRATOR_TAKEOVER_STALL_LIMIT } from '../src/main/pi/orchestrator';

/**
 * Orchestrator 切片 1：真实 bundled pi + 本地模拟双模型（零计费）。
 * backend 在同一会话内按阶段切换 A/B 并自动续跑；模型服务侧记录的请求序列就是证据。
 *
 *   规划 A（写清单）→ 执行 B → 复核 A（改清单=修订）→ 执行 B → 复核 A（不改）→ 完成
 */
const roots: string[] = [];
const backends: PiBackend[] = [];
let server: http.Server | undefined;
afterEach(async () => {
  backends.splice(0).forEach(b => b.dispose());
  if (server) { server.closeAllConnections(); await new Promise<void>(r => server!.close(() => r())); server = undefined; }
  roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true }));
});
const real = process.env.PI_TEST_RUNTIME === 'bundled' ? 'bundled' : process.env.PI_TEST_EXECUTABLE;

const PAIR: OrchestratorPair = { planner: { provider: 'orch', modelId: 'model-a' }, executor: { provider: 'orch', modelId: 'model-b' }, reworkLimit: 2 };

/** 模型服务脚本：按「角色 + 回合内是否已有工具结果」决定回复。 */
type Script = (model: string, turnStart: boolean, turnIndex: number) => { deltas: any[]; finish: string | null; delayMs?: number };

async function harness(script: Script, holdExecutor?: Promise<void>, persisted = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-slice1-')));
  roots.push(root);
  const agent = path.join(root, 'agent'); const project = path.join(root, 'project'); const owned = path.join(agent, 'sessions', 'desktop');
  fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(owned, { recursive: true });
  const requests: Array<{ model: string; lastRole: string; turn: number; tools: string[]; firstUser: string; lastUser: string; system: string }> = [];
  const turnCounter: Record<string, number> = {};
  server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const turnStart = (body.messages ?? []).at(-1)?.role === 'user';
    if (turnStart) turnCounter[body.model] = (turnCounter[body.model] ?? 0) + 1;
    const turn = turnCounter[body.model] ?? 1;
    const firstUser = JSON.stringify(((body.messages ?? []).find((m: any) => m.role === 'user')?.content ?? ''));
    const system = JSON.stringify((body.messages ?? []).filter((m: any) => m.role === 'system').map((m: any) => m.content));
    requests.push({ model: body.model, lastRole: (body.messages ?? []).at(-1)?.role, turn, tools: (body.tools ?? []).map((t: any) => t.function.name), firstUser, lastUser: JSON.stringify((body.messages ?? []).at(-1)?.content ?? ''), system });
    if (body.model === 'model-b') await holdExecutor;
    const { deltas, finish, delayMs } = script(body.model, turnStart, turn);
    if (delayMs) await new Promise(r => setTimeout(r, delayMs));
    if (finish === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const d of deltas) res.write('data: ' + JSON.stringify({ id: 'o', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: d, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'o', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ retry: { enabled: false }, packages: [] }));
  fs.writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { orch: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'local-only',
    models: [
      { id: 'model-a', name: 'Planner A', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 1000 },
      { id: 'model-b', name: 'Executor B', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 1000 },
    ],
  } } }));
  const env = discoverPi(real === 'bundled' ? { runtime: 'bundled', agentDir: agent } : { executable: real, agentDir: agent }, real === 'bundled' ? { PATH: '' } : { PATH: process.env.PATH }, process.env.PI_TEST_RUNTIME_DIR);
  const index = new SessionIndex([path.join(agent, 'sessions')], owned);
  const events: PiEvent[] = [];
  const backend = new PiBackend(env, index, owned, path.resolve('extensions/desktop-policy/index.mjs'), e => events.push(e), persisted ? root : undefined);
  backends.push(backend);
  const settledCount = (key: string) => events.filter(e => e.type === 'rpc' && e.key === key && e.event.type === 'agent_settled').length;
  const waitSettled = async (key: string, before: number, timeout = 20000) => {
    await vi.waitFor(() => expect(settledCount(key)).toBeGreaterThan(before), { timeout, interval: 100 });
  };
  return { root, backend, events, requests, project, owned, settledCount, waitSettled };
}

it.skipIf(!real).each(['tool', 'equal override', 'edit race'])('stops the old model and preserves queued input on pair change (%s)', async mode => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstExecutor = true;
  const { root, project, backend, requests } = await harness((model, start, turn) => {
    if (model === 'model-a' && start && turn === 1) return { deltas: [planCall('plan', 'inspect')], finish: 'tool_calls' };
    if (model === 'model-b' && firstExecutor && mode === 'tool') {
      firstExecutor = false;
      return { deltas: [{role:'assistant', tool_calls:[{index:0,id:'read',type:'function',function:{name:'read',arguments:JSON.stringify({path:'sample.txt'})}}]}], finish:'tool_calls' };
    }
    return { deltas: [text('ok')], finish: 'stop' };
  }, gate, true);
  fs.writeFileSync(path.join(project, 'sample.txt'), 'sample');
  const prefs = new SettingsService({} as any, root, '');
  const global = mode === 'equal override' ? PAIR : { ...PAIR, planner: PAIR.executor };
  prefs.savePreferences({ orchestratorPair: global, orchestratorProjectPair: {cwd:project, pair:PAIR} });
  const run = await backend.connect({ cwd:project, permission:'ask', trustProject:false, orchestrator:PAIR });
  await backend.prompt(run.key, 'task', 'followUp');
  await vi.waitFor(() => expect(requests.at(-1)?.model).toBe('model-b'), {timeout:10000});
  const waiting = mode === 'edit race' ? ['QUEUE-X','UNTOUCHED'] : ['QUEUE-X'];
  const sends: Promise<unknown>[] = [];
  for (const message of waiting) {
    sends.push(backend.prompt(run.key, message, 'followUp'));
    await vi.waitFor(() => expect(backend.runs()[0].queue?.some(q => q.text === message && !q.pendingSync)).toBe(true));
  }
  const before = requests.length;
  const edit = mode === 'edit race' ? expect(backend.queueEdit(run.key, {type:'edit', index:0, text:'edited'})).rejects.toThrow('配对') : undefined;
  prefs.savePreferences({orchestratorProjectPair:{cwd:project, pair:null}});
  try { await backend.onOrchestratorPreferencesChanged(); } finally { release(); }
  await Promise.all([...sends, edit]);
  expect(backend.runs()[0].orchestrator?.phase).toBe('cancelled');
  expect(backend.runs()[0].queue?.map(q => q.text)).toEqual(waiting);
  expect((await backend.stop(run.key)).followUp).toEqual(waiting);
  await backend.prompt(run.key, 'next explicit task', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), {timeout:10000});
  expect(requests.slice(before).map(r => [r.model, r.lastRole])).toEqual([[global.planner.modelId, 'user']]);
}, 30000);

// R-plan-02（2026-12-21 用户实报）：复核通过后对话的最后一条消息必须是规划者对用户问题的
// 直接回答，不能是复核者的「验收通过 + 复验表」。
it.skipIf(!real)('review pass is followed by a planner concluding turn that is the last assistant message', async () => {
  // 首回合：规划者写清单（工具调用后同回合续跑，直接给结论式文字结束首回合）。
  // 用 turnStart（最后一条消息是 user）区分新回合；工具结果续跑的最后一条消息是 tool，不是 turnStart。
  let plannerTurns = 0;
  const { root, backend, requests } = await harness((model, turnStart) => {
    if (model === 'model-a') {
      if (!turnStart) return { deltas: [text('PLANNER continuing after tool result')], finish: 'stop' };
      plannerTurns += 1;
      // 规划者第 1 个回合 = 首回合（写清单）；第 2 = 复核；第 3 = 结论
      if (plannerTurns === 1) return { deltas: [planCall('p1', 'compute cost uplift')], finish: 'tool_calls' };
      return { deltas: [text(plannerTurns === 2 ? 'REVIEW: looks fine' : 'CONCLUSION: cost rises about 24% at 91% hit rate.')], finish: 'stop' };
    }
    return { deltas: [text('EXECUTED')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '如果缓存命中率下降 5 个百分点，成本上浮多少？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), { timeout: 60000 });
  // 角色序列：规划(写清单) → 执行 → 复核 → 结论，结论回合由规划者模型承担
  const roleSeq = requests.map(x => x.model);
  expect(roleSeq.at(-1)).toBe('model-a');
  // 第 2 个 model-a 是首回合写清单后的工具结果续跑（同一规划回合，非新相位）
  expect(roleSeq).toEqual(['model-a', 'model-a', 'model-b', 'model-a', 'model-a']);
  const lastPrompt = requests.at(-1)!;
  expect(lastPrompt.lastRole).toBe('user');
  expect(lastPrompt.firstUser).toContain('缓存命中率');
  // 结论指令不得要求验收表 / 工具调用
  // 结论指令 = 面向用户的结论，不是复核指令，也不是验收表
  const instruction = requests.at(-1)!.lastUser; // 本次 handoff 指令（最后一条 user 消息）
  expect(instruction).toContain('最终结论');
  expect(instruction).not.toContain('只读复核执行结果');
  expect(instruction).toContain('不要调用任何工具');
  const handoffs = backend.runs()[0].orchestrator!.handoffs.map(h => h.reason);
  expect(handoffs).toEqual(['plan-written', 'executor-done', 'review-passed', 'concluded']);
}, 90000);

// 纯问答：正文 + 顺手记的清单 + 答完声明挤在同一条回复里，也只允许一次模型请求。
// pi 的批次契约要求「同批每个结果都 terminate」，清单工具却来自 npm 包（内置副本必须与它
// 逐行一致，不能单方面改定义）——修法是在 desktop-policy 的 tool_execution_end 里就地给
// 同一批的清单结果补上 terminate：pi 串行 await 监听器（agent.js:440），且事件里的 result
// 与 shouldTerminateToolBatch 读的是同一个对象引用，所以补标记在批次判定前生效。
it.skipIf(!real)('a checklist note batched with the answer declaration still costs exactly one request', async () => {
  const { root, backend, requests } = await harness((model, turnStart) => {
    if (model === 'model-a' && turnStart) return { deltas: [text('ANSWER: about 20-30%.'), planCall('n1', 'notes only'), { role: 'assistant', tool_calls: [{ index: 1, id: 'a1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls' };
    return { deltas: [text('EXECUTED')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '成本上浮多少？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), { timeout: 60000 });
  expect(requests.map(x => x.model)).toEqual(['model-a']); // 同批清单不得再触发一次工具结果回合
  expect(requests.filter(x => x.lastRole === 'tool')).toEqual([]);
  expect(requests.every(x => x.model !== 'model-b')).toBe(true);
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual(['answered']);
}, 90000);

// 计划模式下的纯问答声明：同回合写了清单也不能停在「等待批准计划」——用户只是问了个问题。
// 旧行为：backend 的 plan 审批门在 answered 之前判定，只要本回合动过清单就置 planReady 并返回，
// 任务永远停在 planning 等用户点「按计划执行」（R-plan-02 明记「立即 done、不派发 B、不进复核」）。
it.skipIf(!real)('a answered question in plan mode closes without waiting for plan approval', async () => {
  const { root, backend, requests } = await harness((model, turnStart) => {
    if (model === 'model-a' && turnStart) return { deltas: [text('ANSWER: 6 个。'), planCall('n1', 'note'), { role: 'assistant', tool_calls: [{ index: 1, id: 'a1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls' };
    return { deltas: [text('STALE: 不该发生的一轮')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'plan', executionMode: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '98 有几个因数？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), { timeout: 20000 });
  expect(backend.runs()[0].planReady).toBeFalsy();
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual(['answered']);
  expect(requests.every(x => x.model !== 'model-b')).toBe(true);
}, 60000);

// 嵌套发起的答完声明不得参与编排判定：pi 1.11.0 对 ctx.executeTool / codemode 内部调用也发
// tool_execution_end 并带 parentToolCallId（nested-tool-calls.js:157 → agent-session.js:512）。
// 这类调用不是模型直接发起的声明，若当成「已答完」会让 plan 模式跳过审批、把任务提前收口。
it.skipIf(!real)('a declaration issued by a nested tool call never answers or approves the task', async () => {
  const { root, backend, requests } = await harness((model, turnStart, turn) => {
    if (model === 'model-a' && turnStart && turn === 1) return { deltas: [planCall('p1', '真正要实施的计划')], finish: 'tool_calls' };
    return { deltas: [text('ok')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'plan', executionMode: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '先调研再实施', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].status).toBe('idle'), { timeout: 30000 });
  // 注入嵌套声明的结束事件（形状与顶层声明一致，只多一个 parentToolCallId）。
  const live = (backend as any).active.get(r.key);
  (backend as any).onEvent(live, { type: 'tool_execution_end', toolName: 'desktop_answer_complete', toolCallId: 'nested-a', parentToolCallId: 'outer', result: {}, isError: false });
  await backend.prompt(r.key, '继续', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].planReady).toBe(true), { timeout: 30000 });
  expect(backend.runs()[0].orchestrator?.phase).toBe('planning');
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual([]);
  expect(requests.every(x => x.model !== 'model-b')).toBe(true);
}, 90000);

// 阶段隔离：答完声明只在「用户提问开启的规划回合」成立。执行者中途误调不得掐掉自己的实施
// 回合（它后面的工具结果还得回读），也不得把任务判成 answered 提前收口。
it.skipIf(!real)('a stray declaration during the executor round neither truncates it nor answers the task', async () => {
  const { root, backend, requests } = await harness((model, turnStart, turn) => {
    if (model === 'model-a' && turnStart && turn === 1) return { deltas: [planCall('p1', 'inspect')], finish: 'tool_calls' };
    // 执行者：正文 + 误调声明。未授权早停 → 必须还有一次工具结果回合把它跑完。
    if (model === 'model-b' && turnStart) return { deltas: [text('WORK: 先改一半。'), { role: 'assistant', tool_calls: [{ index: 0, id: 'x1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls' };
    if (model === 'model-b') return { deltas: [text('WORK DONE: 剩余项已完成并取证。')], finish: 'stop' };
    return { deltas: [text('ok')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '加一个守卫并补测试', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.handoffs.map(h => h.reason)).toEqual(['plan-written', 'executor-done', 'review-passed', 'concluded']), { timeout: 60000 });
  expect(backend.runs()[0].orchestrator!.handoffs.some(h => h.reason === 'answered')).toBe(false);
  expect(requests.filter(x => x.model === 'model-b').length).toBe(2); // 工具结果回合没被声明掐掉
}, 90000);

// 跨任务复位：同一个会话里上一任务的「已答完」不得影响下一任务的计划审批。
it.skipIf(!real)('a previous answered task does not skip the next task plan approval', async () => {
  const { root, backend } = await harness((model, turnStart, turn) => {
    if (model === 'model-a' && turnStart && turn === 1) return { deltas: [text('ANSWER: 6 个。'), planCall('n1', 'note'), { role: 'assistant', tool_calls: [{ index: 1, id: 'a1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls' };
    if (model === 'model-a' && turnStart) return { deltas: [planCall('n2', '真正要实施的计划')], finish: 'tool_calls' };
    return { deltas: [text('EXECUTED')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'plan', executionMode: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '98 有几个因数？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), { timeout: 30000 });
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual(['answered']);
  await backend.prompt(r.key, '实现它并补测试', 'followUp');
  // 新任务的规划回合写了清单且没有声明：必须回到「等待批准计划」，而不是被上一任务的 answered 放过。
  await vi.waitFor(() => expect(backend.runs()[0].planReady).toBe(true), { timeout: 30000 });
  expect(backend.runs()[0].orchestrator?.phase).toBe('planning');
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual([]); // 新任务未被旧声明污染
}, 90000);

// 纯问答收口：answer_complete 与正文在同一条响应里，工具结果不能触发旧上下文续跑。
it.skipIf(!real)('answer_complete with a final answer skips the stale-context continuation request', async () => {
  const { root, backend, requests } = await harness((model, turnStart) => {
    if (model === 'model-a' && turnStart) return { deltas: [text('FINAL ANSWER: 98 的正因数是 1、2、7、14、49、98。'), { role: 'assistant', tool_calls: [{ index: 0, id: 'a1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls' };
    // 若 answer_complete 未终止，这条第二次请求会像生产转写一样误读旧任务计划和图片历史。
    return { deltas: [text('STALE CONTINUATION: 继续清理旧任务中的微信、Docker 和 JetBrains 缓存。')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, '98 能被哪些数字整除？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'), { timeout: 60000 });
  expect(requests.map(x => x.model)).toEqual(['model-a']);
  expect(requests[0].tools).toContain('desktop_answer_complete');
  expect(backend.runs()[0].orchestrator!.handoffs.map(h => h.reason)).toEqual(['answered']);
}, 90000);

// 终止的是工具后的自动续跑，不是用户排队追问：追问必须仍在新回合送达。
it.skipIf(!real)('answer_complete termination still delivers a queued follow-up prompt', async () => {
  const { root, backend, requests } = await harness((model, turnStart, turn) => {
    if (model === 'model-a' && turnStart && turn === 1) return { deltas: [text('FINAL ANSWER: 6 个。'), { role: 'assistant', tool_calls: [{ index: 0, id: 'a1', type: 'function', function: { name: 'desktop_answer_complete', arguments: '{}' } }] }], finish: 'tool_calls', delayMs: 500 };
    if (model === 'model-a' && turnStart) return { deltas: [text('FOLLOWUP ANSWER: 因数之和是 171。')], finish: 'stop' };
    return { deltas: [text('STALE CONTINUATION: 误读旧任务。')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: root, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  const first = backend.prompt(r.key, '98 有几个因数？', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'), { timeout: 10000 });
  const second = backend.prompt(r.key, '那它们的和呢？', 'followUp');
  await Promise.all([first, second]);
  // 先等追问真的被投递（异步），再判形状：工具结果续跑请求的最后一条消息是 tool。
  await vi.waitFor(() => expect(requests.some(x => x.lastUser.includes('它们的和'))).toBe(true), { timeout: 30000, interval: 100 });
  expect(requests.filter(x => x.lastRole === 'tool')).toEqual([]);
  expect(requests.map(x => x.model)).toEqual(['model-a', 'model-a']);
}, 90000);

it.skipIf(!real)('routes stale project selections to the private pair and blocks an unavailable override', async () => {
  const {backend, project, requests, waitSettled} = await harness(() => ({deltas:[text('ok')],finish:'stop'}));
  const personal = {...PAIR, planner: PAIR.executor};
  let override = personal;
  backend.projectPairFor = cwd => cwd === project ? override : undefined;
  const r = await backend.connect({cwd:project, permission:'ask', trustProject:false, orchestrator:PAIR});
  expect(r.orchestratorPair).toEqual(personal);
  await backend.prompt(r.key,'first','followUp');
  await waitSettled(r.key,0);
  override = {...personal, planner:{provider:'unavailable',modelId:'missing'}};
  await expect(backend.prompt(r.key,'second','followUp')).rejects.toThrow();
  expect(requests.map(x=>x.model)).toEqual(['model-b']);
});

it.skipIf(!real)('restores the selected first-prompt model after a failed switch', async () => {
  const { backend, project, requests, waitSettled } = await harness(() => ({ deltas: [text('ok')], finish: 'stop' }));
  const selectedModel = { provider: 'orch', id: 'model-b' };
  const run = await backend.connectInteractive({ cwd: project, permission: 'ask', trustProject: false, selectedModel });
  await backend.model(run.key, selectedModel.provider, selectedModel.id);
  backend.clientFactory = (command, args, cwd, env) => {
    if (env.PI_DESKTOP_ORCHESTRATOR === '1') throw new Error('injected launch failure');
    return new PiRpcClient(command, args, cwd, env);
  };
  await expect(backend.enableOrchestrator(run.key, run.generation, PAIR)).rejects.toThrow('injected launch failure');
  const restored = backend.runs()[0];
  expect(restored.firstPromptModel).toEqual(selectedModel);
  expect(restored.model?.id).toBe(selectedModel.id);
  await backend.prompt(run.key, 'first message', 'followUp', undefined, false, { ...selectedModel, generation: restored.generation });
  await waitSettled(run.key, 0);
  expect(requests.map(request => request.model)).toEqual([selectedModel.id]);
});

it.skipIf(!real)('switches an existing idle session and continues its exact history through planner and executor', async () => {
  const {backend, project, requests, waitSettled} = await harness((model,start,turn) => model === 'model-a' && start && turn === 1
    ? {deltas:[planCall('plan-old', 'inspect')],finish:'tool_calls'} : {deltas:[text('ok')],finish:'stop'});
  const r = await backend.connect({cwd:project, permission:'ask',trustProject:false});
  await backend.model(r.key, 'orch','model-b');
  await backend.prompt(r.key,'original-history-marker','followUp');
  await waitSettled(r.key, 0);
  await expect(backend.enableOrchestrator(r.key,'stale',PAIR)).rejects.toThrow();
  await expect(backend.enableOrchestrator(r.key,r.generation,{...PAIR,executor:{provider:'orch',modelId:'missing'}})).rejects.toThrow('不可用');
  expect(backend.runs()[0].generation).toBe(r.generation);
  const active = await backend.enableOrchestrator(r.key,r.generation,PAIR);
  expect(active.key).toBe(r.key);
  expect(active.file).toBe(r.file);
  expect(active.accessMode).toBe('ask');
  expect(requests).toHaveLength(1);
  await backend.prompt(active.key,'continue existing work','followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'),{timeout:5000});
  // 末尾多一个 model-a：复核通过后的规划者结论回合（R-plan-02：最后一条必须是回答）
  expect(requests.filter(r=>r.lastRole==='user').map(r=>r.model)).toEqual(['model-b','model-a','model-b','model-a','model-a']);
  expect(requests.every(r=>r.firstUser.includes('original-history-marker'))).toBe(true);
},15000);

it.skipIf(!real)('unavailable planner leaves an idle session able to select another model', async () => {
  const { backend, requests, project } = await harness(() => ({ deltas: [text('ok')], finish: 'stop' }));
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'ask',
    orchestrator: { ...PAIR, planner: { provider: 'orch', modelId: 'removed' } } });
  await expect(backend.prompt(run.key, '开始', 'followUp')).rejects.toThrow('模型');
  expect(requests).toHaveLength(0);
  expect(backend.runs().find(r => r.key === run.key)?.accessMode).toBe('ask');
  expect((await backend.model(run.key, 'orch', 'model-b')).orchestratorPair).toBeUndefined();
});

const planCall = (id: string, step: string) => ({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name: 'desktop_update_plan', arguments: JSON.stringify({ plan: [{ step, status: 'in_progress' }] }) } }] });
const text = (t: string) => ({ role: 'assistant', content: t });

it.skipIf(!real)('orchestrator: A plans → B executes → A reviews (revises) → B executes → A reviews (ok) → done', async () => {
  // 规划 A：首回合写清单；复核回合 1 改清单（返工）；复核回合 2 不改。执行 B：纯文本。
  const script: Script = (model, turnStart, turn) => {
    if (!turnStart) return { deltas: [text('ok')], finish: 'stop' };
    if (model === 'model-a') {
      if (turn === 1) return { deltas: [planCall('plan-1', '第一步')], finish: 'tool_calls' };
      if (turn === 2) return { deltas: [planCall('plan-2', '第一步（修订）')], finish: 'tool_calls' };
      return { deltas: [text('验收通过')], finish: 'stop' };
    }
    return { deltas: [text('执行完成')], finish: 'stop' };
  };
  const { backend, requests, project, settledCount, waitSettled } = await harness(script);
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  const before = settledCount(run.key);
  await backend.prompt(run.key, '修复折叠侧栏', 'followUp');
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.status).toBe('idle'), { timeout: 30000, interval: 100 });
  // 等所有阶段跑完：A 规划、B、A 复核1、B、A 复核2、A 结论 = 6 个推理回合（+ 规划/复核回合的工具续轮）
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000, interval: 100 });
  void before; void waitSettled;

  // 模型服务收到的回合序列（按回合首请求统计，忽略工具续轮）
  const turns = requests.filter(r => r.lastRole === 'user').map(r => r.model);
  expect(turns).toEqual(['model-a', 'model-b', 'model-a', 'model-b', 'model-a', 'model-a']);
  // 同一会话文件
  expect(backend.runs().find(r => r.key === run.key)!.file).toBe(run.file);
  const task = backend.runs().find(r => r.key === run.key)!.orchestrator!;
  expect(task.phase).toBe('done');
  expect(task.reworks).toBe(1);
  expect(task.planRevision).toBe(2);
  expect(task.handoffs.map(h => h.reason)).toEqual(['plan-written', 'executor-done', 'plan-revised', 'executor-done', 'review-passed', 'concluded']);
  const entries = (backend as any).index.history(run.key).entries;
  expect(entries.filter((e: any) => e.type === 'message' && e.message?.role === 'user')).toHaveLength(1);
  const handoffs = entries.filter((e: any) => e.type === 'custom_message' && e.customType === 'desktop-orchestrator-continue');
  expect(handoffs.map((e: any) => e.details.role)).toEqual(['executor','planner','executor','planner','planner']); // 末尾 planner = 结论回合
  expect(handoffs.every((e: any) => e.details.taskId === task.taskId)).toBe(true);
}, 60000);

it.skipIf(!real)('orchestrator phases never touch the access mode of a user who did not choose plan', async () => {
  // 用户实报：编排内部「规划→执行→复核」把会话切成计划模式再切回，策略扩展随之收窄
  // 工具表并对扩展工具弹审批——用户明明开着完全访问却被反复追问。内部相位必须对用户
  // 完全透明。采样单个时刻会漏掉瞬时切换（相位推进很快），因此采集整段事件流里
  // 出现过的每一个 accessMode：只要内部切过 plan，这里就会看到。
  const { backend, project, owned, events } = await harness((model, start, turn) => {
    if (model === 'model-a' && start && turn === 1) return { deltas: [planCall('p', 'inspect')], finish: 'tool_calls' };
    return { deltas: [text('ok')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: project, permission: 'fullAccess', trustProject: false, orchestrator: PAIR });
  await backend.prompt(r.key, 'task', 'followUp');
  await vi.waitFor(() => expect(backend.runs().find(x => x.key === r.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000 });
  const seen = [...new Set(events.filter(e => e.type === 'run' && e.run.key === r.key).map(e => (e as any).run.accessMode))];
  expect(seen).toEqual(['fullAccess']);
  expect(fs.readFileSync(path.join(owned, '.mode-' + r.key), 'utf8')).toBe('fullAccess');
  expect(backend.runs().find(x => x.key === r.key)?.accessMode).toBe('fullAccess');
}, 60000);

it.skipIf(!real)('a user who chose plan keeps the plan-then-execute permission flow', async () => {
  // 用户自己选计划模式时，「规划只读 → 批准后按执行权限实施 → 收口回到 plan」是用户
  // 可见的意图，必须保留。相位推进很快，单点采样会漏掉中间态，故采集整段事件流。
  const { backend, project, owned, events } = await harness((model, start, turn) => {
    if (model === 'model-a' && start && turn === 1) return { deltas: [planCall('p', 'inspect')], finish: 'tool_calls' };
    return { deltas: [text('ok')], finish: 'stop' };
  });
  const r = await backend.connect({ cwd: project, permission: 'plan', executionMode: 'fullAccess', trustProject: false, orchestrator: PAIR });
  const modeFile = path.join(owned, '.mode-' + r.key);
  await backend.prompt(r.key, 'task', 'followUp');
  await vi.waitFor(() => expect(backend.runs().find(x => x.key === r.key)?.planReady).toBe(true), { timeout: 20000 });
  expect(fs.readFileSync(modeFile, 'utf8')).toBe('plan');
  const task = backend.runs().find(x => x.key === r.key)!.orchestrator!;
  await backend.approveOrchestratorPlan(r.key, task.taskId, task.planRevision);
  await vi.waitFor(() => expect(backend.runs().find(x => x.key === r.key)?.orchestrator?.phase).toBe('done'), { timeout: 20000 });
  const seen = [...new Set(events.filter(e => e.type === 'run' && e.run.key === r.key).map(e => (e as any).run.accessMode))];
  expect(seen).toEqual(['plan', 'fullAccess']);
  expect(fs.readFileSync(modeFile, 'utf8')).toBe('plan');
}, 60000);

it.skipIf(!real)('planner error after writing a plan stops handoffs', async () => {
  const { backend, project, requests } = await harness((model, start, turn) => model === 'model-a' && turn === 1
    ? start ? {deltas:[planCall('p', 'inspect')],finish:'tool_calls'} : {deltas:[],finish:'401'}
    : {deltas:[text('ok')],finish:'stop'});
  const r = await backend.connect({cwd: project, permission:'ask', trustProject:false, orchestrator: PAIR});
  await backend.prompt(r.key,'task','followUp');
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('cancelled'), {timeout:3500});
  expect(requests.some(req => req.model === 'model-b')).toBe(false);
  expect(backend.runs()[0].error).toMatch(/401|unauthorized/i);
});

it.skipIf(!real)('ignores duplicate settlement while executor is still running', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { backend, project, requests } = await harness((model,start,turn) => model === 'model-a' && start && turn === 1
    ? {deltas:[planCall('p','inspect')],finish:'tool_calls'} : {deltas:[text('ok')],finish:'stop'},gate);
  const r = await backend.connect({cwd:project, permission:'ask', trustProject:false, orchestrator:PAIR});
  await backend.prompt(r.key,'task','followUp');
  try {
    await vi.waitFor(() => expect(requests.some(req => req.model === 'model-b')).toBe(true));
    const live = (backend as any).active.get(r.key);
    (backend as any).onEvent(live,{type:'agent_settled'});
    expect(backend.runs()[0].orchestrator?.phase).toBe('executing');
    expect(backend.runs()[0].status).toBe('running');
  } finally { release(); }
  await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'));
  expect(requests.filter(r => r.lastRole === 'user').map(r => r.model)).toEqual(['model-a','model-b','model-a','model-a']);
});

it.skipIf(!real)('failed approved handoff restores plan in view and policy file', async () => {
  const {backend,project,owned} = await harness((_m,start) => start ? {deltas:[planCall('p','inspect')],finish:'tool_calls'} : {deltas:[text('ok')],finish:'stop'});
  const r = await backend.connect({cwd:project,permission:'plan',executionMode:'fullAccess',trustProject:false,orchestrator:{...PAIR,executor:{provider:'orch',modelId:'removed'}}});
  await backend.prompt(r.key,'task','followUp');
  await vi.waitFor(() => expect(backend.runs()[0].status==='idle' && backend.runs()[0].planReady).toBe(true));
  const t=backend.runs()[0].orchestrator!;
  await backend.approveOrchestratorPlan(r.key,t.taskId,t.planRevision);
  expect(backend.runs()[0].accessMode).toBe('plan');
  expect(fs.readFileSync(path.join(owned,'.mode-'+r.key),'utf8')).toBe('plan');
});

it.skipIf(!real)('orchestrator: pure Q&A only calls planner A once', async () => {
  const script: Script = (_model, turnStart) => turnStart ? { deltas: [text('这是答案')], finish: 'stop' } : { deltas: [text('ok')], finish: 'stop' };
  const { backend, requests, project } = await harness(script);
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  await backend.prompt(run.key, '这个函数是做什么的？', 'followUp');
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.orchestrator?.phase).toBe('done'), { timeout: 20000, interval: 100 });
  expect(requests.map(r => r.model)).toEqual(['model-a']);
  // 契约变更（用户要求内部相位完全透明）：规划相位不再收窄用户工具表——收窄会连带
  // 触发权限审批，把用户选定的模式静默降级。规划者的只读纪律改由注入的角色守则承担。
  expect(requests[0].tools).toContain('write');
  expect(requests[0].system).toContain('只做只读调查');
  expect(requests[0].system).toContain('对用户完全透明');
  expect(run.orchestratorPair).toEqual(PAIR);
  expect(backend.runs().find(r => r.key === run.key)!.orchestrator!.handoffs.map(h => h.reason)).toEqual(['no-plan']);
  const single = await backend.model(run.key, 'orch', 'model-b');
  expect(single.orchestratorPair).toBeUndefined();
  await backend.prompt(run.key, '继续使用单模型', 'followUp');
  await vi.waitFor(() => expect(requests.map(r => r.model)).toEqual(['model-a', 'model-b']));
}, 30000);

it.skipIf(!real)('orchestrator: stop during execution cancels; no further handoff or model request', async () => {
  // 规划 A 写清单；执行 B 的首请求被挂住直到测试放行，期间用户点停止。
  let release: (() => void) | undefined;
  const script: Script = (model, turnStart) => {
    if (model === 'model-a' && turnStart) return { deltas: [planCall('plan-1', '第一步')], finish: 'tool_calls' };
    return { deltas: [text('执行完成')], finish: 'stop' };
  };
  const { backend, requests, project } = await harness(script);
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  // 用一个在执行 B 首请求时阻塞的服务器变体：在 harness 之外不可注入，改为监听请求后立刻 stop。
  void release;
  await backend.prompt(run.key, '开始任务', 'followUp');
  await vi.waitFor(() => expect(requests.some(r => r.model === 'model-b')).toBe(true), { timeout: 20000, interval: 50 });
  await backend.stop(run.key);
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.status).toBe('idle'), { timeout: 20000, interval: 100 });
  const after = requests.length;
  await new Promise(r => setTimeout(r, 1500));
  expect(requests.length).toBe(after); // 停止后零续跑
  expect(backend.runs().find(r => r.key === run.key)!.orchestrator!.phase).toBe('cancelled');
}, 30000);

it.skipIf(!real)('orchestrator: two sessions in parallel never cross models', async () => {
  // 会话 1 的规划者会写清单（走 A→B），会话 2 是纯问答（只走 A）；两者交错运行，模型请求按会话隔离。
  const aTurns: Record<string, number> = {};
  const script: Script = (model, turnStart, turn) => {
    if (!turnStart) return { deltas: [text('ok')], finish: 'stop' };
    if (model === 'model-a') { aTurns[model] = turn; return turn === 1 ? { deltas: [planCall('p', '步骤')], finish: 'tool_calls' } : { deltas: [text('验收通过')], finish: 'stop' }; }
    return { deltas: [text('完成')], finish: 'stop' };
  };
  void aTurns;
  const { backend, events, project, requests, waitSettled, settledCount } = await harness(script);
  const a = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  const b = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  expect(b.key).not.toBe(a.key);
  // 会话 1 走完整链路（复核 A 不改清单 → done）；会话 2 的规划者同样写清单，但用 reworkLimit 0 更快收口
  await backend.prompt(a.key, '任务一', 'followUp');
  await waitSettled(a.key, settledCount(a.key));
  await backend.prompt(b.key, '任务二', 'followUp');
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === a.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000, interval: 100 });
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === b.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000, interval: 100 });
  // 每个会话的 run 视图里，各阶段 activeRole 切换时 model 与角色一致（从 rpc set_model 后的 run 事件核对）
  for (const key of [a.key, b.key]) {
    const runs = events.filter((e: any) => e.type === 'run' && e.run.key === key && e.run.orchestrator).map((e: any) => e.run);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(r.orchestrator.taskId.startsWith(key)).toBe(true);
  }
  // 硬断言：按请求体首条用户消息把模型请求归属到会话。会话一走 A→B→A（规划、执行、复核通过）；
  // 会话一末尾的第二个 model-a 是复核通过后的结论回合；会话二（脚本里 A 的第 2 个规划回合不写清单）只走 A。没有任何 B 请求带着会话二的历史。
  const seqOf = (t: string) => requests.filter(r => r.firstUser.includes(t) && r.lastRole === 'user').map(r => r.model);
  expect(seqOf('任务一')).toEqual(['model-a', 'model-b', 'model-a', 'model-a']);
  expect(seqOf('任务二')).toEqual(['model-a']);
}, 60000);

it.skipIf(!real)('tool restore: leaving plan mode restores write tools in the same process (no restart)', async () => {
  // 切片 0 坐实的缺口：plan 冷启动的 --tools 收窄在 setAccessMode('ask') 后不恢复，write 报 "Tool write not found"。
  // 修复：desktop-policy 在 mode 离开 plan 时恢复注册表。此测试不装任何探针扩展，只靠产品扩展。
  let aTurn = 0;
  const script: Script = (model, turnStart) => {
    if (!turnStart) return { deltas: [text('ok')], finish: 'stop' };
    if (model === 'model-a') { aTurn += 1; return aTurn === 1 ? { deltas: [planCall('plan-1', '写文件')], finish: 'tool_calls' } : { deltas: [text('验收通过')], finish: 'stop' }; }
    return { deltas: [{ role: 'assistant', tool_calls: [{ index: 0, id: 'w1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'result.txt', content: 'by-b' }) } }] }], finish: 'tool_calls' };
  };
  const { backend, events, project, requests } = await harness(script);
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'plan', orchestrator: PAIR });
  // 自动批准审批 select（desktop-policy 五选项第一项「允许」）
  let hook: ((e: PiEvent) => void) | undefined;
  const origEmit = (backend as any).emit as (e: PiEvent) => void;
  (backend as any).emit = (e: PiEvent) => { origEmit(e); hook?.(e); };
  hook = e => {
    if (e.type === 'ui' && e.key === run.key && e.request.method === 'select') {
      queueMicrotask(() => backend.respond(e.key, e.generation, { id: e.request.id, value: '允许' }));
    }
  };
  await backend.prompt(run.key, '规划：创建 result.txt', 'followUp');
  // A plan-mode task must wait for approval of this specific revision.
  const view = () => backend.runs().find(r => r.key === run.key)!;
  await vi.waitFor(() => expect(view().status === 'idle' && view().planReady).toBe(true), {timeout: 2000});
  const task = view().orchestrator!;
  expect(requests.some(r => r.model === 'model-b')).toBe(false);
  await expect(backend.approveOrchestratorPlan(run.key, task.taskId, task.planRevision + 1)).rejects.toThrow();
  await backend.approveOrchestratorPlan(run.key, task.taskId, task.planRevision);
  await expect(backend.approveOrchestratorPlan(run.key, task.taskId, task.planRevision)).rejects.toThrow();
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000, interval: 100 });
  expect(fs.readFileSync(path.join(project, 'result.txt'), 'utf8')).toBe('by-b');
  expect(events.some((e: any) => e.type === 'rpc' && String(e.event?.type) === 'tool_execution_end' && JSON.stringify(e.event).includes('Tool write not found'))).toBe(false);
  // 规划/复核阶段广播的工具集仍只读（策略扩展 narrowToPlan 收窄 active 集），执行阶段含 write
  const toolsByRole = requests.map(r => ({ model: r.model, lastRole: r.lastRole, tools: r.tools }));
  expect(toolsByRole.filter(r => r.model === 'model-a' && r.lastRole === 'user').every(r => !r.tools.includes('write'))).toBe(true);
  expect(toolsByRole.filter(r => r.model === 'model-b' && r.lastRole === 'user').every(r => r.tools.includes('write'))).toBe(true);
}, 60000);

// ---------------------------------------------------------------------------
// 返工耗尽 → 规划者（决策模型）接管：目标明确时任务不得停在 blocked。
// 链路：复核再次改清单但 reworks 已达上限 → diagnosing（planner 带执行权限续跑）
// → planner 不再改清单 = done；接管期间持续改清单撞护栏 = blocked。
// ---------------------------------------------------------------------------


/** plan 审批轮询：planReady 出现即批准当前任务/版本，直到进入终态或超时（由调用方的 waitFor 兜底）。 */
async function autoApprovePlans(backend: PiBackend, key: string) {
  for (let i = 0; i < 80; i++) {
    await new Promise(r => setTimeout(r, 250));
    const view = backend.runs().find(x => x.key === key);
    const o = view?.orchestrator;
    if (view && o && view.planReady && view.status === 'idle') {
      try { await backend.approveOrchestratorPlan(key, o.taskId!, o.planRevision); }
      catch { /* 版本已变化时忽略，下一轮按新版本重试 */ }
    }
    if (['done', 'blocked', 'cancelled'].includes(view?.orchestrator?.phase ?? '')) break;
  }
}

const EXHAUST_SCRIPT: Script = (model, turnStart, turn) => {
  if (!turnStart) return { deltas: [text('ok')], finish: 'stop' };
  if (model === 'model-a') {
    // 回合序：1 规划写清单 → 2 复核改清单(返工1) → 3 复核改清单(返工2) → 4 复核改清单(耗尽→接管) → 5 接管收口
    if (turn === 1) return { deltas: [planCall('plan-1', '第一步')], finish: 'tool_calls' };
    if (turn <= 4) return { deltas: [planCall(`plan-${turn}`, `步骤${turn}（修订）`)], finish: 'tool_calls' };
    return { deltas: [text('接管完成：验收项全部达成')], finish: 'stop' };
  }
  return { deltas: [text('执行完成')], finish: 'stop' };
};

it.skipIf(!real)('planner takeover: rework-exhausted review re-dispatches the planner with write access until it accepts', async () => {
  const { backend, project, requests } = await harness(EXHAUST_SCRIPT);
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'plan', orchestrator: PAIR });
  await backend.prompt(run.key, '目标明确的任务', 'followUp');
  // plan 审批卡不产生 select 事件：轮询 planReady，用产品 IPC 批准每次计划修订。
  await autoApprovePlans(backend, run.key);
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.orchestrator?.phase).toBe('done'), { timeout: 30000, interval: 100 });
  const view = backend.runs().find(r => r.key === run.key)!;
  expect(view.accessMode).toBe('plan'); // 收口后恢复用户权限
  // 回合序列：A 规划、B、A 复核、B、A 复核、B、A 复核(耗尽→接管)、A 接管收口
  expect(requests.filter(r => r.lastRole === 'user').map(r => r.model)).toEqual(
    ['model-a', 'model-b', 'model-a', 'model-b', 'model-a', 'model-b', 'model-a', 'model-a']);
  const task = view.orchestrator!;
  expect(task.handoffs.map(h => h.reason)).toEqual([
    'plan-written', 'executor-done', 'plan-revised', 'executor-done', 'plan-revised', 'executor-done', 'planner-takeover', 'takeover-accepted']);
  // 接管回合的工具集包含 write（决策模型亲自执行需要写权限）
  const takeoverTools = requests.filter(r => r.model === 'model-a' && r.lastRole === 'user').at(-1)!.tools;
  expect(takeoverTools).toContain('write');
}, 60000);

it.skipIf(!real)('planner takeover stalls after repeated revisions and blocks with the reason', async () => {
  const { backend, project, requests } = await harness((model, turnStart, turn) => {
    if (!turnStart) return { deltas: [text('ok')], finish: 'stop' };
    if (model === 'model-a') {
      if (turn === 1) return { deltas: [planCall('plan-1', '第一步')], finish: 'tool_calls' };
      // 复核与接管阶段永远改清单：撞接管护栏
      return { deltas: [planCall(`plan-${turn}`, `步骤${turn}（修订）`)], finish: 'tool_calls' };
    }
    return { deltas: [text('执行完成')], finish: 'stop' };
  });
  const run = await backend.connect({ cwd: project, trustProject: false, permission: 'ask', orchestrator: PAIR });
  await backend.prompt(run.key, '永远改清单的任务', 'followUp');
  await autoApprovePlans(backend, run.key);
  await vi.waitFor(() => expect(backend.runs().find(r => r.key === run.key)?.orchestrator?.phase).toBe('blocked'), { timeout: 30000, interval: 100 });
  const task = backend.runs().find(r => r.key === run.key)!.orchestrator!;
  expect(task.handoffs.at(-1)?.reason).toBe('takeover-stalled');
  // 护栏规模：A 的 user 回合 = 1 规划 + 3 复核（最后一次耗尽→接管）+ 3 接管停滞 = 7；
  // 接管停滞达 ORCHESTRATOR_TAKEOVER_STALL_LIMIT(3) 即 blocked。
  const aUserTurns = requests.filter(r => r.model === 'model-a' && r.lastRole === 'user').length;
  expect(aUserTurns).toBe(7);
  const view2 = backend.runs().find(r => r.key === run.key)!;
  expect(view2.orchestrator?.takeoverTurns).toBe(ORCHESTRATOR_TAKEOVER_STALL_LIMIT);
  // blocked 后零续跑：停止后再等待 1.5s 无新模型请求
  const after = requests.length;
  await new Promise(r => setTimeout(r, 1500));
  expect(requests.length).toBe(after);
}, 60000);
