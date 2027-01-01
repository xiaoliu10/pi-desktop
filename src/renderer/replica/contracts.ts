/**
 * Frozen UI contracts for the replica phase (U01).
 *
 * Replica pages consume ONLY the prop interfaces below; all state lives in
 * the preview adapter (src/renderer/preview/adapter.ts). When phase 2 (pi
 * integration) replaces the adapter, these contracts stay: the real backend
 * implements the same callbacks with live data.
 *
 * Everything here is UI-state only — no model calls, no filesystem access,
 * no plugin execution. Demo data lives in ../preview/fixtures.ts.
 */

import type { ReactNode } from 'react';
import type { IconName } from './Icons';
import type { PiImage } from '../../shared/composer';
import type { PiRetryGroup } from '../../shared/pi';
export type { PiImage };

// ---------------------------------------------------------------------------
// Navigation & sessions (U02)
// ---------------------------------------------------------------------------

export type SessionSource = 'desktop' | 'pi-cli';

export interface SessionNavItem {
  id: string;
  title: string;
  updatedAt: number;
  /** pi-cli sessions are read-only observations with a sync time. */
  source: SessionSource;
  /** For pi-cli: ISO time of last observed disk sync (demo string). */
  syncedAt?: string;
  /** For pi-cli: whether "continue in Desktop" hand-off is offered. */
  canContinue?: boolean;
  /** Demo state flag shown in the row (e.g. "running" dot in reference). */
  busy?: boolean;
  /** 会话有阻塞交互等待用户处理（ZCode TaskInteractionBadge 语义）：userInput=待回答问题，permission=待确认权限。 */
  needsConfirm?: 'userInput' | 'permission';
  needsConfirmCount?: number;
  pinned?: boolean;
  /** Working directory of the session (context menu: copy path). */
  cwd?: string;
  /** Session file on disk (context menu: reveal in Finder). */
  path?: string;
}

export interface ProjectNavItem {
  pinned?: boolean;
  section?: string;
  id: string;
  name: string;
  path: string;
  sessions: SessionNavItem[];
  expanded: boolean;
  /** True when no sessions exist yet (renders the empty hint row). */
  emptyHint?: boolean;
}

export interface SidebarProps {
  onAddProject?: () => void;
  addingProject?: boolean;
  onOpenSearch?: () => void;
  onOpenAutomations?: () => void;
  onToggleSessionMap?: () => void;
  sessionMapOpen?: boolean;
  sessionMapLabel?: string;
  shortcutHints?: { newSession: string; search: string };
  searchOpen?: boolean;

  projects: ProjectNavItem[];
  projectMenu?: (project: ProjectNavItem) => ReactNode;
  /** Sessions not associated with a project (temporary chats). */
  temporarySessions: SessionNavItem[];
  activeSessionId: string | null;
  collapsed: boolean;
  version: string;
  /** 有新版本时的绿色下载标（方向符号右侧）；undefined = 无更新不渲染。 */
  updateBadge?: { version: string; title: string };
  onOpenUpdate?: () => void;
  labels: SidebarLabels;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onToggleProject: (id: string) => void;
  onToggleCollapse: () => void;
  onOpenSettings: () => void;
  /** 已废弃：插件市场入口移至设置菜单，Sidebar 不再渲染该按钮。 */
  onOpenPlugins?: () => void;
  onToggleNotifications: () => void;
  /** Rename a session's desktop display name (Electron has no window.prompt). */
  onRenameSession?: (id: string, name: string) => void;
  onArchiveSession?: (id: string) => void;
  /** 会话右键「刷新会话」：强制重读该会话历史（可传非当前会话，内部先切换）。 */
  onRefreshSession?: (id: string) => void;
  onOpenArchive?: () => void;
  archivedCount?: number;
  notificationsCount?: number;
  activeOverlay?: 'plugins' | 'settings' | 'notifications' | 'automations' | null;
  /** 前进/后退导航（ZCode 顶栏按钮复刻）；preview 不传则不渲染。 */
  onNavBack?: () => void;
  onNavForward?: () => void;
  canNavBack?: boolean;
  canNavForward?: boolean;
  navLabels?: { back: string; forward: string };
}

export interface SidebarLabels {
  sessions: string;
  projects: string;
  noChats: string;
  newSession: string;
  search: string;
  settings: string;
  plugins: string;
  notifications: string;
  readOnlyBadge: string;
  continueHere: string;
  /** Toggle shown when a project has more sessions than the visible limit. */
  showAllSessions?: string;
  collapseSessions?: string;
}

export interface TopBarProps {
  title: string;
  labels: TopBarLabels;
  /** 侧栏折叠时渲染左上「展开侧边栏」按钮。放在 TopBar 内是因为按钮天然命中
   * .pi-topbar button 的 no-drag 豁免——折叠态浮动窄条（absolute+z-index）会被
   * TopBar 的 app-region:drag 原生层吞掉点击（macOS 无视 CSS z-index）。 */
  onExpandSidebar?: () => void;
  onNewSession: () => void;
  onOpenSearch: () => void;
  onToggleSessionMap?: () => void;
  sessionMapOpen?: boolean;
  onToggleWorkbench: () => void;
  workbenchOpen: boolean;
  /** 内置终端切换（pi 集成传入；demo 预览不传则不渲染）。 */
  onToggleTerminal?: () => void;
  terminalOpen?: boolean;
  /** 顶栏「打开方式」分割按钮插槽（pi 集成传入；demo 预览不传）。 */
  openWith?: ReactNode;
  sidecar?: { open: boolean; onToggle: () => void; title: string; /** 副驾会话有挂起的权限/提问对话框（面板关着也提示） */ attention?: boolean };
}

export interface TopBarLabels {
  newSession: string;
  search: string;
  workbench: string;
  terminal?: string;
  sessionMap?: string;
}

// ---------------------------------------------------------------------------
// Composer (U03)
// ---------------------------------------------------------------------------

export type AgentMode = 'agent' | 'plan' | 'goal';
export type PermissionChoice = 'ask' | 'autoedit' | 'full';
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high';

export interface ModelGroup {
  provider: string;
  models: ModelOption[];
}

export interface ModelOption {
  id: string;
  name: string;
  detail?: string;
}

/** 目录里的图像（文生图）模型，provider/model 联合键定位。 */
export interface ImageGenModelOption {
  key: string;
  provider: string;
  providerName: string;
  name: string;
}

/** 一次直连生图的结果卡片（本地产物，不入会话历史）。 */
export interface ImageGenCardData {
  id: string;
  prompt: string;
  model: string;
  images: { mime: string; data: string }[];
  at: number;
}

export interface SlashCommand {
  name: string;
  description: string;
}

export interface ComposerProps {
  draftText?: string;
  /** 草稿归属键（会话 key / home:cwd）：防抖回调携带，路由层据此写回正确归属。 */
  draftOwnerKey?: string | null;
  onDraftChange?: (text: string, ownerKey?: string | null) => void;
  preparing?: boolean;
  hasAttachments?: boolean;
  onPaste?: import('react').ClipboardEventHandler<HTMLTextAreaElement>;
  /** Null on the home screen = "ask anything" placeholder variant. */
  sessionActive: boolean;
  modelId: string;
  /** 模型值徽标（如「项目默认」）：显示当前模型来源，只读展示，不参与交互。 */
  modelBadge?: string;
  modelGroups: ModelGroup[];
  reasoning: ReasoningLevel;
  agentMode: AgentMode;
  permissionMode: PermissionChoice;
  slashCommands: SlashCommand[];
  /** 斜杠补全面板打开且命令列表为空时触发一次（迟加载/初次拉取失败自愈）。 */
  onSlashCommandsEmpty?: () => void;
  files: string[];
  running: boolean;
  /** 在途但 run 尚未 running：未确认的乐观发送 / 自动化启动空窗。工作条亮起即停止键可用。 */
  sending?: boolean;
  queued: number;
  queue?: {text: string; behavior: 'steer' | 'followUp'; images?: PiImage[]}[];
  /** Model chosen while running: shown with a "待生效" marker until applied. */
  pendingModelId?: string;
  /** Queue row actions (production only): steer-now / recall-into-composer / remove. */
  onQueueNow?: (index: number) => void;
  onQueueEdit?: (index: number, text: string) => void;
  /** ZCode-style edit: pull the queued prompt's text + image attachments back into the
   *  composer so the user can change both, then re-send. Replaces inline text editing. */
  onQueueRecall?: (index: number) => void;
  onQueueRemove?: (index: number) => void;
  demo: boolean;
  labels: ComposerLabels;
  /**
   * Production slot: when provided, rendered in the toolbar's left group
   * instead of the demo Agent/permission pills (e.g. pi 访问模式选择；
   * 输入策略在设置页配置，不再放在输入框).
   */
  leftSlot?: ReactNode;
  addSlot?: ReactNode;
  headerSlot?: ReactNode;
  contextSlot?: ReactNode;
  reasoningSlot?: ReactNode;
  /** Rendered in the toolbar's right group, before the model pill (e.g. context ring). */
  statusSlot?: ReactNode;
  modelDisabled?: boolean;
  /**
   * Hides the reasoning-level chip. Production pi RPC does not expose a
   * reasoning switch, so the desktop passes true rather than render a
   * control that cannot change anything.
   */
  hideReasoning?: boolean;
  onSend: (text: string) => void;
  /** 已发送消息历史（↑/↓ recall，ZCode 同款）；空数组时方向键不接管。
   *  条目为富结构：text + 全部附件（图片/文件/文档/技能），recall 原样还原。 */
  promptHistory?: readonly (string | { text: string; items: readonly Omit<import('../../shared/composer').ContextItem, 'id'>[] })[];
  /** 历史 recall 的整份还原（文字+附件）：生产侧经 store 原子替换，防与本地编辑串写。
   *  phase='enter' 时调用方应快照当前未发草稿，'exit' 时还原并返回要显示的文字。 */
  onRestoreHistoryEntry?: (text: string, items: readonly Omit<import('../../shared/composer').ContextItem, 'id'>[], phase: 'enter' | 'browse' | 'exit') => { text: string } | void;
  /** 图像模型目录（空 = 运行时不支持，菜单不出「图像生成」区块）。 */
  imageModels?: ImageGenModelOption[];
  /** 当前生图目标（ImageGenModelOption.key）；置位后输入框进入生图模式。 */
  imageTarget?: string | null;
  onPickImageModel?: (key: string | null) => void;
  onRefreshModels?: () => void;
  /** 生图模式的发送：完成（卡片已入时间线）resolve；失败 reject（错误已由父层提示）。 */
  onImageGenerate?: (prompt: string) => Promise<void>;
  onStop: () => void;
  onPickModel: (id: string) => void;
  onPickReasoning: (level: ReasoningLevel) => void;
  onPickAgentMode: (mode: AgentMode) => void;
  onPickPermission: (mode: PermissionChoice) => void;
  /** 右侧动作区额外插槽（语音输入按钮）。 */
  voiceSlot?: React.ReactNode | ((appendTranscript: (text: string) => void) => React.ReactNode);
}

export interface ComposerLabels {
  placeholderSession: string;
  placeholderHome: string;
  /** 生图模式占位符与菜单区块文案（缺省走中文兜底）。 */
  placeholderImage?: string;
  imageGen?: string;
  refreshModels?: string;
  imageGenBusy?: string;
  imageGenCaption?: string;
  send: string;
  stop: string;
  queued: string;
  queueNow?: string;
  queueEdit?: string;
  queueRemove?: string;
  pendingSwitch?: string;
  agentMode: string;
  modeAgent: string;
  modePlan: string;
  modeGoal: string;
  permissionAsk: string;
  permissionAutoedit: string;
  permissionFull: string;
  model: string;
  reasoning: string;
  reasoningOff: string;
  reasoningLow: string;
  reasoningMedium: string;
  reasoningHigh: string;
  attachDisabled: string;
  /** 语音输入按钮（云端转写）三态文案。 */
  voiceStart?: string;
  voiceStop?: string;
  voiceTranscribing?: string;
  voiceNotConfigured?: string;
  slashCommands: string;
  atFiles: string;
  demoBadge: string;
  commandsEmpty: string;
  filesEmpty: string;
}

// ---------------------------------------------------------------------------
// Conversation (U03)
// ---------------------------------------------------------------------------

export interface ToolPart {
  /** Plugin-owned structured result; rendered only by a matching adapter. */
  resultDetails?: unknown;
  resultDetailsFinal?: boolean;
  kind: 'tool';
  id: string;
  tool: string;
  summary: string;
  status: 'done' | 'error' | 'running';
  callId?: string;
  phase?: 'call' | 'progress' | 'result';
  argumentsText?: string;
  /** Expandable detail lines (command output, file excerpt…). */
  detailLines?: string[];
  /** Demo diff attached to edit tools. */
  diff?: DemoFileDiff;
}

export interface ErrorPart {
  kind: 'error';
  id: string;
  message: string;
  /** Sanitized model/provider and runtime diagnostics, never the request payload. */
  context?: string;
  details?: string;
  missingCause?: boolean;
  groupKey?: string;
  /** Only model-request failures may be hidden after a successful retry. */
  source?: 'model';
  occurrences?: { id: string; details: string; missingCause?: boolean }[];
}

export interface ModelRetryState {
  attempt: number;
  max: number;
  error?: string;
  retryAt?: number;
  phase?: 'waiting' | 'requesting' | 'streaming';
}

export interface NoticePart {
  kind: 'notice';
  id: string;
  text: string;
  /** 压缩等里程碑记录：加黑加图标，按时间线位置醒目展示（用户实测反馈）。 */
  strong?: boolean;
}

/**
 * 内核展开 /skill: 后注入的 <skill>…</skill> 全文：给模型的上下文，人不需要通读。
 * 从用户消息正文剥离后独立渲染为折叠块——正文（用户真实指令）保持默认可见。
 */
export interface SkillPart {
  kind: 'skill';
  id: string;
  /** 技能名（从 <skill name="…"> 提取），用于折叠标题。 */
  name?: string;
  /** 技能全文（原样保留，未截断）。 */
  text: string;
}

export type MessagePart =
  | { kind: 'image'; id: string; data: string; mimeType: string }
  | { kind: 'text'; id: string; text: string }
  | { kind: 'thinking'; id: string; text: string; durationMs?: number; /** 子代理详情「省略思考」块的按需加载寻址（entryId+块下标）；仅省略占位块携带。 */ thinkingRef?: { entryId: string; blockIndex: number } }
  | ToolPart
  | ErrorPart
  | NoticePart
  | SkillPart;

export interface ChatMessage {
  /** 已验证来源的内部交接，仅供时间线投影。 */
  orchestrator?: import('./chat/orchestrator-continuation').OrchestratorContinuation;
  /** Terminal model outcome, distinct from tool results and partial streamed output. */
  modelOutcome?: 'success' | 'error' | 'aborted' | 'streaming';
  timestamp?: number;
  id: string;
  role: 'user' | 'assistant';
  parts: MessagePart[];
  /** Simulated runs are explicitly labeled in the UI. */
  simulated?: boolean;
  /** 内核注入的「元消息」（技能全文 / goal 确认协议）：渲染层折叠为一行摘要，正文可展开。 */
  meta?: 'skill' | 'protocol';
  model?: string;
}

export interface ChatViewProps {
  /** A new local send forces bottom once; subsequent manual scroll pauses following. */
  scrollRequest?: string;
  onOpenToolFile?: (part: ToolPart) => void;
  onOpenFile?: (path: string, line?: number) => void;
  /** Re-read persisted conversation without resending a prompt or restarting the run. */
  onRefreshProcess?: () => Promise<boolean>;
  runTiming?: { startedAt: number; endedAt?: number };
  messages: ChatMessage[];
  /** 会话身份（selectedKey）：变化即切换到另一会话——视口贴底到最新消息并重置跟随
   *  （followingRef）。同 key 的内容增长/历史刷新（refreshConversation）不触发本 effect，
   *  用户正在顶部读历史时不会被贴底打断。keep-alive 同实例下没有别的信号能区分
   *  「同一会话内容增长」与「换了一整个会话」。 */
  conversationKey?: string | null;
  running: boolean;
  queued: number;
  queue?: {text: string; behavior: 'steer' | 'followUp'; images?: PiImage[]}[];
  /** True from send click until pi acknowledges the prompt: shows the optimistic
   * user bubble + working spinner immediately instead of waiting for RPC events. */
  sending?: boolean;
  /** The prompt text sent but not yet echoed by pi (rendered optimistically). */
  sendingText?: string;
  /** 「立即」插入当前任务的乐观气泡文本：点击即显示，不等 pi 边界分发。 */
  /** 「立即」插入的乐观 steer 气泡文本。 */
  steeringText?: string;
  /** 乐观 steer 气泡附带的图片（pi 的 queue_update 不回传图片，从队列项快照带过来）。 */
  steeringImages?: PiImage[];
  /** Client-side send timestamp: the working-row timer counts from here, before pi's own timing starts. */
  sendingAt?: number;
  /** Ongoing model auto-retry (pi auto_retry_start…auto_retry_end): the working bar shows
   *  "正在重试请求（第 N/M 次）" so a silent timeout-retry window never looks frozen. */
  retrying?: ModelRetryState | null;
  /** Authoritative Desktop budget; never inferred/reset from CLI retry events. */
  retryGroup?: PiRetryGroup;
  onStop?: () => void;
  stopping?: boolean;
  /** Model chosen while running: shown with a "待生效" marker until applied. */
  pendingModelId?: string;
  /** Queue row actions (production only): steer-now / inline edit / remove. */
  onQueueNow?: (index: number) => void;
  onQueueEdit?: (index: number, text: string) => void;
  onQueueRemove?: (index: number) => void;
  demo: boolean;
  labels: ChatLabels;
  /** Anchor element ids per message for the nav rail + jump links. */
  onJumpToMessage: (id: string) => void;
  /** 会话内搜索定位：非空时滚到该 entry 对应的消息并清空（onJumpToMessage 也照旧触发）。 */
  pendingJump?: string | null;
  onJumpConsumed?: () => void;
  /** 会话地图点章节：请求把某条 user entry 设为 pendingJump（走与全文搜索同一条定位链路）。缺省时直接就地滚动。 */
  onJumpRequest?: (entryId: string) => void;
  /** 会话地图（大纲）：主进程 sessionOutline 聚合的 user 轮列表。open 时 ChatView 右侧展开。 */
  sessionMapOpen?: boolean;
  outline?: import('../../shared/pi').PiOutlineItem[];
  outlineLoading?: boolean;
  onCloseSessionMap?: () => void;
  /** 编辑并重发已发送的用户消息（fork 截断回该条目后重发）；缺省=仅复制不可编辑。 */
  onEditUserMessage?: (entryId: string, text: string) => void;
  /** 补拉更早一页历史（首屏 tail + 分页的用户入口）。缺省/加载中时按钮禁用。 */
  onLoadEarlier?: () => void;
  earlierLoading?: boolean;
  /** 完整历史条数（主进程 truncated.total）：按钮据此显示真实剩余量，不谎报。 */
  earlierTotal?: number;
  /** 下载已发送的图片附件：url（blob: 或 data:）+ 建议文件名；缺省=灯箱里不显示下载按钮。 */
  onDownloadImage?: (url: string, name: string) => void | Promise<void>;
  /** pi 正在压缩上下文（compaction_start…end）：工作条显示「正在压缩上下文」。 */
  compacting?: boolean;
  /** 发送被临时状态拒绝（压缩中/会话忙碌）：在对话流末尾显示错误卡，
   *  会话恢复后由 store 自动移除（不写全局错误横幅）。 */
  /** 手动关闭会话内错误卡（自动清除之外的兜底）。 */
  onDismissSendError?: () => void;
  /** 直连生图结果卡片：追加在时间线末尾（本地产物，不入会话历史）。 */
  imageCards?: ImageGenCardData[];
  orchestrator?: import('../../shared/orchestrator').OrchestratorTask;
}

export interface ChatLabels {
  you: string;
  assistant: string;
  simulatedRun: string;
  toolRunning: string;
  toolDone: string;
  toolError: string;
  details: string;
  queued: string;
  working: string;
  /** 已发送用户消息的 hover 动作（对齐 ZCode chat.message.copy/edit）。 */
  copyMessage: string;
  copied: string;
  editMessage: string;
  resend: string;
  cancel: string;
  /** 图片放大预览与下载（灯箱）。 */
  viewImage: string;
  downloadImage: string;
  close: string;
}

export interface DemoDiffLine {
  type: ' ' | '+' | '-';
  text: string;
  /** 行号：删行=旧文件行号，上下文/增行=新文件行号（pi 的 edit diff 与 git hunk 都能给出）。 */
  line?: number;
}

export interface DemoFileDiff {
  path: string;
  created: boolean;
  additions: number;
  deletions: number;
  lines: DemoDiffLine[];
}

// ---------------------------------------------------------------------------
// Workbench panel (U06)
// ---------------------------------------------------------------------------

export type WorkbenchTab = 'review' | 'files' | 'browser' | 'aux' | 'meeting' | 'home';

export interface DemoFileNode {
  path: string;
  /** Content shown when selected (demo excerpt). */
  excerpt: string[];
}

export interface WorkbenchProps {
  cwd?: string;
  fileLine?: number;
  note?: string;
  open: boolean;
  tab: WorkbenchTab;
  diffs: DemoFileDiff[];
  files: DemoFileNode[];
  selectedFile: string | null;
  demo: boolean;
  labels: WorkbenchLabels;
  /**
   * Production slot: the built-in browser panel (Electron <webview> based).
   * Rendered in a stable, keep-alive slot inside the panel — once mounted it
   * stays mounted (display:none) across tab switches and panel close so
   * opened pages are never reloaded. Preview passes nothing → demo empty state.
   */
  browserPanel?: ReactNode;
  /**
   * Production slot: the auxiliary chat panel (pi/SidecarPanel) for the open
   * session. Same keep-alive contract as browserPanel — once mounted it stays
   * mounted across tab switches so the conversation never resets. Absent when
   * no session is selected → the aux tab falls back to a hint empty state.
   */
  sidecarPanel?: ReactNode;
  /** 会议录音插槽：打开过一次后 keep-alive，切 tab/收起不销毁 MediaRecorder。 */
  meetingPanel?: ReactNode;
  onToggle: () => void;
  onSelectTab: (tab: WorkbenchTab) => void;
  onSelectFile: (path: string | null) => void;
  /** 选中文件为图片时的内嵌预览数据（base64）；缺省 = 非图片，走文本/二进制文案。 */
  image?: { mime: string; base64: string };
}

/** Labels for the built-in browser panel (pi/BrowserPanel). */
export interface BrowserLabels {
  newTab: string;
  closeTab: string;
  addressPlaceholder: string;
  go: string;
  back: string;
  forward: string;
  reload: string;
  stop: string;
  viewportSize: string;
  fitWindow: string;
  loadFailed: string;
  retry: string;
  emptyTitle: string;
  emptyHint: string;
  startHint: string;
  untitled: string;
  blockedProtocol: string;
  invalidUrl: string;
}

export interface WorkbenchLabels {
  review: string;
  files: string;
  browser: string;
  auxiliary: string;
  meeting: string;
  homeTitle: string;
  homeReview: string;
  homeFiles: string;
  homeBrowser: string;
  homeAuxiliary: string;
  homeMeeting: string;
  close: string;
  emptyReview: string;
  emptyReviewHint: string;
  emptyFiles: string;
  emptyFilesHint: string;
  emptyBrowser: string;
  emptyBrowserHint: string;
  created: string;
  selectFile: string;
}

// ---------------------------------------------------------------------------
// Plugins & marketplace (U04)
// ---------------------------------------------------------------------------

export type PluginStatus = 'attention' | 'updatable' | 'active' | 'off';
export type PluginScope = 'everywhere' | 'project';
export type PluginPermissionChip = 'edit' | 'read' | 'network' | 'spawn' | 'panel' | 'clipboard';

export interface PluginRowData {
  id: string;
  name: string;
  packageId: string;
  version: string;
  status: PluginStatus;
  scope: PluginScope;
  error?: string;
  /** Mono badge next to the name, e.g. "Local". */
  badge?: string;
  details: string[];
  latestVersion?: string;
  /** Optional primary action button (e.g. 注册 for unregistered pi packages); fires onTogglePlugin. */
  primaryAction?: string;
}

export interface MarketplaceCardData {
  id: string;
  name: string;
  verified: boolean;
  publisher: string;
  version: string;
  installs: number;
  description: string;
  permissions: PluginPermissionChip[];
  installedVersion?: string;
  /** Whether an update action is offered (installed + newer version). */
  updateAvailable?: boolean;
  published: boolean;
  tags: string[];
  /** 封面缩略图候选 URL（按序降级；为空回退首字母头像）。 */
  covers?: string[];
}

export interface PluginsPageProps {
  tab: 'installed' | 'marketplace';
  /** Hides the marketplace tab entirely (production: no marketplace backend). */
  hideMarketplace?: boolean;
  installed: PluginRowData[];
  marketplace: MarketplaceCardData[];
  search: string;
  marketplaceSource: string;
  marketplaceSources: string[];
  tag: string;
  tags: string[];
  updatesReady: number;
  demo: boolean;
  labels: PluginsLabels;
  /** 界面语言；重载按钮的过程文案用它。 */
  lang?: 'zh' | 'en';
  onSelectTab: (tab: 'installed' | 'marketplace') => void;
  onSearch: (query: string) => void;
  onSelectTag: (tag: string) => void;
  onSelectSource: (source: string) => void;
  onTogglePlugin: (id: string) => void;
  onUpdatePlugin: (id: string) => void;
  onInstallPlugin: (id: string) => void;
  onOpenMarketplace: () => void;
  onRefreshMarketplace: () => void;
  onApplyUpdates: () => void;
  /** 扩展统一管理：Desktop 内置扩展（-e 装载）路径列表，展示在已装列表末尾。 */
  builtinExtensions?: string[];
  /** 新建扩展（源码模板编辑器）。缺省时不展示入口。 */
  onCreateExtension?: () => void;
  /** 打开扩展源码编辑器（资源型行：packageId === 'extensions'）。 */
  onEditExtension?: (id: string) => void;
  /** 在访达中定位扩展文件。 */
  onRevealExtension?: (id: string) => void;
  /** 重扫 npm 包与 pi 资源。 */
  /** 返回 'failed' 时按钮显示失败态；其余完成态显示已重载。 */
  onReloadResources?: () => unknown;
}

export interface PluginsLabels {
  title: string;
  browseMarketplace: string;
  refreshMarketplace: string;
  installed: string;
  marketplace: string;
  searchInstalled: string;
  searchMarketplace: string;
  updatesReady: string;
  applyUpdates: string;
  needsAttention: string;
  updatesAvailable: string;
  active: string;
  turnedOff: string;
  details: string;
  update: string;
  install: string;
  installedCheck: string;
  everywhere: string;
  project: string;
  off: string;
  emptyInstalled: string;
  emptyInstalledHint: string;
  noResults: string;
  demoNote: string;
  permissionEdit: string;
  permissionRead: string;
  permissionNetwork: string;
  permissionSpawn: string;
  permissionPanel: string;
  permissionClipboard: string;
  notPublished: string;
  extensionMarketplace: string;
  allTag: string;
  newExtension: string;
  reloadResources: string;
  editSource: string;
  reveal: string;
  builtinTitle: string;
  builtinHint: string;
}

// ---------------------------------------------------------------------------
// Settings (U05)
// ---------------------------------------------------------------------------

export type SettingsNavId =
  | 'general' | 'ai' | 'memory' | 'shortcuts' | 'voice'
  | 'instructions' | 'models' | 'skills' | 'mcp' | 'extensions' | 'subagents'
  | 'workspace' | 'import' | 'projects' | 'archived' | 'usage' | 'info';

export interface SettingsNavSection {
  label: string;
  items: Array<{ id: SettingsNavId; label: string; icon: IconName }>;
}

export interface SettingRowData {
  id: string;
  title: string;
  description?: string;
  control:
    | { kind: 'select'; value: string; options: string[]; disabled?: boolean }
    | { kind: 'segmented'; value: string; options: string[] }
    | { kind: 'slider'; value: number; min: number; max: number; suffix: string; options?: string[] }
    | { kind: 'toggle'; value: boolean }
    | { kind: 'button'; label: string }
    | { kind: 'static'; text: string };
}

export interface SettingsSectionData {
  title: string;
  rows: SettingRowData[];
}

export interface ProviderCardData {
  auth?: "oauth" | "api_key" | "none";
  loginAvailable?: boolean;
  id: string;
  name: string;
  baseUrl: string;
  modelCount: number;
  isDefault: boolean;
  enabled: boolean;
  /** Where the provider definition comes from; 'auth' entries are read-only (pi sign-in),
   *  'models-store.json' entries are dynamically refreshed catalogs (OAuth logins like antigravity). */
  source: 'models.json' | 'models-store.json' | 'runtime' | 'auth';
  /** 来源扩展包名（provider 由扩展 registerProvider 注册时的徽标）。 */
  originExtension?: string;
  /** Model rows for the detail pane (id / display name / reasoning). */
  models: import("../../shared/pi").PiCatalogModel[];
}

export interface SettingsProps {
  page: SettingsNavId;
  query: string;
  theme: 'light' | 'dark';
  sections: SettingsSectionData[];
  providers: ProviderCardData[];
  providerForm: ProviderFormState;
  defaultModelLabel: string | null;
  /** Persisted catalog identity, never the current session or a display name. */
  defaultProvider?: string;
  defaultModel?: string;
  defaultModelSaving?: boolean;
  vendorEmpty: string;
  catalogInfo: string;
  demo: boolean;
  /** Production: disables the demo add-provider form (models are pi-managed). */
  disableProviderForm?: boolean;
  /**
   * Production: real model catalog from the local pi configuration, rendered
   * instead of the static provider placeholders.
   */
  modelCatalogSection?: ReactNode;
  /** Provider count shown in the section badge (pi catalog mode). */
  catalogProviderCount?: number;
  /** Production: extra real-content block rendered inside the Info pane. */
  infoExtra?: ReactNode;
  pageContent?: ReactNode;
  /** Real Desktop version (app.getVersion via IPC); demo/preview may omit it. */
  appVersion?: string;
  labels: SettingsLabels;
  onBack: () => void;
  onSearch: (q: string) => void;
  onSelectPage: (id: SettingsNavId) => void;
  onRowControl: (rowId: string, value: string | number | boolean) => void;
  onSetProviderForm: (patch: Partial<ProviderFormState>) => void;
  onLoginProvider?: (id:string) => void;
  onSelectDefaultModel?: (provider:string,model:string) => void;
  catalogWarning?: string;
  onSaveProvider: () => void;
  onSaveProviderModel?: (providerId: string, model: import("../../shared/pi").PiCatalogModel, originalId?: string, fields?: import("../../shared/pi").PiModelEditableField[]) => Promise<void>;
  /** 从供应商删除一个模型（models.json 可编辑的供应商才出现入口）。 */
  onDeleteProviderModel?: (providerId: string, modelId: string) => Promise<void>;
  /** Built-in (auth-source) providers: set/clear the shared auth.json API key. */
  onSaveProviderAuth?: (id: string, input: { apiKey?: string; clear?: boolean }) => Promise<void>;
  onEditProvider: (id: string) => void;
  onDeleteProvider: (id: string) => void;
  onToggleProvider: (id: string) => void;
  onMakeDefault: (id: string) => void;
  onRefreshCatalog: () => void;
}

export interface ProviderFormState {
  saving?: boolean;
  open: boolean;
  editingId: string | null;
  name: string;
  baseUrl: string;
  apiKey: string;
  modelLine: string;
  models?: import("../../shared/pi").PiCatalogModel[];
  error?: string;
}

export interface SettingsLabels {
  backToApp: string;
  searchSettings: string;
  // nav
  general: string; ai: string; shortcuts: string;
  instructions: string; models: string; skills: string; mcp: string;
  extensions: string; subagents: string;
  import: string; projects: string; info: string;
  // section titles
  appearance: string; network: string; defaults: string; aiProviders: string;
  vendorAccounts: string;
  // general rows
  theme: string; themeDesc: string; language: string; languageDesc: string;
  font: string; fontDesc: string; fontSize: string; fontSizeDesc: string;
  proxy: string; proxyDesc: string;
  // models
  modelConfiguration: string;
  defaultModel: string; noDefault: string; change: string;
  addProvider: string; makeDefault: string; defaultBadge: string; alreadyDefault: string;
  addAccount: string; noVendor: string; refreshCatalog: string;
  providerFormTitle: string; providerFormEdit: string;
  edit: string; delete: string; authManagedHint: string; modelsListTitle: string;
  providerName: string; providerBaseUrl: string; providerApiKey: string;
  providerModels: string; providerModelsHint: string;
  save: string; cancel: string; nameRequired: string; modelRequired: string;
  demoConfigNote: string;
  // resource panes
  emptyGeneric: string;
  emptyGenericHint: string;
  // info
  about: string;
  version: string;
  runtime: string;
  demoEnv: string;
}

// ---------------------------------------------------------------------------
// Overlays: global search & notifications (U06)
// ---------------------------------------------------------------------------

export interface SearchItem {
  id: string;
  kind: 'session' | 'message' | 'page' | 'setting' | 'command' | 'action';
  title: string;
  source: string;
}

export interface GlobalSearchProps {
  open: boolean;
  query: string;
  items: SearchItem[];
  demo: boolean;
  labels: SearchLabels;
  onQuery: (q: string) => void;
  onClose: () => void;
  onSelect: (item: SearchItem) => void;
  /** 当前会话 key：非空时搜索框同时搜「会话内全文」（主进程索引层 searchSession）。 */
  selectedKey?: string | null;
  /** 会话内命中点击：定位到该 entry（渲染层取回那段并高亮）。 */
  onSelectEntry?: (entryId: string) => void;
  /** 会话内搜索中（主进程 IPC 在途）。 */
  entrySearching?: boolean;
}

export interface SearchLabels {
  /** 会话地图按钮 tooltip。 */
  sessionMap?: string;
  placeholder: string;
  newTask: string;
  today: string;
  noResults: string;
}

export interface NotificationItem {
  id: string;
  kind: 'info' | 'success' | 'error' | 'request';
  title: string;
  body?: string;
  time: string;
  read: boolean;
  /** 相同通知（kind+title+body 全同）合并计数：压缩/插入等高频事件不刷屏。 */
  count?: number;
}

export interface NotificationsProps {
  open: boolean;
  items: NotificationItem[];
  demo: boolean;
  labels: NotificationsLabels;
  onClose: () => void;
  onMarkAllRead: () => void;
  /** 删除单条通知（行尾 × 按钮）。缺省时不展示按钮。 */
  onDismiss?: (id: string) => void;
  /** 清空全部通知。缺省时不展示按钮。 */
  onClearAll?: () => void;
  onSelect: (item: NotificationItem) => void;
}

export interface NotificationsLabels {
  title: string;
  markAllRead: string;
  empty: string;
  request: string;
  demoNote: string;
  /** 行尾 hover 复制按钮（报错等长文本一键复制）。 */
  copy: string;
  copied: string;
  /** 行尾 hover 删除按钮。 */
  dismiss: string;
  clearAll: string;
}

// ---------------------------------------------------------------------------
// Preview container (U07)
// ---------------------------------------------------------------------------

export type PreviewView = 'home' | 'chat' | 'plugins' | 'settings';

export interface PreviewFrameLabels {
  badge: string;
  reset: string;
  resetConfirm: string;
}
