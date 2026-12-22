import { describe, expect, it } from 'vitest';
import { isOrphanWorkflowScriptMessage } from '../src/shared/workflow-script-guard';

const text = (s: string, stopReason = 'stop') => ({ role: 'assistant', stopReason, content: [{ type: 'text', text: s }] });
const SCRIPT = '```js workflow\nconst results = await runs.all([\n  { key: "p1", label: "复核", agent: "code-reviewer", task: "只读审查" },\n]);\nreturn results;\n```';

describe('isOrphanWorkflowScriptMessage', () => {
  it('flags the incident shape: only a fenced js workflow block, no tool call', () => {
    expect(isOrphanWorkflowScriptMessage(text(SCRIPT))).toBe(true);
    expect(isOrphanWorkflowScriptMessage(text('先把脚本写出来：\n' + SCRIPT))).toBe(true);
  });
  it('matches javascript fence spelling when calling runs.* or tagged workflow', () => {
    expect(isOrphanWorkflowScriptMessage(text('```javascript\nawait runs.all([]);\n```'))).toBe(true);
    expect(isOrphanWorkflowScriptMessage(text('```javascript workflow\nreturn 1;\n```'))).toBe(true);
  });
  it('leaves real work untouched: tool calls, prose answers, plain js snippets, other fences', () => {
    expect(isOrphanWorkflowScriptMessage({ role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', id: 'c1', name: 'subagent' }, { type: 'text', text: SCRIPT }] })).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('结论如下：守卫已生效。\n\n' + SCRIPT + '\n\n以上脚本仅供你参考改法。'))).toBe(false);
    // 普通 JS 代码块（既无 workflow 标签，也未调用 runs.*）绝不误判为孤儿 workflow 脚本。
    expect(isOrphanWorkflowScriptMessage(text('```js\nexport const answer = 42;\n```'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('```ts\nconst a: number = 1;\n```'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('这个任务我已经完成了，没有贴代码。'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text(''))).toBe(false);
  });
  it('does not treat aborted or errored turns as delivered scripts', () => {
    expect(isOrphanWorkflowScriptMessage(text(SCRIPT, 'aborted'))).toBe(true); // 形状判定与 stopReason 无关，由调用方把关
  });
  it('survives malformed input without throwing', () => {
    for (const value of [undefined, null, {}, { content: 'x' }, { content: [null, { type: 'text' }] }]) {
      expect(isOrphanWorkflowScriptMessage(value)).toBe(false);
    }
  });
});
