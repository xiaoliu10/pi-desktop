import { describe, expect, it } from 'vitest';
import { coalesceTextParts } from '../src/renderer/replica/chat/text-parts';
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
    expect(textsOf(historyToMessages([entry])[0])).toHaveLength(2);
    const entry2 = { id: 'adj-a2b', type: 'message', message: { role: 'assistant', content: [
      { type: 'text', text: '第一段' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      { type: 'text', text: '第二段' },
    ] } };
    expect(textsOf(historyToMessages([entry2])[0])).toHaveLength(2);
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
});
