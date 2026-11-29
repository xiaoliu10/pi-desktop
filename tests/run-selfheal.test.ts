import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { PiBackend } from '../src/main/pi/backend'; import { SessionIndex } from '../src/main/pi/session-index'; import type { PiEvent } from '../src/shared/pi';

const roots: string[] = [], backends: PiBackend[] = [];
afterEach(() => { backends.splice(0).forEach(b => b.dispose()); roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true })); });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-selfheal-')); roots.push(root);
  const owned = path.join(root, 'desktop'); fs.mkdirSync(owned, { recursive: true });
  const index = new SessionIndex([root, owned], owned);
  const events: PiEvent[] = [];
  const backend = new PiBackend({ executable: path.resolve('tests/fixtures/fake-pi.mjs'), version: '0.87.0', supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] }, index, owned, path.resolve('extensions/desktop-policy/index.mjs'), e => events.push(structuredClone(e)));
  backends.push(backend);
  return { root, owned, index, events, backend };
}
const runEvents = (events: PiEvent[]) => events.filter(e => e.type === 'run') as Array<Extract<PiEvent, { type: 'run' }>>;
async function waitStatus(backend: PiBackend, key: string, status: string, timeout = 8000) {
  const at = Date.now();
  while (Date.now() - at < timeout) {
    const run = (backend as any).active.get(key);
    if (run?.view.status === status) return run;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`run 未进入 ${status} 状态`);
}
/** 把 run 伪装成已静默超过阈值（真实场景：结算事件丢失后 pi 与 Desktop 双向沉默）。 */
const backdate = (run: any, ms = 130_000) => { run.lastEventAt = Date.now() - ms; };

it('假 running 自愈：结算事件丢失时按 pi 侧 get_state 拉直为 idle，endedAt 取转写末条真实时间', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  // 模拟真实时间线：本轮 2 分钟前开始，转写末条在 1 分钟前（完成时刻）。
  run.view.timing = { startedAt: Date.now() - 120_000 };
  const doneAt = Date.now() - 60_000;
  fs.appendFileSync(view.file, JSON.stringify({ type: 'message', id: 'last', timestamp: new Date(doneAt).toISOString(), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } }) + '\n');
  backdate(run);
  (backend as any).stuckScan();
  await vi.waitFor(() => {
    const last = runEvents(events).at(-1)!;
    expect(last.run.status).toBe('idle');
  });
  const last = runEvents(events).at(-1)!;
  expect(Math.abs((last.run.timing?.endedAt ?? 0) - doneAt)).toBeLessThan(5_000);
  expect((backend as any).active.get(view.key).view.status).toBe('idle');
});

it('真实在跑（静默长工具，get_state isStreaming=true）不被误杀：拉直后仍 running', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/long', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  const mark = events.length;
  backdate(run);
  (backend as any).stuckScan();
  // get_state 会返回 isStreaming=true：核实后只刷新静默起点，绝不能翻 idle。
  await new Promise(r => setTimeout(r, 300));
  expect((backend as any).active.get(view.key).view.status).toBe('running');
  const statuses = runEvents(events.slice(mark)).map(e => e.run.status);
  expect(statuses.filter(s => s === 'idle').length).toBe(0);
});

it('沉默不足阈值或处于停止/重试流程时不核实、不拉直', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  const mark = events.length;
  // 沉默时间不够：扫描应跳过。
  (backend as any).stuckScan();
  await new Promise(r => setTimeout(r, 200));
  expect((backend as any).active.get(view.key).view.status).toBe('running');
  // 停止未确认（30s 兜底流程中）：不得干预。
  run.stopUnconfirmed = true; backdate(run);
  (backend as any).stuckScan();
  await new Promise(r => setTimeout(r, 200));
  expect((backend as any).active.get(view.key).view.status).toBe('running');
  const statuses = runEvents(events.slice(mark)).map(e => e.run.status);
  expect(statuses.filter(s => s === 'idle').length).toBe(0);
});

it('holding 自愈：续接轮结算丢失（组状态机卡 running）→ 按转写末条落定组 + run idle，横幅随组退场', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  // 注入持有期状态：第 4/10 组 running（对应横幅"等待模型响应…"），上一轮 assistant 以 stop 收尾。
  (run.retry as any).begin();
  (run.retry as any).lastOutcome = 'stop';
  (run.retry as any).publish({ group: 4, phase: 'running' });
  run.view.timing = { startedAt: Date.now() - 120_000 };
  backdate(run, 601_000);
  (backend as any).stuckScan();
  await vi.waitFor(() => {
    const last = runEvents(events).at(-1)!;
    expect(last.run.status).toBe('idle');
  });
  expect((backend as any).active.get(view.key).view.status).toBe('idle');
  expect(run.view.retryGroup).toMatchObject({ group: 4, phase: 'completed' });
  expect((run.retry as any).active).toBe(false);
});

it('holding 自愈中间态：组耗尽待退避（exhausted+error）→ 合成结算排下组，run 保持 running', async () => {
  const { backend } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  (run.retry as any).begin();
  (run.retry as any).lastOutcome = 'error';
  (run.retry as any).exhausted = true;
  (run.retry as any).publish({ group: 4, phase: 'running' });
  backdate(run, 601_000);
  (backend as any).stuckScan();
  await new Promise(r => setTimeout(r, 300));
  // 重试链判为中间态（排下一组退避，组号在退避到点后才递增）：任务未结束，run 不得被拉直。
  expect((backend as any).active.get(view.key).view.status).toBe('running');
  expect(run.view.retryGroup).toMatchObject({ group: 4, phase: 'waiting' });
  expect(run.view.retryGroup?.delayMs).toBeGreaterThan(0);
  expect((run.retry as any).active).toBe(true);
});

it('watchdog 只启动一次、dispose 时清除', async () => {
  const { backend } = setup();
  expect((backend as any).watchdog).toBeUndefined();
  await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  const first = (backend as any).watchdog;
  expect(first).toBeDefined();
  await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'autoEdit' });
  expect((backend as any).watchdog).toBe(first);
  backend.dispose();
  expect((backend as any).watchdog).toBeUndefined();
});

/** 把结算确认 RPC 打桩：settle 调用按脚本回放，其余走真 client。 */
const stubSettle = (run: any, script: Array<'reject' | 'resolve'>) => {
  const original = run.client.request.bind(run.client);
  let i = 0;
  run.client.request = async (method: string, params: any, timeout: number) => {
    if (String(params?.message ?? '').includes('-settle')) {
      const step = script[Math.min(i++, script.length - 1)];
      if (step === 'reject') { await new Promise(r => setTimeout(r, 30)); throw new Error('simulated settle timeout'); }
      await new Promise(r => setTimeout(r, 30));
      return {};
    }
    return original(method, params, timeout);
  };
};
/** 注入扩展的安全空闲回执（真实链路：setStatus desktop-retry-settled）。 */
const injectSettled = (backend: PiBackend, run: any) => {
  (backend as any).onEvent(run, { type: 'extension_ui_request', id: `t-${Math.random()}`, method: 'setStatus', statusKey: 'desktop-retry-settled', statusText: JSON.stringify({ generation: run.view.generation, token: run.settlement?.token }) });
};

it('结算确认回执丢失：自动重发确认命令（同 token 幂等），第二次回执到达即正常续接不降级', async () => {
  const { backend } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  run.retryReady = true;
  (run.retry as any).begin();
  (run.retry as any).lastOutcome = 'stop'; // 真实链路：结算发生在任务自然完成后
  stubSettle(run, ['reject', 'resolve']);
  (backend as any).ensureSettlement(run);
  // 第一次探测失败（打桩 reject）→ 5s 后第二次探测 → 回执到达 → 清结算，不进 failed。
  await new Promise(r => setTimeout(r, 5_600));
  injectSettled(backend, run);
  await new Promise(r => setTimeout(r, 200));
  expect(run.settlement).toBeUndefined();
  expect(run.retryUncertain).toBe(false);
  expect((run.retry as any).state?.phase).not.toBe('failed');
  expect(run.view.error).toBeUndefined();
}, 20_000);

it('结算确认三次仍无回执：约 45s 窗口后降级手动恢复，错误文案可执行', async () => {
  const { backend } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/stuck', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  run.retryReady = true;
  (run.retry as any).begin();
  stubSettle(run, ['reject', 'reject', 'reject']);
  (backend as any).ensureSettlement(run);
  await vi.waitFor(() => {
    expect((run.retry as any).state?.phase).toBe('failed');
  }, { timeout: 15_000, interval: 200 });
  expect(run.retryUncertain).toBe(true);
  expect(String(run.view.error)).toContain('多次确认运行时空闲失败');
  expect(String(run.view.error)).toContain('重新发送');
}, 20_000);

it('agent_end 正常但 agent_settled 丢失：主动 get_state 核实后立即收口，不等 120s watchdog', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  const t0 = Date.now();
  const beforePrompt = events.length;
  await backend.prompt(view.key, '/endnosettle', 'followUp');
  // agent_end 立即触发核实，get_state（fake-pi isStreaming=false）回来即 idle——无需 backdate、
  // 无需手动 stuckScan（旧逻辑要静默满 120s 才兜底）。
  await vi.waitFor(() => {
    const turns = runEvents(events.slice(beforePrompt));
    expect(turns.some(e => e.run.status === 'running')).toBe(true);
    expect(turns.at(-1)?.run.status).toBe('idle');
    expect(turns.at(-1)?.run.timing?.endedAt).toBeGreaterThan(0);
  }, { timeout: 8000, interval: 50 });
  expect(Date.now() - t0).toBeLessThan(10_000); // 远小于 120s 静默窗
  const run = (backend as any).active.get(view.key);
  expect(run.view.timing?.endedAt).toBeGreaterThan(0);
}, 20_000);

it('agent_end 后 pi 仍在 streaming（真在跑）时不收口', async () => {
  const { backend } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  // /long：agent_start 后 streaming=true、不结算
  await backend.prompt(view.key, '/long', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  // 直接灌一个 agent_end（异常顺序），get_state 会报 isStreaming=true → 必须保持 running
  run.client.emit('event', { type: 'agent_end', willRetry: false });
  await new Promise(r => setTimeout(r, 800));
  expect((backend as any).active.get(view.key)?.view.status).toBe('running');
});

it('假 idle 自愈：agent_start 丢失 run 卡 idle 而 pi 实际在跑（转写在增长）→ get_state 拉直为 running（2026-11-11 用户实报：侧栏无菊花/停止与计时全失效）', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  await backend.prompt(view.key, '/long', 'followUp');
  const run = await waitStatus(backend, view.key, 'running');
  // 模拟事件丢失：Desktop 错过本轮 agent_start，状态卡回 idle（pi 与转写都在真实推进）。
  run.view.status = 'idle';
  run.view.timing = undefined;
  // 会话文件仍在增长（pi 持续写转写）→ 满足 idle 对账探针的文件活跃门槛。
  fs.appendFileSync(view.file, JSON.stringify({ type: 'message', id: 'probe', timestamp: new Date().toISOString(), message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'bash' }] } }) + '\n');
  // 生产中 watchdog 每 30s 重扫；测试手动补扫，覆盖「探针被在途事件打断即放弃」的
  // 正常退避（verifyStuckRun 对任何新事件都放弃当次结论，防误判）。
  for (let i = 0; i < 6 && (backend as any).active.get(view.key).view.status !== 'running'; i++) {
    (backend as any).stuckScan();
    await new Promise(r => setTimeout(r, 150));
  }
  // 断言真实不变量（侧栏读的正是 view.status）：探针在途时事件流可能有旧快照，
  // 以落定后的稳定值为准。
  await vi.waitFor(() => {
    expect((backend as any).active.get(view.key).view.status).toBe('running');
    expect(runEvents(events).some(e => e.run.status === 'running' && e.run.timing?.startedAt)).toBe(true);
  }, { timeout: 8000, interval: 25 });
  // 探针收尾后必须保持 running（get_state isStreaming=true 期间不得被再次对账翻回）。
  await new Promise(r => setTimeout(r, 300));
  expect((backend as any).active.get(view.key).view.status).toBe('running');
  expect(run.view.timing?.startedAt).toBeGreaterThan(0);
});

it('idle 对账不误翻：文件新鲜但 pi 真空闲（get_state isStreaming=false）保持 idle', async () => {
  const { backend, events } = setup();
  const view = await backend.connect({ cwd: process.cwd(), trustProject: false, permission: 'ask' });
  const beforePrompt = events.length;
  await backend.prompt(view.key, '/endnosettle', 'followUp');
  await vi.waitFor(() => {
    const turns = runEvents(events.slice(beforePrompt));
    expect(turns.some(e => e.run.status === 'running')).toBe(true);
    expect(turns.at(-1)?.run.status).toBe('idle');
    expect(turns.at(-1)?.run.timing?.endedAt).toBeGreaterThan(0);
  }, { timeout: 8000, interval: 50 });
  const mark = events.length;
  // 模拟扩展/历史落盘导致 mtime 新鲜，但 pi 并未在跑：探针不得翻 running。
  fs.appendFileSync(view.file, '{"type":"custom"}\n');
  (backend as any).stuckScan();
  await new Promise(r => setTimeout(r, 400));
  expect((backend as any).active.get(view.key).view.status).toBe('idle');
  const statuses = runEvents(events.slice(mark)).map(e => e.run.status);
  expect(statuses.filter(s => s === 'running').length).toBe(0);
});
