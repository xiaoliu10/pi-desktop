import type { PiCommand } from './pi';

/**
 * 斜杠输入在「计划模式 / 编排模式」下的分类。
 *
 * pi 内核（AgentSession.prompt）对斜杠输入有两条根本不同的路径：
 * - 技能（/skill:name）与 prompt 模板：纯文本展开，展开后走正常 prompt 回合，
 *   对编排状态机完全透明，等价于用户直接粘贴了展开后的文本。
 * - 扩展命令（pi.registerCommand）：handler 立即执行并自行管理回合（如 pi-goal-x
 *   的 /goal 经 sendUserMessage 起引导式起草回合），内核回 disposition='handled'。
 *
 * 编排模式的处理（R-collab-08，2026-12-11 修订）：
 * - 扩展命令**放行但编排被动**：backend 对扩展命令跳过 machine.begin()/applyRole，
 *   命令自己驱动回合，编排不认领（无 taskId → advanceOrchestrator 直接 return）。
 *   旧设计（begin 先于 disposition）会让不产生回合的命令把任务挂在 planning 永久
 *   等待——跳过 begin 后挂死条件不存在。
 * - 编排任务运行中拒绝扩展命令：会以 steer 插入执行者回合，破坏任务流。
 * - 计划模式：扩展命令仍拒绝（只读研究的契约不变）。
 */
export type SlashInputKind =
  | 'plain'
  | 'text-expansion'
  | 'extension-command'
  | 'unknown-command';

export interface SlashInputDecision {
  kind: SlashInputKind;
  /** 不带前导 / 的命令名（首个空白前的完整 token，技能形如 skill:name）。 */
  commandName?: string;
}

/** 取斜杠输入的命令名（不含前导 /，保留 skill:name 的冒号形态）。 */
export function slashCommandName(text: string): string | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('/')) return undefined;
  return trimmed.slice(1).split(/\s+/)[0] || undefined;
}

/**
 * 纯函数分类，数据驱动：只信运行时 get_commands 回报的 source，不维护硬编码白名单。
 * - source 为 skill / prompt：内核只做文本展开 → text-expansion。
 * - source 为 extension：扩展自管回合 → extension-command（编排 idle 放行/被动，
 *   编排运行中拒绝；计划模式拒绝）。
 * - 命令表查不到：unknown-command，Desktop 不越权裁决，原文透传内核按普通文本处理
 *   （编排下等同普通输入 → 正常 begin 任务）。
 */
export function classifySlashInput(
  text: string,
  commands: ReadonlyArray<PiCommand>,
): SlashInputDecision {
  const commandName = slashCommandName(text);
  if (!commandName) return { kind: 'plain' };
  const match = commands.find((c) => c.name === commandName);
  if (!match) return { kind: 'unknown-command', commandName };
  if (match.source === 'skill' || match.source === 'prompt') {
    return { kind: 'text-expansion', commandName };
  }
  return { kind: 'extension-command', commandName };
}

/**
 * 编排会话的斜杠菜单：任务运行中只展示文本展开类命令（skill / prompt）——扩展命令
 * 会以 steer 插入执行者回合而被后端拒绝，不给出必然失败的选项；空闲时全部展示
 * （扩展命令走「编排被动」路径，可以正常使用，如 /goal）。非编排会话不过滤。
 */
export function visibleSlashCommands(
  commands: ReadonlyArray<PiCommand>,
  orchestratorActive: boolean,
  taskRunning: boolean,
): PiCommand[] {
  if (!orchestratorActive || !taskRunning) return [...commands];
  return commands.filter((c) => c.source === 'skill' || c.source === 'prompt');
}
