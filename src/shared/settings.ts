import type { DesktopProject, ProjectUpdate, WorktreeInput } from './projects';
import type { AccessMode } from './access-mode';
import type { OrchestratorPair } from './orchestrator';
import type { ThinkingLevel } from './composer';
export type ResourceKind = 'instructions' | 'skills' | 'prompts' | 'extensions' | 'subagents';
export type ShortcutAction = 'search' | 'newSession' | 'settings' | 'workbench' | 'sidebar' | 'stop' | 'refreshSession';
/** 新建任务页底部的固定 agent 快捷入口：点击预填提示词，可直接绑定一个 pi skill。
 *  2026-12-12 去掉「闲时任务」：它只是预填一句“慢慢做”的提示词，并不排队/延后执行，容易让人
 *  误以为有调度能力；真正的定时/延后执行走「自动化」（desktop_schedule）。 */
export interface AgentPreset { id: string; label: string; icon: string; /** 绑定的技能名（对应 ~/.pi/agent/skills 下的技能）。 */ skill?: string; prompt: string }
export const DEFAULT_AGENT_PRESETS: AgentPreset[] = [
  { id: 'weekly-report', label: '周报总结', icon: 'file', prompt: '总结本周工作，生成一份周报：浏览本周的会话记录和 git 提交，按项目归纳进展、遇到的问题和下周计划，输出 Markdown 周报。' },
  { id: 'fix-error', label: '报错修复', icon: 'warning', prompt: '排查并修复当前项目的报错：先复现并定位根因，给出最小修复，补上回归测试后运行验证。' },
  { id: 'ppt', label: 'PPT 制作', icon: 'panel', prompt: '帮我制作一份 PPT：主题和内容由我补充，先给出结构大纲，确认后再产出，风格默认科技感、深色背景。' },
];
export interface DesktopPreferences {
  behavior: 'steer' | 'followUp';
  permission: AccessMode;
  shortcuts: Record<ShortcutAction, string>;
  projects: DesktopProject[];
  hiddenProjects?: string[];
  /** Desktop-only 每会话访问模式记忆：同一 session 重进后恢复上次选择。 */
  sessionAccessModes?: Record<string, AccessMode>;
  /** Desktop-only display names per session key; the CLI files stay untouched. */
  sessionRenames?: Record<string, string>;
  /** 定时扫描最近打开过的工作区，将已完成、未置顶且超过保留期的任务自动归档。 */
  autoArchive?: boolean;
  /** 归档保留时长（天）：任务最后更新时间早于该时长才进入自动归档候选。 */
  archiveRetentionDays?: number;
  /** 自动删除超期归档任务（永久删除，不进废纸篓）；默认关闭。 */
  autoDeleteArchived?: boolean;
  /** 归档任务自动删除保留时长（天）：归档时间早于该时长才进入自动删除候选。 */
  autoDeleteArchivedDays?: number;
  /** 用户在输入框选择的思考等级，跨会话固化。 */
  defaultThinkingLevel?: ThinkingLevel;
  orchestratorPair?: OrchestratorPair;
  orchestratorProjectPairs?: Record<string, OrchestratorPair>;
  /** 新任务输入框按 home:${cwd} 记忆编排模式。 */
  orchestratorDraftModes?: Record<string, boolean>;
  /** 已开启编排的会话按 session fileKey 记忆（后端自管；重启后重挂当前生效配对）。 */
  sessionOrchestrator?: Record<string, boolean>;
  /** 固定 agent 快捷入口；缺省用 DEFAULT_AGENT_PRESETS。 */
  agentPresets?: AgentPreset[];
  /** 顶栏「打开方式」记住的外部应用 id（externalApps() 白名单之一）。 */
  openWithApp?: string;
  /** 自动项目记忆总结与召回（Desktop 记忆衔接层）。 */
  memoryAssist?: boolean;
  /** 优先把未显式指定 agent 的子代理任务交给本地 Antigravity CLI（ACP）；失败自动回退 Pi 子代理。 */
  agySubagents?: boolean;
  /** 已从子代理目录清理掉的记录：child id（callId:index，0.1.17 起）与旧版整 callId（≤0.1.16）混存，渲染过滤按 id 与 callId 双匹配（按会话持久化，重装/清偏好后恢复显示）。 */
  subagentDismissed?: Record<string, string[]>;
}
export const ARCHIVE_RETENTION_DAYS = [7, 30, 90] as const;
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;
export const AUTO_DELETE_ARCHIVED_DAYS = [7, 30, 90, 180, 365] as const;
export const DEFAULT_AUTO_DELETE_ARCHIVED_DAYS = 30;
export const DEFAULT_SHORTCUTS: Record<ShortcutAction, string> = { search: 'Mod+K', newSession: 'Mod+Shift+N', settings: 'Mod+,', workbench: 'Mod+Shift+R', sidebar: 'Mod+B', stop: 'Mod+Shift+X', refreshSession: 'Mod+Shift+U' };
export interface EditableResource {
  id: string; name: string; path: string; scope: 'user' | 'project'; kind: ResourceKind;
  status: string; detail: string; editable: boolean;
}
export interface ResourceDocument { id: string; text: string; revision: string }
export interface McpServerRow { id: string; name: string; scope: 'user' | 'project'; transport: string; target: string; enabled: boolean; path: string; revision: string; /** Import source (claude-code/cursor/…) when the server came from mcp.json `imports`, not direct mcpServers. */ source?: string }
export interface SettingsSnapshot {
  preferences: DesktopPreferences;
  ai: { defaultProvider: string; defaultModel: string; defaultThinkingLevel: string; autoCompact: boolean; retry: boolean; codemode: boolean; revision: string };
  resources: EditableResource[];
  mcp: McpServerRow[];
  mcpRevisions: Record<string, string>;
  diagnostics: string[];
  projects: Array<{ path: string; name: string; registered: boolean; exists: boolean; sessions: number }>;
  /** Desktop 每次连接经 -e 装载的内置扩展（存在的文件）。 */
  loadedExtensions: string[];
}
export type DesktopSettingsPatch = Partial<Pick<DesktopPreferences, 'behavior' | 'permission' | 'shortcuts' | 'sessionRenames' | 'sessionAccessModes' | 'autoArchive' | 'archiveRetentionDays' | 'autoDeleteArchived' | 'autoDeleteArchivedDays' | 'defaultThinkingLevel' | 'openWithApp' | 'memoryAssist' | 'agySubagents' | 'subagentDismissed' | 'orchestratorDraftModes'>> & {
  /** null 显式删除配对。 */
  orchestratorPair?: OrchestratorPair | null;
  orchestratorProjectPair?: { cwd: string; pair: OrchestratorPair | null };
};
export interface SettingsApi {
  settingsSnapshot(cwd?: string): Promise<SettingsSnapshot>;
  readDesktopPreferences(): Promise<DesktopPreferences>;
  saveDesktopSettings(patch: DesktopSettingsPatch): Promise<void>;
  saveAiSettings(value: SettingsSnapshot['ai']): Promise<void>;
  /** 开关 Codemode：写 pi settings.json 的 defaultTools（+codemode），新会话生效。 */
  setCodemode(enabled: boolean): Promise<void>;
  resourceRead(id: string, cwd?: string): Promise<ResourceDocument>;
  resourceSave(input: { id: string; text: string; revision: string; cwd?: string }): Promise<void>;
  resourceCreate(input: { kind: ResourceKind; scope: 'user' | 'project'; name: string; text: string; cwd?: string }): Promise<void>;
  resourceToggle(id: string, enabled: boolean, cwd?: string): Promise<void>;
  revealResource(id: string, cwd?: string): Promise<void>;
  mcpSave(input: { name: string; scope: 'user' | 'project'; config?: string; enabled?: boolean; remove?: boolean; revision: string; cwd?: string; /** 导入服务传 source：启停写入本作用域 mcp.json 的 disabledServers 覆盖层，不改原工具文件。 */ source?: string }): Promise<void>;
  mcpTest(id: string, cwd?: string): Promise<{ tools: string[] }>;
  mcpConfig(id: string, cwd?: string): Promise<string>;
  projectSave(value: ProjectUpdate): Promise<void>;
  projectReveal(cwd: string): Promise<void>;
  projectWorktree(value: WorktreeInput): Promise<DesktopProject>;
  projectArchive(cwd: string): Promise<string[]>;
  importSession(): Promise<{ key: string; duplicate: boolean } | null>;
  runSubagent(id: string, cwd: string, task: string, parentKey?: string): Promise<import('./pi').PiRun>;
}
/** 老配置持久化的 shortcuts 缺少新增动作键（升级场景）：合并默认值，
 * 显式绑定优先。热键匹配与快捷键面板共用，缺键不再让面板崩溃或热键失效。 */
export function resolveShortcutBindings(preferences?: Partial<Record<ShortcutAction, string>> | null): Record<ShortcutAction, string> {
  return { ...DEFAULT_SHORTCUTS, ...(preferences ?? {}) };
}

export function shortcutMatches(event: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }, binding: string): boolean {
  const parts = binding.toLowerCase().split('+'), key = parts.pop();
  return event.key.toLowerCase() === key && (event.metaKey || event.ctrlKey) === parts.includes('mod') && event.shiftKey === parts.includes('shift') && event.altKey === parts.includes('alt');
}
export function validShortcut(value: string): boolean { return /^Mod\+(?:Shift\+)?(?:Alt\+)?(?:[A-Za-z0-9,./]|F(?:[1-9]|1[0-2]))$/.test(value); }
