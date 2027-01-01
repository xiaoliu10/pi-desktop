import { contextPrompt, isGoalSelectionCommand, isTurnStartingGoalCommand, parseContextPrompt, type ContextItem, type ThinkingLevel } from '../../shared/composer';
import { isOrchestratorPair, ORCHESTRATOR_SLASH_BLOCK_PREFIX } from '../../shared/orchestrator';
import { ORCHESTRATOR_CONTINUE_CUSTOM_TYPE, readOrchestratorContinuation } from '../replica/chat/orchestrator-continuation';
import { coalesceTextParts } from '../replica/chat/text-parts';
import { closeTransientPopovers } from '../replica/popovers';
import { workflowDetails } from '../../shared/subagent-workflow';
import { projectSubagents, runningSubagents } from './subagents';
import { dismissibleSubagentIds } from './subagent-dismissal';
import { applyAssistantStreamDelta } from './stream-delta';
import { modelErrorPart } from './model-error';
import { classifyTransientSendError } from '../../shared/send-error';
import { nextModelRetryState } from './model-retry';
import { type AccessMode } from '../../shared/access-mode';
import type { DesktopPreferences } from '../../shared/settings';
import type { SettingsNavId } from '../replica/contracts';
/**
 * Real-data adapter (P08 integration): binds the accepted replica UI
 * contracts to the local pi backend exposed on `window.localPi`.
 *
 * The demo preview keeps its own fixture adapter (src/renderer/preview).
 * Everything here is derived from the pi host: sessions, JSONL history,
 * RPC streaming events, models, resources and workspace review. Pure
 * mapping helpers are exported for tests.
 */

import { create } from 'zustand';
import {
  createNavHistory,
  canGoBack as navCanGoBack,
  canGoForward as navCanGoForward,
  navBack as navHistoryBack,
  navForward as navHistoryForward,
  pushNavEntry,
  type NavEntry,
  type NavHistory,
} from './navigation-history';
import type {
  ChatMessage,
  DemoFileDiff,
  MessagePart,
  ModelGroup,
  ModelRetryState,
  NotificationItem,
  PluginRowData,
  ProjectNavItem,
  SessionNavItem,
} from '../replica/contracts';
import { startPhase, endPhase } from '../perf-probe';
import type { LocalPiApi, ModelIdentity, PiEntry, PiEvent, PiEnvironment, PiHistory, PiModelCatalog, PiOutlineItem, PiResource, PiReview, PiRun, PiSearchHit, PiSession, PiUiRequest } from '../../shared/pi';

export type Dialog = { key: string; generation: string; request: PiUiRequest };
export type Behavior = 'steer' | 'followUp';

declare global {
  interface Window {
    localPi: LocalPiApi;
    /** CDP 实机调试把手：控制台经 window.__store 直达 zustand store（仅调试用）。 */
    __store?: { getState: () => { dialogs: unknown[] } };
  }
}

// ---------------------------------------------------------------------------
// Pure mapping helpers (unit-tested)
// ---------------------------------------------------------------------------

const clean = (value: unknown): string =>
  String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');

function contentText(content: unknown): string {
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n')
      : '';
}

/** Basename of a path, tolerant of separators. */
export function pathBase(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).at(-1) || p;
}

export interface ToolProgress {
  turnId?: string;
  /** Message active when this tool first appeared (survives summary-only end). */
  messageId?: string;
  details?: unknown;
  detailsFinal?: boolean;
  phase?: "progress" | "result";
  toolCallId: string;
  name: string;
  text: string;
  status: 'running' | 'done' | 'error';
  /** JSON args string (from tool_execution_start raw.args) so running tools can show
   *  a clickable file link + line-change stat before the result lands. */
  argumentsText?: string;
}

/** Convert pi history branch entries into replica chat messages. */
function messageTime(value: unknown): number | undefined {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

// pi 的 jsonl entry 是 append-only 的（id 稳定、内容不可变）。缓存必须按 entry.id
// 而不是对象身份：refreshHistory 走 IPC 结构化克隆后所有 entry 都是新对象，按身份
// 缓存会 100% 失效 → 每次刷新全量重建 + 全量重渲染（千条会话秒级卡死）。
const messageCache = new Map<string, ChatMessage>();

// savedMessages（assistant 的 timestamp/id 集合）只依赖 branch 内容，而 branch 数组只在
// refreshHistory（IPC 返回新数组）时换引用、流式 delta 不改它。旧实现每拍全量
// filter+map 重建（24637 条），是流式期 GC 高压来源之一。按 branch 数组身份（WeakMap）
// 缓存：同一拍内多次 segment() 复用。口径与 sentConversationMessages 内联版逐字一致。
const branchSavedCache = new WeakMap<PiEntry[], Set<string>>();
function branchSavedMessages(branch: PiEntry[]): Set<string> {
  const hit = branchSavedCache.get(branch);
  if (hit) return hit;
  const saved = new Set(branch.filter(e => e.message?.role === 'assistant').map(e => String(e.message?.timestamp ?? e.message?.id)));
  branchSavedCache.set(branch, saved);
  return saved;
}


// 历史分页大小（首屏与每页补拉的条数）。500 条约覆盖上百轮真实对话；超过即大会话，
// 走「一屏 + 按需补拉」而不是一次传完（205MB 会话全量序列化实测 3.5s/次，主进程被吃满）。
const HISTORY_PAGE = 500;
/** 会话内搜索 IPC 的竞态序号：连打只接受最后一次结果（typing 时会有多个在途）。 */
let entrySearchSeq = 0;
let outlineSeq = 0;
let lastSessionsReload = 0;
let lastHistoryOnChanged = 0;

// 会话预热在途表：selectSession 触发后台 connect，send 到达时若预热未完成则 await
// 同一份 Promise，避免同一会话并发两次 connect 各自 spawn 一个 pi 进程。
const prewarmInFlight = new Map<string, Promise<void>>();

const SKILL_BLOCK = /^\s*<skill name="([^"]*)"[^>]*>([\s\S]*?)<\/skill>\s*/;

export interface UserMetaSplit {
  meta: 'skill' | 'protocol' | undefined;
  /** 用户真实指令（skill/protocol 全文已剥离）；原消息整体是上下文注入时为空。 */
  text: string;
  /** <skill>…</skill> 全文（name 用于折叠标题）；无则 undefined。 */
  skill?: { name?: string; text: string };
}

/** 内核会把 /skill: 展开成 <skill>…</skill> 全文、goal 扩展把确认协议整块注入为 user 消息——
 *  这些是给模型的上下文，但人不需要通读：投影时从正文剥离（正文只留用户真实指令），
 *  上下文部分渲染为折叠块。skill 段只从消息开头剥离一次（用户指令里手写 <skill> 不误伤）。 */
export function splitUserMeta(text: string): UserMetaSplit {
  const skillMatch = SKILL_BLOCK.exec(text);
  if (skillMatch) {
    return {
      meta: 'skill',
      text: text.slice(skillMatch[0].length).trim(),
      skill: { name: skillMatch[1] || undefined, text: skillMatch[2] },
    };
  }
  const protocol = text.startsWith('[GOAL CONFIRMATION') || text.startsWith('[PI GOAL ACTIVE') || text.includes('<goal_topic>');
  return { meta: protocol ? 'protocol' : undefined, text: protocol ? '' : text };
}
function modelOutcome(m: Record<string, unknown>): ChatMessage['modelOutcome'] {
  if (m.stopReason === 'error' || m.errorMessage) return 'error';
  if (m.stopReason === 'aborted') return 'aborted';
  if (['stop', 'length', 'toolUse'].includes(String(m.stopReason))) return 'success';
  return 'streaming';
}

/** 压缩后回填：主进程在压缩结束后的首个有效 stats 到达时发出（key + 留痕 at 匹配）。 */
export type CompactionAfter = { at: number; tokensAfter: number; contextWindow: number };
export function historyToMessages(branch: PiEntry[], compactionAfter?: CompactionAfter): ChatMessage[] {
  const out: ChatMessage[] = [];
  // thunk 形式：缓存命中时连构造都跳过（工具参数 JSON.stringify、工具结果全文 clean 是主要开销）。
  // 仅 entry.id（稳定 uuid）可作缓存键；无 id 的条目走 index 兜底，切分支会串位，不缓存。
  const push = (entry: PiEntry, id: string, build: () => ChatMessage | undefined) => {
    // id + 落盘时间做键：entry append-only 内容不可变；合成/测试数据可能复用 id，
    // 带上 timestamp 指纹避免跨分支误命中。
    const stable = entry.id && entry.customType !== 'desktop-compaction' ? `${entry.id}:${(entry.timestamp as string | number | undefined) ?? ''}` : undefined;
    if (stable) {
      const hit = messageCache.get(stable);
      if (hit) { out.push(hit); return; }
      if (messageCache.size > 30_000) messageCache.clear();
      const built = build();
      if (!built) return;
      messageCache.set(stable, built);
      out.push(built);
      return;
    }
    const msg = build();
    if (msg) out.push(msg);
  };
  let prevAt: number | undefined;
  branch.forEach((entry, index) => {
    const id = String(entry.id ?? `entry-${index}`);
    if (entry.type === 'custom_message' && entry.customType === ORCHESTRATOR_CONTINUE_CUSTOM_TYPE) {
      push(entry, id, () => {
        const orchestrator = readOrchestratorContinuation(entry.details);
        return orchestrator && { id, role: 'assistant', parts: [], timestamp: messageTime(entry.timestamp), orchestrator };
      });
      return;
    }
    // Internal continuations are context, not a user prompt or a visible audit notice.
    if (entry.customType === 'desktop-retry-continuation' || (entry.type === 'custom_message' && entry.display === false)) return;
    if (entry.type === 'message' && entry.message) {
      const m = entry.message as Record<string, unknown>;
      const role = String(m.role ?? '');
      // Entry timestamps are recorded when a completed message is appended.
      const timestamp = messageTime(entry.timestamp) ?? messageTime(m.timestamp);
      // 「思考 · 用时 N 秒」的时长：与上一条落盘消息的时间差近似生成耗时。
      const sincePrevMs = prevAt !== undefined && timestamp !== undefined ? Math.max(0, timestamp - prevAt) : undefined;
      if (timestamp !== undefined) prevAt = timestamp;
      const content = m.content;
      if (role === 'user') {
        const split = splitUserMeta(contentText(content));
        const images: MessagePart[] = Array.isArray(content) ? content.flatMap((b: any, i: number): MessagePart[] => b.type === 'image' && typeof b.data === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(b.mimeType) ? [{kind:'image',id:`${id}-image-${i}`,data:b.data,mimeType:b.mimeType}] : []) : [];
        push(entry, id, () => ({
          id, timestamp, role: 'user', meta: split.meta,
          parts: [
            ...(split.text ? [{ kind: 'text' as const, id: `${id}-t`, text: split.text }] : []),
            ...(split.skill ? [{ kind: 'skill' as const, id: `${id}-skill`, name: split.skill.name, text: split.skill.text }] : []),
            ...images,
          ],
        }));
        return;
      }
      if (role === 'assistant') {
        push(entry, id, () => {
          const parts: MessagePart[] = [];
          let firstThinking = true;
          if (typeof content === 'string') parts.push({ kind: 'text', id: `${id}-t`, text: content });
          if (Array.isArray(content)) {
            for (const [index, block] of content.entries()) {
              if (block?.type === 'text') parts.push({ kind: 'text', id: `${id}-text-${index}`, text: clean(block.text) });
              if (block?.type === 'thinking' && block.thinking) {
                parts.push({ kind: 'thinking', id: `${String(m.timestamp ?? id)}-thinking-${index}`, text: clean(block.thinking), ...(firstThinking && sincePrevMs !== undefined ? { durationMs: sincePrevMs } : {}) });
                firstThinking = false;
              }
              if (block?.type === 'toolCall') {
                const args = JSON.stringify((block as { arguments?: unknown }).arguments ?? {}, null, 2);
                parts.push({
                  kind: 'tool',
                  id: `${id}-${String((block as { id?: string }).id ?? parts.length)}`,
                  callId: typeof block.id === 'string' ? block.id : undefined, phase: 'call', argumentsText: clean(args),
                  tool: String((block as { name?: string }).name ?? 'tool'),
                  summary: clean(args).slice(0, 80),
                  status: 'done',
                  detailLines: [clean(args)],
                });
              }
            }
          }
          const error = modelErrorPart(m, `${id}-err`, timestamp);
          if (error) parts.push(error);
          if (!parts.length && modelOutcome(m) !== 'success') return undefined;
          return { id, timestamp, role: 'assistant' as const, modelOutcome: modelOutcome(m), parts: coalesceTextParts(parts), model: (m as { model?: unknown }).model ? clean((m as { model?: { id?: unknown } }).model?.id) : undefined };
        });
        return;
      }
      if (role === 'toolResult') {
        // Desktop history IPC omits top-level image.data here (omittedBase64Chars).
        // Future tool-image previews must add on-demand retrieval, not assume inline bytes.
        push(entry, id, () => {
          const text = contentText(content);
          const firstLine = clean(text).split('\n')[0] ?? '';
          return {
            id, timestamp,
            role: 'assistant' as const,
            parts: [
              {
                kind: 'tool',
                resultDetails:m.details, resultDetailsFinal:!!m.details, id: `${id}-result`, callId: typeof m.toolCallId === 'string' ? m.toolCallId : undefined, phase: 'result',
                tool: clean((m as { toolName?: string }).toolName ?? 'tool'),
                summary: firstLine.slice(0, 80),
                status: (m as { isError?: boolean }).isError ? 'error' : 'done',
                detailLines: [clean(text) || '(无文本输出)'],
              },
            ],
          };
        });
        return;
      }
      return;
    }
    if (['compaction', 'branch_summary'].includes(entry.type)) {
      // Desktop 留痕（desktop-policy 扩展写入的 desktop-compaction）紧随其后时抑制 pi 原生
      // 占位行：一条压缩只显示一条记录，留痕行信息更全（用时/压缩前后 tokens）。
      const next = branch[index + 1] as { customType?: string } | undefined;
      if (entry.type === 'compaction' && next?.customType === 'desktop-compaction') return;
      const before = entry.type === 'compaction' ? fmtTokens((entry as { tokensBefore?: number }).tokensBefore) : '';
      push(entry, id, () => ({
        id,
        role: 'assistant',
        parts: [{ kind: 'notice', id: `${id}-n`, text: entry.type === 'compaction' ? (before ? `上下文压缩记录 · 压缩前 ${before} tokens` : '上下文压缩记录') : '分支摘要', strong: entry.type === 'compaction' }],
      }));
      return;
    }
    if (entry.customType === 'desktop-policy-audit') return;
    if (entry.customType === 'desktop-compaction') {
      // after 回填来自主进程 compaction-record（留痕时 pi 的 getContextUsage 为 null）。
      // 该条目跳过 messageCache：回填到达后重装配要拿到新文案。
      const data = (entry as { data?: Record<string, unknown> }).data ?? {};
      const at = Number(data.at) || 0;
      const matched = compactionAfter && at && Math.abs(at - compactionAfter.at) <= 15000 ? compactionAfter : undefined;
      const built: ChatMessage = {
        id,
        role: 'assistant',
        parts: [{ kind: 'notice', id: `${id}-n`, text: compactionRecordText(data, matched), strong: true }],
      };
      out.push(built);
      return;
    }
    if (['custom', 'custom_message'].includes(entry.type)) {
      push(entry, id, () => ({
        id,
        role: 'assistant',
        parts: [{ kind: 'notice', id: `${id}-n`, text: `扩展记录 · ${clean((entry as { customType?: string }).customType ?? entry.type)}` }],
      }));
    }
  });
  return out;
}

/** 压缩记录里的 token 数显示：1.2k / 428k / 1.3M（不足 1000 原样；非法值空串）。 */
function fmtTokens(n: unknown): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

/** desktop-compaction 留痕行文案：上下文压缩 · 用时 12.3s · 428k → 35k tokens。
 *  after 取主进程 compaction-record 回填（留痕时 pi 的 getContextUsage 为 null）。
 *  at 不匹配（陈旧回填）时退化为「压缩前 X tokens」。 */
function compactionRecordText(data: Record<string, unknown>, after?: { at: number; tokensAfter: number; contextWindow: number }): string {
  const parts = ['上下文压缩'];
  if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) parts.push(`用时 ${(data.durationMs / 1000).toFixed(1)}s`);
  const before = fmtTokens(data.tokensBefore);
  const window = fmtTokens(data.contextWindow ?? after?.contextWindow);
  if (after && typeof data.at === 'number' && Math.abs(data.at - after.at) <= 15000) {
    const afterTokens = fmtTokens(after.tokensAfter);
    if (before && afterTokens) parts.push(`${before} → ${afterTokens} tokens${window && before !== window ? ` · 窗口 ${window}` : ''}`);
    else if (afterTokens) parts.push(`压缩后 ${afterTokens} tokens`);
    return parts.join(' · ');
  }
  const legacyAfter = fmtTokens(data.tokensAfter); // 旧版留痕（data 自带 after，兼容历史会话）
  if (before && legacyAfter) parts.push(`${before} → ${legacyAfter} tokens${window ? ` · 窗口 ${window}` : ''}`);
  else if (before) parts.push(`压缩前 ${before} tokens${window ? ` · 窗口 ${window}` : ''}`);
  return parts.join(' · ');
}

/** ToolProgress → tool 部件（尾部追加与归位拼接共用同一份映射）。 */
function progressToPart(t: ToolProgress): MessagePart {
  return {
    kind: 'tool' as const,
    id: `prog-${t.toolCallId}`, callId: t.toolCallId, phase: t.phase??'progress', resultDetails:t.details, resultDetailsFinal:t.detailsFinal, argumentsText: t.argumentsText,
    tool: t.name,
    summary: t.text.slice(0, 80),
    status: t.status,
    detailLines: [t.text],
  };
}

/** Live (not yet persisted) streaming assistant messages + tool progress. */
export function liveToMessages(
  live: Record<string, Record<string, unknown>> | undefined,
  tools: ToolProgress[] | undefined,
): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const [id, m] of Object.entries(live ?? {})) {
    const parts: MessagePart[] = [];
    if (typeof m.content === 'string') parts.push({ kind: 'text', id: `${id}-t`, text: clean(m.content) });
    if (Array.isArray((m as { content?: unknown }).content)) {
      for (const [index, block] of (m as { content: Array<Record<string, unknown>> }).content.entries()) {
        if (block?.type === 'text') parts.push({ kind: 'text', id: `${id}-text-${index}`, text: clean(block.text) });
        if (block?.type === 'thinking' && block.thinking) parts.push({ kind: 'thinking', id: `${String(m.timestamp ?? id)}-thinking-${index}`, text: clean(block.thinking) });
        if (block?.type === 'toolCall') {
          parts.push({
            kind: 'tool',
            id: `${id}-${String(block.id ?? parts.length)}`,
            callId: typeof block.id === 'string' ? block.id : undefined, phase: 'call', argumentsText: clean(JSON.stringify(block.arguments ?? {}, null, 2)),
            tool: String(block.name ?? 'tool'),
            summary: clean(JSON.stringify(block.arguments ?? {})).slice(0, 80),
            status: 'running',
          });
        }
      }
    }
    const error = modelErrorPart(m, `${id}-err`, messageTime(m.timestamp));
    if (error) parts.push(error);
    if (parts.length || modelOutcome(m) === 'success') out.push({ id: `live-${id}`, role: 'assistant', modelOutcome: modelOutcome(m), timestamp: messageTime(m.timestamp), parts: coalesceTextParts(parts) });
  }
  if (tools?.length) {
    out.push({
      id: 'live-tools',
      role: 'assistant',
      parts: tools.map(progressToPart),
    });
  }
  return out;
}


export function conversationMessages(branch: PiEntry[], live: Record<string, Record<string, unknown>> | undefined, tools: ToolProgress[] | undefined, compactionAfter?: CompactionAfter): ChatMessage[] {
  const saved = new Set(branch.filter(e => e.message?.role === 'assistant').map(e => String(e.message?.timestamp)));
  const pending = Object.fromEntries(Object.entries(live || {}).filter(([id]) => !saved.has(id)));
  const history = historyToMessages(branch, compactionAfter);
  const liveMessages = liveToMessages(pending, undefined);
  // 上一轮答案还在 live（agent_settled 的防抖刷新未落地）而新用户消息已落盘时，
  // 按数组拼接会把旧答案排到新消息之后。把带时间戳的 live 消息插入到历史中比它
  // 晚的第一条之前；无时间戳的 live 与历史本身保持原序（兼容旧行为）。
  const merged = [...history];
  for (const lm of liveMessages) {
    if (lm.timestamp === undefined) { merged.push(lm); continue; }
    let at = merged.length;
    let seenLaterDated = false;
    for (let i = merged.length - 1; i >= 0; i -= 1) {
      const mt = merged[i]!.timestamp;
      // 无时间戳条目（用户消息常见）：只有后面还没遇到更晚的带时间戳条目时才越过它，
      // 否则该无时间戳条目属于更早位置，live 应插在它与后续带时间戳条目之间。
      if (mt === undefined) { if (!seenLaterDated) at = i; continue; }
      if (mt > lm.timestamp) { at = i; seenLaterDated = true; } else break;
    }
    merged.splice(at, 0, lm);
  }
  if (!tools?.length) return merged;
  // 工具进度按 toolCallId 归位，而不是无条件整份追加到末尾（那样旧轮次残留的
  // progress/result 会被挂到新的用户消息之后）：
  // 1. 历史已落盘同 callId 的 result → 已保存结果优先，残留 progress 直接丢弃；
  // 2. 历史/实时消息里只有 call 没有 result → 把未落盘的 progress/result 拼回原始
  //    调用所在消息（保持旧轮次位置，由 executionTurns 按 callId 去重合并）；
  // 3. 完全不认识的 callId（新一轮实时工具，call 块尚未流出）→ 追加到末尾。
  const savedResults = new Set<string>();
  const callAt = new Map<string, ChatMessage>();
  const index = (messages: ChatMessage[], historical: boolean) => {
    for (const msg of messages) {
      for (const part of msg.parts) {
        if (part.kind !== 'tool' || !part.callId) continue;
        if (part.phase === 'result') { if (historical) savedResults.add(part.callId); }
        else if (!callAt.has(part.callId)) callAt.set(part.callId, msg);
      }
    }
  };
  index(history, true);
  index(liveMessages, false);
  // 按消息对象身份归位，不依赖数组下标（插入/排序都不影响）。
  const splices = new Map<ChatMessage, MessagePart[]>();
  const trailing: ToolProgress[] = [];
  const leading = new Map<ChatMessage, MessagePart[]>();
  for (const t of tools) {
    if (savedResults.has(t.toolCallId)) continue;
    const msg = callAt.get(t.toolCallId);
    if (!msg) {
      const anchor = t.messageId && merged.find(m => m.id === `live-${t.messageId}` || String(m.timestamp) === t.messageId);
      if (anchor) leading.set(anchor, [...(leading.get(anchor) ?? []), progressToPart(t)]);
      else trailing.push(t);
      continue;
    }
    const list = splices.get(msg) ?? [];
    list.push(progressToPart(t));
    splices.set(msg, list);
  }
  // 只给被拼入的消息换新对象，其余消息保持缓存身份（turn 级 memo 依赖它）。
  const placed = splices.size || leading.size
    ? merged.map((m) => (splices.has(m) || leading.has(m) ? { ...m, parts: [...(leading.get(m) ?? []), ...m.parts, ...(splices.get(m) ?? [])] } : m))
    : merged;
  return [...placed, ...liveToMessages(undefined, trailing)];
}

/** Parse a unified `git diff` text into per-file replica diffs. */
export function parseUnifiedDiff(text: string): DemoFileDiff[] {
  const files: DemoFileDiff[] = [];
  let cur: DemoFileDiff | null = null;
  let created = false;
  let previousPath = '';
  let oldLine: number | undefined, newLine: number | undefined;
  const finish = () => {
    if (cur) files.push(cur);
    cur = null;
  };
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git')) {
      finish();
      continue;
    }
    if (raw.startsWith('--- ')) {
      previousPath = raw.slice(4).replace(/^a\//, '');
      created = raw.includes('/dev/null');
      continue;
    }
    if (raw.startsWith('+++ ')) {
      const path = raw.slice(4).replace(/^b\//, '');
      cur = { path: path === '/dev/null' ? previousPath : path, created, additions: 0, deletions: 0, lines: [] };
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith('@@')) {
      // @@ -a,b +c,d @@ → 旧/新文件行号从这里起算（删=旧号，增/上下文=新号）。
      const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); }
      continue;
    }
    if (raw.startsWith('+')) {
      cur.additions++;
      cur.lines.push({ type: '+', text: raw.slice(1), line: newLine });
      if (newLine !== undefined) newLine++;
    } else if (raw.startsWith('-')) {
      cur.deletions++;
      cur.lines.push({ type: '-', text: raw.slice(1), line: oldLine });
      if (oldLine !== undefined) oldLine++;
    } else if (raw.startsWith(' ')) {
      cur.lines.push({ type: ' ', text: raw.slice(1), line: newLine });
      if (newLine !== undefined) newLine++;
      if (oldLine !== undefined) oldLine++;
    } else if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) {
      cur.lines.push({ type: ' ', text: raw });
    }
  }
  finish();
  return files.filter((f) => f.path !== '(deleted)');
}

/** Tracked diff entries plus untracked files as created entries, deduped by path. */
export function reviewDiffEntries(review: PiReview): DemoFileDiff[] {
  const tracked = parseUnifiedDiff(review.diff);
  const seen = new Set(tracked.map((f) => f.path));
  const created = (review.untrackedFiles ?? [])
    .filter((f) => f && typeof f.path === 'string' && !seen.has(f.path))
    .map((f) => ({ path: f.path, created: true, additions: Math.max(0, f.lines | 0), deletions: 0, lines: [] }));
  return [...tracked, ...created];
}

/** Map discovered pi resources onto the replica plugin rows (honestly). */
export function resourcesToPluginRows(resources: PiResource[]): PluginRowData[] {
  return resources.map((r) => ({
    id: r.id,
    name: r.name,
    packageId: r.kind,
    version: '',
    status:
      r.status === 'callable'
        ? 'active'
        : r.status === 'error'
          ? 'attention'
          : r.status === 'discovered'
            ? 'updatable'
            : 'off',
    scope: r.scope === 'user' ? 'everywhere' : 'project',
    error: r.status === 'error' ? r.detail : undefined,
    badge: r.scope === 'user' ? '全局' : '项目',
    details: [r.detail, r.path],
  }));
}

/** Group pi models by provider for the composer model menu. */
/** 目录是否缺少 run 上报的模型（扩展 registerProvider / pi 侧新发现）——缺则重载目录，
 * 让 Orchestrator 配对下拉无需手动「刷新模型目录」。空清单不触发（避免重载风暴）。 */
export function catalogMissingModels(catalog: PiModelCatalog | undefined, models: Array<{ provider: string; id: string }>): boolean {
  if (!models.length) return false;
  if (!catalog) return true;
  const known = new Set(catalog.providers.flatMap(p => p.models.map(m => `${p.id}::${m.id}`)));
  return models.some(m => m?.provider && m.id && !known.has(`${m.provider}::${m.id}`));
}

export function groupModels(run: PiRun | undefined): ModelGroup[] {
  const byProvider = new Map<string, ModelGroup>();
  for (const m of run?.models ?? []) {
    let group = byProvider.get(m.provider);
    if (!group) {
      group = { provider: m.provider, models: [] };
      byProvider.set(m.provider, group);
    }
    group.models.push({ id: `${m.provider}/${m.id}`, name: m.name, detail: m.id });
  }
  return [...byProvider.values()];
}

/** Build sidebar navigation: stable project order, recent-first sessions within each project. */
export function buildPiSidebar(
  sessions: PiSession[],
  runs: PiRun[],
  expanded: string[],
  renames: Record<string, string>,
  preferences?: Pick<DesktopPreferences, 'projects' | 'hiddenProjects'>,
  archivedKeys: string[] = [],
): { temporary: SessionNavItem[]; projects: ProjectNavItem[] } {
  const archived = new Set(archivedKeys);
  const hidden = new Set(preferences?.hiddenProjects ?? []);
  const registered = new Map((preferences?.projects ?? []).map((p) => [p.path, p]));
  const order = new Map((preferences?.projects ?? []).map((p, index) => [p.path, index]));
  runs = runs.filter((r) => r.sidecarOf === undefined && !/[\\/]sidecar_[^\\/]+\.jsonl$/.test(r.file) && !archived.has(r.key));
  const runByKey = new Map(runs.flatMap(r => [[r.key, r] as const, ...(r.historyKey ? [[r.historyKey, r] as const] : [])]));
  const byCwd = new Map<string, PiSession[]>();
  for (const s of sessions) {
    // Subagent 内部会话不进用户会话列表。判据必须是 subagentOf（索引从嵌套路径推断），
    // 不能用 parentSession —— 那是 pi 的分支/fork 语义（编辑重发/compact/fork 都写它），
    // 用户在那些会话里做的事跟主会话一样，过滤掉就等于把用户的正常会话藏起来。
    // 2026-11-02 实测：VE 会话带 header.parentSession，桌面侧栏与手机远控同时看不到。
    if (s.subagentOf || s.sidecarOf !== undefined) continue;
    const list = byCwd.get(s.cwd) ?? [];
    // Archive-only discovered projects still belong in the sidebar.
    if (!archived.has(s.key)) list.push(s);
    byCwd.set(s.cwd, list);
  }
  for (const cwd of registered.keys()) if (!byCwd.has(cwd)) byCwd.set(cwd, []);
  const projects: ProjectNavItem[] = [...byCwd.entries()]
    .map(([cwd, list]) => ({
      id: cwd,
      name: registered.get(cwd)?.name ?? pathBase(cwd),
      path: cwd,
      pinned: registered.get(cwd)?.pinned,
      section: registered.get(cwd)?.section,
      expanded: expanded.includes(cwd),
      emptyHint: list.length === 0,
      sessions: list
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((s) => ({
          id: runByKey.get(s.key)?.key ?? s.key,
          title: renames[s.key] ?? s.name,
          updatedAt: s.updatedAt,
          source: s.owned ? ('desktop' as const) : ('pi-cli' as const),
          syncedAt: undefined,
          canContinue: !s.owned && !runByKey.has(s.key),
          // 菊花覆盖子代理：主 run 已结束但该会话仍有子代理在跑时不停（用户 2026-10-17）。
          busy: ['running', 'starting'].includes(runByKey.get(s.key)?.status ?? '') || (runByKey.get(s.key)?.runningSubagents ?? 0) > 0,
          cwd: s.cwd,
          path: s.path,
        })),
    }))
    .filter((p) => !hidden.has(p.path))
    .sort((a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned)
      || (a.pinned ? 0 : (a.section || '\uffff').localeCompare(b.section || '\uffff'))
      // Within a group, saved order wins; discovered projects follow by full path, never activity/name.
      || (order.get(a.path) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.path) ?? Number.MAX_SAFE_INTEGER)
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    );
  // Desktop runs whose session file has not appeared yet.
  const orphanRuns: SessionNavItem[] = runs
    .filter((r) => !hidden.has(r.cwd) && !sessions.some((s) => s.key === r.key || s.key === r.historyKey))
    .map((r) => ({
      id: r.key,
      title: '新桌面会话',
      updatedAt: Date.now(),
      source: 'desktop' as const,
      busy: r.status === 'running' || r.status === 'starting' || (r.runningSubagents ?? 0) > 0,
    }));
  return { temporary: orphanRuns, projects };
}

export interface OptimisticSend {
  id: string;
  key: string | null;
  at: number;
  text: string;
  images: import('../../shared/composer').PiImage[];
  baseline: string[];
  confirmedId?: string;
  /** Runtime user boundary observed before disk history catches up (not a pending RPC). */
  received?: boolean;
  /** An anonymous user start may only consume an optimistic send once. */
  userStarted?: boolean;
  /** Runtime message identity, independent of the session entry's ID. */
  messageIdentity?: string;
  /** prompt RPC 已应答（pi 已持久化该消息）；此后仍未确认 = 确实无法认领的孤儿。 */
  promptDone?: boolean;
  /** 落盘内容与原始输入分叉（如 /skill 展开成 <skill> XML）：确认后必须渲染落盘版
   *  （带技能 chip），否则用户看到的是永远变成原始命令文本的气泡（2026-10-28）。 */
  diverged?: boolean;
}

/** Received boundaries keep transient history anchored; they are not local send requests. */
export function isAwaitingSend(send: OptimisticSend): boolean {
  return !send.received && !send.confirmedId;
}

const userMessageIdentity = (message: Record<string, unknown>): string | undefined => {
  const identity = message.id ?? message.timestamp;
  return identity == null ? undefined : String(identity);
};

/** Match a runtime expansion by skill name and the instruction following its wrapper. */
function matchesSkillExpansion(send: OptimisticSend, text: string): boolean {
  if (!send.text.startsWith('/skill')) return false;
  const command = /^\/skill[:\s]+(\S+)\s*([\s\S]*)$/.exec(send.text);
  if (!command) return false;
  const expanded = splitUserMeta(text);
  const args = command[2].trim();
  return expanded.skill?.name === command[1] && (expanded.text === args ||
    (send.images.length > 0 && expanded.text.startsWith(args ? args + '\n\n[Image:' : '[Image:')));
}

/** Never acknowledge against a pre-send entry (including identical text/timestamps). */
export function confirmSends(sends: OptimisticSend[], history: PiHistory, key: string): OptimisticSend[] {
  const claimed = new Set(sends.flatMap(s => s.key === key && s.confirmedId ? [s.confirmedId] : []));
  return sends.map(s => {
    if (s.key !== key || s.confirmedId) return s;
    const entry = history.branch.find(e => {
      if (!e.id || s.baseline.includes(e.id) || claimed.has(e.id) || e.message?.role !== 'user') return false;
      if (s.messageIdentity !== undefined && userMessageIdentity(e.message) !== s.messageIdentity) return false;
      const content = e.message.content;
      const images = Array.isArray(content) ? content.filter((b: any) => b.type === 'image') : [];
      if (images.length !== s.images.length) return false;
      // pi 缩放超尺寸贴图时会改写落盘文本（追加「[Image: original …]」注记）并重编码图片字节，
      // 文本逐字相等 + 字节相等永远匹配不上 → 乐观气泡永挂、工作条永续计时。放宽为
      // 原文前缀 + 图片数量；claimed/baseline 已防跨条目误认领。
      const text = contentText(content);
      if (s.received) return text === s.text && images.every((image: any, i: number) => image.data === s.images[i].data && image.mimeType === s.images[i].mimeType);
      if (matchesSkillExpansion(s, text)) return true;
      return text === s.text || (s.text.length > 0 && text.startsWith(s.text));
    });
    if (!entry?.id) return s;
    claimed.add(entry.id);
    const skillClaimed = matchesSkillExpansion(s, contentText(entry.message?.content));
    return { ...s, confirmedId: entry.id, diverged: s.diverged || skillClaimed, messageIdentity: s.messageIdentity ?? userMessageIdentity(entry.message!) };
  });
}

/** Split at explicit send boundaries, not wall-clock guesses. Old live stays before the new user. */
/** 把 segment 缓存提升到模块级：流式期间 messages useMemo 每拍重跑 sentConversationMessages，
 *  历史段的 (entries, owner) 输入在 branch 不变时逐拍重复——缓存命中时跳过整个
 *  conversationMessages 机器（saved 预扫 + live 插入排序 + historyToMessages 重建），
 *  每拍只剩 O(n) 预扫 + 320 次 Map 查找。按 branch 数组身份（WeakMap）隔离：
 *  - 流式中 refreshHistory 换新 branch 数组 ⇒ 冷重建一次（O(n) 但已无 anchor 热点）
 *  - 两次 refresh 之间的所有 tick（150ms 一拍，400ms 去抖）全部命中
 *  - 每个 branch 自带的缓存随数组被 GC 一起回收，不泄漏；小分支（测试 fixture）
 *    各自隔离，同名 id 的合成数据互不污染 */
const segmentCaches = new WeakMap<PiEntry[], Map<string, ChatMessage[]>>();
function segmentCacheFor(branch: PiEntry[]): Map<string, ChatMessage[]> {
  let cache = segmentCaches.get(branch);
  if (!cache) { cache = new Map(); segmentCaches.set(branch, cache); }
  return cache;
}

export function sentConversationMessages(branch: PiEntry[], live: Record<string, Record<string, unknown>> | undefined, tools: ToolProgress[] | undefined, sends: OptimisticSend[], compactionAfter?: CompactionAfter): ChatMessage[] {
  startPhase('messages-rebuild');
  try { return sentConversationMessagesInner(branch, live, tools, sends, compactionAfter); } finally { endPhase('messages-rebuild'); }
}

function sentConversationMessagesInner(branch: PiEntry[], live: Record<string, Record<string, unknown>> | undefined, tools: ToolProgress[] | undefined, sends: OptimisticSend[], compactionAfter?: CompactionAfter): ChatMessage[] {
  // Every persisted user is a boundary, including consumed follow-up/steer
  // items (which intentionally have no optimistic send). Missing confirmed
  // boundaries remain absent: their transient work is quarantined in state,
  // never appended to a different branch. Persisted history is always retained.
  const confirmed = new Map(sends.filter(s => s.confirmedId).map(s => [s.confirmedId, s]));
  sends = [
    ...branch.filter(e => e.message?.role === 'user' && e.id).map(e => confirmed.get(e.id) ?? {
      id: `history:${e.id}`, confirmedId: e.id, key: null, at: 0,
      text: '', images: [], baseline: [],
    }),
    ...sends.filter(s => !s.confirmedId),
  ];
  const out: ChatMessage[] = [];
  let cursor = 0;
  // entry.id → branch 下标。confirmed 边界的定位与 anchorOf 在旧实现里对每个 send 各做一次
  // findIndex（319 轮 × 24.6k 条 ≈ 6400 万次比较，实测占满一拍的 259ms）。entry.id 在一条
  // branch 内稳定，一次 O(n) 建 Map 后所有查询 O(1)。findIndex 的语义（首个匹配、缺失 -1）
  // 原样保留：Map 记 first index。
  const indexById = new Map<string, number>();
  for (let i = 0; i < branch.length; i += 1) { const id = branch[i]!.id; if (id && !indexById.has(id)) indexById.set(id, i); }
  const indexOfEntry = (id: string) => { const at = indexById.get(id); return at === undefined ? -1 : at; };
  // baseline 集合同样预计算成 Set：未确认 send 的 anchorOf 每次重建 includes 数组是
  // O(baseline × branch)，长 baseline 的排队 send 会把这一项放大成第二热点。
  const baselineSets = new WeakMap<OptimisticSend, Set<string>>();
  const baselineOf = (s: OptimisticSend) => { let set = baselineSets.get(s); if (!set) { set = new Set(s.baseline); baselineSets.set(s, set); } return set; };
  // send 的锚定位置（branch 下标）：confirmed 在其条目处；未确认 send 锚定在本轮自身产物
  // （baseline 外首条落盘条目）之前。sends 按锚定排序后按时间序插入，而不是把未确认 send
  // 无条件排到对话流最底部（那会让它永挂底部，把之后排队自动发出的消息挤到上面）。
  const anchorOf = (s: OptimisticSend) => {
    if (s.confirmedId) { const at = indexOfEntry(s.confirmedId); return at < 0 ? branch.length : at; }
    if (s.baseline.length) { const seen = baselineOf(s); const first = branch.findIndex(e => e.id && !seen.has(e.id)); return first < 0 ? branch.length : first; }
    return branch.length;
  };
  // 同锚点时未确认 send 必须排在该条目之前（它的锚就是“首个 baseline 外条目”的位置）；
  // 已确认/history 边界排后，其余按发送时间。
  // 锚值对 sort 是热点（比较器每次调用重算两次 anchorOf，O(n log n) 次）。排序前对每个
  // send 算一次并缓存，比较器只读数字。
  const anchorCache = new Map<OptimisticSend, number>();
  for (const s of sends) anchorCache.set(s, anchorOf(s));
  sends = [...sends].sort((a, b) => (anchorCache.get(a)! - anchorCache.get(b)!) || (a.confirmedId ? 1 : b.confirmedId ? -1 : a.at - b.at));
  // A late result/update may arrive after its progress was retired. Persisted
  // call identity outranks the current event turn, otherwise old work resurfaces
  // after the new user despite having already been saved in an earlier segment.
  const toolOwners = new Map<string, string | undefined>();
  const boundaries = new Map(sends.filter(s => s.confirmedId).map(s => [s.confirmedId, s.id]));
  let historyOwner: string | undefined;
  for (const entry of branch) {
    if (entry.id && boundaries.has(entry.id)) historyOwner = boundaries.get(entry.id);
    const message = entry.message;
    if (typeof message?.toolCallId === 'string' && !toolOwners.has(message.toolCallId)) toolOwners.set(message.toolCallId, historyOwner);
    if (Array.isArray(message?.content)) for (const block of message.content) {
      if (block.type === 'toolCall' && typeof block.id === 'string' && !toolOwners.has(block.id)) toolOwners.set(block.id, historyOwner);
    }
  }
  // A tool call may still exist only in an older live message when its first
  // execution event arrives. Its message identity outranks event arrival too.
  for (const message of Object.values(live ?? {})) {
    if (Array.isArray(message.content)) for (const block of message.content) {
      if (block.type === 'toolCall' && typeof block.id === 'string' && !toolOwners.has(block.id)) toolOwners.set(block.id, message._turnId as string | undefined);
    }
  }
  // Saved message identity also outranks event arrival order. Suppress saved
  // live copies globally, not per segment (a late end may have a stale owner).
  const savedMessages = branchSavedMessages(branch);
  // segment() 旧实现每拍被调用 320 次（每轮一次），每次都：过滤 live（O(live)）+ 过滤 tools
  // + conversationMessages（内部 saved/pending 两次 O(n) 预扫 + historyToMessages 数组重建）。
  // 历史段的 (entries, owner) 组合在流式期间逐拍重复且输入不变——按 (entries 区间, owner,
  // live/tools 内容签名) 缓存整个结果。owner 维度的 live/tools 过滤与签名每拍只算一次
  //（提到循环外），签名用 JSON.stringify：流式 delta 更新同 id 的 live 消息内容时
  //（'NEW' → 'NEW CONTINUED'）id 不变但内容变，id-only 签名会命中陈旧段。
  // 不变量：_turnId/turnId 只会是 string | undefined（由 currentOwner = send id 或
  // `history:${id}` 赋值，之后原样传递），null/number 不会出现。ownerKeyOf 的 null 合并
  // 语义因此与旧实现 `=== owner` 严格等价（null 若真出现会改变路由，但不可达）。
  const ownerKeyOf = (owner: string | undefined) => owner ?? '\u0000';
  const liveByOwner = new Map<string, [Record<string, Record<string, unknown>>, string]>();
  for (const [id, m] of Object.entries(live ?? {})) {
    if (savedMessages.has(id)) continue;
    const ownerKey = ownerKeyOf(m._turnId as string | undefined);
    const entry = liveByOwner.get(ownerKey) ?? [{} as Record<string, Record<string, unknown>>, ''];
    entry[0][id] = m;
    liveByOwner.set(ownerKey, entry);
  }
  for (const [ownerKey, pair] of liveByOwner) liveByOwner.set(ownerKey, [pair[0], JSON.stringify(pair[0])]);
  const toolsByOwner = new Map<string, [ToolProgress[], string]>();
  for (const t of tools ?? []) {
    const ownerKey = ownerKeyOf(toolOwners.has(t.toolCallId) ? toolOwners.get(t.toolCallId) : t.turnId);
    const entry = toolsByOwner.get(ownerKey) ?? [[], ''] as [ToolProgress[], string];
    entry[0].push(t);
    toolsByOwner.set(ownerKey, entry);
  }
  for (const [ownerKey, pair] of toolsByOwner) toolsByOwner.set(ownerKey, [pair[0], JSON.stringify(pair[0])]);
  // segment 缓存跨调用存活（模块级，按 branch 数组身份隔离：IPC 刷新会换新数组 ⇒
  // 流式中同一 branch 的多个 tick 之间命中；测试各建新数组互不串扰）。真实会话同一
  // (first,last,len,owner,liveSig,toolsSig) 的内容由 append-only 契约保证不变。
  const segmentCache = segmentCacheFor(branch);
  const segment = (entries: PiEntry[], owner?: string) => {
    const ownerKey = ownerKeyOf(owner);
    const livePart = liveByOwner.get(ownerKey);
    const toolsPart = toolsByOwner.get(ownerKey);
    const cacheKey = `${entries[0]?.id ?? ''}\u0000${entries[entries.length - 1]?.id ?? ''}\u0000${entries.length}\u0000${ownerKey}\u0000${livePart?.[1] ?? ''}\u0000${toolsPart?.[1] ?? ''}\u0000${compactionAfter?.at ?? ''}\u0000${compactionAfter?.tokensAfter ?? ''}`;
    const hit = segmentCache.get(cacheKey);
    if (hit) return hit;
    const built = conversationMessages(entries, livePart?.[0], toolsPart?.[0], compactionAfter).map(m => m.id === 'live-tools' ? { ...m, id: `live-tools:${owner ?? 'initial'}` } : m);
    segmentCache.set(cacheKey, built);
    // 缓存封顶：流式增长会为新区间不断建新键；上限 4096 防长会话无界增长。
    // 触顶整体清空（下一拍重建，等价冷路径一次）。
    if (segmentCache.size > 4096) segmentCache.clear();
    return built;
  };
  for (let i = 0; i < sends.length; i++) {
    const send = sends[i];
    // 走同一个 indexById Map（旧实现这里又做一次 findIndex）。
    const at = send.confirmedId ? indexOfEntry(send.confirmedId) : -1;
    // While history is late, everything already saved still belongs before this send.
    // 排序后锚定恒 >= cursor；陈旧确认（at < cursor）仍容忍回退到末尾。
    const anchor = anchorOf(send);
    const end = at >= cursor ? at : anchor >= cursor ? anchor : branch.length;
    out.push(...segment(branch.slice(cursor, end), sends[i - 1]?.id));
    if ((send.id.startsWith('history:') || send.received || send.diverged) && at >= 0) out.push(...historyToMessages([branch[at]]));
    else {
      // pi 会把 /skill 命令展开成 <skill>…</skill> 全文后推 message_start（user）；历史刷新
      // 确认（confirmedId）前，received send 走这里渲染——直接把 send.text 当正文会把整段
      // XML 摊在对话里（2026-11-17 用户实测泄漏）。与落盘投影同一套 splitUserMeta 口径：
      // 技能全文折叠成 skill part，用户指令保持可见；确认后由投影接管，口径不变。
      const split = splitUserMeta(send.text);
      out.push({ id: send.id, role: 'user', timestamp: send.at, meta: split.meta, parts: [
        ...(split.text ? [{ kind: 'text' as const, id: `${send.id}-text`, text: split.text }] : []),
        ...(split.skill ? [{ kind: 'skill' as const, id: `${send.id}-skill`, name: split.skill.name, text: split.skill.text }] : []),
        ...send.images.map((image, n) => ({ ...image, kind: 'image' as const, id: `${send.id}-image-${n}` })),
      ] });
    }
    cursor = at >= cursor ? at + 1 : end;
  }
  out.push(...segment(branch.slice(cursor), sends.at(-1)?.id));
  return out;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface PiUiPrefs {
  lang: 'en' | 'zh';
  theme: 'light' | 'dark';
  fontScale: number;
  font: string;
}

const PREFS_KEY = 'pi-ui:prefs';

function loadPrefs(): PiUiPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (raw) return { lang: 'zh', theme: 'light', fontScale: 100, font: 'System default', ...(JSON.parse(raw) as Partial<PiUiPrefs>) };
  } catch {
    /* ignore */
  }
  return { lang: 'zh', theme: 'light', fontScale: 100, font: 'System default' };
}

function savePrefs(prefs: PiUiPrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

export interface PiReplicaState {
  ready: boolean;
  env?: PiEnvironment;
  sessions: PiSession[];
  archivedKeys: string[];
  runs: PiRun[];
  resources: PiResource[];
  piPackages: import('../../shared/pi').PiInstalledPackage[];
  market: import('../../shared/pi').PiMarketPackage[];
  marketQuery: string;
  marketLoading: boolean;
  /** 市场封面候选 URL，按包名缓存（异步加载，搜索返回后填充）。 */
  covers: Record<string, string[]>;
  packageBusy?: string;
  catalog?: PiModelCatalog;
  catalogLoading: boolean;

  selectedKey: string | null;
  history?: PiHistory;
  /** 分页补拉：history.branch 当前只载入了尾部 N 条（首屏 tail）。truncated.total 是
   *  完整条数；loadingEarlier 防止并发补拉。用户 2026-10-18 要求「打开就有完整历史」的
   *  同时保留大会话首屏速度——解法是首屏一屏 + 顶部按钮/触底无缝补拉，而不是回退全量。 */
  earlierLoading: boolean;
  loadEarlierHistory: () => Promise<void>;
  leaf?: string;
  titles: Record<string, string>;
  renames: Record<string, string>;

  view: 'home' | 'chat' | 'plugins' | 'settings' | 'automations';
  /** 浏览器式前进/后退历史（复刻 ZCode taskNavigationHistory），见 navigation-history.ts。 */
  navHistory: NavHistory;
  /** 自动化“立即运行”的乐观气泡：点击瞬间就进对话，pi 会话建立后无缝切换。 */
  automationLaunch?: { name: string; prompt: string; startedAt: number; sessionKey?: string };
  settingsPage: SettingsNavId;
  desktopPreferences?: DesktopPreferences;
  sidebarCollapsed: boolean;
  expandedProjects: string[];

  lang: 'en' | 'zh';
  theme: 'light' | 'dark';
  fontScale: number;
  font: string;
  behavior: Behavior;
  draftText: string;
  contextItems: ContextItem[];
  /** 模型草稿按 composer 归属键隔离（owner key → provider/model）：全局单值会跨会话
   *  泄漏——A 会话选的模型会显示在 B 会话并在 B 发送时被下发（2026-10-23 用户实测）。
   *  与文字草稿的 composerDrafts 同语义；运行中 pickModel 也同步草稿，腾位重连后
   *  沿用用户最近一次选择。 */
  draftModels?: Record<string, string>;
  /** 项目级 .pi/settings.json 默认模型（cwd → {provider, model}）；新任务页显示用。 */
  projectDefaultModels?: Record<string, { provider: string; model: string } | undefined>;
  draftThinking?: ThinkingLevel;
  pendingPrompt?: string;
  /** Client identities survive IPC acknowledgement and history replacement. */
  sends?: OptimisticSend[];
  /** Pending prompt identity; acknowledgement uses baseline IDs and content. */
  pendingPromptAt?: number;
  /** 「立即」插入的乐观 steer 气泡（按会话）：真实用户条目落盘后由 settle 交换。 */
  pendingSteer?: Record<string, { text: string; at: number; baseline: string[]; images: import('../../shared/composer').PiImage[] }>;
  /** 最近一次发送的时间点（按会话记）：pi 应答 prompt 到 agent_start 之间界面也能立刻计时。 */
  sentAt?: { key: string; at: number };
  /** 父会话重启后从磁盘恢复的子代理进度（扩展在 onUpdate 时持久化的快照）。 */
  recoveredSubagents?: Array<{ callId: string; status: string; details?: unknown; error?: string; startedAt?: number; updatedAt?: number }>;
  /** 已被用户从子代理目录移除的记录：child id（callId:index）与旧版整 callId 混存（渲染过滤双匹配兼容）（仅当前会话内存态，切会话清空）。 */
  subagentDismissed?: string[];
  /** pi 全局 settings.json 的 AI 默认值（通用设置页内联展示与保存）。 */
  aiSettings?: import('../../shared/settings').SettingsSnapshot['ai'];
  draftCwd?: string;
  draftAccessMode?: AccessMode;
  previousExecutionMode?: Exclude<AccessMode, 'plan'>;
  changingAccessMode: boolean;

  connecting: boolean;
  addingProject: boolean;
  paths: { runtime: 'auto' | 'bundled' | 'system' | 'custom'; executable: string; agentDir: string; sessionDirs: string };

  workbenchOpen: boolean;
  workbenchTab: 'review' | 'files' | 'browser' | 'aux' | 'meeting' | 'home';
  review?: PiReview;
  reviewLoading: boolean;

  searchOpen: boolean;
  searchQuery: string;
  /** 会话内全文搜索（主进程索引层 searchSession）：命中/总数/在途。 */
  entryHits: PiSearchHit[];
  entryTotal: number;
  entrySearching: boolean;
  /** 会话内搜索定位请求：ChatView 消费后清空（entryId → 滚到该消息）。 */
  pendingJump: string | null;
  /** 会话地图（大纲）：主进程 sessionOutline 聚合的 user 轮。 */
  sessionMapOpen: boolean;
  outline: PiOutlineItem[];
  outlineLoading: boolean;
  notificationsOpen: boolean;
  notifications: NotificationItem[];
  notice?: string;
  goalCommandResult?: { key: string; generation: string; text: string };
  error?: string;
  /** 错误归属的会话：横幅只在该会话内展示（无 key = 应用级错误，全局展示）。 */
  errorKey?: string;
  /** #243：编排任务活跃时斜杠命令被拒的「可停留」提示。独立于 error 横幅——
   *  活跃任务的 agent_start/turn_start 会自动清横幅，而拦截原因在任务收口前一直成立。
   *  清除：用户点 ×、或该会话的编排任务事件到达终态（done/blocked/cancelled）。 */
  slashBlockHint?: { key: string; message: string };
  /** 发送被临时状态拒绝（压缩中/忙碌/重试结算中）：进对话流的错误卡而非全局横幅，
   *  会话恢复（compaction_end / 下一轮开始 / 重发成功）后自动消失。 */

  dialogs: Dialog[];
  live: Record<string, Record<string, Record<string, unknown>>>;
  toolProgress: Record<string, ToolProgress[]>;
  /** 压缩后回填的 after tokens（主进程 compaction-record 事件，按会话 + 留痕时间戳匹配）。 */
  compactionAfter: Record<string, { at: number; tokensAfter: number; contextWindow: number }>;
  /** Per-run retry state (auto_retry_start…auto_retry_end): drives the working-bar
   *  "正在重试请求" label so a silent timeout-retry window doesn't look frozen. */
  retrying: Record<string, ModelRetryState | null>;
  widgets: Record<string, Record<string, string>>;

  resetCounter: number;
}

export interface PiReplicaActions {
  init: () => void;
  /** 前进/后退（浏览器式历史回放，不产生新的历史条目）。 */
  navBack: () => void;
  navForward: () => void;
  /** 自动化立即运行：先乐观切入对话（预览气泡），会话就绪后切换过去。 */
  runAutomationNow: (task: { id: string; name: string; previewPrompt: string }) => void;
  navigate: (view: PiReplicaState['view']) => void;
  openSettings: (page: PiReplicaState['settingsPage']) => void;
  backToApp: () => void;
  refreshConversation: () => Promise<boolean>;
  /** 手动刷新单个会话（可传非当前会话 key，内部先切换）：force 读历史（穿越 run 换代守卫）、
   *  清理该会话瞬态覆盖、失败可见报错；成功后 historyEpoch[key] 自增。 */
  refreshSession: (key: string) => Promise<boolean>;
  /** 每会话历史纪元：refreshSession 成功后自增；ChatView 借 conversationKey 重置尾部窗口并恢复贴底。 */
  historyEpoch: Record<string, number>;
  toggleSidebar: () => void;
  toggleProject: (cwd: string) => void;
  selectSession: (key: string) => void;
  /** 后台预热连接：打开会话即启动 pi 进程，发送时不再等「正在准备任务…」。失败静默。 */
  prewarmSession: (key: string) => void;
  dismissSubagent: (childId: string) => void;
  dismissFinishedSubagents: (childIds: string[]) => void;
  /** 当前选中会话仍在工作的子代理数量；切换/断开拦截的判定来源（其他会话无可靠数据源，恒 0）。 */
  liveSubagentCount: () => number;
  setSessionArchived: (key: string, archived: boolean) => Promise<boolean>;
  /** 删除归档会话（文件进系统废纸篓）：成功后从归档列表与会话索引移除。 */
  deleteArchivedSession: (key: string) => Promise<boolean>;
  setDraftText: (text: string) => void;
  send: (text: string) => void;
  /** 编辑已发送消息：先 fork 截断回该条目，再走普通发送。失败时报错且不发送。 */
  resendEdited: (entryId: string, text: string) => Promise<void>;
  stop: () => void;
  queueEdit: (op: import('../../shared/pi').PiQueueOp) => void;
  /** Recall a queued prompt into the composer (text + image attachments) for editing. */
  queueRecall: (index: number) => void;
  pickModel: (combinedId: string) => void;
  refreshProjectDefault: (cwd: string) => void;
  pickThinking: (level: ThinkingLevel) => void;
  addContext: (items: ContextItem[]) => void;
  removeContext: (id: string) => void;
  reloadExtensions: () => void;
  disconnect: () => void;
  renameSession: (key: string, name: string) => void;
  startContinueCopy: (sourceKey: string) => void;
  startNewSession: () => void;
  chooseWorkspace: () => void;
  setAccessMode: (mode: AccessMode) => Promise<boolean>;
  executePlan: (feedback?: string) => void;
  declinePlan: (feedback?: string) => void;
  addProject: () => void;
  setTheme: (t: 'light' | 'dark') => void;
  setLang: (l: 'en' | 'zh') => void;
  setFontScale: (n: number) => void;
  setFont: (f: string) => void;
  toggleWorkbench: () => void;
  selectWorkbenchTab: (tab: 'review' | 'files' | 'browser' | 'aux' | 'meeting' | 'home') => void;
  setSearchOpen: (open: boolean) => void;
  jumpToMessage: (entryId: string) => void;
  setSessionMapOpen: (open: boolean) => void;
  clearPendingJump: () => void;
  setSearchQuery: (q: string) => void;
  toggleNotifications: () => void;
  markAllRead: () => void;
  /** 删除单条通知（通知面板行尾 ×）。未读数随之减少。 */
  dismissNotification: (id: string) => void;
  /** 清空全部通知。 */
  clearNotifications: () => void;
  dismissError: () => void;
  dismissSlashBlockHint: () => void;
  /** 关闭对话流里的「暂时不能发送」错误卡（恢复后会自动消失，这里只是手动兜底）。 */
  dismissNotice: () => void;
  answerDialog: (response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) => void;
  scanResources: () => void;
  reloadingResources: boolean;
    rescanAndReload: () => Promise<'reloaded' | 'no-session' | 'failed'>;
  loadCatalog: () => Promise<void>;
  loadPackages: () => void;
  searchMarketplace: (query: string) => void;
  installPackage: (spec: string) => void;
  removePackage: (spec: string) => void;
  registerPackage: (spec: string) => void;
  savePaths: () => void;
  setPaths: (patch: Partial<PiReplicaState['paths']>) => void;
  /** Upgrade the local pi CLI (`pi update self`) then re-discover — syncs the version desktop runs. */
  upgradeLocalPi: () => Promise<void>;
  disconnectRun: (key: string) => void;
  notify: (n: Omit<NotificationItem, 'id' | 'read'>) => void;
}

export type PiReplicaStore = PiReplicaState & PiReplicaActions;

let started = false;
let loadSeq = 0;
let composerNavigation = 0;
let marketSearchTimer: ReturnType<typeof setTimeout> | undefined;

function currentRun(state: PiReplicaState): PiRun | undefined {
  return state.runs.find((r) => r.key === state.selectedKey);
}

let navPlayback = false;
/** 未发送草稿（文字 + 图片/文件/技能等全部附件）。 */
export interface ComposerDraft { text: string; items: ContextItem[] }
/** 每个会话（新任务按 cwd）一份未发送草稿：切换会话/导航回放/开新任务都不丢，
 *  回来即还原。内存态，重启不保留；按体积预算（约 40MB base64）LRU 淘汰。 */
const composerDrafts = new Map<string, ComposerDraft>();
/** 会话级最近解析目标（runtime key → 真实链尾文件 key）。fork 链的 historyKey 别名挂在
 *  run 上，run 关闭后别名随 run 消失；closed/补拉等无 run 读路径用这份轻量缓存找回
 *  当前 selected 的真实文件，避免按旧文件 key 读回倒退的历史（PR148 复审 F-1）。
 *  写入点：alive 期间每次 historyKey 别名读取（doRefreshHistory）。刻意不走
 *  api.resolveSession 兜底——owned 会话不得再次进入解析分支（R-session-01 幂等）。 */
const resolvedHistoryKeys = new Map<string, string>();
const COMPOSER_DRAFTS_BUDGET = 40 * 1024 * 1024;
const draftSize = (d: ComposerDraft) => d.text.length + d.items.reduce((n, i) => n + i.text.length + (i.image?.data.length ?? 0), 0);
function composerKeyOf(state: { selectedKey: string | null; draftCwd?: string }): string | null {
  return state.selectedKey ?? `home:${state.draftCwd ?? ''}`;
}
/** 输入归属键：会话 key；新任务 = home:cwd。PiReplicaApp 用它给 Composer 绑定防抖归属。 */
export function composerOwnerKeyOf(state: { selectedKey: string | null; draftCwd?: string }): string | null {
  return composerKeyOf(state);
}
/** 普通模型的菜单 ID 一律是 provider/model，模式选项不参与 set_model。 */
export const ORCHESTRATOR_MENU_ID = 'orchestrator';
export function isOrchestratorDraft(state: Pick<PiReplicaState, 'selectedKey' | 'draftCwd' | 'desktopPreferences'>): boolean {
  return state.selectedKey === null && state.desktopPreferences?.orchestratorDraftModes?.[composerKeyOf(state) ?? ''] === true;
}
export function canEnterOrchestrator(run?: PiRun): boolean {
  return !run || (run.status === 'idle' && !run.pending && !run.planReady && !run.compacting && !run.runningSubagents && run.sidecarOf === undefined);
}
export function preferredOrchestratorPair(prefs: PiReplicaState['desktopPreferences'], cwd?: string) {
  const pairs = prefs?.orchestratorProjectPairs;
  if (cwd && pairs && Object.hasOwn(pairs, cwd)) return isOrchestratorPair(pairs[cwd]) ? pairs[cwd] : undefined;
  return prefs?.orchestratorPair;
}
export function orchestratorModelLocked(run?: PiRun): boolean {
  if (!run || !(run.orchestratorPair || run.orchestrator)) return false;
  return run.status !== 'idle' || Boolean(run.planReady || (run.orchestrator && !['done', 'blocked', 'cancelled'].includes(run.orchestrator.phase)));
}

/** 输入框模型显示的取值顺序（新任务页）：本次显式草稿 → 项目级 .pi/settings.json 默认 → 全局默认。
 *  pi 内核解析新会话模型时项目级默认优先于全局（SettingsManager merge），显示层必须同序，
 *  否则用户看到的「默认模型」与 pi 实际用的不同，误点即把会话固定到全局供应商。 */
export function composerModelId(
  state: { selectedKey: string | null; draftCwd?: string; draftModels?: Record<string, string>; catalog?: { defaultProvider?: string; defaultModel?: string } },
  projectDefault?: { provider: string; model: string },
): string {
  const draft = state.draftModels?.[composerKeyOf(state) ?? ''];
  if (draft) return draft;
  if (!state.selectedKey && projectDefault) return `${projectDefault.provider}/${projectDefault.model}`;
  if (state.catalog?.defaultProvider && state.catalog?.defaultModel) return `${state.catalog.defaultProvider}/${state.catalog.defaultModel}`;
  return '';
}
function modelIdentity(combined: string): ModelIdentity {
  const slash = combined.indexOf('/');
  return { provider: combined.slice(0, slash), id: combined.slice(slash + 1) };
}

function matchesModel(actual: ModelIdentity | undefined, expected: ModelIdentity) {
  return actual?.provider === expected.provider && actual.id === expected.id;
}

async function confirmFirstPromptModel(run: PiRun, explicit: ModelIdentity | undefined, lang: string) {
  const expected = explicit ?? run.firstPromptModel!;
  if (!matchesModel(run.model, expected) || !matchesModel(run.firstPromptModel, expected)) {
    const target = `${expected.provider}/${expected.id}`;
    const actual = run.model ? `${run.model.provider}/${run.model.id}` : (lang === 'zh' ? '未知' : 'unknown');
    if (!explicit && !window.confirm(lang === 'zh'
      ? `项目期望模型：${target}\n当前会话模型：${actual}\n\n仅为本会话切换到项目模型并发送？项目资源权限保持不变。`
      : `Project model: ${target}\nCurrent session model: ${actual}\n\nSwitch this session to the project model and send? Project resource permissions stay unchanged.`)) {
      throw new Error(lang === 'zh' ? '已取消发送，消息已保留。' : 'Send cancelled. Your draft was kept.');
    }
    const switched = await window.localPi!.model(run.key, expected.provider, expected.id, run.generation);
    if (switched.key !== run.key || switched.generation !== run.generation || switched.pendingModel || !matchesModel(switched.model, expected)) {
      throw new Error(`pi 未确认模型 ${target}，消息已保留。`);
    }
  }
  return { ...expected, generation: run.generation };
}

function stashComposerDraft(key: string, draft: ComposerDraft) {
  composerDrafts.delete(key);
  if (draft.text || draft.items.length) composerDrafts.set(key, draft);
  while ([...composerDrafts.values()].reduce((n, d) => n + draftSize(d), 0) > COMPOSER_DRAFTS_BUDGET && composerDrafts.size > 1) {
    const oldest = composerDrafts.keys().next().value;
    if (oldest === undefined) break;
    composerDrafts.delete(oldest);
  }
}
/** 测试用：清空全部草稿转存。 */
export function resetComposerDrafts() { composerDrafts.clear(); }
/** Composer 的 200ms 防抖回调按挂载归属路由：owner 已切换时写回转存而不是 live 草稿。 */
/** 正在输入的 live 草稿（防抖后的最新文本 + 归属）。**不进 store**：打字每 200ms
 *  镜像一次 draftText 进 zustand 会让无 selector 的 PiReplicaApp 全树重渲（Composer
 *  已 memo，但树的其他部分每拍重建）——流式期间两路 set 交错直接把主线程占满
 *  （用户实测：流式中打字 p50=1298ms，而同一时段页面点击仅 9-45ms）。会话切换的
 *  转存（switchComposerOwner）与拼接注入（readComposerLiveDraft）从这里取最新值。 */
let liveDraft: { owner: string | null; text: string } | null = null;

/** 读 live 草稿（拼接类注入的基准文本）：打字中 liveDraft 最新；否则退回 store 值。 */
export function readComposerLiveDraft(fallback: string): string {
  const st = usePiStore.getState();
  const owner = composerKeyOf(st);
  return liveDraft && liveDraft.owner === owner ? liveDraft.text : fallback;
}

export function writeComposerDraftText(text: string, ownerKey: string | null | undefined) {
  const st = usePiStore.getState();
  if (ownerKey == null || ownerKey === composerKeyOf(st)) {
    // 只记 liveDraft，不 set({draftText})——见 liveDraft 注释。会话切换时
    // switchComposerOwner 会把它转存进 composerDrafts 并经 setNow 恢复。
    liveDraft = { owner: composerKeyOf(st), text };
    return;
  }
  const prev = composerDrafts.get(ownerKey);
  stashComposerDraft(ownerKey, { text, items: prev?.items ?? [] });
}
/** 切换前强制冲刷 Composer 的防抖草稿：快速输入后立刻切会话时尾字不丢。 */
let composerFlush: (() => void) | null = null;
export function registerComposerFlush(fn: (() => void) | null) { composerFlush = fn; }
/** 切换会话/新任务时的统一草稿转存：先冲刷未落 store 的本地草稿，把当前内容存回旧归属，
 *  再取出新归属的草稿（取出即删，消除 map/live 双副本）。同归属（导航回放原地）不动草稿。 */
function switchComposerOwner(get: () => PiReplicaStore, nextKey: string | null): { draftText: string; contextItems: ContextItem[] } | undefined {
  composerFlush?.();
  const state = get();
  const prevKey = composerKeyOf(state);
  if (prevKey === nextKey) return undefined; // 原地回放/重选：live 草稿即最新，不动
  // 转存基准：flush 刚写入的 liveDraft 优先（store 的 draftText 现在只在低频注入时
  // 更新，打字期间落后于真实输入——用它会丢尾字）。
  const liveText = liveDraft && liveDraft.owner === prevKey ? liveDraft.text : state.draftText;
  liveDraft = null;
  if (prevKey !== null) stashComposerDraft(prevKey, { text: liveText, items: state.contextItems });
  const draft = nextKey === null ? undefined : composerDrafts.get(nextKey);
  if (nextKey !== null) composerDrafts.delete(nextKey);
  return draft ? { draftText: draft.text, contextItems: [...draft.items] } : { draftText: '', contextItems: [] };
}

export const usePiStore = create<PiReplicaStore>((set, get) => {
  let catalogLoadSeq = 0;
  // Only promote notifications during an explicit goal command from this connection.
  const pendingGoalCommands = new Map<string, string>();
  const pushNotice = (text: string) => set({ notice: text });
  const pushNotification = (n: Omit<NotificationItem, 'id' | 'read'>) => {
    // 相同通知（kind+title+body 全同）合并为一条并计数：「pi 正在压缩上下文」/「已插入当前任务」
    // 等高频事件每个会话/每次操作各发一条，不合并的话列表被刷屏（实测 5 条重复）。
    const list = get().notifications;
    const same = list.findIndex((x) => x.kind === n.kind && x.title === n.title && (x.body ?? '') === (n.body ?? ''));
    if (same >= 0) {
      const merged = { ...list[same]!, count: (list[same]!.count ?? 1) + 1, time: n.time };
      set({ notifications: [merged, ...list.filter((_, i) => i !== same)].slice(0, 20) });
      return;
    }
    const item: NotificationItem = { ...n, id: `nt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, read: false };
    set({ notifications: [item, ...list].slice(0, 20) });
  };
  const openOrchestratorSettings = () => {
    pushNotice(get().lang === 'zh' ? '请先配置 Orchestrator 的规划者和执行者模型。' : 'Configure a planner and executor for Orchestrator first.');
    get().openSettings('models');
  };
  const attempt = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await fn();
    } catch (e) {
      set({ error: String((e as Error).message ?? e), errorKey: get().selectedKey ?? undefined });
      return undefined;
    }
  };

  // 历史刷新合并：message_end（每条助手消息一个）与 agent_settled 会背靠背触发；
  // get_messages 要在 pi 里序列化整个会话（大会话 MB 级），风暴式调用会把 pi 与
  // 主进程同时拖住。400ms 内合并请求；在途期间的新请求留到下一次读取，
  // 既不并发刷大历史，也不把发送前的旧快照当作发送后的刷新结果。
  let historyDebounce: ReturnType<typeof setTimeout> | null = null;
  let historyInFlight = false;
  let historyWaiters: Array<(ok: boolean) => void> = [];
  // 手动强读（refreshSession）在途计数：期间普通刷新调度一律延后（等待者排队），
  // 否则事件触发的 refreshHistory 会在强读中途 loadSeq++ 把强读结果静默丢弃（Copilot F-1）。
  // 用计数而非布尔：重叠的两次强读，旧请求结束时不得解除新请求的保护（Copilot F-7 二轮）。
  let forcedRefreshCount = 0;
  // 强读成功后的串行补读需求：存共享标记直到被消费（Copilot F-12 五轮）——
  // 若普通历史读已在途、强读先完成，补读必须等普通读退出后执行，不能跳过。
  let pendingFollowupRefresh = false;
  // 最近一次成功结算的读取身份（强读可能经 resolveSession 重定向到别名，F-4）。
  let lastSettledHistoryKey: string | null = null;
const dropKey = <T extends Record<string, unknown>>(obj: T | undefined, key: string): T => {
  if (!obj || !(key in obj)) return (obj ?? {}) as T;
  const next = { ...obj };
  delete next[key];
  return next;
};
  // Publish history and acknowledgements atomically, avoiding duplicate user bubbles.
  const settlePendingPrompt = (value: import('../../shared/pi').PiHistory, key: string) => {
    const s = get();
    const sends = confirmSends(s.sends ?? [], value, key);
    set({ history: value, sends });
    if (sends.some(send => send.key === key && send.at === s.pendingPromptAt && send.confirmedId)) {
      set({ pendingPrompt: undefined, pendingPromptAt: undefined });
    }
    const steer = s.pendingSteer?.[key];
    if (steer && confirmSends([{ ...steer, id: `steer-${steer.at}`, key }], value, key)[0].confirmedId) {
      const rest = { ...s.pendingSteer };
      delete rest[key];
      set({ pendingSteer: rest });
    }
  };
  // An external snapshot and its Desktop continuation are one logical conversation.
  // Redirect reading without sending a message or adding a second navigation step.
  const adoptHistoryTarget = (sourceKey: string, targetKey: string) => {
    const current = get();
    if (current.selectedKey !== sourceKey || current.view !== 'chat') return false;
    composerFlush?.();
    const sourceDraft = { text: readComposerLiveDraft(get().draftText), items: get().contextItems };
    const targetDraft = switchComposerOwner(get, targetKey);
    // Both keys may own unsent work. Target first, source second; attachments use
    // the same id identity as addContext. Never discard the restored target draft.
    const draftText = [targetDraft?.draftText, sourceDraft.text].filter(text => text).join('\n\n---\n\n');
    const contextItems = [...new Map([...(targetDraft?.contextItems ?? []), ...sourceDraft.items].map(item => [item.id, item])).values()];
    composerDrafts.delete(sourceKey);
    const entries = current.navHistory.entries.map((entry, i) => i === current.navHistory.cursor && entry.view === 'chat' && entry.key === sourceKey ? { ...entry, key: targetKey } : entry);
    navPlayback = true;
    try {
      set({ selectedKey: targetKey, leaf: undefined, history: undefined, earlierLoading: false,
        review: undefined, outline: [], outlineLoading: false, recoveredSubagents: [],
        subagentDismissed: current.desktopPreferences?.subagentDismissed?.[targetKey] ?? [],
        draftText, contextItems,
        navHistory: { ...current.navHistory, entries } });
    } finally { navPlayback = false; }
    return true;
  };
  const doRefreshHistory = async (attempt = 0, force = false): Promise<boolean> => {
    const state = get();
    const api = typeof window !== 'undefined' ? window.localPi : undefined;
    let key = state.selectedKey;
    if (!api || !key) return false;
    const seq = ++loadSeq;
    try {
      // Keep runtime/event identity stable, but read its explicit fork-file alias.
      // An external source resolves read-only even when no runtime can prewarm it.
      const source = state.sessions.find(s => s.key === key);
      if (!state.leaf && source && !source.owned && !state.runs.some(r => r.key === key)) {
        const targetKey = await api.resolveSession(key);
        if (seq !== loadSeq || get().selectedKey !== key || get().view !== 'chat' || get().leaf !== state.leaf) return false;
        if (targetKey !== key) {
          if (!adoptHistoryTarget(key, targetKey)) return false;
          key = targetKey;
        }
      }
      // A prewarm reply may arrive after the read-only resolver selected the tip.
      // Adopt its stable runtime identity as well (still read historyKey below).
      const alias = !state.leaf ? get().runs.find(run => run.historyKey === key && run.key !== key) : undefined;
      if (alias) {
        if (!adoptHistoryTarget(key, alias.key)) return false;
        key = alias.key;
      }
      if (force) {
        // 手动强读：清理发生在身份解析之后——重定向 A→B 时清理的是实际读取身份 B
        // 而非传入的 A（Copilot F-4）；未发布的流式缓存一并丢弃，防止 150ms 后的
        // flushStreamEvents 把刚清掉的流式残影/工具进度写回 store（Copilot F-3）。
        set({
          live: dropKey(get().live, key),
          toolProgress: dropKey(get().toolProgress, key),
          pendingSteer: dropKey(get().pendingSteer, key),
          compactionAfter: dropKey(get().compactionAfter, key),
        });
        pendingLive.delete(key);
        pendingTools.delete(key);
      }
      const run = get().runs.find(r => r.key === key);
      const generation = run?.generation;
      let historyKey = run?.historyKey ?? key;
      if (run?.historyKey && run.historyKey !== key) resolvedHistoryKeys.set(key, run.historyKey);
      if (!run && !state.leaf) {
        // F-1（PR148 复审）：closed 先删 run 再触发刷新，historyKey 别名已随 run 消失，
        // 只按 key 读会退回 fork 前的旧文件。用本会话最近一次解析缓存（alive 期间每次
        // historyKey 别名读取都会写入）找回真实链尾文件。刻意不走 api.resolveSession：
        // owned 会话不得再次进入解析分支（R-session-01 幂等，session-history-target 钉住
        // 调用次数），且fork 必经 run 事件 → 刷新 → 缓存写入，缓存已覆盖关闭场景。
        const cached = resolvedHistoryKeys.get(key);
        if (cached && cached !== key) historyKey = cached;
      }
      // 全量历史：用户 2026-10-18 明确要求「打开就有完整对话历史」——tail=500 的首屏
      // 让 27219 条的会话只剩三段可见，是不可接受的回归。主进程 CPU 的治理改由
      // 「刷新节流 + 图片懒加载」承担（不在本提交回退范围内先恢复正确性）。
      // opts.tail/before 保留给按需补拉（ChatView 的「更早的消息」展开超已载入范围时）。
      // 首屏一屏（tail=HISTORY_PAGE）：大会话打开速度的关键（205MB 会话全量序列化
      // 实测 3.5s/次）。「打开就有完整历史」由 loadEarlierHistory 的无缝补拉提供——
      // 顶部按钮/触底触发，按钮显示真实剩余条数，不是把整个会话塞进首屏。
      // 窗口保持（用户 2026-10-21 实测「点几次补拉没反应」）：已载入过历史且其上还有
      // 更早页（truncated）时，流式刷新不能再无条件要 tail=500——那会把用户刚补拉到的
      // 1000/1500 条整体冲回最后 500 条，表现为补拉被「吃掉」、计数回弹。改为以当前
      // 最旧条目为锚点 count=0：worker 返回从锚点到尾部的全部，已展开的更早页不丢，
      // 尾部新消息照常纳入（流式只在尾部 append，锚点索引稳定）。首屏 history=undefined
      // 仍走 tail=500。
      const currentHistory = get().history;
      const anchorId = currentHistory?.branch?.[0]?.id;
      const loadOpts = anchorId && currentHistory?.truncated && get().selectedKey === key
        ? { before: anchorId, count: 0 }
        : { tail: HISTORY_PAGE };
      startPhase('history-ipc');
      let value: PiHistory;
      try { value = await api.history(historyKey, state.leaf, loadOpts); } finally { endPhase('history-ipc'); }
      // 代际守卫（含 F-1 的无 run 读路径）：run 存在时校验 generation/historyKey 未变；
      // 读取期间 run 出现或消失都视为过期，交还给下一次由事件触发的刷新。
      const runNow = get().runs.find(r => r.key === key);
      // force（refreshSession 手动刷新）只校验 seq 与选中会话：run generation/historyKey
      // 在读取期间变化时普通刷新静默丢弃结果且不重试（大会话卡死现场的根因，
      // 用户 2027-01-01 实报）；手动刷新必须能穿越换代拿到最新落盘历史。
      const stale = runNow ? runNow.generation !== generation || (runNow.historyKey ?? key) !== historyKey : generation !== undefined;
      if (seq !== loadSeq || get().selectedKey !== key || (!force && stale)) return false;
      settlePendingPrompt(value, key);
      lastSettledHistoryKey = key;
      const afterSettle = get();
      if (afterSettle.error && afterSettle.errorKey === key && afterSettle.error.startsWith('刷新会话失败')) {
        // 只清本次强读留下的横幅；其他来源的错误不动（Copilot F-8 二轮）。
        set({ error: undefined, errorKey: undefined });
      }
      if (historyReloadTimer) { clearTimeout(historyReloadTimer); historyReloadTimer = null; }
      return true;
    } catch (error) {
      // 保留旧 history：一次 IPC 失败不该把整条对话从界面上清空。
      // 但 selectSession 场景没有“旧 history”（进入会话时已置 undefined）：
      // 大会话序列化慢或 pi 忙时首次加载失败，流会永久空白且无事件再触发刷新。
      // 自动重试直到成功（退避 1s→2s→4s→…封顶 8s；成功/切会话/已加载即停）。
      // 手动刷新（force）失败必须可见：静默重试正是「发了没反应」的体感来源之一。
      if (force && seq === loadSeq && get().selectedKey === key) {
        set({ error: `刷新会话失败：${(error as Error)?.message ?? String(error)}`, errorKey: key });
      }
      if (seq === loadSeq && get().selectedKey === key) {
        scheduleHistoryReload(key, attempt + 1);
      }
      return false;
    }
  };
  /** 补拉更早一页历史：主进程按 before 返回「更早 count 条 + 已有尾部」（无重叠），
   *  直接替换 store 的 branch。流式期间同样可用——新消息在尾部，不受前缀替换影响。 */
  const loadEarlierHistory = async (): Promise<void> => {
    const api = typeof window !== 'undefined' ? window.localPi : undefined;
    const s0 = get();
    const key = s0.selectedKey;
    const branch = s0.history?.branch ?? [];
    if (!api || !key || s0.earlierLoading || branch.length === 0) return;
    // 无 run（closed 后补拉）时与 doRefreshHistory 同源：优先缓存的真实链尾文件。
    const historyKeyOf = (k: string) => s0.runs.find(r => r.key === k)?.historyKey ?? resolvedHistoryKeys.get(k) ?? k;
    const historyKey = historyKeyOf(key);
    const oldest = branch[0]?.id;
    if (!oldest || !s0.history?.truncated) return; // 未被截断：没有更早的页
    const seq0 = loadSeq;
    set({ earlierLoading: true });
    try {
      startPhase('history-earlier-ipc');
      let value: PiHistory;
      try { value = await api.history(historyKey, s0.leaf, { before: oldest, count: HISTORY_PAGE }); } finally { endPhase('history-earlier-ipc'); }
      if (loadSeq !== seq0 || get().selectedKey !== key || get().leaf !== s0.leaf || historyKeyOf(key) !== historyKey) return;
      // 只接受「真的更长了」的结果：竞态（补拉期间又刷了一次）可能拿到同一页。
      if (value.branch.length <= branch.length) return;
      set({ history: value });
    } catch { /* 补拉失败保留当前页；下次触底再试 */ }
    finally { if (get().selectedKey === key) set({ earlierLoading: false }); }
  };
  let historyReloadTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleHistoryReload = (key: string, attempt: number) => {
    if (historyReloadTimer) clearTimeout(historyReloadTimer);
    historyReloadTimer = setTimeout(() => {
      historyReloadTimer = null;
      if (get().selectedKey !== key || historyInFlight || historyDebounce || forcedRefreshCount > 0) return;
      historyInFlight = true;
      void doRefreshHistory(attempt).finally(() => {
        historyInFlight = false;
        maybeConsumeFollowup();
        scheduleHistoryRefresh();
      });
    }, Math.min(8000, 1000 * 2 ** Math.max(0, attempt - 1)));
  };
  // 切屏/切窗回来（focus / 可见性恢复）：后台期间的事件与 IPC 可能丢失，
  // ① 会话历史还空着（selectSession 后首次加载失败）→ 立即重试；
  // ② 本地 run 卡在 running/starting → 拉 pi 侧快照对齐（pi 已结束则置 idle + 刷历史），
  //    否则工作条会永续计时、活动组永远展开不可收（实测卡 16min+）。
  const reconcileOnFocus = () => {
    if (document.visibilityState !== 'visible') return;
    const state = get();
    const key = state.selectedKey;
    if (!key) return;
    // Existing history can be stale too: completed steps may have arrived while hidden.
    void refreshHistory();
    const stuck = state.runs.find(r => r.key === key && ['running', 'starting', 'stopping'].includes(r.status) && !r.pending);
    if (stuck) {
      const generation = stuck.generation;
      void (window.localPi?.runs?.() ?? Promise.resolve(null)).then((remote) => {
        if (!remote) return;
        const live = remote.find(r => r.key === key);
        if (live && ['running', 'starting', 'stopping'].includes(live.status)) return; // pi 侧真在跑
        const cur = get();
        const still = cur.runs.find(r => r.key === key);
        // 过代保护：响应期间会话可能已重连（新 generation 开了新一轮），旧快照不得套用。
        if (!still || still.generation !== generation) return;
        if (['running', 'starting', 'stopping'].includes(still.status) && !still.pending) {
          set({ runs: [...cur.runs.filter(r => r.key !== key), { ...still, status: 'idle' }] });
        }
        if (cur.sentAt?.key === key) set({ sentAt: undefined });
        if (cur.retrying[key]) set({ retrying: { ...get().retrying, [key]: null } });
        void refreshHistory();
      }).catch(() => undefined);
    }
  };
  // 发起一次普通历史读（等待者随之结算）。scheduleHistoryRefresh 的防抖回调与强读
  // 收尾的串行补读共用：等待者可能为空（强读后的无条件补读，Copilot F-11 四轮）。
  const startDeferredHistoryRefresh = () => {
    historyInFlight = true;
    const waiters = historyWaiters;
    historyWaiters = [];
    void doRefreshHistory().then(ok => waiters.forEach(done => done(ok))).finally(() => {
      historyInFlight = false;
      maybeConsumeFollowup(); // 补读需求可能因本读取让位而挂起（F-12），先消费再走常规调度
      scheduleHistoryRefresh();
    });
  };
  const maybeConsumeFollowup = () => {
    if (!pendingFollowupRefresh || forcedRefreshCount > 0 || historyInFlight) return;
    pendingFollowupRefresh = false;
    startDeferredHistoryRefresh();
  };
  const scheduleHistoryRefresh = () => {
    if (historyDebounce || historyInFlight || forcedRefreshCount > 0 || !historyWaiters.length) return;
    historyDebounce = setTimeout(() => {
      historyDebounce = null;
      // 强读开始前就已排队的防抖回调在此让位：继续延后（等待者保留），不发起普通读取（Copilot F-6 二轮）。
      if (forcedRefreshCount > 0 || historyInFlight) return;
      startDeferredHistoryRefresh();
    }, 400);
  };
  const refreshHistory = (): Promise<boolean> => new Promise(resolve => {
    // New event/manual refresh supersedes a scheduled retry; never run both concurrently.
    if (historyReloadTimer) { clearTimeout(historyReloadTimer); historyReloadTimer = null; }
    historyWaiters.push(resolve);
    scheduleHistoryRefresh();
  });

  const reloadSessions = async () => {
    const api = window.localPi;
    if (!api) return;
    try {
      const [sessions, archivedKeys] = await Promise.all([api.sessions(), api.archivedSessions()]);
      set({ sessions, archivedKeys });
    } catch (e) {
      set({ error: String((e as Error).message ?? e) });
    }
  };

  // Streaming deltas (message_update / tool_execution_update) arrive many
  // times per second; writing each one to the store re-renders the whole
  // message list and starves typing. Buffer them and flush on a short timer.
  const pendingLive = new Map<string, Record<string, Record<string, unknown>>>();
  const pendingTools = new Map<string, ToolProgress[]>();
  // RPC message_update 的 delta 累积态（按会话）：text/thinking/toolCall 块逐段拼装，
  // message_end 后保留按消息的身份/快照以接收迟到事件，只清当前匿名流指针。
  // A stream belongs to the message that started it, not whichever agent_start
  // most recently arrived. Keep its identity through done -> message_end.
  type Stream = { id: string; owner?: string; message: Record<string, unknown>; blocks: Record<string, unknown>[] };
  const streams = new Map<string, Map<string, Stream>>();
  const activeStreams = new Map<string, Stream>();
  // 每个会话的工具事件水位：agent_settled 的异步 refreshHistory 期间若新一轮
  // （如排队 follow-up）已开始产生工具事件，水位会变化，据此避免误清新一轮工具。
  const toolEventEpoch = new Map<string, number>();
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const flushStreamEvents = () => {
    streamFlushTimer = null;
    if (!pendingLive.size && !pendingTools.size) return;
    const state = get();
    let live = state.live;
    if (pendingLive.size) {
      live = { ...live };
      for (const [key, messages] of pendingLive) live[key] = { ...live[key], ...messages };
      pendingLive.clear();
    }
    let toolProgress = state.toolProgress;
    if (pendingTools.size) {
      toolProgress = { ...toolProgress };
      for (const [key, list] of pendingTools) toolProgress[key] = list;
      pendingTools.clear();
    }
    startPhase('stream-flush');
    try { set({ live, toolProgress }); } finally { endPhase('stream-flush'); }
  };
  const scheduleStreamFlush = (immediate = false) => {
    if (immediate) { if (streamFlushTimer) { clearTimeout(streamFlushTimer); } flushStreamEvents(); return; }
    if (streamFlushTimer) return;
    streamFlushTimer = setTimeout(flushStreamEvents, 150);
  };

  const activeTurn = new Map<string, string>();
  // Backend onEvent emits rpc(queue_update), then its run snapshot synchronously.
  // Capture object identities, not text: the paired snapshot acknowledges exactly
  // this local watermark. A send inserted between those deliveries must survive.
  type QueueItem = NonNullable<PiRun['queue']>[number];
  const queueWatermarks = new Map<string, Set<QueueItem>>();
  // The host emits its optimistic queue BEFORE forwarding prompt to the runtime.
  // Until that echo arrives a local item cannot be consumed by a runtime snapshot.
  const unobservedQueueItems = new WeakSet<QueueItem>();
  const handleRpcEvent = (key: string, raw: Record<string, unknown>) => {
    const type = String(raw.type ?? '');
    const state = get();
    const retry = state.retrying[key] ?? null;
    const nextRetry = nextModelRetryState(retry, raw, Date.now());
    if (nextRetry !== retry) set({ retrying: { ...get().retrying, [key]: nextRetry } });
    const activeSend = state.sends?.find(s => s.key === key && s.id === activeTurn.get(key));
    const lastUser = state.selectedKey === key ? state.history?.branch.filter(e => e.message?.role === 'user').at(-1) : undefined;
    const currentOwner = activeSend && !activeSend.confirmedId ? activeSend.id
      : lastUser?.id ? state.sends?.find(s => s.key === key && s.confirmedId === lastUser.id)?.id ?? `history:${lastUser.id}`
      : activeTurn.get(key) ?? state.sends?.filter(s => s.key === key).at(-1)?.id;
    if (type === 'queue_update') {
      queueWatermarks.set(key, new Set((state.runs.find(r => r.key === key)?.queue ?? []).filter(q => !unobservedQueueItems.has(q))));
      return;
    }
    if (type === 'message_start' && (raw.message as any)?.role === 'user') {
      // 副驾对话不走 optimistic-send 链（面板自渲染历史流）：否则每轮在 sends 留一条
      // received 基线，且孤儿清算被 selectedKey 守卫短路，条目确定性累积。
      if (state.runs.find(r => r.key === key)?.sidecarOf !== undefined) { void refreshHistory(); return; }
      const message = raw.message as Record<string, unknown>;
      const messageIdentity = userMessageIdentity(message);
      const text = contentText(message.content);
      const images = Array.isArray(message.content) ? structuredClone(message.content.filter((b: any) => b.type === 'image')) : [];
      const sends = state.sends ?? [];
      // Identity can acknowledge a repeated delivery, whereas identical anonymous
      // starts are distinct consumed inputs. Never reuse an old confirmed send by text.
      const observed = messageIdentity === undefined ? undefined : sends.find(s => s.key === key && s.messageIdentity === messageIdentity);
      const pending = sends.find(s => s.key === key && isAwaitingSend(s) && !s.userStarted && s.messageIdentity === undefined
        && s.images.length === images.length && (s.text === text || matchesSkillExpansion(s, text)
          || (s.images.length > 0 && text.startsWith(`${s.text}\n\n[Image:`))));
      const saved = messageIdentity === undefined || state.selectedKey !== key ? undefined
        : state.history?.branch.find(e => e.message?.role === 'user' && userMessageIdentity(e.message) === messageIdentity);
      const existing = observed ?? (saved ? sends.find(s => s.key === key && s.confirmedId === saved.id) : pending);
      const boundary: OptimisticSend = existing ? {
        ...existing, messageIdentity, userStarted: true,
        ...(existing === pending && matchesSkillExpansion(existing, text) ? { text, diverged: true } : {}),
      } : {
        id: `received-${crypto.randomUUID()}`, key, at: Date.now(), text, images, received: true, messageIdentity,
        baseline: [...new Set([
          ...(state.selectedKey === key ? state.history?.branch ?? [] : []).flatMap(e => e.id ? [e.id] : []),
          ...sends.filter(s => s.key === key).flatMap(s => [...s.baseline, ...(s.confirmedId ? [s.confirmedId] : [])]),
        ])].filter(id => id !== saved?.id),
        confirmedId: saved?.id,
      };
      // A repeated old user start may acknowledge history, but cannot take
      // ownership back from a newer turn (including while this session is hidden).
      if (!observed && (!saved || saved.id === lastUser?.id) && (!existing?.userStarted || activeTurn.get(key) === existing.id)) activeTurn.set(key, boundary.id);
      set({ sends: existing ? sends.map(s => s === existing ? boundary : s) : [...sends, boundary] });
      // Do not reset activeStreams: late anonymous updates still belong to the
      // preceding assistant until an explicit assistant start establishes a new one.
      void refreshHistory();
      return;
    }
    if (type === 'agent_start') {
      const send = state.sends?.filter(s => s.key === key && isAwaitingSend(s)).at(-1);
      if (send || currentOwner) activeTurn.set(key, send?.id ?? currentOwner!);
      // 用户消息在 prompt 时即已落盘：agent_start 立刻刷历史，让真实用户气泡马上
      // 替换乐观气泡，而不是等到第一条助手消息 message_end（模型首 token 可能要几十秒）。
      void refreshHistory();
    }
    if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(type)) {
      toolEventEpoch.set(key, (toolEventEpoch.get(key) ?? 0) + 1);
      const toolCallId = String(raw.toolCallId ?? '');
      const previous=(pendingTools.get(key)??state.toolProgress[key]??[]).find(t=>t.toolCallId===toolCallId);
      const list = (pendingTools.get(key) ?? state.toolProgress[key] ?? []).filter((t) => t.toolCallId !== toolCallId);
      const text = clean(
        contentText((raw.partialResult as any)?.content ?? (raw.result as any)?.content) || (type === 'tool_execution_start' ? JSON.stringify(raw.args ?? {}) : '执行完成'),
      );
      list.push({
        turnId: previous ? previous.turnId : currentOwner,
        messageId: previous ? previous.messageId : activeStreams.get(key)?.owner === currentOwner ? activeStreams.get(key)?.id : undefined,
        toolCallId,
        details:(raw.partialResult as any)?.details??(raw.result as any)?.details??previous?.details,
        detailsFinal:type==='tool_execution_end'&&!!(raw.result as any)?.details,
        phase:type==='tool_execution_end'?'result':'progress',
        name: clean(raw.toolName ?? '工具'),
        text,
        status: type === 'tool_execution_end' ? (raw.isError || (raw.result as any)?.isError ? 'error' : 'done') : 'running',
        // 记录参数（tool_execution_start 带 raw.args）供运行中的工具出文件链接 + 行数统计。
        argumentsText: raw.args !== undefined ? JSON.stringify(raw.args ?? {}) : previous?.argumentsText,
      });
      pendingTools.set(key, list);
      scheduleStreamFlush(type === 'tool_execution_end');
      return;
    }
    if (type === 'desktop_retry_group_wait') {
      scheduleStreamFlush(true);
      // Intermediate CLI settlement is NOT Desktop completion. Keep the host run,
      // timing and budget untouched; only retire the inner retry and sync history.
      void refreshHistory();
      return;
    }
    if (type === 'agent_settled') {
      scheduleStreamFlush(true);
      // 计时条兜底：agent_settled 是轮次结束的权威信号。run 状态事件若在传输中丢失
      // （事件重排、pi 中途重启重连），renderer 的 run 会卡在 running、或 sentAt 残留
      // 使 idle 下 sending 恒真——工作条按发送时刻永续计时（实测 1h+ 不停表）。
      // 这里把两者拉直；正常流里 running 事件早已清过，此处是幂等兜底。
      if (get().sentAt?.key === key) set({ sentAt: undefined });
      const stuck = get().runs.find(r => r.key === key && ['running', 'starting', 'stopping'].includes(r.status) && !r.pending);
      if (stuck) set({ runs: [...get().runs.filter(r => r.key !== key), { ...stuck, status: 'idle' }] });
      // 先确认该轮已成功落库再清实时工具步骤，否则历史刷新失败时刚跑完的过程信息会凭空消失；
      // 且刷新期间若下一轮工具事件已到（水位变化），不能把它们一并清掉。
      const epoch = toolEventEpoch.get(key) ?? 0;
      const generation = get().runs.find(r => r.key === key)?.generation;
      const settledSends = new Set(get().sends ?? []);
      void refreshHistory().then((ok) => {
        if (get().runs.find(r => r.key === key)?.generation !== generation) return;
        // Only retire results actually present in this session's history; a successful
        // but stale refresh is not proof that every real tool step was persisted.
        if (ok && get().selectedKey === key && (toolEventEpoch.get(key) ?? 0) === epoch) {
          const saved = new Set(get().history?.branch.filter(e => e.message?.role === 'toolResult').map(e => e.message?.toolCallId));
          set({ toolProgress: { ...get().toolProgress, [key]: (get().toolProgress[key] ?? []).filter(t => !saved.has(t.toolCallId)) } });
        }
        // 「立即」气泡兑底：轮次已结束，该条既没落盘也不在队列里 = 已被丢弃，撤气泡。
        const s = get();
        const steer = s.pendingSteer?.[key];
        if (steer) {
          const stillStaged = s.runs.find(r => r.key === key)?.queue?.some(q => q.behavior === 'steer' && q.text === steer.text);
          if (!stillStaged) {
            const rest = { ...s.pendingSteer };
            delete rest[key];
            set({ pendingSteer: rest });
          }
        }
        // 结算兜底：轮次已完、刷新成功、本会话空闲且无排队，仍有「prompt 已应答却未确认」
        // 的乐观发送 = 永不可能被历史认领的孤儿（如 fork 走了别的分支、pi 又引入新的注记
        // 格式）——撤气泡。否则 sending 恒真：工作条照发送时刻永续计时，且该会话发不出
        // 新消息（发送去重守卫会一直拦截）。prompt 未应答的不动（下一轮可能正在路上）。
        const post = get();
        const runNow = post.runs.find(r => r.key === key);
        if (ok && get().selectedKey === key && (!runNow || (runNow.status === 'idle' && !runNow.pending))) {
          const all = post.sends ?? [];
          const kept = all.filter(x => x.key !== key || !isAwaitingSend(x) || !x.promptDone || !settledSends.has(x));
          if (kept.length !== all.length) set({ sends: kept });
        }
      });
      void reloadSessions();
      return;
    }
    if (type === 'message_start' && (raw.message as any)?.role === 'assistant') {
      const message = raw.message as Record<string, unknown>;
      const id = String(message.timestamp ?? message.id ?? `stream:${crypto.randomUUID()}`);
      const previous = pendingLive.get(key)?.[id] ?? state.live[key]?.[id];
      const owner = previous ? previous._turnId as string | undefined : currentOwner;
      const stream: Stream = { id, owner, message: structuredClone(message), blocks: Array.isArray(message.content) ? structuredClone(message.content) : [] };
      const session = streams.get(key) ?? new Map<string, Stream>();
      session.set(id, stream);
      streams.set(key, session);
      activeStreams.set(key, stream);
      const bucket = pendingLive.get(key) ?? {};
      bucket[id] = { ...structuredClone(message), _turnId: owner };
      pendingLive.set(key, bucket);
      scheduleStreamFlush();
      return;
    }
    if (['message_update', 'message_end'].includes(type)) {
      // pi ≥0.87 的 RPC message_update 只带增量（assistantMessageEvent，partial 快照被
      // toJsonEvent 剥掉），不处理 delta 的话流式文本只能等 message_end 落盘才出现——
      // CLI 逐 token 直写终端而 GUI 干等整条消息，正是「CLI 快 GUI 慢」的主因。
      const delta = (raw as { assistantMessageEvent?: Record<string, unknown> }).assistantMessageEvent;
      if (type === 'message_update' && delta && typeof delta.type === 'string') {
        const message = raw.message as Record<string, unknown> | undefined;
        const identity = message?.timestamp ?? message?.id;
        const session = streams.get(key) ?? new Map<string, Stream>();
        let stream = identity !== undefined ? session.get(String(identity)) : activeStreams.get(key);
        if (!stream || (identity === undefined && delta.type === 'start' && (stream.blocks.length || stream.owner !== currentOwner))) {
          const id = String(identity ?? `stream:${crypto.randomUUID()}`);
          const previous = pendingLive.get(key)?.[id] ?? state.live[key]?.[id];
          stream = { id, owner: previous ? previous._turnId as string | undefined : currentOwner, message: structuredClone(previous ?? message ?? { role: 'assistant' }), blocks: Array.isArray(previous?.content) ? structuredClone(previous.content) : [] };
          session.set(id, stream);
          streams.set(key, session);
          // An identified late update is not a new message_start.
          if (identity === undefined || !activeStreams.has(key)) activeStreams.set(key, stream);
        }
        if (message) stream.message = { ...stream.message, ...structuredClone(message) };
        // RPC versions may include both the full post-delta message and delta.
        // The snapshot is authoritative; applying the delta again duplicates it.
        const snapshot = Array.isArray(message?.content) || typeof message?.content === 'string';
        if (snapshot) stream.blocks = Array.isArray(message!.content) ? structuredClone(message!.content) : [{ type: 'text', text: message!.content }];
        const blocks = stream.blocks;
        const finished = snapshot ? false : applyAssistantStreamDelta(blocks, delta);
        if (!finished) {
          const bucket = pendingLive.get(key) ?? {};
          // 快照拷贝：flush 与下一个 delta 之间不让渲染层看到半写的块。
          bucket[stream.id] = { ...stream.message, role: 'assistant', _turnId: stream.owner, content: structuredClone(blocks) };
          pendingLive.set(key, bucket);
          scheduleStreamFlush();
        }
        return;
      }
      const message = raw.message as Record<string, unknown> | undefined;
      if (message && message.role === 'assistant') {
        const identity = message.timestamp ?? message.id;
        const active = activeStreams.get(key);
        const stream = identity !== undefined ? streams.get(key)?.get(String(identity)) ?? (active?.id.startsWith('stream:') ? active : undefined) : active;
        const id = String(identity ?? stream?.id ?? 'stream');
        const bucket = pendingLive.get(key) ?? {};
        const previous = bucket[id] ?? state.live[key]?.[id];
        const belongsToStream = stream && (stream.id === id || (!previous && stream.id.startsWith('stream:')));
        const owner = previous ? previous._turnId : belongsToStream ? stream.owner : currentOwner;
        bucket[id] = { ...stream?.message, ...previous, ...structuredClone(message), _turnId: owner };
        // Replace only this message's anonymous delta snapshot. A delayed old
        // message_end must never delete a newer message's stream.
        if (belongsToStream) {
          if (stream.id !== id) {
            const tools = pendingTools.get(key) ?? get().toolProgress[key];
            if (tools) pendingTools.set(key, tools.map(t => t.messageId === stream.id ? { ...t, messageId: id } : t));
            delete bucket[stream.id];
            const remaining = { ...get().live[key] };
            delete remaining[stream.id];
            set({ live: { ...get().live, [key]: remaining } });
          }
          stream.message = bucket[id];
          stream.blocks = Array.isArray(message.content) ? structuredClone(message.content) : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : stream.blocks;
          if (stream.id !== id) {
            streams.get(key)?.delete(stream.id);
            stream.id = id;
            streams.get(key)?.set(id, stream);
          }
          // Retain per-message identity for late updates, but no longer use a
          // completed message as the anonymous active stream.
          if (type === 'message_end' && activeStreams.get(key) === stream) activeStreams.delete(key);
        }
        pendingLive.set(key, bucket);
        scheduleStreamFlush(type === 'message_end');
      }
      if (type === 'message_end') {
        void refreshHistory();
      }
      return;
    }
    if (type === 'auto_retry_start' || type === 'auto_retry_end') return;
    // 会话恢复：压缩结束 / 新一轮开始 —— 上一轮的失败原因已不成立，错误提示自动退场
    // （用户 2026-10-28：大红横幅很 low、必须手点才消失；现在改小横幅 + 自动清除，
    //  dismissError 保留为兜底）。按 key 隔离：别的会话错误不受影响。
    // 注：#174 已把 compaction 拒发改为完全静默（不写 error），此处清的是其他真实失败。
    if (type === 'compaction_end' || type === 'agent_start' || type === 'turn_start') {
      const stale = get().error;
      if (stale !== undefined && (!get().errorKey || get().errorKey === key)) set({ error: undefined, errorKey: undefined });
    }
    if (type === 'compaction_start') {
      if (!state.runs.some(r => r.key === key && r.sidecarOf !== undefined)) pushNotification({ kind: 'info', title: 'pi 正在压缩上下文', time: '刚刚' });
      return;
    }
    if (type === 'extension_error') {
      const message = `扩展错误：${clean(raw.error ?? raw.message)}`;
      set({ error: message, errorKey: key });
      if (!state.runs.some(r => r.key === key && r.sidecarOf !== undefined)) pushNotification({ kind: 'error', title: message, time: '刚刚' });
    }
  };

  // 导航回放期间置位：订阅器不再把回放产生的视图/会话变化当作新条目入栈，
  // 否则会截断前进分支（浏览器式语义的关键）。
  const applyNavEntry = (result: { history: NavHistory; entry: NavEntry }, setNow: typeof set, getNow: typeof get, refresh: () => void) => {
    navPlayback = true;
    try {
      const entry = result.entry;
      if (entry.view === 'chat' && entry.key) {
        ++loadSeq; // Invalidate in-flight reads even for an A -> B -> A round trip.
        setNow({ selectedKey: entry.key, leaf: undefined, history: undefined, earlierLoading: false, review: undefined, view: 'chat', outline: [], outlineLoading: false, ...(switchComposerOwner(getNow, entry.key) ?? {}), recoveredSubagents: [], subagentDismissed: getNow().desktopPreferences?.subagentDismissed?.[entry.key] ?? [], navHistory: result.history });
        refresh();
      } else if (entry.view === 'chat') {
        setNow({ view: 'home', selectedKey: null, history: undefined, earlierLoading: false, leaf: undefined, review: undefined, outline: [], outlineLoading: false, ...(switchComposerOwner(getNow, `home:${getNow().draftCwd ?? ''}`) ?? {}), navHistory: result.history });
      } else if (entry.view === 'home') {
        const draft = switchComposerOwner(getNow, `home:${getNow().draftCwd ?? ''}`);
        setNow({ view: 'home', selectedKey: null, history: undefined, leaf: undefined, review: undefined, ...(draft ?? {}), navHistory: result.history });
      } else {
        setNow({ view: entry.view, notificationsOpen: false, navHistory: result.history });
      }
    } finally {
      navPlayback = false;
    }
  };

  return {
    ready: false,
    env: undefined,
    sessions: [],
    archivedKeys: [],
    runs: [],
    resources: [],
    piPackages: [],
    market: [],
    marketQuery: '',
    marketLoading: false,
    covers: {},
    catalog: undefined,
    catalogLoading: false,
    reloadingResources: false,

    selectedKey: null,
    history: undefined,
    earlierLoading: false,
    loadEarlierHistory,
    leaf: undefined,
    titles: {},
    renames: {},

    view: 'home',
    navHistory: pushNavEntry(createNavHistory(), { view: 'home' }),
    settingsPage: 'general',
    sidebarCollapsed: false,
    expandedProjects: [],

    lang: 'zh',
    theme: 'light',
    fontScale: 100,
    font: 'System default',
    behavior: 'followUp',
    draftText: '',
    contextItems: [],
    pendingPrompt: undefined,
    pendingPromptAt: undefined,

    connecting: false,
    addingProject: false,
    changingAccessMode: false,
    recoveredSubagents: [],
    paths: { runtime:'auto', executable: '', agentDir: '', sessionDirs: '' },

    workbenchOpen: false,
    workbenchTab: 'review',
    review: undefined,
    reviewLoading: false,

    searchOpen: false,
    searchQuery: '',
    entryHits: [],
    entryTotal: 0,
    entrySearching: false,
    pendingJump: null,
    sessionMapOpen: false,
    outline: [],
    outlineLoading: false,
    notificationsOpen: false,
    notifications: [],
    notice: undefined,
    error: undefined,

    dialogs: [],
    live: {},
    toolProgress: {},
    compactionAfter: {},
    historyEpoch: {},
    retrying: {},
    widgets: {},

    resetCounter: 0,

    // -- actions ---------------------------------------------------------

    init: () => {
      const api = window.localPi;
      if (!api || started) return;
      started = true;
      window.addEventListener?.('focus', reconcileOnFocus);
      (typeof document !== 'undefined' ? document.addEventListener?.('visibilitychange', reconcileOnFocus) : undefined);
      void api.settingsSnapshot().then(data => set({ desktopPreferences: data.preferences, behavior: data.preferences.behavior, renames: data.preferences.sessionRenames ?? {}, aiSettings: data.ai })).catch(e => set({ error: String(e) }));
      const prefs = loadPrefs();
      set({ lang: prefs.lang, theme: prefs.theme, fontScale: prefs.fontScale });
      const alive = () => started;
      void Promise.all([api.environment(), api.sessions(), api.runs(), api.archivedSessions()])
        .then(([environment, sessions, runs, archivedKeys]) => {
          if (!alive()) return;
          set({
            ready: true,
            env: environment,
            sessions,
            archivedKeys,
            runs,
            paths: {
              runtime:environment.requestedRuntime ?? 'auto',
              executable: environment.customExecutable ?? '',
              agentDir: environment.agentDir,
              sessionDirs: environment.sessionDirs.join('\n'),
            },
            expandedProjects: sessions[0] ? [sessions[0].cwd] : [],
          });
          // Open a ready-to-use Desktop composer; history remains in the sidebar.
          get().loadCatalog();
          // 扩展页依赖这份列表；启动即扫描，避免首次进入是空的。
          get().scanResources();
          get().loadPackages();
        })
        .catch((e) => set({ ready: true, error: String((e as Error).message ?? e) }));

      api.onEvent((event: PiEvent) => {
        if (!alive()) return;
        const state = get();
        switch (event.type) {
          case 'sessions-changed': {
            // 节流：流式期间 signature 每 120ms 变一次，原样转发会形成
            // 「sessions scan + history 刷新」的重 IPC 风暴（实测占主进程 24%）。
            // 会话列表 1s 合并；历史刷新 300ms 合并（message_end 反正会再刷）。
            const now = Date.now();
            if (now - lastSessionsReload > 1000) {
              lastSessionsReload = now;
              void reloadSessions();
            }
            if (now - lastHistoryOnChanged > 300) {
              lastHistoryOnChanged = now;
              void refreshHistory();
            }
            break;
          }
          case 'resources-changed':
            get().scanResources();
            get().loadPackages();
            break;
          case 'models-changed':
            // 模型配置被外部改写（CCR 项目级 provider / pi CLI 登录 / 手改 models.json）：
            // 目录必须跟着刷新，否则 Orchestrator 配对下拉一直是启动快照。
            void get().loadCatalog();
            break;
          case 'builtin-packages': {
            // 主进程内置默认包报告：装了什么/什么失败/与用户已装包的冲突。
            const report = event.report;
            const installed = report.installed.filter(Boolean);
            const failed = report.failed.filter(Boolean);
            const conflicts = report.conflicts ?? [];
            if (installed.length) pushNotification({ kind: 'info', title: `已安装内置插件 ${installed.length} 个`, body: installed.join('、'), time: '刚刚' });
            if (failed.length) pushNotification({ kind: 'error', title: `内置插件安装失败 ${failed.length} 个`, body: `${failed.join('、')}——功能可能缺失，可在设置→插件市场手动安装`, time: '刚刚' });
            for (const c of conflicts) {
              pushNotification({
                kind: 'info',
                title: `插件来源冲突：${c.existing}`,
                body: `你已安装同名插件，Desktop 不擅自替换。内置版用途：${c.purpose}；如需切换，在插件页移除当前来源后重启。`,
                time: '刚刚',
              });
            }
            if (installed.length || failed.length) { get().loadPackages(); get().scanResources(); }
            break;
          }
          case 'run': {
            const prevRun = state.runs.find((r) => r.key === event.run.key);
            const watermark = queueWatermarks.get(event.run.key);
            queueWatermarks.delete(event.run.key);
            const sameGeneration = prevRun?.generation === event.run.generation;
            const preserved = sameGeneration ? (prevRun?.queue ?? []).filter((q, index) => {
              if (!q.pendingSync || watermark?.has(q)) return false;
              if (watermark) return true;
              if (!event.run.queue?.length) return true;
              if (!unobservedQueueItems.has(q)) return false;
              // Host prompt echoes append in order. Match this occurrence, not a
              // same-text older entry (nor its image). Only the paired runtime
              // snapshot may discard host-observed pendingSync entries.
              const echo = event.run.queue[index];
              return !(echo?.text === q.text && echo.behavior === q.behavior && JSON.stringify(echo.images ?? []) === JSON.stringify(q.images ?? []));
            }) : [];
            // Ordinary run updates may predate local IPC sends. A paired queue
            // snapshot is authoritative even when empty, but only up to its watermark.
            const preserve = preserved.length && ['running', 'starting'].includes(event.run.status);
            const mergedRun = preserve
              ? { ...event.run, queue: [...(event.run.queue ?? []), ...preserved], pending: (event.run.pending ?? 0) + preserved.length }
              : event.run;
            if (!sameGeneration) {
              activeTurn.delete(event.run.key);
              activeStreams.delete(event.run.key);
              streams.delete(event.run.key);
              // Received-only records belong to the retired runtime. Keep disk
              // history untouched; old live owners remain quarantined, not rehomed.
              set({ sends: (state.sends ?? []).filter(s => s.key !== event.run.key || !s.received) });
            }
            set({ runs: [...state.runs.filter((r) => r.key !== event.run.key), mergedRun] });
            // run 上报了目录里没有的模型（扩展 provider / pi 侧新发现）→ 重载目录。
            if (catalogMissingModels(state.catalog, event.run.models ?? [])) void get().loadCatalog();
            if (sameGeneration && prevRun?.historyKey !== event.run.historyKey && state.selectedKey === event.run.key) void refreshHistory();
            if (state.retrying[event.run.key] && (prevRun?.generation !== event.run.generation || ['idle', 'stopping', 'error'].includes(event.run.status) || (event.run.retryGroup && event.run.retryGroup.phase !== 'running'))) {
              set({ retrying: { ...get().retrying, [event.run.key]: null } });
            }
            // 任务真正开始/停止/出错后，发送空窗的即时计时完成使命
            if (state.sentAt?.key === event.run.key && ['running', 'stopping', 'error'].includes(event.run.status)) set({ sentAt: undefined });
            // 后端假 running 自愈（get_state 核实后拉直）及一切「run 事件代替 agent_settled 报完结」：
            // run 从运行态翻 idle 时按 agent_settled 同语义收尾（清发送计时、刷历史、撤孤儿气泡、
            // 退休工具步骤）。正常流里 rpc agent_settled 已触发过一次，两处均幂等可叠加。
            if (sameGeneration && prevRun && ['running', 'starting', 'stopping'].includes(prevRun.status) && event.run.status === 'idle') {
              if (get().sentAt?.key === event.run.key) set({ sentAt: undefined });
              handleRpcEvent(event.run.key, { type: 'agent_settled' });
            }
            // 重试组的组错误由会话内 RetryStatus（ChatError）渲染，不拉全局横幅——横幅
            // 不随后续状态清除，任务停止后仍会挂着过期提示。按错误串判别而非 phase：
            // failed 组之后 pi 退出时 view.error 会被覆写为退出原因，必须照常横幅。
            if (event.run.error && event.run.error !== event.run.retryGroup?.error) set({ error: event.run.error, errorKey: event.run.key });
            // #243：编排任务收口（done/blocked/cancelled）后拦截原因不再成立，提示退场。
            if (state.slashBlockHint?.key === event.run.key && ['done', 'blocked', 'cancelled'].includes(event.run.orchestrator?.phase ?? '')) set({ slashBlockHint: undefined });
            break; }
          case 'closed':
            if (state.runs.some(r => r.key === event.key && r.generation !== event.generation)) break;
            // #243：会话关闭后编排拦截提示一并退场（避免 selectedKey 仍指向该会话时残留）。
            if (state.slashBlockHint?.key === event.key) set({ slashBlockHint: undefined });
            set({
              retrying: { ...state.retrying, [event.key]: null },
              runs: state.runs.filter((r) => !(r.key === event.key && r.generation === event.generation)),
              dialogs: state.dialogs.filter((d) => d.generation !== event.generation),
              // pi 退出后不会有任何 run 事件再来清发送计时，残留会让重连后的 idle 会话恒显工作条。
              ...(state.sentAt?.key === event.key ? { sentAt: undefined } : {}),
            });
            // 会话已关闭：乐观 steer 气泡不再有落盘归宿，直接撤掉。
            if (state.pendingSteer?.[event.key]) {
              const rest = { ...state.pendingSteer };
              delete rest[event.key];
              set({ pendingSteer: rest });
            }
            // pi 退出（含崩溃）前已完成的内容都已落盘——立即从会话文件补齐，
            // 避免 UI 停留在最后一帧 live 状态、看起来像卡死。
            void refreshHistory();
            // 尝试从磁盘恢复未完成的子代理进度（扩展在 onUpdate 时持久化）。
            const recoveryHistory = get().history;
            const recoveryLeaf = get().leaf;
            void window.localPi!.recoverSubagents(event.key, recoveryLeaf).then((recovered: unknown) => {
              if (get().history !== recoveryHistory || get().leaf !== recoveryLeaf || get().selectedKey !== event.key || get().runs.some(r => r.key === event.key && r.generation !== event.generation)) return;
              if (Array.isArray(recovered) && recovered.length) {
                const legacy = recovered.filter(r => !workflowDetails(r.details, r.callId));
                set({ recoveredSubagents: [...(get().recoveredSubagents ?? []).filter(r => workflowDetails(r.details, r.callId)), ...legacy] });
              }
            }).catch(() => undefined);
            break;
          case 'ui': {
            const r = event.request;
            if (['select', 'confirm', 'input', 'editor'].includes(r.method)) {
              set({
                dialogs: [
                  ...state.dialogs.filter((d) => !(d.key === event.key && d.generation === event.generation && d.request.id === r.id)),
                  { key: event.key, generation: event.generation, request: r },
                ],
              });
            } else if (r.method === 'notify') {
              const message = clean(r.message);
              if (!state.runs.some(run => run.key === event.key && run.sidecarOf !== undefined)) {
                pushNotification({ kind: 'info', title: message || 'pi 通知', time: '刚刚' });
                if (message && state.selectedKey === event.key && pendingGoalCommands.has(event.generation)) {
                  set({ goalCommandResult: {key: event.key, generation: event.generation, text: message} });
                }
              }
            } else if (r.method === 'set_editor_text') {
              if (state.selectedKey === event.key) set({ draftText: String(r.text ?? '') });
            } else if (r.method === 'setTitle') {
              set({ titles: { ...state.titles, [event.key]: clean(r.title) } });
            } else if (r.method === 'setStatus' || r.method === 'setWidget') {
              const id = String((r as Record<string, unknown>).statusKey ?? (r as Record<string, unknown>).widgetKey ?? Date.now());
              const value =
                r.method === 'setStatus'
                  ? clean((r as Record<string, unknown>).statusText)
                  : Array.isArray((r as unknown as { widgetLines: unknown[] }).widgetLines)
                    ? (r as unknown as { widgetLines: unknown[] }).widgetLines.map(clean).join('\n')
                    : '';
              const forRun = { ...(state.widgets[event.key] ?? {}) };
              if (value) forRun[id] = value;
              else delete forRun[id];
              set({ widgets: { ...state.widgets, [event.key]: forRun } });
            }
            break;
          }
          case 'compaction-record':
            // 压缩后首个有效 stats：回填 after tokens（渲染层按留痕时间戳匹配 notice）。
            set({ compactionAfter: { ...get().compactionAfter, [event.key]: { at: event.at, tokensAfter: event.tokensAfter, contextWindow: event.contextWindow } } });
            break;
          case 'rpc':
            if (event.event.type === 'ui-expired') {
              set({dialogs: state.dialogs.filter(d => !(d.key === event.key && d.generation === event.generation && d.request.id === event.event.id))});
            }
            if (state.runs.some(r => r.key === event.key && r.generation === event.generation)) handleRpcEvent(event.key, event.event);
            break;
        }
      });
    },

    navigate: (view) => { closeTransientPopovers(); set({ view, notificationsOpen: false }); },
    navBack: () => {
      const result = navHistoryBack(get().navHistory);
      if (!result) return;
      applyNavEntry(result, set, get, () => void refreshHistory());
    },
    navForward: () => {
      const result = navHistoryForward(get().navHistory);
      if (!result) return;
      applyNavEntry(result, set, get, () => void refreshHistory());
    },
    runAutomationNow: (task) => {
      const startedAt = Date.now();
      // 乐观跳转：点击瞬间就看到指令飞进对话（气泡带发送动画），pi 会话建立后无缝切过去。
      set({ view: 'chat', selectedKey: null, history: undefined, leaf: undefined, review: undefined, automationLaunch: { name: task.name, prompt: task.previewPrompt, startedAt } });
      void (async () => {
        try {
          const run = await window.localPi!.automationRunTask(task.id);
          // automation-changed 随 run 变化推送；sessionKey 就绪即切入真实会话，计时从点击时刻起跳。
          const off = window.localPi!.onAutomationChanged(() => {
            void window.localPi!.automationSnapshot().then(snap => {
              const key = snap.runs.find(r => r.id === run.id)?.sessionKey;
              if (!key) return;
              off();
              set(s => ({ automationLaunch: s.automationLaunch ? { ...s.automationLaunch, sessionKey: key } : s.automationLaunch, sentAt: { key, at: startedAt } }));
              get().selectSession(key);
            }).catch(() => undefined);
          });
          const timer = setTimeout(off, 120_000) as { unref?: () => void };
          timer.unref?.();
        } catch (e) {
          set({ error: String((e as Error).message || e), automationLaunch: undefined, view: 'automations' });
        }
      })();
    },
    openSettings: (page) => { closeTransientPopovers(); set({ view: 'settings', settingsPage: page, notificationsOpen: false }); },
    backToApp: () => { closeTransientPopovers(); set({ view: get().selectedKey ? 'chat' : 'home' }); },
    refreshConversation: refreshHistory,
    refreshSession: async (key) => {
      if (!key) return false;
      const state = get();
      if (state.selectedKey !== key) {
        // 侧栏入口可传任意会话 key：先切换（其自身普通刷新会被下方 loadSeq++ 作废），再强制刷新。
        // 不做 selectedKey 严格相等检查：外部快照可能经 resolveSession 重定向到链尾别名（Copilot F-4）。
        try { await Promise.resolve(state.selectSession(key)); } catch { /* 切换失败按当前选中继续 */ }
      }
      ++loadSeq; // 作废一切在途历史读取（普通刷新的代际守卫在这里失效，force 读必须重新发起）
      if (historyReloadTimer) { clearTimeout(historyReloadTimer); historyReloadTimer = null; }
      // 遗留防抖同样让位（Copilot F-6 二轮）：等待者保留在 historyWaiters，由强读结果结算。
      if (historyDebounce) { clearTimeout(historyDebounce); historyDebounce = null; }
      // 抛弃分支视图：强读永远读链尾；leaf 为空也是外部重定向解析分支的前提。
      set({ leaf: undefined });
      forcedRefreshCount += 1;
      try {
        const ok = await doRefreshHistory(0, true);
        if (ok) {
          const settled = lastSettledHistoryKey ?? get().selectedKey ?? key;
          set({ historyEpoch: { ...get().historyEpoch, [settled]: (get().historyEpoch[settled] ?? 0) + 1 } });
          // 强读结果只覆盖「快照生成那一刻」：读取期间 historyKey 可能切到新链尾（同代 fork/
          // 延续），快照之后也可能有新消息落盘——两者都会让复用成功吞掉补读请求（Copilot
          // F-10/F-11）。因此强读成功后一律串行补读最新尾部：等待者保留排队，由补读按
          // 最新 historyKeyOf 结算并恢复它们；不走别名比较（别名本来就存在 ≠ 读取期间变化）。
          pendingFollowupRefresh = true;
        } else {
          // 失败重试目标 = 当前选中会话：lastSettledHistoryKey 可能还属于上一次成功的别的会话，
          // 用它会把重试派给错误目标、且因选中不符被守卫丢弃（Copilot F-9 二轮）。
          scheduleHistoryReload(get().selectedKey ?? key, 1);
        }
        return ok;
      } finally {
        forcedRefreshCount -= 1;
        // 串行补读：由最后一个结束的强读消费标记（重叠时前面的让位）；普通读在途时
        // 由其收尾（maybeConsumeFollowup）接管，需求不丢（Copilot F-12 五轮）。强读期间
        // 被延后的普通刷新等待者随补读一并结算；无等待者也照读（覆盖快照后落盘的新消息）。
        maybeConsumeFollowup();
      }
    },
    toggleSidebar: () => set({ sidebarCollapsed: !get().sidebarCollapsed }),
    toggleProject: (cwd) =>
      set({
        expandedProjects: get().expandedProjects.includes(cwd)
          ? get().expandedProjects.filter((p) => p !== cwd)
          : [...get().expandedProjects, cwd],
      }),

    setSessionArchived: async (key, archived) => {
      const result = await attempt(()=>window.localPi!.setSessionArchived(key,archived)) as string[] | undefined;
      if(!result) return false;
      const session = get().sessions.find(s=>s.key===key);
      set({archivedKeys: result, ...(!archived && session ? {expandedProjects:[...new Set([...get().expandedProjects,session.cwd])]} : {})});
      if(archived && get().selectedKey===key) {
        const {draftText,contextItems}=get();get().startNewSession();set({draftText,contextItems});
      }
      return true;
    },
    deleteArchivedSession: async (key) => {
      const result = await attempt(()=>window.localPi!.deleteArchivedSession(key)) as string[] | undefined;
      if(!result) return false;
      set({archivedKeys: result, sessions: get().sessions.filter(s=>s.key!==key)});
      return true;
    },
    /** 当前选中会话仍在工作的子代理（含排队）。供提示条与断开确认使用：切换会话
     *  不拦截（不杀进程、可切回），断开才需要确认。
     *  只支持当前会话：store 只缓存选中会话的 history，其他会话没有可靠数据源；
     *  断开路径对其他会话退化为通用确认（disconnectRun），不会凭缺失数据放行。 */
    liveSubagentCount: () => {
      const s = get();
      const key = s.selectedKey;
      if (!key) return 0;
      const messages = sentConversationMessages(s.history?.branch ?? [], s.live[key], s.toolProgress[key], (s.sends ?? []).filter(send => send.key === key), s.compactionAfter[key]);
      const run = s.runs.find(r => r.key === key);
      const parentRunning = Boolean(run && ['starting', 'running', 'stopping'].includes(run.status));
      const dismissed = s.subagentDismissed ?? s.desktopPreferences?.subagentDismissed?.[key] ?? [];
      return runningSubagents(projectSubagents(messages, parentRunning, s.recoveredSubagents).filter(c => !dismissed.includes(c.id) && !dismissed.includes(c.callId))).length;
    },
    selectSession: (key) => {
      // 切换会话不拦截（用户 2026-10-16 明确）：它不终止 pi 进程，子代理仍在后台跑，
      // 切回就能看到；「看得见」由常驻提示条负责，不靠打断切换。真正不可逆的是
      // 断开（disconnectRun），确认只留在那条路径上。
      const draft = switchComposerOwner(get, key);
      ++loadSeq;
      set((s) => ({ selectedKey: key, leaf: undefined, history: undefined, review: undefined, view: 'chat', ...(draft ?? {}), recoveredSubagents: [], subagentDismissed: s.desktopPreferences?.subagentDismissed?.[key] ?? [] }));
      void refreshHistory();
      get().prewarmSession(key);
    },
    prewarmSession: (key) => {
      const s = get();
      // 已在连/已连接/已归档/环境不可用/进程配额吃紧（backend 上限 6，留余量给用户主动操作）时不预热。
      if (!key || s.connecting || prewarmInFlight.has(key) || s.runs.some(r => r.key === key) || s.archivedKeys.includes(key) || s.runs.length >= 4) return;
      if (!s.env?.supported) return;
      const p = (async () => {
        try {
          const rememberedMode = get().desktopPreferences?.sessionAccessModes?.[key];
          const run = await window.localPi!.connect({ sourceKey: key, trustProject: false, permission: rememberedMode ?? get().desktopPreferences?.permission ?? 'ask' });
          // 幂等 upsert：同 key 已有 run（事件先于慢 connect 到达，generation 更新或
          // 带队列/状态）时绝不用 connect 快照整体替换（PR148 复审 F-4 LATE_PREWARM）。
          set(st => st.runs.some(r => r.key === run.key) ? st : { runs: [...st.runs, run] });
          // Prewarming may create/attach a Desktop copy after the first read resolved.
          // Reconcile through the read-only resolver; never require a prompt to see it.
          if ((get().selectedKey === key || get().selectedKey === run.key || get().selectedKey === run.historyKey) && get().view === 'chat') void refreshHistory();
        } catch (e) {
          // 预热失败不再完全静默：错误恒挂到该会话 key（与本文件其他错误点同款），
          // 红条只在该会话被选中时显示——归属正确且不会跨会话渗漏。
          set({ error: String((e as Error).message || e), errorKey: key });
        }
      })();
      prewarmInFlight.set(key, p);
      void p.finally(() => prewarmInFlight.delete(key));
    },
    dismissSubagent: (childId) => get().dismissFinishedSubagents([childId]),
    dismissFinishedSubagents: (childIds) => {
      const s = get();
      const key = s.selectedKey;
      if (!key || !childIds.length) return;
      const messages = sentConversationMessages(s.history?.branch ?? [], s.live[key], s.toolProgress[key], (s.sends ?? []).filter(send => send.key === key), s.compactionAfter[key]);
      const run = currentRun(s);
      const parentRunning = Boolean(run && ['starting', 'running', 'stopping'].includes(run.status));
      const children = projectSubagents(messages, parentRunning, s.recoveredSubagents);
      const allowed = new Set(dismissibleSubagentIds(children));
      // Revalidate against the latest selected-session state, not the rendered row.
      // Child-level ids (`callId:index`) can never hide a running/queued sibling;
      // legacy persisted entries hold whole callIds and stay matched by the render filter.
      const existing = s.subagentDismissed ?? s.desktopPreferences?.subagentDismissed?.[key] ?? [];
      const finished = childIds.filter(id => allowed.has(id) && !existing.includes(id));
      if (!finished.length) return;
      const dismissed = [...new Set([...existing, ...finished])];
      set({ subagentDismissed: dismissed });
      const prefs = s.desktopPreferences;
      if (prefs) {
        const map = { ...(prefs.subagentDismissed ?? {}), [key]: dismissed };
        set({ desktopPreferences: { ...prefs, subagentDismissed: map } });
        void window.localPi?.saveDesktopSettings({ subagentDismissed: map }).catch(() => undefined);
      }
    },
    setDraftText: (draftText) => {
      // 外部注入（队列召回/历史回填/状态面板请求）也是 live 基准的一部分：
      // 注入后 readComposerLiveDraft 必须返回新值，否则拼接类功能用旧文本。
      liveDraft = { owner: composerKeyOf(get()), text: draftText };
      set({ draftText });
    },

    resendEdited: async (entryId, text) => {
      const s = get();
      const key = s.selectedKey;
      if (!key || !text.trim()) return;
      try {
        await window.localPi!.forkMessage(key, s.sends?.find(send => send.id === entryId)?.confirmedId ?? entryId);
      } catch (e) {
        set({ error: String((e as Error).message || e), errorKey: key });
        return;
      }
      // 截断已生效：先刷新历史（旧轮从视图消失），再走普通发送（乐观气泡复用同一条链路）。
      await refreshHistory();
      get().send(text.trim());
    },

    send: (text) => {
      const state = get();
      if ((!text.trim() && !state.contextItems.length) || state.connecting || state.changingAccessMode) return;
      // 内置 /compact：TUI 专用命令，RPC prompt 不会解析（会被当普通消息发给模型），
      // 这里拦截并路由到 pi RPC 的专用 compact 命令。
      const trimmedCommand = text.trim();
      // 内置 /reload（pi CLI 同款）：RPC 协议无 reload，Desktop 等价实现 = 重启 pi 重连同一会话
      // （资源全量重载，历史完整保留）。不产生消息气泡。
      if (trimmedCommand === '/reload') {
        const run = currentRun(state);
        if (!run) { set({ error: '没有运行中的任务；先发起对话后再重载。', errorKey: state.selectedKey ?? undefined }); return; }
        if (run.status !== 'idle') { set({ error: '任务运行中，请等空闲后再重载。', errorKey: state.selectedKey ?? undefined }); return; }
        liveDraft = { owner: composerKeyOf(get()), text: '' };
      set({ draftText: '' });
        pushNotification({ kind: 'info', title: '正在重载扩展、skills 与提示词模板…', time: '刚刚' });
        window.localPi!.sessionReload(run.key)
          .then(() => pushNotification({ kind: 'success', title: '已重载扩展、skills 与提示词模板', time: '刚刚' }))
          .catch((e) => { pushNotification({ kind: 'error', title: String((e as Error).message || e), time: '刚刚' }); set({ error: String((e as Error).message || e), errorKey: state.selectedKey ?? undefined }); });
        return;
      }
      if (trimmedCommand === '/compact' || trimmedCommand.startsWith('/compact ')) {
        const run = currentRun(state);
        if (!run) { set({ error: '没有运行中的任务；先发起对话后再压缩上下文。', errorKey: state.selectedKey ?? undefined }); return; }
        if (run.status !== 'idle') { set({ error: '任务运行中，请等空闲后再压缩上下文。', errorKey: state.selectedKey ?? undefined }); return; }
        const customInstructions = trimmedCommand.startsWith('/compact ') ? trimmedCommand.slice('/compact '.length).trim() || undefined : undefined;
        liveDraft = { owner: composerKeyOf(get()), text: '' };
      set({ draftText: '' });
        void window.localPi!.compact(run.key, customInstructions)
          .then((result) => {
            const before = (result as { tokensBefore?: number } | null)?.tokensBefore;
            pushNotification({ kind: 'success', title: before ? `上下文已压缩 · 压缩前约 ${before} tokens` : '上下文已压缩', time: '刚刚' });
            if (get().selectedKey === run.key) void refreshHistory();
          })
          .catch((error) => set({ error: String((error as Error).message ?? error), errorKey: state.selectedKey ?? undefined }));
        return;
      }
      if (trimmedCommand === '/new' || trimmedCommand.startsWith('/new ')) {
        // 内置 /new（pi CLI 同款）：开始新任务。桌面等价 = 新任务按钮（⇧⌘N）的 startNewSession；
        // 附带文本作为新任务草稿，已添加的附件保留，不进 prompt。
        const rest = trimmedCommand === '/new' ? '' : trimmedCommand.slice('/new '.length).trim();
        const keptItems = state.contextItems;
        get().startNewSession();
        set({ draftText: rest, contextItems: keptItems });
        return;
      }
      const existing = currentRun(state);
      const sourceKey = existing ? undefined : state.selectedKey ?? undefined;
      const orchestratorDraft = isOrchestratorDraft(state);
      let pair = orchestratorDraft ? preferredOrchestratorPair(state.desktopPreferences, state.draftCwd) : undefined;
      if (orchestratorDraft && state.draftCwd && !pair) {
        get().setDraftText(text);
        openOrchestratorSettings();
        return;
      }
      const behavior = state.behavior;
      // One in-flight idle send per session; running follow-ups retain queue semantics.
      if (state.sends?.some(s => s.key === state.selectedKey && isAwaitingSend(s)) && existing?.status === 'idle') return;
      let message: string;
      try { message = contextPrompt(text.trim() || '请查看所附文件。', state.contextItems); }
      catch (error) { set({ error: String((error as Error).message), errorKey: state.selectedKey ?? undefined, draftText: text }); return; }
      const images = state.contextItems.flatMap(item => item.image ? [item.image] : []);
      const queued = existing && ['running', 'starting', 'stopping'].includes(existing.status);
      scheduleStreamFlush(true);
      const send: OptimisticSend = { id: `send-${crypto.randomUUID()}`, key: state.selectedKey, at: Date.now(), text: message, images, baseline: (state.history?.branch ?? []).flatMap(e => e.id ? [e.id] : []) };
      // 重新发送即表示用户在重试：旧的「等空闲再发」提示没有意义，先清掉。
      set({ connecting: !existing, sends: queued ? state.sends : [...(state.sends ?? []), send], pendingPrompt: queued ? undefined : message, pendingPromptAt: send.at, draftText: '', contextItems: [] });
      const sentOwner = composerKeyOf(state);
      if (sentOwner !== null) composerDrafts.delete(sentOwner);
      // 草稿首发立即切到 chat 视图：connect 空窗（pi 启动加载扩展可达 10s+）里 working bar、
      // 待发气泡、停止按钮都只存在于 ChatView——停在 home 的话用户只看到输入被清空，毫无反馈。
      if (!existing && get().view !== 'chat') set({ view: 'chat' });
      let navigation = composerNavigation;
      const checkNavigation = () => {
        if (navigation !== composerNavigation) throw new Error('已切换页面，本次发送已取消。');
      };
      let targetKey = state.selectedKey;
      let goalCommandGeneration: string | undefined;
      let queuedItem: NonNullable<PiRun['queue']>[number] | undefined;
      void (async () => {
        try {
          let run = existing;
          const draftOwner = composerKeyOf(state)!;
          const modelDraft = state.draftModels?.[draftOwner];
          const explicit = modelDraft ? modelIdentity(modelDraft) : undefined;
          let connected = false;
          if (!run) {
            // 预热在途：等它完成直接复用现成 run，避免并发 connect 重复拉起 pi 进程。
            const inflight = state.selectedKey ? prewarmInFlight.get(state.selectedKey) : undefined;
            if (inflight) { await inflight; checkNavigation(); run = currentRun(get()); }
          }
          if (!run) {
            if (!get().env?.supported) throw new Error('pi 内核不可用，请在设置中检查 pi 安装路径。');
            const cwd = sourceKey ? undefined : state.draftCwd || await window.localPi!.pickDirectory();
            if (!sourceKey && !cwd) {
              set({ sends: get().sends?.filter(s => s.id !== send.id), pendingPrompt: undefined, pendingPromptAt: undefined });
              if (get().selectedKey === state.selectedKey && !get().draftText && !get().contextItems.length) set({ draftText: text, contextItems: state.contextItems });
              return;
            }
            checkNavigation();
            if (orchestratorDraft) {
              pair = preferredOrchestratorPair(get().desktopPreferences, cwd ?? undefined);
              if (!pair) throw new Error('请先在设置中配置项目的 Orchestrator 配对。');
            }
            const rememberedMode = state.desktopPreferences?.sessionAccessModes?.[state.selectedKey ?? ''];
            run = await window.localPi!.connect({ sourceKey, cwd: cwd || undefined, trustProject: false, permission: rememberedMode ?? state.draftAccessMode ?? state.desktopPreferences?.permission ?? 'ask', ...(state.previousExecutionMode ? { executionMode: state.previousExecutionMode } : {}), ...(pair ? { orchestrator: pair } : explicit ? { selectedModel: explicit } : {}) });
            checkNavigation();
            if (get().draftModels?.[draftOwner] !== modelDraft) throw new Error('模型选择已变化，请重新发送。');
            connected = true;
            targetKey = run.key;
            set({ runs: [...get().runs.filter(r => r.key !== run!.key), run], sends: get().sends?.map(s => s.id === send.id ? { ...s, key: run!.key } : s) });
            get().selectSession(run.key);
            navigation = composerNavigation;
            if (!pair && modelDraft) {
              const drafts = { ...get().draftModels, [run.key]: modelDraft };
              if (draftOwner.startsWith('home:')) delete drafts[draftOwner];
              set({ draftModels: drafts });
            }
          }
          const roleManaged = pair || run.orchestratorPair || run.orchestrator;
          const firstPrompt = run.firstPromptModel ? await confirmFirstPromptModel(run, explicit, state.lang) : undefined;
          if (connected) {
            if (!roleManaged && explicit && !firstPrompt) await window.localPi!.model(run.key, explicit.provider, explicit.id);
            const thinking = state.draftThinking ?? state.desktopPreferences?.defaultThinkingLevel;
            // pi 会将不支持的等级自动钳制到模型能力（非推理模型为 off），因此始终下发，避免代理模型漏报 max 时固化值失效。
            if (!roleManaged && thinking && thinking !== 'off') await window.localPi!.thinking(run.key, thinking);
          }
          if (connected || firstPrompt) {
            checkNavigation();
            if (currentRun(get())?.generation !== run.generation || (firstPrompt && get().draftModels?.[run.key] !== modelDraft)) {
              throw new Error('会话或模型选择已变化，请重新发送。');
            }
          }
          // Show the queued prompt immediately; pi's queue_update event will
          // replace this optimistic entry with the authoritative queue.
          if (queued) {
            queuedItem = { text: message, behavior, pendingSync: true, ...(images.length ? { images } : {}) };
            unobservedQueueItems.add(queuedItem);
            const optimistic = { ...run, queue: [...(run.queue ?? []), queuedItem], pending: (run.pending ?? 0) + 1 };
            // 运行中追问：队列胶囊就是即时反馈，乐观气泡立即退场避免双份。
            set({ runs: [...get().runs.filter(r => r.key !== run.key), optimistic], sends: get().sends?.filter(s => s.id !== send.id), pendingPrompt: undefined, pendingPromptAt: undefined });
          }
          // 记录发送时刻：prompt 应答后到 agent_start 之间的空窗，聊天界面照样立刻转圈计时
          set({ sentAt: { key: run.key, at: send.at } });
          if (isGoalSelectionCommand(message) && !state.contextItems.length) {
            goalCommandGeneration = run.generation;
            pendingGoalCommands.set(run.generation, send.id);
            if (get().goalCommandResult?.key === run.key) set({goalCommandResult: undefined});
          }
          const disposition = firstPrompt
            ? await window.localPi!.prompt(run.key, message, behavior, images.length ? images : undefined, firstPrompt)
            : await window.localPi!.prompt(run.key, message, behavior, ...(images.length ? [images] : []));
          if (disposition === 'handled') {
            // pi 的扩展命令（如 /plan 无参 toggle）吞掉全部文字且不产生任何 run 事件——
            // 不收场的话乐观气泡 + 计时器会永远挂着（用户看到「只有计时器没有过程」）。
            // 撤队口径与 catch 路径逐字一致（includes 守卫 + queue.length 权威重算）。
            // 'handled' 有两种来源：① 命令把文字吞掉且不产生回合（/plan 无参 toggle）——必须撤乐观
            // 气泡、退回文字；② 命令自己 sendUserMessage 启动了回合（pi-goal-x 的 /goal）——agent_start
            // 已到或紧随其后，原文已作为该回合的种子；再退回就是「发出后输入框还留着原文」（用户实报）。
            // 判据：本会话当前回合归属就是这次发送（agent_start 在 handled 应答之前到达）。
            // pi-goal-x 的起草命令不 await sendUserMessage，handled 通常先于 agent_start 到达，
            // 竞速判据在常见时序下恒为 false——用命令名确定性兜底（见 isTurnStartingGoalCommand），
            // 让慢路径与快路径落到完全相同的下游处理，已发出的 /goal 不会被退回输入框。
            const current = get();
            const startedOwnTurn = activeTurn.get(run.key) === send.id || isTurnStartingGoalCommand(text);
            set({
              sends: current.sends?.filter(s => s.id !== send.id || !!s.confirmedId || startedOwnTurn),
              ...(current.sentAt?.key === run.key && current.sentAt.at === send.at && !startedOwnTurn ? { sentAt: undefined } : {}),
              ...(current.pendingPromptAt === send.at && !startedOwnTurn ? { pendingPrompt: undefined, pendingPromptAt: undefined } : {}),
              ...(queuedItem && !startedOwnTurn ? { runs: current.runs.map(r => {
                if (r.key !== run.key || !r.queue?.includes(queuedItem!)) return r;
                const queue = r.queue.filter(q => q !== queuedItem);
                return { ...r, queue, pending: queue.length };
              }) } : {}),
            });
            // 草稿恢复对齐 catch 三重守卫：只还给归属会话、不覆盖用户新输入、附件一并还原。
            // await 期间用户切走时 stash 给原 owner，绝不写当前选中的其它会话。
            if (startedOwnTurn || goalCommandGeneration !== undefined) return;
            const restoreOwner = targetKey ?? sentOwner;
            if (restoreOwner !== null && composerKeyOf(current) === restoreOwner && !current.draftText && !current.contextItems.length) {
              set({ draftText: text, contextItems: state.contextItems });
            } else if (restoreOwner !== null && !composerDrafts.has(restoreOwner)) {
              stashComposerDraft(restoreOwner, { text, items: state.contextItems });
            }
            pushNotification({ kind: 'info', title: `已执行命令「${text.trim().split(/\s+/)[0]}」；命令参数不会作为消息发送，文字已退回输入框`, time: '刚刚' });
            return;
          }
          set({ sends: get().sends?.map(x => (x.id === send.id ? { ...x, promptDone: true } : x)) });
          if (get().selectedKey === run.key) void refreshHistory();
        } catch (error) {
          const current = get();
          const own = current.sends?.find(s => s.id === send.id);
          const rawMessage = String((error as Error).message ?? error);
          // 「压缩进行中」拒发：完全静默（用户 2026-10-28 反馈：连对话内错误卡也取消）——
          // 不写全局横幅、不写对话流错误卡；正文退回输入框，压缩结束后用户自行重发。
          // 仅内核「压缩进行中」这一类静默；连接数满/模型刷新/停止未确认等真实失败
          // 一律走横幅（审查 P1：曾用「请稍候/请稍后再试」通配，导致这些失败零反馈）。
          const transient = classifyTransientSendError(rawMessage) === 'compaction';
          if (transient) {
            set({ sends: current.sends?.filter(s => s.id !== send.id || !!s.confirmedId),
              ...(composerKeyOf(current) === (own?.key ?? targetKey ?? sentOwner) && !own?.confirmedId && !current.draftText && !current.contextItems.length ? { draftText: text, contextItems: state.contextItems } : {}),
              ...(current.pendingPromptAt === send.at ? { pendingPrompt: undefined, pendingPromptAt: undefined } : {}),
              ...(!own?.confirmedId && current.sentAt?.key === targetKey && current.sentAt.at === send.at ? { sentAt: undefined } : {}),
              ...(queuedItem ? { runs: current.runs.map(r => {
                if (r.key !== targetKey || !r.queue?.includes(queuedItem!)) return r;
                const queue = r.queue.filter(q => q !== queuedItem);
                return { ...r, queue, pending: queue.length };
              }) } : {}) });
            const transientOwner = own?.key ?? targetKey ?? sentOwner;
            if (!own?.confirmedId && transientOwner !== null && composerKeyOf(get()) !== transientOwner
              && !composerDrafts.has(transientOwner)) stashComposerDraft(transientOwner, { text, items: state.contextItems });
            return;
          }
          // #243：编排拦截拒绝（编排任务进行中：/xxx …）——普通错误横幅会被活跃任务的
          // agent_start/turn_start 自动清除（且清除语义对这类错误不成立：任务收口前拦截
          // 原因一直存在），所以额外落一个可停留的 slashBlockHint + 系统通知。
          if (rawMessage.startsWith(ORCHESTRATOR_SLASH_BLOCK_PREFIX)) {
            pushNotification({ kind: 'error', title: rawMessage, time: '刚刚' });
            set({ slashBlockHint: { key: targetKey ?? sentOwner ?? '', message: rawMessage } });
          }
          // Late rejection cannot erase another session's draft or an already confirmed send.
          set({ error: String((error as Error).message ?? error), errorKey: targetKey ?? undefined, sends: current.sends?.filter(s => s.id !== send.id || !!s.confirmedId),
            ...(composerKeyOf(current) === (own?.key ?? targetKey ?? sentOwner) && !own?.confirmedId && !current.draftText && !current.contextItems.length ? { draftText: text, contextItems: state.contextItems } : {}),
            ...(current.pendingPromptAt === send.at ? { pendingPrompt: undefined, pendingPromptAt: undefined } : {}),
            ...(!own?.confirmedId && current.sentAt?.key === targetKey && current.sentAt.at === send.at ? { sentAt: undefined } : {}),
            ...(queuedItem ? { runs: current.runs.map(r => {
              if (r.key !== targetKey || !r.queue?.includes(queuedItem!)) return r;
              const queue = r.queue.filter(q => q !== queuedItem);
              return { ...r, queue, pending: queue.length };
            }) } : {}) });
          // Restore a failed send to its original owner's stored draft when the user
          // navigated away; never overwrite a newer draft in either conversation.
          const restoreOwner = own?.key ?? targetKey ?? sentOwner;
          if (!own?.confirmedId && restoreOwner !== null && composerKeyOf(get()) !== restoreOwner
            && !composerDrafts.has(restoreOwner)) stashComposerDraft(restoreOwner, { text, items: state.contextItems });
        } finally {
          if (goalCommandGeneration !== undefined && pendingGoalCommands.get(goalCommandGeneration) === send.id) pendingGoalCommands.delete(goalCommandGeneration);
          // pendingPrompt 不在这里清：prompt 应答 ≠ 用户消息已上屏。乐观气泡要撑到
          // 历史刷新带回真实用户条目（见 settlePendingPrompt），否则模型思考的几十秒里
          // 对话区只剩小转圈——正是「发出后 GUI 长时间无变化」的体感来源。
          set({ connecting: false });
        }
      })();
    },
    stop: () => {
      const state = get();
      const run = currentRun(state);
      if (!run) return;
      // 乐观反馈：立即置为 stopping，不等 IPC 往返，避免流式渲染繁工时按钮“按了没反应”。
      if (run.status === 'running') set({ runs: state.runs.map(r => (r.key === run.key ? { ...r, status: 'stopping' as const } : r)) });
      if (state.retrying[run.key]) set({ retrying: { ...get().retrying, [run.key]: null } });
      // 停止只取消当前回合：待分发的 steer 乐观气泡撤掉，追问队列（含图片）由后端
      // retainQueue 原样保留——不再回退输入框（旧回退只带文本会丢图，还会覆盖正在写的草稿）。
      if (state.pendingSteer?.[run.key]) {
        const rest = { ...state.pendingSteer };
        delete rest[run.key];
        set({ pendingSteer: rest });
      }
      void attempt(async () => {
        try {
          const queue = (await window.localPi!.stop(run.key, true)) as { steering: string[]; followUp: string[] };
          const kept = (queue.steering?.length ?? 0) + (queue.followUp?.length ?? 0);
          pushNotification({ kind: 'info', title: '已停止', body: kept > 0
            ? `已停止当前任务。${kept} 条追问（含图片）保留在队列中，可逐条发送、编辑或取回。`
            : '已停止当前任务。', time: '刚刚' });
        } catch (e) {
          // 被更新的 stop 接管（重复点击/长工具等待中再点）：结果由后者负责，静默忽略。
          if (!/停止请求已失效/.test(String((e as Error).message ?? e))) throw e;
        }
      });
    },
    queueEdit: (op) => {
      const state = get();
      const run = currentRun(state);
      if (!run || !run.queue?.length) return;
      // 「立即」把队列项附带图片带上（pi 的 queue_update 不回传图片）。
      const target = op.type === 'now' ? run.queue[op.index] : undefined;
      const fullOp = op.type === 'now' ? { ...op, images: target?.images } : op;
      // 乐观更新；权威状态以 pi 的 queue_update 为准，随后会覆盖这里。
      const items = run.queue.map((item, index) => {
        if (op.type !== 'edit' || index !== op.index) return item;
        const edited = { ...item, text: op.text };
        if (unobservedQueueItems.has(item)) unobservedQueueItems.add(edited);
        return edited;
      });
      const next = op.type === 'edit' ? items : items.filter((_, index) => index !== op.index);
      set({
        runs: state.runs.map((r) => (r.key === run.key ? { ...r, queue: next, pending: next.length } : r)),
        // 「立即」的即时反馈：消息立刻以乐观气泡进对话区，pi 什么时候真正截断分发
        // 不用前端等；真实用户条目落盘后由 settle 交换（queue_update 回流的 steer 项
        // 在渲染层按文本隐藏，避免气泡+胶囊双份）。
        pendingSteer: target ? { ...state.pendingSteer, [run.key]: { text: target.text, at: Date.now(), baseline: (state.history?.branch ?? []).flatMap(e => e.id ? [e.id] : []), images: target.images ?? [] } } : state.pendingSteer,
      });
      void (async () => {
        // queueEdit 的 IPC 成功也返回 void（undefined），不能用返回值区分成败，必须显式捕获。
        let failed: unknown;
        try { await window.localPi!.queueEdit(run.key, fullOp); } catch (error) { failed = error; }
        if (failed !== undefined) {
          set({ error: String((failed as Error).message ?? failed), errorKey: state.selectedKey ?? undefined });
          // 后端失败：按逆操作撤掉乐观更新（含「立即」的气泡），被移除/改动的项按点击前
          // 快照补回；之后新入队的项（如撤回失败后立刻重发）保留不冲掉。撤回已载入输入框的
          // 草稿/附件不收回（不丢草稿），用户可改后重发；pi 侧未动时 queue_update 也会校正。
          const rest = { ...get().pendingSteer };
          delete rest[run.key];
          set({
            ...(target ? { pendingSteer: rest } : {}),
            runs: get().runs.map(r => {
              if (r.key !== run.key) return r;
              const queue = [...(r.queue ?? [])];
              const snapshot = run.queue![op.index];
              if (op.type === 'edit') { if (op.index < queue.length) queue[op.index] = snapshot; }
              else if (!queue.includes(snapshot)) queue.splice(Math.min(op.index, queue.length), 0, snapshot);
              return { ...r, queue, pending: queue.length };
            }),
          });
          return;
        }
        // 插入成功不再发通知：气泡上的「✓ 已插入当前任务」标记即反馈（用户反馈：这类
        // 操作型通知是噪音，效果本身可见）。
      })();
    },
    // ZCode 风格：点编辑把队列项（文字 + 图片附件）载回输入框，改完重发即按新内容重新排队。
    queueRecall: (index) => {
      const state = get();
      const run = currentRun(state);
      const item = run?.queue?.[index];
      if (!run || !item) return;
      const { head, items } = parseContextPrompt(item.text);
      const stamp = Date.now();
      const recalled: ContextItem[] = [
        ...items.map((it, i) => ({ id: `recall-doc-${stamp}-${i}`, name: it.name, path: it.path, kind: it.kind, text: it.text })),
        ...(item.images ?? []).map((image, i) => ({ id: `recall-img-${stamp}-${i}`, name: `图片 ${i + 1}`, path: '', kind: 'image' as const, text: '', image })),
      ];
      // 原子替换草稿（与历史 recall 同语义）：召回是显式编辑动作，不叠加到已有附件。
      set({ draftText: head, contextItems: recalled });
      get().queueEdit({ type: 'remove', index });
      // 载入输入框不再发通知：草稿已直接出现在输入框，效果可见。
    },
    pickModel: (combinedId) => {
      const state = get();
      const run = currentRun(state);
      const ownerKey = composerKeyOf(state) ?? '';
      if (state.connecting) return;
      const enable = combinedId === ORCHESTRATOR_MENU_ID;
      if (orchestratorModelLocked(run)) return;
      const prefs = state.desktopPreferences;
      const projectCwd = state.selectedKey ? (run?.cwd ?? state.sessions.find(session => session.key === state.selectedKey)?.cwd) : state.draftCwd;
      const pair = preferredOrchestratorPair(prefs, projectCwd);
      if (enable && !pair && (!state.selectedKey || projectCwd)) { openOrchestratorSettings(); return; }
      if (enable && state.selectedKey !== null && prefs) {
        const selected = state.selectedKey;
        if (run?.orchestratorPair || state.archivedKeys.includes(selected) || state.leaf || !canEnterOrchestrator(run)) return;
        set({ connecting: true });
        void attempt(async () => {
          await prewarmInFlight.get(selected);
          if (get().selectedKey !== selected) return;
          const current = currentRun(get()) ?? await window.localPi.connect({ sourceKey: selected, trustProject: false,
            permission: prefs.sessionAccessModes?.[selected] ?? prefs.permission ?? 'ask' });
          if (get().selectedKey !== selected) return;
          const effective = preferredOrchestratorPair(get().desktopPreferences, current.cwd);
          if (!effective) { openOrchestratorSettings(); return; }
          const updated = await window.localPi.enableOrchestrator(current.key, current.generation, effective);
          if (updated.key !== selected && adoptHistoryTarget(selected, updated.key)) void refreshHistory();
        }).finally(() => set({ connecting: false }));
        return;
      }
      if (state.selectedKey === null && prefs && enable !== isOrchestratorDraft(state)) {
        const modes = { ...prefs.orchestratorDraftModes };
        if (enable) modes[ownerKey] = true;
        else delete modes[ownerKey];
        set({ desktopPreferences: { ...prefs, orchestratorDraftModes: modes } });
        void attempt(() => window.localPi.saveDesktopSettings({ orchestratorDraftModes: modes }));
      }
      if (enable) return;
      if (!run) { set({ draftModels: { ...state.draftModels, [ownerKey]: combinedId } }); return; }
      // 运行中也允许选择：后端挂起为待生效，在下一次模型调用边界统一切换。
      const slash = combinedId.indexOf('/');
      const provider = combinedId.slice(0,slash), id = combinedId.slice(slash+1);
      void attempt(() => window.localPi!.model(run.key, provider, id));
      // 同步草稿：会话被腾位/断开后重连发送时，沿用用户最近一次选择而不是回退默认。
      if (state.draftModels?.[ownerKey] !== combinedId) set({ draftModels: { ...state.draftModels, [ownerKey]: combinedId } });
    },

    refreshProjectDefault: (cwd) => {
      // 新任务页显示「项目级默认模型」用；幂等（已在表里就不再请求），失败静默（显示层兜底全局默认）。
      const existing = get().projectDefaultModels;
      if (existing && cwd in existing) return;
      // ?. 双保险：旧 mock/浏览器测试夹具可能没实现该 IPC，缺方法静默跳过而不是抛错。
      const request = window.localPi?.modelProjectDefault?.(cwd);
      if (!request) return;
      void request.then(def => {
        const current = get().projectDefaultModels;
        if ((current?.[cwd]) === def) return;
        set({ projectDefaultModels: { ...(current ?? {}), [cwd]: def } });
      }).catch(() => { set({ projectDefaultModels: { ...(get().projectDefaultModels ?? {}), [cwd]: undefined } }); });
    },
    addContext: items => set(state => ({contextItems: [...new Map([...state.contextItems,...items].map(item=>[item.id,item])).values()]})),
    removeContext: id => set(state => ({contextItems:state.contextItems.filter(item=>item.id!==id)})),
    pickThinking: level => {
      const state = get();
      const run = currentRun(state);
      if (run) void attempt(() => window.localPi!.thinking(run.key, level));
      set({ draftThinking: level });
      // 固化到 Desktop 偏好：下次新会话/重启后仍生效。
      if (state.desktopPreferences) set({ desktopPreferences: { ...state.desktopPreferences, defaultThinkingLevel: level } });
      void window.localPi?.saveDesktopSettings({ defaultThinkingLevel: level }).catch(() => undefined);
    },
    reloadExtensions: () => {
      const state = get();
      const run = currentRun(state);
      if (!run) return;
      if (run.status !== 'idle') {
        pushNotice('会话仍在运行，空闲后才能重载扩展。');
        return;
      }
      void attempt(async () => {
        await window.localPi!.refresh(run.key);
        pushNotification({ kind: 'success', title: '扩展已重载', time: '刚刚' });
      });
    },
    disconnect: () => {
      const run = currentRun(get());
      if (!run) return;
      void attempt(() => window.localPi!.close(run.key));
    },
    renameSession: (key, name) => {
      const trimmed = name.trim();
      if (!trimmed || trimmed.length > 200) return;
      // F-3（PR148 复审）：侧栏合并行 id=runtime key，而标题按链尾文件 key 读
      // （applyContinuations/buildPiSidebar）。rename 双写同一逻辑会话的两个身份，
      // 聊天头（renames[run.key]）与侧栏（renames[链尾]）、关闭后重进才一致；
      // 只随 run 绑定扩展，不碰项目级或无关会话。
      const run = get().runs.find(r => r.key === key || r.historyKey === key);
      const renames = { ...get().renames, [key]: trimmed };
      if (run?.historyKey && run.historyKey !== key) renames[run.historyKey] = trimmed;
      if (run && run.key !== key) renames[run.key] = trimmed;
      set({ renames });
      void window.localPi!.saveDesktopSettings({ sessionRenames: renames }).catch(() => undefined);
    },
    startContinueCopy: (sourceKey) => get().selectSession(sourceKey),
    startNewSession: () => {
      const state = get();
      const cwd = currentRun(state)?.cwd ?? state.sessions.find(s => s.key === state.selectedKey)?.cwd ?? state.draftCwd ?? state.desktopPreferences?.projects[0]?.path;
      set({ selectedKey: null, history: undefined, leaf: undefined, review: undefined, view: 'home', ...(switchComposerOwner(get, `home:${cwd ?? ''}`) ?? {}), draftCwd: cwd, subagentDismissed: [] });
    },
    addProject: () => {
      if (get().addingProject) return;
      set({ addingProject: true });
      void attempt(async () => {
        const api = window.localPi!;
        const cwd = await api.pickDirectory();
        if (!cwd) return;
        await api.projectSave({ path: cwd, name: pathBase(cwd) });
        const { preferences } = await api.settingsSnapshot();
        const project = preferences.projects.find(p => p.path === cwd) ?? preferences.projects.at(-1);
        const projectPath = project?.path ?? cwd;
        get().startNewSession();
        set({ desktopPreferences: preferences, ...(switchComposerOwner(get, `home:${projectPath}`) ?? {}), draftCwd: projectPath, expandedProjects: [...new Set([...get().expandedProjects, projectPath])] });
      }).finally(() => set({ addingProject: false }));
    },
    setAccessMode: async (mode) => {
      if (get().changingAccessMode || get().connecting) return false;
      // 固化到 Desktop 偏好：同一 session 重进后恢复上次选择。
      const remember = (key: string | undefined) => {
        if (!key) return;
        const prefs = get().desktopPreferences;
        const merged = { ...(prefs?.sessionAccessModes ?? {}), [key]: mode };
        const keys = Object.keys(merged);
        // 上限 500 条，超出时按插入序裁掉最旧的。
        const next = keys.length > 500 ? Object.fromEntries(keys.slice(keys.length - 500).map(k => [k, merged[k]])) : merged;
        if (prefs) set({ desktopPreferences: { ...prefs, sessionAccessModes: next } });
        void window.localPi?.saveDesktopSettings({ sessionAccessModes: next }).catch(() => undefined);
      };
      const run = currentRun(get());
      if (!run) {
        const previous = get().draftAccessMode ?? get().desktopPreferences?.permission ?? 'ask';
        set({ draftAccessMode: mode, previousExecutionMode: mode === 'plan' ? (previous === 'plan' ? get().previousExecutionMode ?? 'ask' : previous) : mode });
        remember(get().selectedKey ?? undefined);
        return true;
      }
      set({ changingAccessMode: true });
      const result = await attempt(() => window.localPi!.setAccessMode(run.key, mode)) as PiRun | undefined;
      if (result) { set({ runs: [...get().runs.filter(r => r.key !== result.key), result] }); remember(result.key); }
      set({ changingAccessMode: false });
      return !!result;
    },
    executePlan: (feedback) => {
      const state = get();
      const run = currentRun(state);
      const key = state.selectedKey;
      if (!run || run.accessMode !== 'plan' || run.status !== 'idle') return;
      if (run.orchestrator || run.orchestratorPair) {
        if (run.planReady && run.orchestrator && !state.changingAccessMode) {
          const { taskId, planRevision } = run.orchestrator;
          set({ changingAccessMode: true });
          void attempt(() => window.localPi.approveOrchestratorPlan(run.key, taskId, planRevision, feedback))
            .finally(() => set({ changingAccessMode: false }));
        }
        return;
      }
      void get().setAccessMode(run.executionMode ?? 'ask').then(ok => {
        if (ok && get().selectedKey === key) {
          // 附带反馈时将其作为审批注释发给 agent（ZCode plan_approval_feedback）
          get().send(feedback ? `计划已批准。${feedback}\n\n请按刚才的计划开始执行。` : '请按刚才的计划开始执行。');
        }
      });
    },
    declinePlan: (feedback) => {
      const state = get();
      const run = currentRun(state);
      if (!run || run.accessMode !== 'plan' || run.status !== 'idle') return;
      // 退回计划：把修改意见发给 agent，保持在计划模式内修订
      if (feedback) get().send(feedback);
    },
    chooseWorkspace: () => {
      void attempt(async () => {
        const cwd = await window.localPi!.pickDirectory();
        if (cwd) set({ ...(switchComposerOwner(get, `home:${cwd}`) ?? {}), draftCwd: cwd });
      });
    },
    setTheme: (theme) => {
      set({ theme });
      const { lang, fontScale, font } = get();
      savePrefs({ lang, theme, fontScale, font });
    },
    setLang: (lang) => {
      set({ lang });
      const { theme, fontScale, font } = get();
      savePrefs({ lang, theme, fontScale, font });
    },
    setFontScale: (fontScale) => {
      set({ fontScale });
      const { lang, theme, font } = get();
      savePrefs({ lang, theme, fontScale, font });
    },
    setFont: (font) => {
      set({ font });
      const { lang, theme, fontScale } = get();
      savePrefs({ lang, theme, fontScale, font });
    },

    toggleWorkbench: () => {
      const state = get();
      const open = !state.workbenchOpen;
      // 打开默认落在功能选择页（ZCode 同款）：用户从卡片进入具体功能，
      // 不再默认拉取 review diff（点「变更」卡片时才拉）。
      set(open ? { workbenchOpen: true, workbenchTab: 'home' } : { workbenchOpen: false });
    },
    selectWorkbenchTab: (tab) => {
      set({ workbenchTab: tab, workbenchOpen: true });
      if (tab === 'review') {
        const state = get();
        const run = currentRun(state);
        const session = state.sessions.find((s) => s.key === state.selectedKey);
        const cwd = run?.cwd ?? session?.cwd;
        if (cwd && !state.reviewLoading) {
          set({ reviewLoading: true });
          void attempt(async () => {
            const review = (await window.localPi!.review(cwd)) as PiReview;
            set({ review, reviewLoading: false });
            return review;
          }).then((ok) => {
            if (ok === undefined) set({ reviewLoading: false });
          });
        }
      }
    },

    setSearchOpen: (searchOpen) => set({ searchOpen, searchQuery: searchOpen ? get().searchQuery : '' }),
    jumpToMessage: (entryId) => set({ pendingJump: entryId }),
    setSessionMapOpen: (sessionMapOpen) => {
      set({ sessionMapOpen });
      // 打开即拉大纲。主进程侧已持久化（outline-cache：热路径 0.4ms vs 冷聚合 8ms，
      // 用户 2026-10-18「每次点开对话直接加载不需要每次都重建」），这里只做并发保护：
      // 同会话已有数据不重复拉；loading 中去重。
      if (!sessionMapOpen || get().outline.length || get().outlineLoading) return;
      const key = get().selectedKey;
      const api = typeof window !== 'undefined' ? window.localPi : undefined;
      if (!key || !api) return;
      set({ outlineLoading: true });
      // 发起时的真实文件 key 闭包在手，回调必须核对它仍然成立：fork 换 historyKey
      // 不换 key/seq，旧链尾的大纲/命中不得盖掉新代际（PR148 复审 F-4）。
      const historyKey = currentRun(get())?.historyKey ?? resolvedHistoryKeys.get(key) ?? key;
      const seq = ++outlineSeq;
      const stillCurrent = () => seq === outlineSeq && get().selectedKey === key && (currentRun(get())?.historyKey ?? resolvedHistoryKeys.get(key) ?? key) === historyKey;
      void api.sessionOutline(historyKey)
        .then(o => { if (stillCurrent()) set({ outline: o.turns, outlineLoading: false }); else if (seq === outlineSeq && get().outlineLoading) set({ outlineLoading: false }); })
        .catch(() => { if (seq === outlineSeq && get().outlineLoading) set({ outlineLoading: false }); });
    },
    clearPendingJump: () => set({ pendingJump: null }),
    setSearchQuery: (searchQuery) => {
      set({ searchQuery });
      const key = get().selectedKey;
      const api = typeof window !== 'undefined' ? window.localPi : undefined;
      if (!key || !api) { set({ entryHits: [], entryTotal: 0 }); return; }
      const needle = searchQuery.trim();
      if (!needle) { set({ entryHits: [], entryTotal: 0, entrySearching: false }); return; }
      const seq = ++entrySearchSeq;
      set({ entrySearching: true });
      // 同 setSessionMapOpen：闭包核对发起时的文件 key，fork 后旧响应作废（F-4）。
      const historyKey = currentRun(get())?.historyKey ?? resolvedHistoryKeys.get(key) ?? key;
      const stillCurrent = () => seq === entrySearchSeq && (currentRun(get())?.historyKey ?? resolvedHistoryKeys.get(key) ?? key) === historyKey;
      void api.searchSession(historyKey, needle, { limit: 50 })
        .then(res => { if (stillCurrent()) { set({ entryHits: res.hits, entryTotal: res.total, entrySearching: false }); } else if (seq === entrySearchSeq && get().entrySearching) set({ entrySearching: false }); })
        .catch(() => { if (seq === entrySearchSeq && get().entrySearching) set({ entryHits: [], entryTotal: 0, entrySearching: false }); });
    },
    toggleNotifications: () => set({ notificationsOpen: !get().notificationsOpen }),
    markAllRead: () => set({ notifications: get().notifications.map((n) => ({ ...n, read: true })) }),
    dismissNotification: (id) => set({ notifications: get().notifications.filter((n) => n.id !== id) }),
    clearNotifications: () => set({ notifications: [] }),
    dismissError: () => set({ error: undefined, errorKey: undefined }),
    dismissSlashBlockHint: () => set({ slashBlockHint: undefined }),
    dismissNotice: () => set({ notice: undefined }),

    answerDialog: (response) => {
      const state = get();
      // 弹窗/内联卡按 request.id 定位；dialogs 现按会话分摊，不再假定一定是 dialogs[0]。
      const dialog = state.dialogs.find((d) => d.request.id === response.id);
      if (!dialog) return;
      set({ dialogs: state.dialogs.filter((d) => d !== dialog) });
      void attempt(() => window.localPi!.respond(dialog.key, dialog.generation, response));
    },

    scanResources: () => {
      const state = get();
      const run = currentRun(state);
      const session = state.sessions.find((s) => s.key === state.selectedKey);
      const cwd = run?.cwd ?? session?.cwd;
      void attempt(async () => {
        const resources = (await window.localPi!.resources(cwd)) as PiResource[];
        set({ resources });
        return resources;
      });
    },
    rescanAndReload: async () => {
      if (get().reloadingResources) return 'reloaded';
      set({ reloadingResources: true });
      try {
        const run = currentRun(get());
        const canReload = Boolean(run && run.status === 'idle');
        get().scanResources();
        get().loadPackages();
        if (canReload) {
          try {
            await window.localPi!.refresh(run!.key);
            pushNotification({ kind: 'success', title: '已重载当前会话', body: '扩展与资源已对新会话进程生效。', time: '刚刚' });
            return 'reloaded';
          } catch (e) {
            pushNotification({ kind: 'error', title: '重载会话失败', body: String((e as Error).message ?? e), time: '刚刚' });
            return 'failed';
          }
        }
        pushNotification({ kind: 'info', title: run ? '资源已重新扫描' : '已刷新扩展与资源列表', body: run ? '会话正在运行或等待交互，空闲后才能重载。' : '当前没有已连接的会话；重载将在下次连接时生效。', time: '刚刚' });
        return 'no-session';
      } finally {
        set({ reloadingResources: false });
      }
    },

    loadCatalog: async () => {
      // A post-save refresh must not be dropped behind a pre-save read.
      const seq = ++catalogLoadSeq;
      set({ catalogLoading: true });
      try {
        const catalog = await window.localPi!.modelCatalog();
        if (seq === catalogLoadSeq) set({ catalog });
      } catch (e) {
        if (seq === catalogLoadSeq) set({ error: String((e as Error).message ?? e) });
      } finally {
        if (seq === catalogLoadSeq) set({ catalogLoading: false });
      }
    },

    loadPackages: () => {
      void attempt(async () => { set({ piPackages: await window.localPi!.packageList() }); });
    },
    searchMarketplace: (query) => {
      set({ marketQuery: query, marketLoading: true });
      clearTimeout(marketSearchTimer);
      marketSearchTimer = setTimeout(() => {
        void attempt(async () => {
          const market = await window.localPi!.packageSearch(query);
          set({ market, marketLoading: false });
          // 封面异步补齐：不阻塞搜索结果，失败静默（卡片回退首字母头像）。
          void window.localPi!.packageCovers(market.map((p) => p.name))
            .then((covers) => set({ covers: { ...get().covers, ...covers } }))
            .catch(() => undefined);
          return market;
        }).then((ok) => { if (ok === undefined) set({ marketLoading: false }); });
      }, 350);
    },
    installPackage: (spec) => {
      if (get().packageBusy) return;
      set({ packageBusy: spec });
      void attempt(async () => {
        const output = await window.localPi!.packageInstall(spec, 'install');
        pushNotification({ kind: 'success', title: `已安装 ${spec}`, body: output || undefined, time: '刚刚' });
        get().loadPackages(); get().scanResources();
      }).finally(() => set({ packageBusy: undefined }));
    },
    removePackage: (spec) => {
      if (get().packageBusy) return;
      set({ packageBusy: spec });
      void attempt(async () => {
        const output = await window.localPi!.packageInstall(spec, 'remove');
        pushNotification({ kind: 'info', title: `已移除 ${spec}`, body: output || undefined, time: '刚刚' });
        get().loadPackages(); get().scanResources();
      }).finally(() => set({ packageBusy: undefined }));
    },
    registerPackage: (spec) => {
      if (get().packageBusy) return;
      set({ packageBusy: spec });
      void attempt(async () => {
        await window.localPi!.packageRegister(spec);
        pushNotification({ kind: 'success', title: `已注册 ${spec}`, body: '新任务的运行时会在启动时加载。', time: '刚刚' });
        get().loadPackages(); get().scanResources();
      }).finally(() => set({ packageBusy: undefined }));
    },

    savePaths: () => {
      const state = get();
      if (state.runs.length > 0) {
        pushNotice('修改前请先断开所有桌面会话。');
        return;
      }
      void attempt(async () => {
        const environment = (await window.localPi!.configure({
          runtime:state.paths.runtime,
          executable: state.paths.runtime==='custom' ? state.paths.executable || undefined : undefined,
          agentDir: state.paths.agentDir || undefined,
          sessionDirs: state.paths.sessionDirs.split('\n').map((s) => s.trim()).filter(Boolean),
        })) as PiEnvironment;
        set({ env: environment });
        await reloadSessions();
        pushNotification({ kind: 'success', title: '连接配置已保存', time: '刚刚' });
        return environment;
      });
    },
    setPaths: (patch) => set({ paths: { ...get().paths, ...patch } }),
    upgradeLocalPi: async () => {
      const zh = get().lang === 'zh';
      set({ packageBusy: 'upgradeLocalPi' });
      try {
        const res = (await window.localPi!.upgradeLocalPi()) as { exitCode: number; stdout: string; stderr: string };
        const env = (await window.localPi!.refreshEnvironment()) as PiEnvironment;
        set({ env });
        if (res.exitCode === 0) {
          pushNotification({ kind: 'success', title: zh ? `本地 pi 已升级到 ${env.systemVersion ?? '最新'}` : `Local pi upgraded to ${env.systemVersion ?? 'latest'}`, time: '刚刚' });
        } else {
          pushNotification({ kind: 'error', title: zh ? '本地 pi 升级失败' : 'Local pi upgrade failed', body: res.stderr || res.stdout || `exit ${res.exitCode}`, time: '刚刚' });
        }
      } catch (e) {
        pushNotification({ kind: 'error', title: zh ? '本地 pi 升级失败' : 'Local pi upgrade failed', body: String((e as Error).message ?? e), time: '刚刚' });
      } finally {
        set({ packageBusy: undefined });
      }
    },
    disconnectRun: (key) => {
      // 断开 = 终止 pi 进程，子代理不可恢复。当前会话能精确判定就报数量；其他会话的
      // history 不在 store 里（无从判定数量），但这条路径的后果不可逆，不能因为没有
      // 数据就完全放行，退化为通用确认。
      const live = key === get().selectedKey ? get().liveSubagentCount() : -1;
      if (live !== 0 && !window.confirm(live > 0
        ? `该会话还有 ${live} 个子代理正在工作。断开会话会终止它们且无法恢复，确定继续吗？`
        : '断开会话会终止该任务的 pi 进程；若其中有子代理在运行，将一并结束且无法恢复。确定继续吗？')) return;
      void attempt(() => window.localPi!.close(key));
    },

    notify: (n) => pushNotification(n),
  };
});

/**
 * 导航历史记录器：任何视图/会话切换（用户点击、程序化兜底跳转）都入栈，
 * 相邻重复去重、上限 50。navPlayback 置位期间（前进/后退回放）不记录，
 * 否则回放会截断前进分支。与 ZCode 只在“用户主动选择”处 push 等价，
 * 因为这里的入口动作本来就全部源自用户操作。
 */
usePiStore.subscribe((state, prev) => {
  if (state.view !== prev.view || state.selectedKey !== prev.selectedKey || state.draftCwd !== prev.draftCwd) ++composerNavigation;
  if (navPlayback) return;
  if (state.view === prev.view && state.selectedKey === prev.selectedKey) return;
  const entry: NavEntry = state.view === 'chat' && state.selectedKey ? { view: 'chat', key: state.selectedKey } : { view: state.view };
  const next = pushNavEntry(state.navHistory, entry);
  if (next !== state.navHistory) usePiStore.setState({ navHistory: next });
});

export function canNavBack(state: PiReplicaState): boolean {
  return navCanGoBack(state.navHistory);
}

export function canNavForward(state: PiReplicaState): boolean {
  return navCanGoForward(state.navHistory);
}

/**
 * 自动化乐观气泡的可见文本：会话建立前显示在临时聊天面（selectedKey 为空），
 * 切到目标会话后一直显示到真实消息回显进历史（hasUserMessage）为止。
 * 用户中途切到别的会话则隐藏，不打扰。
 */
export function automationLaunchPrompt(
  state: { automationLaunch?: { prompt: string; sessionKey?: string }; selectedKey: string | null },
  hasUserMessage: boolean,
): string | undefined {
  const launch = state.automationLaunch;
  if (!launch || hasUserMessage) return undefined;
  return launch.sessionKey === undefined
    ? (state.selectedKey ? undefined : launch.prompt)
    : (state.selectedKey === launch.sessionKey ? launch.prompt : undefined);
}

// -- derived selectors (pure, exported for tests) -------------------------------

export function currentRunOf(state: PiReplicaStore): PiRun | undefined {
  return state.runs.find((r) => r.key === state.selectedKey);
}

export function currentSessionOf(state: PiReplicaStore): PiSession | undefined {
  // run 关闭后 historyKey 别名消失，用最近解析缓存找回真实链尾文件（标题/cwd 归属，F-1）。
  return state.sessions.find((s) => s.key === (currentRun(state)?.historyKey ?? resolvedHistoryKeys.get(state.selectedKey ?? '') ?? state.selectedKey));
}

export function sessionTitleOf(state: PiReplicaStore): string {
  const run = currentRunOf(state);
  if (run) return state.titles[run.key] ?? state.renames[run.key] ?? currentSessionOf(state)?.name ?? state.pendingPrompt ?? '新桌面会话';
  const session = currentSessionOf(state);
  return session ? state.renames[session.key] ?? session.name : state.automationLaunch?.name ?? '';
}

export function cwdOf(state: PiReplicaStore): string | undefined {
  return currentRunOf(state)?.cwd ?? currentSessionOf(state)?.cwd;
}

// dev 调试出口：CDP/控制台可直接读 store 快照（生产构建为 no-op）。
if (typeof window !== 'undefined' && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) (window as unknown as Record<string, unknown>).__piStore = usePiStore;
// 全模式调试把手：__store 在打包版也可用（answerDialog 的同店校验、CDP 注入对话框实测交互）。
if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__store = usePiStore;
