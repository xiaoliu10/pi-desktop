import { afterEach, expect, it, vi } from 'vitest';
// @ts-expect-error Runtime extensions are native JS.
import retryContinuation from '../extensions/desktop-policy/retry-continuation.mjs';
afterEach(() => vi.unstubAllEnvs());
function setup() {
  vi.stubEnv('PI_DESKTOP_GENERATION', 'generation-a');
  const handlers: Record<string, Function> = {}, commands: Record<string, any> = {};
  const pi = { on: (name: string, fn: Function) => { handlers[name] = fn; }, registerCommand: (name: string, value: any) => { commands[name] = value; }, sendMessage: vi.fn() };
  retryContinuation(pi);
  const branch: any[] = [{ type: 'message', id: 'original', message: { role: 'user', content: 'USER-ORIGINAL-UNIQUE-REQUEST'  } }, { type: 'message', id: 'tool', message: { role: 'toolResult', content: [] } }, { type: 'message', id: 'failure', message: { role: 'assistant', stopReason: 'error' } }];
  const ctx = { sessionManager: { getSessionFile: () => '/tmp/session.jsonl', getBranch: () => branch }, isIdle: () => true, hasPendingMessages: () => false, ui: { setStatus: vi.fn() } };
  handlers.session_start({}, ctx);
  const request = { generation: 'generation-a', sessionFile: '/tmp/session.jsonl', entryId: 'failure', group: 2 };
  const dispatch = (patch = {}) => commands['desktop-retry-generation-a'].handler(JSON.stringify({ ...request, ...patch }), ctx);
  return { pi, ctx, handlers, branch, dispatch, commands };
}
it('dispatches a hidden continuation, not the original user input, once per failed entry', () => {
  const { pi, dispatch, branch } = setup(); const before = structuredClone(branch);
  dispatch(); expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ customType: 'desktop-retry-continuation', display: false }), { triggerTurn: true });
  expect(pi.sendMessage.mock.calls[0][0].content).not.toContain('USER-ORIGINAL-UNIQUE-REQUEST');
  expect(branch).toEqual(before);
  expect(() => dispatch()).toThrow('already dispatched');
});
it('handoff dedupe includes the handoff reason: same task/role/revision but a new reason dispatches again', () => {
  const { pi, commands, ctx } = setup();
  const base = { sessionFile: '/tmp/session.jsonl', taskId: 'T', role: 'planner', planRevision: 3, content: 'c' };
  const handoff = (patch: Record<string, unknown>) =>
    commands['desktop-retry-generation-a-handoff'].handler(JSON.stringify({ ...base, ...patch }), ctx);
  handoff({ reason: 'executor-done' });
  // 接管 handoff 与上一轮复核同 taskId/role/revision，但原因不同，不得被旧去重键吞掉。
  expect(() => handoff({ reason: 'planner-takeover' })).not.toThrow();
  expect(pi.sendMessage).toHaveBeenCalledTimes(2);
  expect(pi.sendMessage.mock.calls[1][0].details.reason).toBe('planner-takeover');
  // 完全相同的 handoff 仍然只派发一次（幂等不放松）。
  expect(() => handoff({ reason: 'planner-takeover' })).toThrow('already dispatched');
});

it('rejects stale generations, sessions, entries and group numbers without side effects', () => {
  const { pi, dispatch } = setup();
  for (const patch of [{ generation: 'old' }, { sessionFile: '/other' }, { entryId: 'tool' }, { group: 11 }, { group: 1 }]) expect(() => dispatch(patch)).toThrow();
  expect(pi.sendMessage).not.toHaveBeenCalled();
});
it('rejects non-idle, queued, changed or shutdown context', () => {
  const { pi, dispatch, ctx, branch, handlers } = setup();
  ctx.isIdle = () => false; expect(() => dispatch()).toThrow('settled'); ctx.isIdle = () => true;
  ctx.hasPendingMessages = () => true; expect(() => dispatch()).toThrow('queue'); ctx.hasPendingMessages = () => false;
  branch.push({ type: 'custom_message', id: 'new' }); expect(() => dispatch()).toThrow('context changed'); branch.pop();
  handlers.session_shutdown(); expect(() => dispatch()).toThrow('Stale');
  expect(pi.sendMessage).not.toHaveBeenCalled();
});
it('settlement command waits for supported idle API and sends only the matching token', async () => {
  const { ctx, commands } = setup();
  let resolve!: () => void;
  const idle = new Promise<void>(r => { resolve = r; });
  const commandCtx = { ...ctx, waitForIdle: () => idle };
  const args = JSON.stringify({ generation: 'generation-a', sessionFile: '/tmp/session.jsonl', token: 'token-a' });
  const waiting = commands['desktop-retry-generation-a-settle'].handler(args, commandCtx);
  expect(ctx.ui.setStatus).not.toHaveBeenCalledWith('desktop-retry-settled', expect.anything());
  resolve(); await waiting;
  expect(ctx.ui.setStatus).toHaveBeenCalledWith('desktop-retry-settled', JSON.stringify({ generation: 'generation-a', token: 'token-a' }));
  await expect(commands['desktop-retry-generation-a-settle'].handler(args, ctx)).rejects.toThrow('lacks safe waitForIdle');
});
it('settlement command refuses a session switched while awaiting idle', async () => {
  const { ctx, commands, handlers } = setup();
  const commandCtx = { ...ctx, waitForIdle: async () => { handlers.session_shutdown(); } };
  await expect(commands['desktop-retry-generation-a-settle'].handler(JSON.stringify({ generation: 'generation-a', sessionFile: '/tmp/session.jsonl', token: 'old' }), commandCtx)).rejects.toThrow('could not be confirmed');
});
it('workflow-script correction command validates live assistant stop context and dedupes by token', () => {
  const { pi, commands, ctx, branch, handlers } = setup();
  // 把最后一条 assistant 改为正常 stop 且无 toolCall（模拟孤儿脚本回合刚收口）。
  branch[branch.length - 1] = { type: 'message', id: 'orphan', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '```js workflow\nawait runs.all([]);\n```' }] } };
  // 允许其它扩展附加的 custom_message 出现在后面而不误判上下文变化。
  branch.push({ type: 'custom_message', id: 'ext-note', customType: 'subagent-note', display: false, content: 'note' });
  const base = { generation: 'generation-a', sessionFile: '/tmp/session.jsonl', token: 'tok-1', content: '请真正发起子代理调用' };
  const call = (patch: Record<string, unknown> = {}) =>
    commands['desktop-retry-generation-a-workflow-script'].handler(JSON.stringify({ ...base, ...patch }), ctx);
  call();
  expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
    customType: 'desktop-retry-continuation',
    display: false,
    content: '请真正发起子代理调用',
    details: expect.objectContaining({ generation: 'generation-a', reason: 'orphan-workflow-script', token: 'tok-1' }),
  }), { triggerTurn: true });
  // 同一 token 不可重放。
  expect(() => call()).toThrow('already dispatched');
  // 校验拒绝：旧代际、错误会话、空 token、空文案、非空闲、有排队、已关停。
  for (const patch of [{ generation: 'old' }, { sessionFile: '/other' }, { token: '' }, { content: '' }]) {
    expect(() => call({ token: 'tok-bad', ...patch })).toThrow();
  }
  ctx.isIdle = () => false; expect(() => call({ token: 'tok-2' })).toThrow('settled'); ctx.isIdle = () => true;
  ctx.hasPendingMessages = () => true; expect(() => call({ token: 'tok-3' })).toThrow('queue'); ctx.hasPendingMessages = () => false;
  // 若最后一条消息带真实 toolCall 或 stopReason≠stop 或已出现新用户消息，必须拒绝。
  branch.push({ type: 'message', id: 'with-tool', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', id: 'c1', name: 'subagent' }] } });
  expect(() => call({ token: 'tok-4' })).toThrow('context changed');
  branch.pop();
  branch.push({ type: 'message', id: 'aborted', message: { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'x' }] } });
  expect(() => call({ token: 'tok-5' })).toThrow('context changed');
  branch.pop();
  branch.push({ type: 'message', id: 'user-next', message: { role: 'user', content: '继续' } });
  expect(() => call({ token: 'tok-6' })).toThrow('context changed');
  branch.pop();
  handlers.session_shutdown();
  expect(() => call({ token: 'tok-7' })).toThrow('Stale');
  expect(pi.sendMessage).toHaveBeenCalledTimes(1);
});

it('workflow-script correction accepts a length-truncated orphan turn like a clean stop', () => {
  // F-4：截断回合同样没有交付；扩展校验必须与 backend 的 stop|length 判定一致。
  const { pi, commands, ctx, branch } = setup();
  branch[branch.length - 1] = { type: 'message', id: 'orphan-cut', message: { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: '```js workflow\nconst results = await runs.all([\n  { key: "p1", label: "复核" },\n' }] } };
  commands['desktop-retry-generation-a-workflow-script'].handler(JSON.stringify({ generation: 'generation-a', sessionFile: '/tmp/session.jsonl', token: 'tok-len', content: '纠正' }), ctx);
  expect(pi.sendMessage).toHaveBeenCalledTimes(1);
  expect(pi.sendMessage.mock.calls[0][0].details.token).toBe('tok-len');
});

it('does not register anything outside a Desktop-owned process', () => {
  vi.stubEnv('PI_DESKTOP_GENERATION', ''); const pi = { registerCommand: vi.fn(), on: vi.fn() };
  retryContinuation(pi); expect(pi.on).not.toHaveBeenCalled(); expect(pi.registerCommand).not.toHaveBeenCalled();
});
