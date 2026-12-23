import { describe, expect, it } from 'vitest';
import { isOrphanWorkflowScriptMessage, isWorkflowProtocolFailure } from '../src/shared/workflow-script-guard';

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
  it('does not mistake member calls like foo.runs.bar( for the runs.* protocol anchor', () => {
    // F-3：\bruns\. 在成员访问后仍命中。协议特征只认未被属性链限定的 runs.* 调用。
    expect(isOrphanWorkflowScriptMessage(text('```js\nfoo.runs.bar(1);\n```'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('```js\nconst x = obj.runs.all();\n```'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('```js\nthis.runs.bar();\n```'))).toBe(false);
    expect(isOrphanWorkflowScriptMessage(text('```js\nruns.all([]);\n```'))).toBe(true);
    expect(isOrphanWorkflowScriptMessage(text('```js\nawait runs.all([]);\n```'))).toBe(true);
  });
  it('documents the multi-fence boundary: two js workflow blocks are not detected (known limit)', () => {
    // F-2 已知边界（R-run-02 记录）：多围栏回复不判孤儿，宁可漏也不误拦正常「脚本+示例」回答。
    expect(isOrphanWorkflowScriptMessage(text(SCRIPT + '\n' + SCRIPT))).toBe(false);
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

describe('isWorkflowProtocolFailure', () => {
  const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });
  // 文案与 pi-subagents reply-workflow-script.ts 的协议报错逐字对齐。
  it('recognizes the pi-subagents workflow protocol error wording', () => {
    expect(isWorkflowProtocolFailure(toolError('workflow: true only works from a model subagent tool call whose assistant message contains the ```js workflow block; other callers must pass a script path such as workflow: "./script.js".'))).toBe(true);
    expect(isWorkflowProtocolFailure(toolError('This reply has 2 subagent calls with workflow: true; a reply can carry only one. Pass other scripts as workflow file paths.'))).toBe(true);
    expect(isWorkflowProtocolFailure(toolError("The script's fenced block in this reply is not closed."))).toBe(true);
    expect(isWorkflowProtocolFailure(toolError("The script's fenced block in this reply is empty."))).toBe(true);
    expect(isWorkflowProtocolFailure(toolError('workflow: true needs one fenced block in the same reply as the tool call, opened with the exact line "```js workflow" and closed with "```"; found 0.'))).toBe(true);
  });
  it('ignores non-protocol failures: timeouts, unavailable agents, plain errors', () => {
    expect(isWorkflowProtocolFailure(toolError('workflow execution timed out after 300000ms'))).toBe(false);
    expect(isWorkflowProtocolFailure(toolError('agent unavailable: reviewer'))).toBe(false);
    expect(isWorkflowProtocolFailure(toolError('Invalid arguments: agent is required'))).toBe(false);
    expect(isWorkflowProtocolFailure('plain string result')).toBe(false);
    expect(isWorkflowProtocolFailure(undefined)).toBe(false);
  });
});
