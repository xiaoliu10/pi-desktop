import type { PiCommand } from './pi';

/**
 * 斜杠输入在「编排 / 计划模式」下的分类。
 *
 * pi 内核（AgentSession.prompt）对斜杠输入有两条根本不同的路径：
 * - 技能（/skill:name）与 prompt 模板：纯文本展开，展开后走正常 prompt 回合，
 *   对编排状态机完全透明，等价于用户直接粘贴了展开后的文本。
 * - 扩展命令（pi.registerCommand）：handler 立即执行并自行管理回合，内核回
 *   disposition='handled'，正常回合不会启动——编排状态机已 begin 的任务会等不到
 *   任何回合而挂死，因此必须在 machine.begin() 之前拒绝。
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
 * - source 为 skill / prompt：内核只做文本展开 → text-expansion，编排/计划模式放行。
 * - source 为 extension：扩展自启动回合 → extension-command，编排/计划模式拒绝。
 * - 命令表查不到：unknown-command。pi 对未知斜杠不做拦截，最终按普通文本进入模型，
 *   Desktop 不越权替代内核裁决，按同口径放行。
 * - 命令存在但 source 缺失/来自更新版本的未知来源：fail-closed，按 extension-command 拒绝。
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
 * 编排会话可见的斜杠命令：保留渲染层本地拦截的内置命令，以及文本展开类
 * （skill / prompt）；过滤会自启动回合的扩展命令，避免用户点选后才收到报错。
 */
export function visibleSlashCommands(
  commands: ReadonlyArray<PiCommand>,
  orchestratorActive: boolean,
): PiCommand[] {
  if (!orchestratorActive) return [...commands];
  return commands.filter((c) => c.source === 'skill' || c.source === 'prompt');
}
