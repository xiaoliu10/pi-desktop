import { describe, expect, it } from 'vitest';
import { coalesceTextParts } from '../src/renderer/replica/chat/text-parts';
import { executionTurns } from '../src/renderer/replica/chat/execution';
import { historyToMessages, liveToMessages } from '../src/renderer/pi/adapter';
import type { MessagePart } from '../src/renderer/replica/contracts';

const text = (id: string, body: string): MessagePart => ({ kind: 'text', id, text: body });
const thinking = (id: string): MessagePart => ({ kind: 'thinking', id, text: '思考' });

// 流式落盘会把同一条回复切成多个相邻 text 块，切点可能落在行内 Markdown 中间
// （实测：`[核对写入` | `顺序](path:1279)` 被劈成一个残缺的链接）。相邻 text 块是
// 同一段连续文本，必须合并后再交给 Markdown 解析；隔着非文本 part 的不合并。
describe('coalesceTextParts', () => {
  it('joins adjacent text parts so a link split across blocks renders whole', () => {
    const out = coalesceTextParts([
      text('t0', '关键写入要让存储层拒绝旧轮次。[核对写入'),
      text('t1', '顺序](/Users/x/proj/src/A.java:1279)'),
    ]);
    expect(out).toEqual([text('t0', '关键写入要让存储层拒绝旧轮次。[核对写入顺序](/Users/x/proj/src/A.java:1279)')]);
  });

  it('does not touch a single text part', () => {
    expect(coalesceTextParts([text('t0', 'hello')])).toEqual([text('t0', 'hello')]);
    expect(coalesceTextParts([])).toEqual([]);
  });

  it('keeps non-text parts in place and only merges the text runs around them', () => {
    const out = coalesceTextParts([text('t0', 'a'), text('t1', 'b'), thinking('k0'), text('t2', 'c'), text('t3', 'd'), text('t4', 'e')]);
    expect(out).toEqual([text('t0', 'ab'), thinking('k0'), text('t2', 'cde')]);
  });

  it('preserves the first part id of each run (stable React keys across re-renders)', () => {
    const out = coalesceTextParts([text('m-text-0', 'x'), text('m-text-1', 'y'), text('m-text-2', 'z')]);
    expect(out.map(p => p.id)).toEqual(['m-text-0']);
  });

  it('joins with no separator: the split is a byte-level cut, not a paragraph break', () => {
    const out = coalesceTextParts([text('t0', '第一段'), text('t1', '第二段')]);
    expect((out[0] as { text: string }).text).toBe('第一段第二段');
  });

  it('merges three or more consecutive text blocks in order', () => {
    const out = coalesceTextParts([text('t0', 'a'), text('t1', 'b'), text('t2', 'c'), text('t3', 'd')]);
    expect(out).toEqual([text('t0', 'abcd')]);
  });

  it('handles empty/whitespace text blocks without dropping neighbors', () => {
    // stream-delta 的 text_start 会先产出 text:'' 空块；空块与相邻文本拼接不改变字节。
    expect(coalesceTextParts([text('t0', ''), text('t1', '正文')])).toEqual([text('t0', '正文')]);
    expect(coalesceTextParts([text('t0', '甲'), text('t1', ''), text('t2', '乙')])).toEqual([text('t0', '甲乙')]);
  });

  it('is idempotent: re-running on its own output is identity', () => {
    const once = coalesceTextParts([text('t0', 'a'), text('t1', 'b'), thinking('k0'), text('t2', 'c'), text('t3', 'd')]);
    expect(coalesceTextParts(once)).toEqual(once);
  });
});

// 投影层把同一条助手消息内相邻的 text 块合并后再交给渲染（2026-12-11 用户实报：
// pi/CCR 分片把一条回复落盘成两个相邻 text 块，切点恰在行内 Markdown 链接中间
// `[核对写入` | `顺序](…:1279)`，逐块解析后一个链接只剩两个残片）。
// 合并范围严格限定在同一条消息内：跨消息合并会把两条独立回复粘连。
describe('projection-level adjacent text merge', () => {
  const PATH = '/Users/jason/projects/zj-nontax/zj-nontaxpay-prod-balance/zj-nontaxpay-service-data/src/main/java/com/hundsun/yq/zj/nontaxpay/api/service/data/rpc/common/business/impl/IRPCAgencyAccountDayBusinessImpl.java';
  const textsOf = (m: { parts: MessagePart[] }) => m.parts.filter((p): p is Extract<MessagePart, { kind: 'text' }> => p.kind === 'text');

  it('historyToMessages merges adjacent text blocks within one assistant message', () => {
    const entry = { id: 'adj-a1', type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [
      { type: 'text', text: '关键写入要让存储层拒绝旧轮次。 [核对写入' },
      { type: 'text', text: `顺序](${PATH}:1279)` },
    ] } };
    const [msg] = historyToMessages([entry]);
    const texts = textsOf(msg);
    expect(texts).toHaveLength(1);
    expect(texts[0].text).toBe(`关键写入要让存储层拒绝旧轮次。 [核对写入顺序](${PATH}:1279)`);
  });

  it('keeps text blocks separate when a thinking or toolCall block sits between them', () => {
    const entry = { id: 'adj-a2', type: 'message', message: { role: 'assistant', content: [
      { type: 'text', text: '第一段' },
      { type: 'thinking', thinking: '思考' },
      { type: 'text', text: '第二段' },
    ] } };
    const parts2 = historyToMessages([entry])[0].parts;
    expect(textsOf({ parts: parts2 })).toHaveLength(2);
    // 中间的非文本 part 必须原样保住（防止「把 thinking 覆盖成 text」的错误变异蒙混过关）。
    expect(parts2.map(p => p.kind)).toEqual(['text', 'thinking', 'text']);
    const entry2 = { id: 'adj-a2b', type: 'message', message: { role: 'assistant', content: [
      { type: 'text', text: '第一段' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      { type: 'text', text: '第二段' },
    ] } };
    const parts2b = historyToMessages([entry2])[0].parts;
    expect(textsOf({ parts: parts2b })).toHaveLength(2);
    expect(parts2b.map(p => p.kind)).toEqual(['text', 'tool', 'text']);
  });

  it('never merges across two assistant messages (separate model outputs stay separate)', () => {
    const a = { id: 'adj-a3', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '第一条' }] } };
    const b = { id: 'adj-a4', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '第二条' }] } };
    const msgs = historyToMessages([a, b]);
    expect(msgs).toHaveLength(2);
    expect(textsOf(msgs[0])[0].text).toBe('第一条');
    expect(textsOf(msgs[1])[0].text).toBe('第二条');
  });

  it('liveToMessages merges streamed adjacent text blocks of the same live message', () => {
    const live = { s1: { role: 'assistant', content: [
      { type: 'text', text: '[核对写入' },
      { type: 'text', text: `顺序](${PATH}:1279)` },
    ] } };
    const [msg] = liveToMessages(live, undefined);
    const texts = textsOf(msg);
    expect(texts).toHaveLength(1);
    expect(texts[0].text).toBe(`[核对写入顺序](${PATH}:1279)`);
  });

  // 渲染边界守卫（审查 P1）：跨消息不得粘连这条不变量必须在 npm test 里可检出。
  // executionTurns 会把同轮多条助手消息的 parts 摊平后再分段；若有人把合并下移到
  // 分段/turn 层（摊平之后），两条独立回复会被粘成一个 text part。仅断言
  // historyToMessages 输出（每消息各 1 part）测不出这种放置回归——必须断言渲染边界。
  it('render boundary: two independent assistant messages stay two text parts after executionTurns', () => {
    const a = { id: 'adj-r1', type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '第一条结论。' }] } };
    const b = { id: 'adj-r2', type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '第二条独立回复。' }] } };
    const turns = executionTurns(historyToMessages([a, b]));
    const assistant = turns.find(t => t.role === 'assistant')!;
    const answerTexts = assistant.answer.filter((p): p is Extract<MessagePart, { kind: 'text' }> => p.kind === 'text');
    expect(answerTexts).toHaveLength(2);
    expect(answerTexts.map(p => p.text)).toEqual(['第一条结论。', '第二条独立回复。']);
    // 任何把两消息粘成一坨的改法都会让这里出现拼接串。
    expect(answerTexts.some(p => p.text.includes('第一条结论。第二条'))).toBe(false);
  });
});
