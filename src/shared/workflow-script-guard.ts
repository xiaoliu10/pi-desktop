/** 孤儿 workflow 脚本守卫（2026-12-22 实报）：模型把 pi-subagents 的内部 workflow 脚本
 *  当作回复正文打印出来，却从未发起 subagent 工具调用；回合以正常 stop 收口后，宿主把
 *  这段脚本当成最终交付展示给用户（任务实际没有执行）。
 *
 *  这里只做**纯消息形状判定**：一条 assistant 消息里没有任何工具调用，且正文仅包含一个
 *  js/javascript workflow 围栏代码块（带 `workflow` 标签，或代码体调用 `runs.*(...)`），
 *  围栏外残留文字极少。是否算缺陷还取决于「本回合是否出现过 subagent 工具错误（或正处于
 *  孤儿脚本纠正回合）」，该状态由 backend 在事件流里维护。
 *
 *  安全边界：本模块绝不解析或执行脚本内容，只做形状识别；宿主也不会执行正文里的脚本。 */

/** 升级后仍失败时展示给用户的错误卡文案（明确「脚本从未执行」，不假装交付）。 */
export const ORPHAN_WORKFLOW_SCRIPT_ERROR =
  '子代理未启动：模型把 workflow 脚本当作回复正文输出，实际工具调用从未发生，该脚本不会被执行。请改用独立的子代理调用，或先把脚本写入文件后以路径调用。';

/** 一次性有界纠正的隐藏指令（不经用户输入、不重放用户消息）。 */
export const ORPHAN_WORKFLOW_SCRIPT_CORRECTION =
  '你上一条回复只打印了 js workflow 脚本，没有发起任何子代理工具调用，任务并没有真正执行（脚本不会被当作代码运行）。请立即实际发起子代理：互相独立的子任务直接发多个独立的 subagent 调用（各自 agent/task/cwd/output/async）；确需脚本时，把脚本写入文件后调用 subagent({ workflow: "./script.js" })，或在同一条回复里同时给出 js workflow 代码块与 subagent({ workflow: true }) 调用。不要把脚本当作回复正文打印。';

/** 围栏外允许残留的最大非空白字符数。中文每字都有信息量，两句说明（~20 字）就是
 *  可用回答，而「先把脚本写出来：」这类短引导（≤16 字）仍等于「只贴了脚本」。
 *  真正的精度来自调用方额外要求的「本回合出现过 subagent 工具错误（或处于纠正回合）」。 */
const RESIDUAL_TEXT_LIMIT = 16;

interface Block { type?: string; text?: unknown }

/** 把工具结果里能拿到的文本拼出来（string / content[] / {content} 三种形态都兼容）。 */
function toolResultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(toolResultText).join(' ');
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.text === 'string') return o.text;
    if (Array.isArray(o.content)) return o.content.map(toolResultText).join(' ');
  }
  return '';
}

/**
 * 只有「workflow 协议没跟上调用」才配触发纠正。匹配 pi-subagents 协议报错的实际文案
 * （reply-workflow-script.ts）：```js workflow 约定、workflow: true 用法或 fenced block 校验。
 * 超时（execution timed out）、agent 不可用等运行失败不是协议问题，模型改不改由它自己决定，
 * 宿主不插手——否则会把正常的子代理失败也拖进纠正回合。
 */
export function isWorkflowProtocolFailure(result: unknown): boolean {
  return /```js workflow|workflow: true|fenced block in this reply/.test(toolResultText(result));
}
interface JsFence { body: string; isWorkflowTag: boolean }

/** 逐行扫描围栏：返回 { jsFences, residual }，jsFences 是 js/javascript 围栏块，
 *  residual 是所有围栏之外的文字（任何围栏内部的行都不计入正文残留）。 */
function scanFences(text: string): { jsFences: JsFence[]; residual: string } {
  const jsFences: JsFence[] = [];
  const residualParts: string[] = [];
  const lines = text.split('\n');
  let fence: { marker: string; isJs: boolean; isWorkflowTag: boolean; start: number } | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.replace(/\r$/, '');
    if (!fence) {
      const open = /^(`{3,}|~{3,})\s*([^\r\n]*)$/.exec(line);
      if (open) {
        const tokens = open[2]!.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const lang = tokens[0] ?? '';
        const isJs = lang === 'js' || lang === 'javascript';
        const isWorkflowTag = isJs && tokens.slice(1).includes('workflow');
        fence = { marker: open[1]!, isJs, isWorkflowTag, start: i + 1 };
      } else {
        residualParts.push(line);
      }
      continue;
    }
    const close = /^(`{3,}|~{3,})\s*$/.exec(line);
    // 围栏内部（无论 js 还是其它语言）的行都属于代码，不得计入正文残留。
    if (!close || close[1]![0] !== fence.marker[0] || close[1]!.length < fence.marker.length) continue;
    if (fence.isJs) jsFences.push({ body: lines.slice(fence.start, i).join('\n'), isWorkflowTag: fence.isWorkflowTag });
    fence = undefined;
  }
  // 未闭合的 js 围栏也当作脚本正文（模型常被截断），其余按普通文字处理。
  if (fence?.isJs) jsFences.push({ body: lines.slice(fence.start).join('\n'), isWorkflowTag: fence.isWorkflowTag });
  return { jsFences, residual: residualParts.join('\n') };
}

/** 这条 assistant 消息是否「只把 workflow 脚本当正文打印」：
 *  无工具调用 + 仅一个 js/javascript workflow 围栏块（显式 workflow 标签或调用 runs.*）+ 围栏外几乎无正文。 */
export function isOrphanWorkflowScriptMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  const blocks = content.filter((b): b is Block => !!b && typeof b === 'object');
  if (!blocks.length) return false;
  // 有真实工具调用就不是孤儿——模型确实在干活（哪怕同时贴了示例代码）。
  if (blocks.some(b => b.type === 'toolCall')) return false;
  const text = blocks.filter(b => b.type === 'text' && typeof b.text === 'string').map(b => (b as { text: string }).text).join('\n');
  if (!text.trim()) return false;
  const { jsFences, residual } = scanFences(text);
  if (jsFences.length !== 1) return false;
  const { body, isWorkflowTag } = jsFences[0]!;
  if (!body.trim()) return false;
  // 必须是 pi-subagents 协议特征：显式 `workflow` 围栏标签，或正文调用 `runs.*(...)`；
  // 负向断言排除属性链成员访问（foo.runs.bar / obj.runs.all），只认裸 runs.* 调用，
  // 避免把普通 ```js``` 代码回答误判成 workflow 脚本。
  if (!isWorkflowTag && !/(?<![\w.$])runs\.\w+\s*\(/.test(body)) return false;
  return residual.replace(/\s/g, '').length <= RESIDUAL_TEXT_LIMIT;
}
