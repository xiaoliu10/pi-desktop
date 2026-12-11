import type { MessagePart } from '../contracts';

/**
 * 合并消息内**相邻**的 text part。
 *
 * 为什么需要：pi 内核在流式输出时会把同一条回复落盘成多个 text content 块，切点是
 * 传输层的分片边界、不是段落边界，可能正好落在行内 Markdown 中间——实测一条回复被切成
 * `[核对写入` 与 `顺序](path:1279)` 两块，逐块独立解析后前者残留裸文本 `[核对写入`、
 * 后者渲染成「顺序 + 灰色路径」的孤行，一个链接被劈成两个残片。
 *
 * 规则：
 * - 仅合并**直接相邻**的 text part；中间隔着 thinking / tool / error / skill / notice 等
 *   其他类型的 part 时不跨过去合并——它们之间本来就是不同段落，粘连会改变语义。
 * - 以无分隔符直接拼接：切点是字节级截断，不是换行。
 * - 保留每个连续段首个 part 的 id，React key 跨拍稳定。
 */
export function coalesceTextParts(parts: MessagePart[]): MessagePart[] {
  const out: MessagePart[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (part.kind === 'text' && last && last.kind === 'text') {
      out[out.length - 1] = { ...last, text: last.text + part.text };
      continue;
    }
    out.push(part);
  }
  return out;
}
