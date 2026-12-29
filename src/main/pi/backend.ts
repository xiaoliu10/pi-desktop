import { THINKING_LEVELS, type PiImage, type ThinkingLevel } from '../../shared/composer';
import { isAccessMode, type AccessMode } from '../../shared/access-mode';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PiEnvironment, PiEvent, PiRun, PiUiRequest, PiModelRefresh, ModelIdentity, LocalPiApi } from '../../shared/pi';
import { readProjectDefaultModel } from './model-catalog';
import { PiRpcClient, piLogDir } from './rpc-client';
import { canonical, fileKey } from './session-index';
import { OversizedSessionError } from './session-size';
import type { IndexPort } from './index-port';
import { runAutomationBridge, SCHEDULE_GUIDANCE } from './automation-bridge';
import { BROWSER_CHANNEL, BROWSER_DIALOG_TIMEOUT_MS, normalizeBrowserPayload } from './browser-bridge';
import { runHandoffBridge, HandoffService } from './handoff-bridge';
import { cacheHitRateFromTotals } from './context-details';
import { migrateOldSubagentExtension, persistSubagentEvent, runningSubagentCounts } from './official-subagent';
import { detectThirdPartyAsk, bridgeableQuestions, planAnswer, type AskBridgeState, type AskBridgeQuestion } from './third-party-ask';
import { clearMemoryEnv, memorySessionEnv } from './memory-bridge';
import { AgyApprovalBridge, ensureAgyProfile, type AgyApprovalRequest } from './agy-service';
import { repairPackages } from './packages-repair';
import { ensureBuiltinPackages, builtinPackagesSeeded, markBuiltinPackagesSeeded } from './builtin-packages';
import { detectPlanPackage } from './plan-package';
import { repairCodemode } from './repair-codemode';
import { RetryGroups } from './retry-groups';
import { OutputPerformanceTracker } from './output-performance';
import { AsyncSubagentActivity, type SubagentActivity } from './async-subagent-activity';
import { subagentAsyncRoot } from './subagent-snapshots';
import { loadContinuations, recordContinuation, resolveContinuation, saveContinuations } from './session-continuations';
import { OrchestratorMachine, PLAN_TOOL_NAME, ANSWER_TOOL_NAME } from './orchestrator';
import { classifySlashInput, type SlashInputDecision } from '../../shared/slash-input';
import { readEffectiveOrchestratorPair, readProjectOrchestratorPair, readSessionOrchestratorFlag, writeSessionOrchestratorFlag } from './settings-service';
import { isOrchestratorPair, ORCHESTRATOR_GUIDANCE, orchestratorSlashBlockMessage, type OrchestratorPair } from '../../shared/orchestrator';
import { isOrphanWorkflowScriptMessage, isWorkflowProtocolFailure, ORPHAN_WORKFLOW_SCRIPT_CORRECTION, ORPHAN_WORKFLOW_SCRIPT_ERROR } from '../../shared/workflow-script-guard';
/** prompt 出栈前登记的图片 sidecar：pi 的 queue_update 只回文本，权威队列到达后
 *  按 文本+behavior+出现次序 把图接回。at 用于过期清理（暂存一直未被任何 queue_update
 *  确认 = pi 已直接分发或丢弃该项，不能再把图配给后来同文本的纯文本排队项）。 */
interface StagedQueueImage { text: string; behavior: 'steer' | 'followUp'; images: PiImage[]; at: number }
/** 未被 queue_update 确认的暂存图最多保留 2 分钟。 */
const QUEUE_IMAGE_STAGE_TTL = 120_000;
/** 假 running 自愈：run 无任何 pi 事件超过该时长即视为可疑，主动向 pi 本体 get_state 核实。
 *  真实在跑（静默长工具/扩展审计，isStreaming 恒真）只被周期性轻询；
 *  pi 已空闲而 Desktop 没收到结算事件（agent_settled 丢失/终止路径不发，实测 goal 完成
 *  后计时条永续 1.5h+）则拉直为 idle。 */
const STUCK_SILENCE_MS = 120_000;
/** 重试链持有期（holding：组>1 或已排队续接）的静默阈值更宽：组间退避最长 20 分钟、
 *  续接后的模型响应也可能持续数分钟，100% 无事件满 10 分钟才值得核实。 */
const RETRY_HOLDING_SILENCE_MS = 600_000;
/** 大会话明细阈值：会话文件 ≥8MiB 时跳过 get_messages——它会把全量历史（含图片 base64）
 *  序列化成单帧 RPC 响应，逼近 16MiB 帧上限；留一半裕量给系统上下文增长。
 *  上下文占比是非核心的悬浮统计，不能为它冒断会话的风险。 */
const CONTEXT_BREAKDOWN_MAX_SESSION_BYTES = 8 * 1024 * 1024;
const STUCK_WATCHDOG_INTERVAL_MS = 30_000;
/** 同时连接的会话上限：每个会话是一个独立 pi 子进程（内存/句柄/看门狗线性增长）。
 *  满员时 connect 自动断开最久空闲的会话腾位（历史无损，点开即重连），全繁忙才拒绝。 */
const MAX_SESSIONS = 12;
type QueuedInput = NonNullable<PiRun['queue']>[number];
interface ModelRefreshWork { token: string; finish: (result: { status: string; code?: string }) => void }
/**
 * 第三方 ask 插件的原生问卷请求识别：方法为 input/select、且 title/placeholder 带
 * 问卷特征（选项编号、问题文字），而**不是** Desktop 的保留通道（desktop-ask 已由
 * 上面的桥接路径处理，desktop-handoff/desktop-automation 在主进程更早分支已应答）。
 *
 * 判据刻意保守：只有确定是问卷形态才取消。认不出的请求继续走通用对话框，
 * 宁可多弹一次也不要吞掉真实交互。
 */
function isThirdPartyAskNative(req: PiUiRequest): boolean {
  if (req.method !== 'input' && req.method !== 'select') return false;
  const title = String(req.title ?? '');
  if (title.startsWith('desktop-')) return false; // 保留通道不归这里管
  // 只认「自由文本收尾」形态：title 形如「<问题>\nType your answer:」。
  // 带 options 的 select **不**在这里取消：超大问卷（问题/选项数超桥接上限）本来就要
  // 原样透传给用户（既有契约，tests/pi-rpc.test.ts oversized 用例），
  // 把它们一并取消等于把真实交互吞掉。
  return /\nType your answer:\s*$/i.test(title) || /\n请输入|\n作答/i.test(title);
}

/** 孤儿 workflow 脚本守卫状态（2026-12-22 实报）：
 *  - errorSeen / candidate / evaluated / last 均为单回合状态，在 agent_start 归零；
 *  - corrected 跨回合保持「本轮任务已自动纠正过一次」，干净回合结算或新用户输入/停止时复位。 */
interface WorkflowScriptGuardState {
  errorSeen: boolean;
  candidate: boolean;
  corrected: boolean;
  evaluated: boolean;
  last?: 'none' | 'corrected' | 'escalated';
  /** 已下发但回合尚未开始的纠正 token：extension_error/超时/RPC 失败只有命中它才归因本次纠正。 */
  pendingCorrection?: string;
  /** 有一次结算被守卫扣下（等纠正回合接管）。它决定「事件丢失」路径是否必须补发终态信号：
   *  forceSettle 只发 run 事件、不发 rpc agent_settled，缺这一步排队中的自动化步骤会永挂。 */
  held?: boolean;
  /** 纠正回合启动哨兵：纠正被运行时吞掉（无回合也无报错）时按超时失败收口。 */
  timer?: ReturnType<typeof setTimeout>;
  /** 纠正失败收口后不自动派发排队追问：失败原因必须留在用户面前，队列保留给用户处置。 */
  suppressDeferred?: boolean;
}
type WorkflowGuardOutcome = 'none' | 'corrected' | 'escalated';

interface Running { projectOverride?: boolean; workflowScript?: WorkflowScriptGuardState; pairInvalidated?: boolean; pairStop?: Promise<unknown>; firstPromptSending?: boolean; modelRefreshReady?: boolean; modelRefreshRevision?: number; modelRefreshDone?: number; modelRefreshTask?: Promise<PiModelRefresh>; modelRefreshWork?: ModelRefreshWork; modelRefreshUncertain?: boolean; modelSwitching?: number; recheckTimer?: ReturnType<typeof setTimeout>; stopQueueSnapshot?: QueuedInput[]; settlement?: { token: string; timer: ReturnType<typeof setTimeout> }; activity: number; /** 假 running 自愈用：全部 pi 事件计数与最近事件时刻 */ eventCount: number; lastEventAt: number; verifying?: boolean; promptSequence: number; retryUncertain: boolean; stopUnconfirmed: boolean; retry: RetryGroups; retryReady: boolean; retryEntryId?: string; deferredQueue: QueuedInput[]; stopEpoch: number; policyReady: boolean; client: PiRpcClient; view: PiRun; input: { cwd: string; trustProject: boolean; permission: AccessMode; executionMode?: Exclude<AccessMode, 'plan'>; file: string; origin: string; sidecarOf?: string; systemPrompt?: string; tools?: string[]; model?: string; orchestrator?: OrchestratorPair }; /** Orchestrator 编排：配对、状态机、当前任务与本回合清单工具计数。 */ orchestrator?: { machine: OrchestratorMachine; taskId?: string; planToolCalls: number; answeredToolCallId?: string; dispatching?: boolean; userMode: AccessMode; awaitingRevision?: number; ended?: boolean; turnError?: string }; dialogs: Map<string, { timer?: ReturnType<typeof setTimeout>; method: string; request: PiUiRequest }>; /** 第三方 ask 插件在供题（desktop-ask 未随会话加载）——事件层把其原生问卷桥接成桌面卡片。 */ thirdPartyAsk: boolean; /** 输出速度采样器（当前连接内有效完成调用；launch 新建 → 断开/重连从零，历史不回推）。 */ outputPerformance: OutputPerformanceTracker; /** tool_execution_start 暂存的问卷入参：首个原生 UI 请求到达即消费；校验失败直接 end 时由 end 清理。 */ pendingAskArgs?: { toolCallId: string; questions: AskBridgeQuestion[] }; /** 活动问卷桥：卡片已下发，后续原生请求按 plan 自动应答。 */ askBridge?: AskBridgeState; queueImages: StagedQueueImage[] }

function samePair(a: OrchestratorPair, b: OrchestratorPair): boolean {
  return a.reworkLimit === b.reworkLimit && (['planner', 'executor'] as const).every(role =>
    a[role].provider === b[role].provider && a[role].modelId === b[role].modelId && a[role].thinkingLevel === b[role].thinkingLevel);
}

export class PiBackend {
  private workflowGuardSeq = 0;
  /** 纠正回合启动哨兵超时；测试可调短（真实纠正回合应在数秒内开始）。 */
  private workflowGuardTimeoutMs = 20_000;
  private active = new Map<string, Running>();
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private subagentTimer?: ReturnType<typeof setInterval>;
  private subagentActivity = new AsyncSubagentActivity();
  private asyncActivity: SubagentActivity = { counts: {}, legacyCounts: {}, observedCalls: new Set() };
  private subagentScanInFlight = false;
  /** `window-all-closed` 只停定时器/连接，Dock 激活会复用同一 backend；
   * 这是“当前生命周期”而非对象永久死亡。代际让 dispose 前发出的慢扫描无法
   * 在重新打开后写状态，同时新窗口的首次连接必须能重新启动扫描。 */
  private subagentGeneration = 0;
  /** 记忆衔接：main 在 SettingsService 就绪后注入；每次 launch 现取最新开关与目录。 */
  memoryOptions: (() => { enabled: boolean; dir: string }) | undefined;
  /** 本地 Antigravity 子代理：开关与回退 agent（launch 时现取）。 */
  agyOptions: (() => { enabled: boolean; fallbackAgent: string }) | undefined;
  /** ACP 权限请求 → Desktop 审批卡片；未接线时桥一律拒绝（fail-closed）。 */
  agyApproval: ((request: AgyApprovalRequest) => Promise<'allow' | 'deny'>) | undefined;
  /** main 在 AutomationService 就绪后注入；desktop_schedule 工具经 automation-bridge 读写定时任务。 */
  automations: import('./automation-bridge').AutomationBridgeService | undefined;
  handoff: HandoffService | undefined;
  /** main 提供：编辑重发 fork 后迁移用户 rename（旧 key → 新 key，复制不删）。 */
  onContinuation?: (fromKey: string, toKey: string) => void;
  /** 测试注入点：替换 PiRpcClient 构造（生产不设）。 */
  clientFactory?: (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => PiRpcClient;
  constructor(private env: PiEnvironment, private index: IndexPort, private ownedRoot: string, private policyPath: string, private emit: (e: PiEvent) => void, private dataDir?: string) {
    // Desktop 启动即检查必选内置包（用户 2026-11-09：不等第一次会话启动，构造后立刻
    // 幂等补装/补注册）。launch 前的那次调用保留：覆盖「启动后从未发过会话就手动装包」等时序。
    if (this.dataDir) void this.ensureBuiltins();
  }
  hasPendingDialogs(key: string) { return (this.active.get(key)?.dialogs.size ?? 0) > 0; }
  /** 待处理的 UI 审批快照（远控页刷新后据此恢复审批卡片）。 */
  pendingDialogs(key: string): Array<{ generation: string; request: PiUiRequest }> {
    const run = this.active.get(key);
    if (!run) return [];
    // desktop-browser 是桌面渲染层的内部执行通道（R-browser-01）：不进远控待审批列表，
    // 否则手机端会把它当「需要确认」渲染（与 desktop-handoff/desktop-automation 同口径）。
    return [...run.dialogs.values()].filter(d => d.request.title !== BROWSER_CHANNEL).map(d => ({ generation: run.view.generation, request: d.request }));
  }

  /** 远控 /api/respond 守卫：desktop-browser 只接受桌面主窗口渲染层的应答，远端不得抢答。 */
  assertNotBrowserDialog(key: string, id: string): void {
    const run = this.active.get(key);
    const d = run?.dialogs.get(id);
    if (d && d.request.title === BROWSER_CHANNEL) throw new Error('desktop-browser 是桌面内部通道，不接受远控应答');
  }
  runs() { return [...this.active.values()].map(x => x.view); }
  /** Locate even an invalid owned file, so a retained binding fails closed instead of being replaced. */
  ownedSessionPath(key: string): string | undefined {
    if (!fs.existsSync(this.ownedRoot)) return undefined;
    return fs.readdirSync(this.ownedRoot, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.jsonl'))
      .map(entry => path.join(this.ownedRoot, entry.name))
      .find(file => fileKey(file) === key);
  }
  sessionContext(key: string): { cwd: string; trustProject: boolean } | undefined {
    const run = this.active.get(key) ?? [...this.active.values()].find(r => r.input.origin === key);
    return run ? { cwd: run.input.cwd, trustProject: run.input.trustProject } : undefined;
  }
  /** 源会话元数据读取（不触碰全量条目）：缺失/超限按 history() 旧实现同口径 fail-closed。 */
  private requireSourceSession(key: string): import('../../shared/pi').PiSession {
    const session = this.index.sessionMeta(key);
    if (!session) throw new Error('会话不存在、不可读或不在选定目录中。');
    // 超限降级会话只有元数据：history() 旧实现在此抛 OversizedSessionError，保持同口径。
    // 结构化字段（session-index 在降级时打标）；不得靠 warnings 文案正则猜——文案一改就静默失效。
    if (session.oversized) throw new OversizedSessionError(session.path, session.size);
    return session;
  }
  private get(key: string) { const run = this.active.get(key); if (!run) throw new Error('会话未由 Desktop 连接'); return run; }
  /** Resolve the history target without launching a runtime or writing the external file. */
  resolveSessionKey(key: string): string {
    const source = this.index.sessionsView(true).find(s => s.key === key);
    if (!source) throw new Error('会话不存在、不可读或不在选定目录中。');
    return fileKey(this.historyTargetFor(source));
  }
  /** 归一查询 key：fork 后子代理指针只存在于链尾文件，而 renderer 只持稳定 runtime
   *  key。按延续链只读解析到真实文件 key（同一逻辑会话，不跨会话）；链不可知时
   *  原样返回（recover/transcript 自身仍做 hash 校验与身份锚定，身份校验不放松）。
   *  （PR148 复审 F-2） */
  resolveHistoryKey(key: string): string {
    try { return this.resolveSessionKey(key); } catch { return key; }
  }
  private historyTargetFor(source: { path: string; owned: boolean }): string {
    const copy = !source.owned ? this.desktopCopyFor(source.path) : undefined;
    return canonical(resolveContinuation(loadContinuations(this.dataDir), copy?.path ?? source.path));
  }
  /** Runtime identity stays stable across fork (RPC events, approvals and mode file).
   * historyKey explicitly aliases that runtime to the file it is now writing. */
  private attachedTo(file: string): Running | undefined {
    return [...this.active.values()].find(run => canonical(run.input.file) === file);
  }
  private attachedView(run: Running): PiRun {
    run.view.historyKey = fileKey(run.input.file);
    return { ...run.view };
  }
  private desktopCopyFor(sourcePath: string) {
    return this.index.sessionsView(true)
      .filter(s => s.owned && s.parentSession === sourcePath && s.sidecarOf === undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }
  // Keep an unsent session's requirement across eviction/reconnect. An existing history
  // never acquires a requirement simply because its project has a default.
  private firstPromptModels = new Map<string, ModelIdentity>();
  async connectInteractive(input: Parameters<LocalPiApi['connect']>[0]) {
    if (input.orchestrator) return this.connect(input);
    let firstPromptModel = input.selectedModel;
    if (!input.sourceKey && !input.trustProject && input.cwd && !firstPromptModel) {
      const project = readProjectDefaultModel(input.cwd);
      if (project) firstPromptModel = { provider: project.provider, id: project.model };
    }
    return this.connect(input, firstPromptModel);
  }
  async connect(input: { sidecarOf?: string; sourceKey?: string; cwd?: string; trustProject: boolean; permission: AccessMode; executionMode?: Exclude<AccessMode, 'plan'>; systemPrompt?: string; tools?: string[]; model?: string; orchestrator?: OrchestratorPair }, firstPromptModel?: ModelIdentity): Promise<PiRun> {
    if (input.orchestrator !== undefined && !isOrchestratorPair(input.orchestrator)) throw new Error('Orchestrator 配对无效');
    if (input.executionMode !== undefined && (!isAccessMode(input.executionMode) || (input.executionMode as string) === 'plan')) throw new Error('无效执行模式');
    if (!isAccessMode(input.permission)) throw new Error('无效访问模式');
    if (!this.env.supported || !this.env.executable) throw new Error(this.env.diagnostics.join('\n'));
    let cwd = input.cwd, file: string;
    let origin = '';
    if (input.sourceKey) {
      const sourceSession = this.requireSourceSession(input.sourceKey);
      cwd = sourceSession.cwd;
      if (!path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('源项目目录已失效；仍可只读查看历史。');
      // 延续重定向：该会话被「编辑重发」fork 过时，后续对话在链尾文件里。
      // attach 与打开目标都按链尾匹配——fork 后活着的 run 挂在旧 key/origin 上，
      // 但它的实际文件已 rebind，直接再 launch 会产生同文件双 pi 进程。
      const continued = this.historyTargetFor(sourceSession);
      origin = fileKey(continued);
      const attached = this.attachedTo(continued);
      if (attached) return this.attachedView(attached);
    }
    // 源目录校验先于驱逐：延续一个目录已失效的会话绝不能先 close 无辜会话（review P2-1）。
    if (input.sourceKey) {
      try { if (!cwd || !fs.statSync(cwd).isDirectory()) throw new Error('no dir'); }
      catch { throw new Error('源项目目录已失效；仍可只读查看历史。'); }
    }
    if (this.active.size >= MAX_SESSIONS) {
      // 满员时不直接拒绝：自动断开最久空闲的会话腾位（历史在 session 文件里无损，点开即重连）。
      // 只选真正无状态的会话：idle 且无排队/无待确认对话框/无停止与重试不确定态/无已分发任务——
      // close() 会清空 deferredQueue，「追问已保留」的排队输入绝不能被腾位静默丢掉。全繁忙才拒绝。
      // 副驾不得腾位它的主会话（含 fork 链 origin）：点开副驾把主会话踢下线违背「不打扰」语义。
      const victim = [...this.active.values()]
        .filter(r => r.view.status === 'idle' && !r.view.pending && r.dialogs.size === 0 && !r.stopUnconfirmed && !r.retryUncertain
          && r.deferredQueue.length === 0 && !r.retry.tracking
          && !(input.sidecarOf !== undefined && (r.view.key === input.sidecarOf || r.input.origin === input.sidecarOf)))
        .sort((a, b) => a.lastEventAt - b.lastEventAt)[0];
      if (!victim) throw new Error(`最多同时连接 ${MAX_SESSIONS} 个会话，且都在运行或等待交互；请稍后再试。`);
      this.close(victim.view.key); // UI 静默移除断开态（renderer 对本机主动断开不渲染错误条），点开即重连
    }
    try { if (!cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('项目目录不存在，请选择有效目录。'); }
    catch (error) { if (error instanceof Error && error.message.includes('目录')) throw error; throw new Error('项目目录不存在，请选择有效目录。'); }
    fs.mkdirSync(this.ownedRoot, { recursive: true });
    this.ownedRoot = fs.realpathSync(this.ownedRoot);
    if (input.sourceKey) {
      // 只读元数据取目标（不读全量 history）：worker 架构下同步 history() 已不存在，
      // 而目标选择只需要 path/owned 两个字段。
      const sourceSession = this.requireSourceSession(input.sourceKey);
      const target = this.historyTargetFor(sourceSession);
      if (sourceSession.owned || target !== canonical(sourceSession.path)) {
        // The same read-only rule as resolveSessionKey: owned file / external copy / tip.
        const attached = this.attachedTo(target);
        if (attached) return this.attachedView(attached);
        file = target;
      } else {
        // Never open an external CLI file for writing. Preserve all entries on a copy.
        // 全量条目复制在索引 worker 内落盘（forkCopySource）：主进程绝不持有/接收
        // 全量无损 entries（最大实测 200MB 级，结构化克隆回主线程就是新的卡顿源）。
        const id = randomUUID();
        file = path.join(this.ownedRoot, `${Date.now()}_${id}.jsonl`);
        await this.index.forkCopySource(input.sourceKey, file, { id, timestamp: new Date().toISOString(), parentSession: sourceSession.path });
        // Publish the just-created copy to the shared read/connect selector before
        // a second connect can look it up (the index watcher need not have fired).
        await this.index.historyAsync(fileKey(file));
      }
    } else {
      const id = randomUUID(); file = path.join(this.ownedRoot, `${input.sidecarOf !== undefined ? 'sidecar_' : ''}${Date.now()}_${id}.jsonl`);
      // pi lazily creates new files on the first conversation message. Auxiliary chats
      // need a resumable empty history before ensure returns; main sessions stay lazy.
      if (input.sidecarOf !== undefined) fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd }) + '\n', { flag: 'wx', mode: 0o600 });
    }
    // 编排配对跨重启保持：曾被开启编排的会话（落盘标记）在重连未显式带 pair/模型时，自动重挂当前生效配对
    // （项目覆盖 > 全局；checkProjectPair 要求与当前配置一致，所以不用旧快照）。当前无配对配置时不重挂。
    let restoredOrchestrator = false;
    if (input.sourceKey && !input.orchestrator && !input.model && input.sidecarOf === undefined && this.dataDir && readSessionOrchestratorFlag(this.dataDir, fileKey(file))) {
      const effective = this.projectPairFor(cwd!) ?? undefined;
      if (effective) { input = { ...input, orchestrator: effective }; restoredOrchestrator = true; }
    }
    if (firstPromptModel) this.firstPromptModels.set(fileKey(file), firstPromptModel);
    const launched = await this.launch({ cwd, file, origin, sidecarOf: input.sidecarOf, trustProject: input.trustProject, permission: input.permission, executionMode: input.executionMode, systemPrompt: input.systemPrompt, tools: input.tools, model: input.model, orchestrator: input.orchestrator });
    if (restoredOrchestrator) {
      // launch 返回时模型表已就绪，立即把运行模型切到 planner；失败不阻塞连接（首条消息 begin 会重试 applyRole）。
      const internal = this.active.get(launched.key);
      if (internal?.orchestrator) { try { await this.applyRole(internal, 'planner'); } catch { /* 首回合开始时会再切 */ } }
      const current = this.runs().find(r => r.key === launched.key);
      if (current) return current;
    }
    return launched;
  }
  private compactionStarts = new WeakMap<Running, number>();
  private compactionAnchors = new WeakMap<Running, number>();
  private contextRequests = new WeakMap<Running, number>();
  /** 上次明细拉取时间：get_messages 会序列化全量消息（大会话 MB 级），pi 与主进程都会被阻塞，
   *  流式期间按调用频率拉会把事件流掐出空窗（表现为进度卡住后集中刷出）。 */
  private lastBreakdownAt = new WeakMap<Running, number>();
  private refreshContextUsage(run: Running) {
    const { key, generation } = run.view;
    const sequence = (this.contextRequests.get(run) ?? 0) + 1;
    this.contextRequests.set(run, sequence);
    void run.client.request('get_session_stats', {}, 5_000).then(async (data: any) => {
      const active = this.active.get(key);
      if (!active || active.view.generation !== generation || this.contextRequests.get(run) !== sequence) return;
      const cu = data?.contextUsage;
      if (cu && Number.isFinite(cu.tokens) && cu.tokens >= 0 && Number.isFinite(cu.contextWindow) && cu.contextWindow > 0) {
        const percent = Number.isFinite(cu.percent) ? cu.percent : cu.tokens / cu.contextWindow * 100;
        active.view.contextUsage = { tokens: cu.tokens, contextWindow: cu.contextWindow, percent };
      } else {
        // Compaction may temporarily return null usage. Never keep the pre-compaction value.
        active.view.contextUsage = undefined;
      }
      // 同一份 stats 快照里的会话统计：token 明细、费用、消息/工具调用数（状态栏展示）。
      const t = data?.tokens;
      if (t && Number.isFinite(t.total) && t.total >= 0) {
        active.view.stats = {
          tokens: { input: Number(t.input) || 0, output: Number(t.output) || 0, cacheRead: Number(t.cacheRead) || 0, cacheWrite: Number(t.cacheWrite) || 0, total: Number(t.total) || 0 },
          cost: Number.isFinite(data.cost) ? Number(data.cost) : undefined,
          totalMessages: Number.isFinite(data.totalMessages) ? Number(data.totalMessages) : undefined,
          toolCalls: Number.isFinite(data.toolCalls) ? Number(data.toolCalls) : undefined,
        };
      }
      this.emit({ type: 'run', run: { ...active.view } });
      // Proportional breakdown + cache-hit stats：明细是悬浮展示，允许滞后。流式运行中限频 15s 一次；
      // 任务收尾（idle）与首轮始终计算。
      const now = Date.now();
      const busy = active.view.status === 'running' || active.view.status === 'starting';
      if (busy && now - (this.lastBreakdownAt.get(run) ?? 0) < 15_000) return;
      this.lastBreakdownAt.set(run, now);
      // 大会话跳过全量历史明细（计时上限维持 10s 超时不变）：不伪造 breakdown，
      // 旧 breakdown 也已不可信（会话早已增长），替换为明确的空明细。
      // cacheHitRate 只依赖 stats 的 token 分布，仍可如实计算。
      let sessionBytes = Number.MAX_SAFE_INTEGER; // 无法确知大小时按大会话处理（fail closed）
      try { sessionBytes = fs.statSync(run.input.file).size; } catch { /* 文件不可读时同上 */ }
      if (sessionBytes >= CONTEXT_BREAKDOWN_MAX_SESSION_BYTES) {
        active.view.contextDetails = { breakdown: [], method: 'skipped-large-session', cacheHitRate: cacheHitRateFromTotals(data?.tokens), fetchedAt: Date.now() };
        this.emit({ type: 'run', run: { ...active.view } });
        return;
      }
      try {
        const { messages } = await run.client.request('get_messages', {}, 10_000);
        if (this.active.get(key) !== active || this.contextRequests.get(run) !== sequence) return;
        const { summarizeContext } = await import('./context-details');
        active.view.contextDetails = summarizeContext(messages, data?.tokens);
        this.emit({ type: 'run', run: { ...active.view } });
      } catch { /* breakdown is best-effort */ }
    }).catch(() => undefined);
  }

  /** 重算并广播该会话的运行中子代理数。
   *  只在 subagent 事件路径调用不够：最后一个子代理跑完后如果没有新事件，
   *  run.view.runningSubagents 会停在旧值——侧栏菊花就此永转（真实 bug：用户看到
   *  「5 个正在运行」但实际 0 个，那些快照已陈旧 4 天）。因此在 agent 结束/会话
   *  空闲时也要重算，让计数归零。 */
  private refreshRunningSubagents(key: string): void {
    const run = this.active.get(key);
    if (!run) return;
    // sweep（把陈旧 running 快照改写为终态）只在会话不处于 running 时做：
    // 活跃会话里子代理可能正处在长模型生成期（数分钟无事件），快照静默 ≠ 进程死亡；
    // 在这里 sweep 会把活快照改成 interrupted——工作流卡片进度清零（用户实测反馈）。
    // 会话结束/空闲/停止路径（agent_settled、forceSettle、stop、压缩收口）时子代理
    // 理应已收尾，此时仍 running 的快照才是真死。
    const sweep = run.view.status !== 'running';
    let counts: Record<string, number>;
    try { counts = runningSubagentCounts(this.env.agentDir, Date.now(), { sweep, observedCalls: this.asyncActivity.observedCalls }); } catch { return; }
    const next = (counts[key] ?? 0) + (this.asyncActivity.counts[key] ?? 0);
    if (run.view.runningSubagents !== next) {
      run.view.runningSubagents = next;
      this.emit({ type: 'run', run: { ...run.view } });
    }
  }

  /** Detached children keep running after the launch tool / parent turn returns.
   * A single-flight async status scan serves every connected session, even when hidden.
   * No full-history recovery, extra renderer polling or per-session directory scans. */
  private async refreshAsyncSubagents(generation = this.subagentGeneration): Promise<void> {
    if (generation !== this.subagentGeneration || this.subagentScanInFlight || !this.active.size) return;
    this.subagentScanInFlight = true;
    const sessions = [...this.active.values()].map(run => ({ key: run.view.key, file: run.input.file, run }));
    try {
      const activity = await this.subagentActivity.scan(subagentAsyncRoot(), sessions, Date.now(), this.env.agentDir);
      // dispose 后的慢结果必须丢弃；重新打开窗口会 bump 代际并开始新扫描。
      if (generation !== this.subagentGeneration) return;
      this.asyncActivity = activity;
      for (const { key, run } of sessions) {
        // A scan from an old generation must not update a reconnected or closed session.
        if (this.active.get(key) !== run) continue;
        const count = (activity.legacyCounts[key] ?? 0) + (activity.counts[key] ?? 0);
        if (run.view.runningSubagents === count) continue;
        run.view.runningSubagents = count;
        this.emit({ type: 'run', run: { ...run.view } });
      }
    } catch { /* Transient IO is not proof of completion; retry on the next tick. */ }
    finally { if (generation === this.subagentGeneration) this.subagentScanInFlight = false; }
  }

  /** 内置默认包：装缺失的、检测同名冲突（用户优先，不擅自替换）。结果广播给渲染层提示。 */
  private async ensureBuiltins(): Promise<void> {
    if (!this.dataDir || this.builtinsInFlight) return;
    this.builtinsInFlight = true;
    try {
      const seeded = builtinPackagesSeeded(this.dataDir);
      const report = await ensureBuiltinPackages(this.env.executable ?? undefined, this.env.agentDir, this.dataDir, { log: line => console.warn(line), launchArgs: this.env.launchArgs ?? [] });
      // 没有变化就不广播（避免每次 launch 都打扰渲染层）。
      if (report.installed.length || report.failed.length || report.conflicts.length || !seeded) {
        if (!seeded && !report.installed.length && !report.conflicts.length && !report.failed.length) markBuiltinPackagesSeeded(this.dataDir);
        this.emit({ type: 'builtin-packages', report });
        if (report.installed.length) markBuiltinPackagesSeeded(this.dataDir);
      }
    } catch { /* 内置包装配失败不影响会话启动 */ } finally { this.builtinsInFlight = false; }
  }
  private builtinsInFlight = false;

  projectPairFor = (cwd: string): OrchestratorPair | undefined => this.dataDir ? readEffectiveOrchestratorPair(this.dataDir, cwd) : undefined;
  async onOrchestratorPreferencesChanged() {
    if (!this.dataDir) return;
    const stops: Promise<unknown>[] = [];
    for (const run of this.active.values()) {
      if (!run.input.orchestrator) continue;
      if (run.pairStop) { stops.push(run.pairStop); continue; }
      if (run.pairInvalidated) continue;
      try {
        const pair = this.projectPairFor(run.input.cwd);
        const project = !!readProjectOrchestratorPair(this.dataDir, run.input.cwd);
        if (project === run.projectOverride && pair && samePair(pair, run.input.orchestrator)) continue;
      } catch { /* An unreadable configuration invalidates this run. */ }
      run.pairInvalidated = true;
      run.pairStop = this.stop(run.view.key, true).finally(() => { run.pairStop = undefined; });
      stops.push(run.pairStop);
    }
    await Promise.all(stops);
  }

  private async launch(input: Running['input'], key = fileKey(input.file)): Promise<PiRun> {
    if (!fs.existsSync(this.policyPath)) throw new Error("Desktop 工具权限扩展缺失，无法启动执行会话。");
    // pi 会话退出会写回旧 settings 副本抹掉包注册（/goal 等命令消失的根因）——
    // 每次启动会话前按期望列表补回，保证新会话总是带全 packages。
    if (this.dataDir) { repairPackages(this.dataDir, this.env.agentDir); repairCodemode(this.dataDir, this.env.agentDir); }
    // 内置默认包：首次启动异步安装（不阻塞会话启动）；之后每次 launch 只做幂等检查。
    // 已 seeded 且无冲突时纯本地读 settings，零开销。
    void this.ensureBuiltins();
    if (input.orchestrator) input = { ...input, orchestrator: this.projectPairFor(input.cwd) ?? input.orchestrator };
    const generation = randomUUID();
    // The policy extension re-reads this file per tool call, so the access
    // mode can change mid-run without restarting the session process.
    const modeFile = path.join(this.ownedRoot, `.mode-${key}`);
    fs.mkdirSync(this.ownedRoot, { recursive: true });
    fs.writeFileSync(modeFile, input.permission, 'utf8');
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: this.env.agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_DESKTOP_PERMISSION: input.permission, PI_DESKTOP_GENERATION: generation, PI_DESKTOP_MODE_FILE: modeFile, PI_DESKTOP_TRUST_PROJECT: input.trustProject ? '1' : '0', PI_DESKTOP_PI_VERSION: this.env.version ?? '' };
    env.PI_DESKTOP_ORCHESTRATOR = input.orchestrator ? '1' : '0';
    delete env.ELECTRON_RUN_AS_NODE;
    // pi 的 bundle 用 PI_PACKAGE_DIR 覆盖自身包目录：Desktop 若从某个 pi 会话里启动，
    // 该变量会让内置 cli 解析到**发起方的** pi 包（本机全局安装时版本可能不同），
    // 导致「PI_DESKTOP_PI_VERSION 声明 1.3.0、实际跑 1.2.0」的错配。删掉，让 cli.js
    // 从自身路径解析。
    delete env.PI_PACKAGE_DIR;
    delete env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT;
    // GUI applications may not inherit the same PATH as a terminal.
    env.PATH = [path.dirname(this.env.executable!), '/opt/homebrew/bin', '/usr/local/bin', env.PATH || ''].join(path.delimiter);
    // Desktop 自带的 ask_user_question 扩展（随 Desktop 默认加载；缺失不阻塞会话）。
    // 用户装了第三方 ask 插件时必须省略：pi 对同名工具的注册冲突会在扩展加载阶段
    // 直接抛错退出（实测退出码 1）——与 subagent 的条件加载同一模式。供题方换成
    // 第三方插件，Desktop 在 onEvent 把它的原生 select/input 桥接成富问题卡片。
    const thirdPartyAsk = detectThirdPartyAsk(this.env.agentDir);
    const askPath = path.join(path.dirname(this.policyPath), '..', 'desktop-ask', 'index.mjs');
    const askArgs = !thirdPartyAsk.detected && fs.existsSync(askPath) ? ['-e', askPath] : [];
    // desktop_update_plan 的提供方在 launch 层判定：装了 TUI/GUI 共用的
    // @wengine-ai/pi-plan-tool（#193 起属内置必装包）时，置标记让 desktop-policy 的
    // 内置副本让位。不能让扩展自己探测「同名工具是否已注册」——desktop-policy 是
    // 第一个 -e 扩展，它加载时 npm 包还没被 pi 装载，探测必然落空 → 双注册 → pi 在
    // 扩展加载阶段抛同名冲突直接退出（v0.1.47 用户实测：每个会话都起不来）。
    if (detectPlanPackage(this.env.agentDir).detected) env.PI_DESKTOP_PLAN_PACKAGE = '1';
    else delete env.PI_DESKTOP_PLAN_PACKAGE; // env 从 process.env 展开：清掉继承来的陈旧标记
    // Desktop 定时任务工具：会话内可创建/管理 automations.json 调度任务（缺失不阻塞会话）。
    const schedulePath = path.join(path.dirname(this.policyPath), '..', 'desktop-schedule', 'index.mjs');
    const scheduleArgs = fs.existsSync(schedulePath) ? ['-e', schedulePath] : [];
    // 工作台浏览器 agent 工具（desktop-browser）：动作经保留通道转交渲染层浏览器执行器。
    const browserPath = path.join(path.dirname(this.policyPath), '..', 'desktop-browser', 'index.mjs');
    const browserArgs = fs.existsSync(browserPath) ? ['-e', browserPath] : [];
    // 跨会话交接插件（session_handoff）自 #183 起从 npm 包加载（settings packages），
    // 不再从 extensions/ 注入 -e：旧副本会与 npm 包的同名工具冲突，pi 在扩展加载阶段
    // 直接退出。desktop_handoff 工具也已并入该插件（严格超集），因此只保留这一份。
    // 桥只在 Desktop 内需要（目标会话未连接时要靠主进程重连续聊）；纯 TUI 无此 env。
    // 插件是否加载由 settings packages 决定，Desktop 只负责打开桥开关。
    env.PI_DESKTOP_HANDOFF_BRIDGE = '1';
    // 记忆衔接扩展：memoryAssist 开启时随会话装载，agent_end 后自动整理记忆。
    const memory = this.memoryOptions?.() ?? { enabled: false, dir: '' };
    const memoryPath = path.join(path.dirname(this.policyPath), '..', 'desktop-memory', 'index.mjs');
    const memoryArgs = memory.enabled && fs.existsSync(memoryPath) ? ['-e', memoryPath] : [];
    // Do not inherit a parent session's (or Desktop's own) memory scope/enable flag:
    // global sessions must land on the plugin default root, project sessions get a
    // freshly computed per-project injection. See memorySessionEnv for the tradeoff.
    clearMemoryEnv(env);
    Object.assign(env, memorySessionEnv(memory, input.cwd, this.env.agentDir));
    // 子代理能力 2026-10-18 起完全交由用户自选扩展（如 npm:@wengine-ai/pi-subagents）：
    // 内置 desktop-subagent 已删除（全删内置，用户二选一）。旧版遗留目录
    // （desktop-official-subagent）仍在迁移时清掉，避免与 npm 包冲突。
    migrateOldSubagentExtension(this.env.agentDir);
    const subagentArgs: string[] = [];
    // codemode 采用率引导：非 GPT 系模型对弱 guideline 不敏感，随会话注入
    // 可判定规则 + 运行中提醒（缺失不阻塞会话）。
    const nudgePath = path.join(path.dirname(this.policyPath), '..', 'desktop-codemode-nudge', 'index.mjs');
    const nudgeArgs = fs.existsSync(nudgePath) ? ['-e', nudgePath] : [];
    // 显式缓存断点：在 provider 已放的断点之外补第二个（长会话静态/易变分叉保护）。
    // 只动 cache_control 标记；PI_DESKTOP_CACHE=off 时扩展内部自行禁用。
    const cachePath = path.join(path.dirname(this.policyPath), '..', 'desktop-cache', 'index.mjs');
    const cacheArgs = fs.existsSync(cachePath) ? ['-e', cachePath] : [];
    // 本地 Antigravity 子代理：开关打开时装载路由扩展，并备好 agent profile 与审批桥。
    // 只调用官方 ACP 接口；登录态由 CLI 自己管理，Desktop 不发起任何登录动作。
    const agy = this.agyOptions?.() ?? { enabled: false, fallbackAgent: 'worker' };
    const agyDir = path.join(path.dirname(this.policyPath), '..', 'desktop-agy');
    const agyPath = path.join(agyDir, 'index.mjs');
    let agyArgs: string[] = [];
    if (agy.enabled && fs.existsSync(agyPath)) {
      const runnerPath = path.join(agyDir, 'acp-runner.cjs');
      const workflowPath = path.join(agyDir, 'fallback-workflow.js');
      try {
        // 用 Desktop 自带的 runtime node 启动 runner（Windows 下是 node.exe），
        // 不能让 .cjs 靠 shebang 直接 spawn——Windows 无 shebang/可执行位语义，
        // 且用户机器 PATH 上可能没有外部 node。
        ensureAgyProfile(this.env.agentDir, runnerPath, this.env.executable!);
        const bridge = await this.ensureAgyBridge();
        env.PI_DESKTOP_AGY_ENABLED = '1';
        env.PI_DESKTOP_AGY_SCRIPT = workflowPath;
        env.PI_DESKTOP_AGY_FALLBACK_AGENT = agy.fallbackAgent;
        env.PI_DESKTOP_AGY_BRIDGE = bridge.path;
        env.PI_DESKTOP_AGY_TOKEN = bridge.token;
        agyArgs = ['-e', agyPath];
      } catch (e) {
        // 桥起不来就不路由：留在原 Pi 子代理路径，绝不降级成无审批执行。
        console.warn('[agy] bridge unavailable, keeping the Pi subagent path:', e);
      }
    }
    const args = [
      ...(this.env.launchArgs || []),
      '--mode', 'rpc',
      '--session', input.file,
      '--session-dir', this.ownedRoot,
      input.trustProject ? '--approve' : '--no-approve',
      '-e', this.policyPath,
      '-e', path.join(path.dirname(this.policyPath), 'mcp-bridge.mjs'),
      '-e', path.join(path.dirname(this.policyPath), 'retry-continuation.mjs'),
      ...askArgs,
      ...scheduleArgs,
      ...browserArgs,
      ...memoryArgs,
      ...subagentArgs,
      ...nudgeArgs,
      ...cacheArgs,
      ...agyArgs,
      // 调度守则随 desktop-schedule 扩展注入：用户要「定时干活」时引导模型用 desktop_schedule，
      // 而不是在会话里 sleep 等待（会话退出即丢失；与扩展共存亡，缺失时不注入）。
      ...(() => {
        // 编排角色守则：相位与用户权限解耦后，规划者的只读纪律由守则承担（行为约定，
        // 不是权限边界）。与调度守则一样随会话注入，用户不可见。
        const appended = [input.systemPrompt, scheduleArgs.length ? SCHEDULE_GUIDANCE : undefined,
          input.orchestrator ? ORCHESTRATOR_GUIDANCE : undefined].filter(Boolean).join('\n');
        return appended ? ['--append-system-prompt', appended] : [];
      })(),
      // 任务清单（desktop_update_plan）全模式可用：用户 2026-10-18 要求「所有模式都能建
      // 清单」——此前只 plan 模式注入，普通模式切进来后侧栏「进程」区块直接空掉，看起来
      // 像功能坏了（真实原因是工具没注入）。plan 模式仍是只读工具 + ask_user_question +
      // 清单；其他模式沿用各自 tools，仅把清单补进去（已显式列了 tools 的场景也补——
      // 调用方若不想让模型建清单可以不列，但那不是默认体验）。
      ...(() => {
        // 任何模式都不用 --tools 硬白名单（含 plan 冷启动）：pi 的 --tools 是进程级 allowlist，
        // 被排除的内置工具连注册表都不进，离开 plan 后 setActiveTools 恢复不了（切片 0/1 实测
        // "Tool write not found"，orchestrator-integration.test.ts 有坐实记录）。只读边界统一由
        // 策略扩展承担：session_start narrowToPlan 收窄 active 集 + tool_call 按模式 deny，
        // 离开 plan 时恢复（内存快照 + transcript 快照，见 desktop-policy/index.mjs）。
        // 调用方显式列出 tools 的场景仍尊重其选择（如子代理指定工具集）。
        const withPlan = (tools: string[]) => tools.includes('desktop_update_plan') ? tools : [...tools, 'desktop_update_plan'];
        return input.tools ? ['--tools', withPlan(input.tools).join(',')] : [];
      })(),
      ...(input.model ? ['--model', input.model] : []),
    ];
    const client = (this.clientFactory ?? ((cmd: string, a: string[], cwd: string, e: NodeJS.ProcessEnv) => new PiRpcClient(cmd, a, cwd, e)))(this.env.executable!, args, input.cwd, env);
    // 8–16MiB 盲区取证：会话 ≥8MiB 跳过明细、单帧 ≥16MiB 被丢弃，这个区间里的卡顿/丢帧
    // 只在 client diagnostic 事件里留痕（内存只保留最后一条，close 后即失）——带时间戳
    // 落盘到与 pi-stderr.log 同目录的 pi-rpc.log，供事后排查大会话断连。事件稀少，
    // 不做轮转；目录只建一次；落盘失败静默，绝不能影响会话主流程。
    let rpcLogReady = false;
    const rpcLogPath = path.join(piLogDir, 'pi-rpc.log');
    client.on('diagnostic', message => {
      if (!rpcLogReady) { try { fs.mkdirSync(piLogDir, { recursive: true }); rpcLogReady = true; } catch { return; } }
      fs.appendFile(rpcLogPath, `[${new Date().toISOString()}] ${String(message)}\n`, () => { /* 落盘失败不影响主流程 */ });
    });
    const view: PiRun = { ...(key !== fileKey(input.file) ? {historyKey:fileKey(input.file)} : {}), firstPromptModel: this.firstPromptModels.get(key), sidecarOf: input.sidecarOf, accessMode: input.permission, ...(input.orchestrator ? { orchestratorPair: input.orchestrator } : {}), executionMode: input.permission === 'plan' ? input.executionMode ?? 'ask' : input.permission, ...(input.orchestrator ? { userMode: input.permission } : {}), key, generation, cwd: input.cwd, file: input.file, status: 'starting', models: [], commands: [], pending: 0 };
    const run: Running = { projectOverride: !!(this.dataDir && input.orchestrator && readProjectOrchestratorPair(this.dataDir, input.cwd)), activity: 0, eventCount: 0, lastEventAt: Date.now(), promptSequence: 0, retryUncertain: false, stopUnconfirmed: false, retry: undefined!, retryReady: false, deferredQueue: [], stopEpoch: 0, policyReady: false, thirdPartyAsk: thirdPartyAsk.detected, outputPerformance: new OutputPerformanceTracker(generation), client, view, input, dialogs: new Map(), queueImages: [], ...(input.orchestrator ? { orchestrator: { machine: new OrchestratorMachine(input.orchestrator), planToolCalls: 0, userMode: input.permission } } : {}) };
    run.retry = new RetryGroups(state => {
      view.retryGroup = state;
      if (state?.error) {
        view.error = state.error;
        // A continuation ACK timeout does not prove the command did not start.
        // Keep Stop available until a real settlement/abort confirms quiescence.
        view.status = run.retryUncertain ? 'running' : 'error';
        if (!run.retryUncertain && view.timing) view.timing = { ...view.timing, endedAt: Date.now() };
      }
      if (this.active.get(key) === run) this.emit({ type: 'run', run: { ...view } });
    }, () => this.continueRetryGroup(run));
    this.active.set(key, run); this.emit({ type: 'run', run: { ...view } });
    this.ensureWatchdog();
    client.on('event', event => this.onEvent(run, event));
    client.on('closed', () => {
      if (this.active.get(key) !== run) return;
      this.active.delete(key);
      run.modelRefreshWork?.finish({ status: 'error', code: 'closed' });
      this.clearSettlement(run); run.retry.dispose(); ++run.stopEpoch;
      if (view.timing && view.timing.endedAt === undefined) view.timing = { ...view.timing, endedAt: Date.now() };
      view.status = 'error';
      run.outputPerformance.clear(); view.outputPerformance = undefined;
      const stderr = client.stderrDetail();
      // 红条归因：generic「已退出」只作兑底，已知因果故障优先展示；close() 自身也发
      // SIGTERM，本机主动断开不得表述成系统/外部杀进程。只含故障类别，不泄露 prompt/env。
      const suffix = stderr ? `\npi stderr：${stderr}` : '';
      const cause = client.failureReason?.().trim() ?? '';
      const causal = cause !== '' && cause !== 'pi 连接已关闭' && !cause.startsWith('pi 已退出');
      const exit = client.exitDetail?.() ?? '';
      const how = causal ? cause
        : client.closedLocally?.() ? 'Desktop 已主动断开该会话'
        : `pi 进程已退出${exit ? `（${exit}）` : ''}`;
      view.error = `${how}，请断开后重连。任务未自动重放。${suffix}`;
      // 子代理计数一并清零：侧栏 busy 判定含「runningSubagents > 0」，不清零会让
      // 已断开的错误态会话一直显示假忙（子代理进程随 pi 一起退出，快照也不会再更新）。
      view.runningSubagents = 0;
      this.clearDialogs(run); this.emit({ type: 'run', run: { ...view } });
      // sidecarOf 随事件带出：active 已 delete，消费端事后查 runs() 会漏（时序盲区）。
      this.emit({ type: 'closed', key, generation, ...(run.input.sidecarOf !== undefined ? { sidecarOf: run.input.sidecarOf } : {}) });
    });
    // pi 进程退出（含 Desktop 主动断开）时会把它内存里的旧 settings.json 副本整包写回，
    // 抹掉之后发生的包注册——「手动注册又被抹掉」的根因（2026-11-09 实测：注册 11 个包
    // 后被退出的长跑会话写回抹成 0）。child 'exit' 在 pi 落盘之后才触发，此刻补一次注册
    // 修复即可关掉「退出后窗口」。独立监听器：上面的主处理器在 close() 已把 run 摘出
    // active 时会早退，修复必须两条退出路径（自主退出 / 主动断开）都生效。
    client.on('closed', () => { if (this.dataDir) repairPackages(this.dataDir, this.env.agentDir); });
    let firstFrameScope = true; // get_state 阶段标记：超时 append 只贴在首帧阶段
    // 镜像尾窗订阅：compaction_end / agent_settled / 重试定时器的事件时刻读取都走
    // branchTailAsync（owner 内增量解析，读到刚落盘真值——事件时刻镜像必然落后，
    // 见 backend 内各读点注释）。订阅放在所有 client 事件回调挂载之后、首帧请求之前
    // ——既不漏事件，也赶在 pi 产出正文前就位。worker 内是内存查询，仅一次
    // IPC 往返；失败不阻塞会话启动，镜像读取处全部 try/catch fail-closed。
    await this.index.subscribe(key).catch(() => undefined);
    try {
      // 大会话的首帧加载（40MB/700 条含截图的会话实测 60s+）不能按固定 60s 判死——
      // 慢 ≠ 坏。预算按会话规模放宽，超时后重试一次，仍失败才带着规模信息报错。
      const budget = this.startupBudget(run.input.file);
      if (budget > 60_000) { view.stage = 'loading'; this.emit({ type: 'run', run: { ...run.view } }); } // 大会话立刻可见「加载中」
      let firstFrame: any;
      try { firstFrame = await client.request('get_state', {}, budget); }
      catch (e) {
        // 超时不判死：重试一次（RPC 客户端超时会 reject 但 pi 本体仍在加载，请求可重发）。
        if (this.active.get(key) !== run) throw e; // 等待期内 pi 崩溃/用户断开：closed 已移除 run，迟到 run 事件会造僵尸条目
        firstFrame = await client.request('get_state', {}, budget);
      }
      // 首帧成功后广播一次（starting 态带历史加载规模），让 UI 从「正在准备」变成「已连接，正在拉取模型」。
      view.model = firstFrame?.model ? { id: String(firstFrame.model.id), name: String(firstFrame.model.name || firstFrame.model.id), provider: String(firstFrame.model.provider), reasoning: !!firstFrame.model.reasoning, input: Array.isArray(firstFrame.model.input) ? firstFrame.model.input : undefined } : undefined;
      view.stage = undefined; // 历史已加载完，剩余是轻量的 models/commands 拉取
      this.emit({ type: 'run', run: { ...run.view } });
      firstFrameScope = false; // 之后是轻量的 models/commands 拉取，其超时不贴首帧文案
      const state = firstFrame;
      const models = await client.request('get_available_models');
      const commands = await client.request('get_commands');
      if (!run.policyReady) throw new Error('Desktop 工具权限扩展未成功加载，已断开 pi。');
      const cleanModel = (m: any) => ({ id: String(m.id), name: String(m.name || m.id), provider: String(m.provider), reasoning: !!m.reasoning, input: Array.isArray(m.input) ? m.input : undefined });
      view.models = (models?.models || []).map(cleanModel);
      view.model = state?.model ? cleanModel(state.model) : undefined;
      view.commands = (commands?.commands || []).filter((c: any) => !String(c.name).startsWith('desktop-retry-') && !String(c.name).startsWith('desktop-model-refresh-')).map((c: any) => ({ name: String(c.name), description: c.description, source: c.source, path: c.path ?? String(c.sourceInfo?.path ?? '') }));
      view.thinkingLevel = state?.thinkingLevel ?? 'off';
      view.thinkingLevels = (await client.request('get_available_thinking_levels').catch(() => ({levels: []})))?.levels ?? [];
      view.status = state?.isStreaming || state?.isCompacting ? 'running' : 'idle';
      view.stage = undefined;
      this.emit({ type: 'run', run: { ...view } }); this.emit({ type: 'sessions-changed' });
      this.refreshContextUsage(run); this.maybeRefreshModels(run);
      // 迟加载自愈：扩展/npm 包若在初次拉取后才注册命令（或初次拉取失败），
      // 命令列表会永远空。短延时后复检一次，有新增则更新并广播。
      run.recheckTimer = setTimeout(() => {
        if (run.client !== client || this.active.get(key) !== run) return;
        void client.request('get_commands').then((again: any) => {
          if (this.active.get(key) !== run || run.client !== client) return;
          const list = ((again?.commands || []) as any[]).filter((c: any) => !String(c.name).startsWith('desktop-retry-') && !String(c.name).startsWith('desktop-model-refresh-'))
            .map((c: any) => ({ name: String(c.name), description: c.description, source: c.source, path: c.path ?? String(c.sourceInfo?.path ?? '') }));
          if (list.length > view.commands.length) {
            view.commands = list;
            this.emit({ type: 'run', run: { ...view } });
          }
        }).catch(() => { /* 会话可能已关闭；下次打开补全面板时还会按需重拉 */ });
      }, 8000).unref();
      if (input.orchestrator && this.dataDir && input.sidecarOf === undefined) {
        try { writeSessionOrchestratorFlag(this.dataDir, fileKey(input.file), true); } catch { /* 落盘失败不影响已建立的会话 */ }
      }
      return { ...view };
    } catch (err) {
      // 首帧（含重试）超时仍失败：红条要能区分「真的坏了」与「太大/太慢」。
      const message = err instanceof Error ? err.message : String(err);
      if (firstFrameScope && /超时/.test(message)) {
        const scale = (() => { try { return `${(fs.statSync(run.input.file).size / 1_048_576).toFixed(1)} MB 历史`; } catch { return ''; } })();
        (err as Error).message = `${message}（会话较大时首次加载可能需要数分钟${scale ? `，本次针对 ${scale}` : ''}；可再次点击该会话重试）`;
      }
      if (this.active.get(key) === run) this.close(key);
      throw err;
    }
  }
  /** 周期哨兵：只在有活动 run 时启动一次，进程级共享，无 run 时空转成本可忽略。 */
  private async verifyStuckRun(run: Running) {
    const { key, generation } = run.view;
    const eventsAtCheck = run.eventCount;
    run.verifying = true;
    try {
      const state = await run.client.request('get_state', {}, 10_000).catch(() => null);
      if (!state) return; // pi 暂不可达：维持现状，下个窗口再试。
      // 等待期间来过任何事件（真活动）或 run 已被关闭/重连/进入停止流程 → 放弃本次结论。
      if (run.eventCount !== eventsAtCheck) return;
      if (this.active.get(key) !== run || run.view.generation !== generation) return;
      if (run.stopUnconfirmed) return;
      const piActive = state.isStreaming || state.isCompacting || (Number(state.pendingMessageCount) || 0) > 0;
      if (run.view.status === 'idle') {
        // 假 idle 自愈：pi 活跃（回合进行中/压缩中/有排队）而 Desktop 认为空闲 → 按 agent_start
        // 同语义拉直为 running 并广播（侧栏菊花、计时、停止随之恢复）。真空闲不动。
        if (!piActive) return;
        run.lastEventAt = Date.now();
        if (!run.view.timing || run.view.timing.endedAt !== undefined) run.view.timing = { startedAt: Date.now() };
        run.view.status = 'running';
        run.view.planReady = false;
        this.emit({ type: 'run', run: { ...run.view } });
        return;
      }
      if (run.view.status !== 'running') return;
      if (piActive) {
        run.lastEventAt = Date.now();
        return;
      }
      // forceSettle 内部走异步 owner 读（事件/哨兵时刻镜像必落后，见 forceSettle 注释）。
      await this.forceSettle(run);
    } finally {
      run.verifying = false;
    }
  }
  /** 结算事件丢失时的就地收尾：与 agent_settled 的非中间态分支同语义（队列还原、计时收口、
   *  上下文刷新、挂起切换下发、续发派发），endedAt 尽量取转写末条真实时间而非纠正时刻，
   *  计时条停在与真实完成一致的用时上。
   *  读末条时间戳必须走异步 owner 读（branchTailAsync）：哨兵触发时镜像大概率落后一条
   *  （落盘→镜像可见实测 ≥131ms），同步镜像读会拿到上一条时间戳，计时条静默少算。 */
  private async forceSettle(run: Running): Promise<void> {
    const key = run.view.key;
    if (this.active.get(key) !== run || run.view.status !== 'running') return;
    run.outputPerformance.clear();
    // 结算丢失同样打击重试链：组状态机只认 agent_settled，不补发就永远停在
    // phase='running'（横幅永续"等待模型响应"）。按 pi 已空闲的事实补发合成结算，
    // 让它按 lastOutcome 走完（completed/failed/exhausted→waiting）。若判为中间态
    // （排下了下一组退避），任务未结束：保持 running，只刷新静默起点与横幅。
    if (run.retry.event({ type: 'agent_settled', source: 'desktop-force-settle' })) {
      run.lastEventAt = Date.now();
      return;
    }
    const epoch = run.stopEpoch;
    const eventsAtRead = run.eventCount;
    const generation = run.view.generation;
    const current = () => this.active.get(key) === run && run.stopEpoch === epoch
      && run.view.generation === generation && run.view.status === 'running' && run.eventCount === eventsAtRead;
    let endedAt = Date.now();
    try {
      const last = (await this.index.branchTailAsync(fileKey(run.input.file), 1)).at(-1);
      const ts = last?.timestamp ? Date.parse(last.timestamp) : NaN;
      if (Number.isFinite(ts) && ts > (run.view.timing?.startedAt ?? 0) && ts <= endedAt) endedAt = ts;
    } catch { /* owner 读不可用时退回当前时刻（fail closed，不伪造时间戳）。 */ }
    if (!current()) return;
    // 结算保持（hold）：纠正命中时不收口——保持 running、计时延续，把结算权交给纠正回合。
    // 否则宿主会在纠正返回前广播「完成」，自动化/通知/移动端全部提前收尾（实测两步工作流
    // 的第二步在纠正回合尚未开始时就被投递，第一步被误判成功）。
    // 必须在守卫之前取：escalated 分支会自己清掉 held，晚一步就读不到「本轮曾被扣下结算」这件事。
    const wasHeld = !!run.workflowScript?.held;
    const guard = this.workflowScriptGuard(run);
    if (guard === 'corrected') return;
    if (run.workflowScript) run.workflowScript.held = false;
    if (run.view.timing && run.view.timing.endedAt === undefined) run.view.timing = { ...run.view.timing, endedAt };
    run.view.queue = [...run.deferredQueue]; run.view.pending = run.deferredQueue.length; run.queueImages = [];
    run.view.status = 'idle';
    this.refreshRunningSubagents(key);
    this.refreshContextUsage(run);
    void this.flushPendingSwitches(key);
    if (guard === 'none' && !run.workflowScript?.suppressDeferred && run.view.retryGroup?.phase === 'completed') this.dispatchDeferred(run);
    this.emit({ type: 'run', run: { ...run.view } });
    // 与 agent_settled 同语义收尾（#243）：假 running 自愈把 run 拉直为 idle 后，编排状态机
    // 必须同步推进——否则任务 phase 永远非终态，扩展斜杠命令被 orchestratorBlocksSlash
    // 拦到用户手点停止为止（2026-12-21 实报：模型空闲 15 分钟后 /goal-resume 仍被拒）。
    // advanceOrchestrator 自带 stopEpoch/generation/dispatching 守卫，与正常结算同一入口。
    if (run.orchestrator) void this.advanceOrchestrator(run, undefined, guard);
    // 之前被守卫扣下的结算只能在这里补发：forceSettle 是「agent_settled 事件丢失」的收尾通道，
    // 它只发 run 事件；不补一发终态信号，排队等待该回合的自动化步骤会永远停在 running。
    if (wasHeld) this.emit({ type: 'rpc', key, generation, event: { type: 'agent_settled', source: 'desktop-force-settle' } });
  }
  private onEvent(run: Running, event: Record<string, any>) {
    if (this.active.get(run.view.key) !== run) return;
    run.eventCount++; run.lastEventAt = Date.now();
    const { key, generation } = run.view;
    // Completion updates piggyback on the existing run emit; deltas only sample locally.
    // Stopping fences late starts as well as late completions after abort.
    if (run.view.status !== 'stopping' && !run.stopUnconfirmed) {
      const outputPerformance = run.outputPerformance.observe(event, generation);
      if (outputPerformance) run.view.outputPerformance = outputPerformance;
    }
    if (event.type === 'extension_ui_request') {
      // SAFETY: pi 的 RPC 帧是裸 JSON，没有编译期类型；上面的 event.type 判别式
      // 已确定这是 extension_ui_request 帧，其 id/method/title 形状由 pi 1.4.0 契约保证。
      const req = event as unknown as PiUiRequest;
      if (req.method === 'input' && req.title === 'desktop-automation') {
        // desktop_schedule 工具的调度请求：主进程程序化应答，不进对话框 UI。
        if (run.view.status === 'stopping') { run.client.send({ type: 'extension_ui_response', id: req.id, cancelled: true }); return; }
        const result = runAutomationBridge(this.automations, { cwd: run.input.cwd, permission: run.input.permission }, String(req.placeholder ?? ''));
        run.client.send({ type: 'extension_ui_response', id: req.id, value: JSON.stringify(result) });
        return;
      }
      if (req.method === 'input' && req.title === 'desktop-handoff') {
        // desktop_handoff：异步（目标会话可能需要重连），应答结果含目标会话与排队状态。
        if (run.view.status === 'stopping') { run.client.send({ type: 'extension_ui_response', id: req.id, cancelled: true }); return; }
        const payload = String(req.placeholder ?? '');
        void runHandoffBridge(this.handoff, { cwd: run.input.cwd, sourceSessionKey: key, permission: run.input.permission }, payload)
          .then(result => { if (this.active.get(key) === run) run.client.send({ type: 'extension_ui_response', id: req.id, value: JSON.stringify(result) }); })
          .catch(() => { if (this.active.get(key) === run) run.client.send({ type: 'extension_ui_response', id: req.id, value: JSON.stringify({ ok: false, error: '交接服务异常' }) }); });
        return;
      }
      if (req.method === 'input' && req.title === 'desktop-browser') {
        // desktop_browser：先 fail-closed 校验；合法载荷不弹卡片，以 browser-agent 事件
        // 转交渲染层浏览器执行器（输入注入 webview guest，不碰系统鼠标/键盘）。
        if (run.view.status === 'stopping') { run.client.send({ type: 'extension_ui_response', id: req.id, cancelled: true }); return; }
        const norm = normalizeBrowserPayload(String(req.placeholder ?? ''));
        if (!norm.ok) { run.client.send({ type: 'extension_ui_response', id: req.id, value: JSON.stringify({ ok: false, error: norm.error }) }); return; }
        // 只转发校验后的参数：原始载荷可能带越界值（timeoutMs=99999 等），渲染层拿到的
        // placeholder 必须与 norm.params 一致——校验不能只在主进程「判一下」就透传原文。
        const request: PiUiRequest = { ...req, placeholder: JSON.stringify(norm.params) };
        const timer = setTimeout(() => {
          run.dialogs.delete(req.id);
          if (this.active.get(key) === run) run.client.send({ type: 'extension_ui_response', id: req.id, value: JSON.stringify({ ok: false, error: `浏览器操作超时（${Math.round(BROWSER_DIALOG_TIMEOUT_MS / 1000)}s）` }) });
        }, BROWSER_DIALOG_TIMEOUT_MS);
        run.dialogs.set(req.id, { timer, method: 'input', request });
        this.emit({ type: 'browser-agent', key, generation, request });
        return;
      }
      if (req.method === 'setStatus' && req.statusKey === 'desktop-policy' && req.statusText) run.policyReady = true;
      if (req.method === 'setStatus' && req.statusKey === 'desktop-model-refresh-ready') {
        if (req.statusText === generation) run.modelRefreshReady = true;
        return;
      }
      if (req.method === 'setStatus' && req.statusKey === 'desktop-model-refresh-result') {
        try {
          const result = JSON.parse(String(req.statusText ?? ''));
          if (result.generation === generation && result.token === run.modelRefreshWork?.token)
            run.modelRefreshWork?.finish({ status: result.status, code: result.code });
        } catch { /* Malformed/stale receipts are never success. */ }
        return;
      }
      if (req.method === 'setStatus' && req.statusKey === 'desktop-retry-ready' && req.statusText === generation) {
        run.retryReady = true;
        return;
      }
      if (req.method === 'setStatus' && req.statusKey === 'desktop-retry-settled') {
        try {
          const result = JSON.parse(String(req.statusText ?? ''));
          if (result.generation === generation && result.token === run.settlement?.token) {
            this.clearSettlement(run);
            this.onEvent(run, { type: 'agent_settled', source: 'desktop-wait-for-idle' });
          }
        } catch { /* Ignore malformed/stale bridge notifications. */ }
        return;
      }
      if (run.view.status === 'stopping' && ['select', 'confirm', 'input', 'editor'].includes(req.method)) { if (run.askBridge) run.askBridge.cancelled = true; run.client.send({ type: 'extension_ui_response', id: req.id, cancelled: true }); return; } // 防御：常规路径 stop() 已同步清桥，这里兜 stopping 期间产生的桥
      // 第三方 ask 桥接：native select/input → 合成 desktop-ask 卡片，或按 plan 自动应答。
      // 必须排在通用注册之前：被桥接的原生请求不进 dialogs、不 emit 原样 UI。
      if (run.thirdPartyAsk && (req.method === 'select' || req.method === 'input') && this.bridgeAskUiRequest(run, req)) return;
      if (['select', 'confirm', 'input', 'editor'].includes(req.method)) {
        const timer = typeof req.timeout === 'number' && Number.isFinite(req.timeout) && req.timeout > 0 ? setTimeout(() => { run.dialogs.delete(req.id); this.emit({ type: 'rpc', key, generation, event: { type: 'ui-expired', id: req.id } }); }, Math.max(0, req.timeout)) : undefined;
        run.dialogs.set(req.id, { timer, method: req.method, request: req });
      }
      this.emit({ type: 'ui', key, generation, request: req }); return;
    }
    if (event.type === 'extension_error' && event.extensionPath === `command:desktop-model-refresh-${generation}`) {
      run.modelRefreshWork?.finish({ status: 'error', code: 'refresh' });
      return; // no raw extension exception (config may contain secrets)
    }
    if (event.type === 'extension_error' && run.settlement && event.extensionPath === `command:desktop-retry-${generation}-settle`) {
      this.clearSettlement(run);
      run.retryUncertain = true;
      run.retry.fail(event.error || '运行时确认空闲失败（扩展报错），已暂停自动续接；请重新发送任务以恢复。');
    }
    if (event.type === 'extension_error' && run.retry.recovering &&
      (event.extensionPath === `command:desktop-retry-${generation}` || event.event === 'send_message')) {
      run.retry.fail(event.error || 'Desktop continuation failed');
    }
    if (event.type === 'extension_error' && event.extensionPath === `command:desktop-retry-${generation}-workflow-script`) {
      // 只有纠正仍在等待启动时才归因：用户停止/新任务之后的迟到错误不得伪造错误卡
      // （stop()/prompt(startsGroup) 已整体重置 workflowScript，这里再兜一层时序）。
      if (run.workflowScript?.pendingCorrection) void this.failWorkflowScriptCorrection(run, event.error || 'Desktop workflow-script correction failed');
    }
    const orch = run.orchestrator;
    if (orch?.taskId) {
      if (event.type === 'agent_start') { orch.ended = false; orch.turnError = undefined; }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const reason = event.message.stopReason;
        orch.turnError = reason === 'error' || reason === 'aborted' ? String(event.message.errorMessage || reason) : undefined;
      }
      if (event.type === 'agent_end') orch.ended = true;
      // Consume one genuine end before settlement can affect run status or advance a role.
      if (event.type === 'agent_settled' && !run.stopUnconfirmed) {
        if (!orch.ended) return;
        orch.ended = false;
      }
    }
    if (event.type === 'tool_execution_end' && run.orchestrator && !(event as any).isError) {
      // 答完声明只在「用户提问开启的规划回合」里成立：嵌套调用（ctx.executeTool / codemode
      // 内部）也带 tool_execution_end 与 parentToolCallId，不是模型直接发起的声明，一律忽略；
      // 阶段判定再挡掉执行/复核/接管/结论回合里的误调，避免把编排续跑当成「问题已答完」。
      if (event.toolName === PLAN_TOOL_NAME) run.orchestrator.planToolCalls += 1;
      else if (event.toolName === ANSWER_TOOL_NAME
        && run.orchestrator.machine.task(run.orchestrator.taskId ?? '')?.phase === 'planning'
        && !run.orchestrator.answeredToolCallId) {
        run.orchestrator.answeredToolCallId = event.toolCallId;
      }
    }
    // 孤儿 workflow 脚本事件跟踪：
    // 1) agent_start 复位本回合状态（保留 corrected，以便纠正回合再次贴脚本时升级报错）；
    // 2) 本回合出现 subagent 工具错误时标记 errorSeen；
    // 3) assistant 以 stop 正常收口时判定消息形状（仅在 errorSeen 或纠正回合内激活，避免误拦正常代码回答）。
    if (event.type === 'agent_start' && run.workflowScript) {
      const correctionStarting = !!run.workflowScript.pendingCorrection;
      run.workflowScript.errorSeen = false;
      run.workflowScript.candidate = false;
      // 纠正回合启动只撤哨兵，不撤 corrected；否则同一回合后面的孤儿脚本会被
      // 当作普通回复，stopReason=stop 正常结算并把自动化第二步提前派出去。
      // 每个真实回合都要重新评估自己的 message_end；只在普通新回合清空纠正资格。
      // 纠正回合本身保留 corrected，便于检测它再次只贴脚本；同时清 evaluated/last，
      // 让这次结算重新判定而不是复用首次拦截的 cached 'corrected'。
      run.workflowScript.evaluated = false;
      run.workflowScript.last = undefined;
      if (!correctionStarting) {
        run.workflowScript.corrected = false;
        run.workflowScript.held = false;
      }
      if (run.workflowScript.timer) { clearTimeout(run.workflowScript.timer); run.workflowScript.timer = undefined; }
      run.workflowScript.pendingCorrection = undefined; // 纠正回合已真实开始，哨兵退役
    }
    if (event.type === 'tool_execution_end' && event.toolName === 'subagent') {
      // 只有 workflow 协议失败才武装守卫；后续一次成功调用说明模型已改用真实子代理，
      // 立刻撤销资格（否则末条只是贴了段脚本作说明也会被误判为未交付）。
      const g = this.wfGuard(run);
      if ((event as any).isError) g.errorSeen = isWorkflowProtocolFailure(event.result);
      else g.errorSeen = false;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const g = run.workflowScript;
      if (g) {
        if (event.message.stopReason === 'stop') {
          g.candidate = (g.errorSeen || g.corrected) && isOrphanWorkflowScriptMessage(event.message);
        } else {
          // 非正常收口（error/aborted/length/toolUse）不构成交付，顺手清掉过期候选：
          // 截断回合的正文本身不完整，按未收口交给既有中止/重试语义，守卫不插手。
          g.candidate = false;
        }
      }
    }
    if (['agent_start', 'message_start', 'auto_retry_start', 'agent_settled'].includes(event.type)) ++run.activity;
    if (event.type === 'agent_start' || event.type === 'agent_settled') this.clearSettlement(run);
    if (event.type === 'agent_settled') run.retryUncertain = false;
    const intermediateSettlement = run.retry.event(event);
    if ((event.type === 'auto_retry_end' && run.retry.needsSettlement)
      || (event.type === 'agent_end' && event.willRetry === false && run.retry.tracking)) this.ensureSettlement(run);
    // 普通回合的 agent_end（非重试链、不会自动续跑）：pi 每个回合结束都先发它，比
    // agent_settled 更早且更可靠（settled 在事件流里丢失时，旧逻辑只能干等 120s
    // watchdog，计时条白转两分钟，实测多次复现）。这里主动 get_state 快速核实一次：
    // pi 确认真空闲（isStreaming/isCompacting/pending 均假）立即收口，真还在跑则
    // 什么都不做，交给后续 agent_start/settled 或 120s watchdog。
    // 信号判定（tracking 不是依据——每个普通 prompt 都 begin，tracking 恒真）：
    //  · willRetry===true：pi 还要继续（工具循环/重试/steering），绝不收口；
    //  · willRetry===false：上面已起 settlement 握手（run.settlement 非空），让它走；
    //  · willRetry===undefined：pi bundle 普通回合结束的裸 agent_end，正是要探测的。
    // 有待审批框/停止未确认/握手中/已在核实时同样不收口。
    if (event.type === 'agent_end' && event.willRetry === undefined
      && run.view.status === 'running'
      && !run.stopUnconfirmed && !run.settlement
      && run.dialogs.size === 0 && !run.verifying) {
      void this.verifyStuckRun(run);
    }
    if (event.type === 'agent_start') run.retryEntryId = undefined;
    if ((event.type === 'agent_start' || event.type === 'auto_retry_start' || event.type === 'compaction_start') && run.view.status !== 'stopping') {
      if (!run.view.timing || run.view.timing.endedAt !== undefined) run.view.timing = { startedAt: Date.now() };
      run.view.status = 'running';
      run.view.planReady = false;
    }
    // 压缩状态贯通到渲染层：过程列表据此显示「正在压缩上下文」。
    if (event.type === 'compaction_start') {
      run.view.compacting = true;
      this.compactionStarts.set(run, Date.now());
    }
    if (event.type === 'compaction_end') {
      run.view.compacting = false;
      // 手动 /compact 不发 agent_settled，而 compaction_start 已把 status 置 running。
      // RPC 超时（大会话常态：实测 518MB 会话压缩 143s 后失败）时 settleAfterCompact
      // 故意不收口、等本事件——若这里只清 compacting 不改 status，会话永久停在 running：
      // 计时条「已工作」无限增长、发送/重试/重载全被 guard 拒绝、停止也解不开
      // （2026-11-03 用户实报）。压缩是原子操作，end 到达即代表内核侧结束，必须收口。
      this.settleAfterCompact(key, run);
      // 压缩后 tokens 直接取 result.estimatedTokensAfter（与 tokensBefore 同一投影估算口径；
      // 留痕时 getContextUsage 为 null，stats 轮询拿不到）。失败/中止压缩 result 为 undefined，
      // 不发记录（desktop-policy 也没写留痕，无锚点可匹配）。
      // 留痕条目刚随压缩落盘（session_compact 扩展先于 compaction_end await 完成落盘），
      // 而镜像由 changed 推送刷新（落盘→可见实测 ≥131ms）——事件时刻同步镜像读必然
      // 命中不到留痕或命中上一次压缩的旧留痕。必须走异步 owner 读（增量解析读真值）。
      if (event.result) {
        const compactionStartedAt = this.compactionStarts.get(run);
        const tokensAfter = Number(event.result.estimatedTokensAfter);
        if (!(tokensAfter > 0)) return; // 字段缺失/非法时 fail closed：留痕退化为「压缩前」口径
        const epoch = run.stopEpoch;
        void (async () => {
          let entry: import('../../shared/pi').PiEntry | undefined;
          try {
            entry = [...await this.index.branchTailAsync(fileKey(run.input.file), 64)].reverse().find((e: import('../../shared/pi').PiEntry) => e.customType === 'desktop-compaction');
          } catch { return; } // owner 读不可用：放弃回填，留痕退化为「压缩前」口径（fail closed）
          // 拿不到留痕条目就不发事件：伪造 at=Date.now()/contextWindow=0 是 AGENTS.md
          // 禁止的兜底——渲染层本就有「不匹配则退化为压缩前口径」的分支，不发比发错更安全。
          // 留痕发生在 compaction_end 前（同一次扩展调用），历史压缩留痕不可回填本次。
          const data = entry?.data as Record<string, unknown> | undefined;
          const at = Number(data?.at);
          const contextWindow = Number(data?.contextWindow);
          if (!(at > 0) || !(contextWindow > 0)) return;
          // 精确的轮次边界（不是「多等一会/放宽窗口」）：留痕必须在本次 start 后，
          // 且同一锚点不能再次冒充后一次 compaction_end。
          if (compactionStartedAt !== undefined && at < compactionStartedAt) return;
          if ((this.compactionAnchors.get(run) ?? 0) >= at) return;
          // 异步往返期间的代际守卫（沿用文件里 generation/stopEpoch 的 current() 口径）：
          // 会话已断开/重连/进入停止流程的结论一律丢弃。
          if (this.active.get(key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation) return;
          this.compactionAnchors.set(run, at);
          this.emit({ type: 'compaction-record', key, generation, at, tokensAfter, contextWindow });
        })();
      }
    }
    let workflowHold = false;
    if (event.type === 'agent_settled') {
      this.clearDialogs(run);
      if (!run.stopUnconfirmed) {
        run.view.queue = [...run.deferredQueue]; run.view.pending = run.deferredQueue.length; run.queueImages = [];
      }
      if (intermediateSettlement) {
        run.view.status = 'running';
        if (!run.retryEntryId) {
          // 失败 assistant 条目是本轮最后一条，事件到达时镜像停在它之前（同 compaction_end：
          // 落盘→镜像可见 ≥131ms），同步镜像读会拿到 stopReason≠error 的上一条，重试组以
          // 「重试上下文已变化」误报收场。走异步 owner 读刚落盘的真值。
          const epoch = run.stopEpoch;
          const activity = run.activity;
          const retryState = run.retry.state;
          const current = () => this.active.get(key) === run && run.stopEpoch === epoch
            && run.view.generation === generation && run.activity === activity && run.retry.state === retryState;
          void (async () => {
            let entry: import('../../shared/pi').PiEntry | undefined;
            try {
              entry = [...await this.index.branchTailAsync(fileKey(run.input.file), 64)].reverse().find(e => e.type === 'message' || e.type === 'custom_message');
            } catch { return; } /* owner 读不可用：定时器保持 fail-closed（无已持久化的失败条目不猜 id） */
            if (!entry) return;
            // 异步往返期间的代际守卫；retryEntryId 已被其它路径赋值时也不覆盖。
            if (!current()) return;
            if (run.retryEntryId) return;
            if (entry.message?.role === 'assistant' && entry.message.stopReason === 'error') run.retryEntryId = entry.id;
          })();
        }
      } else {
        const guard = this.workflowScriptGuard(run);
        if (guard === 'corrected') {
          // 结算保持（同 forceSettle）：纠正回合接管，本轮不收口、不派发排队追问。
          workflowHold = true;
        } else {
          if (run.workflowScript) run.workflowScript.held = false; // 真实结算照常外发，保持结束
          if (run.view.timing) run.view.timing = { ...run.view.timing, endedAt: Date.now() };
          if (run.view.status !== 'stopping' && !run.stopUnconfirmed) { run.view.status = 'idle'; this.refreshRunningSubagents(key); }
          this.refreshContextUsage(run);
          void this.flushPendingSwitches(key);
          if (guard === 'none' && !run.workflowScript?.suppressDeferred && run.view.retryGroup?.phase === 'completed') this.dispatchDeferred(run);
        }
        if (run.orchestrator) void this.advanceOrchestrator(run, undefined, guard);
      }
    }
    // 一次模型调用刚结束、下一次尚未开始：挂起的模型/思考切换在这里下发，并顺带刷新上下文占用。
    if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message?.stopReason !== 'error' && event.message?.stopReason !== 'aborted') { void this.flushPendingSwitches(key); this.refreshContextUsage(run); }
    if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message?.stopReason !== 'error' && event.message?.stopReason !== 'aborted' && !run.workflowScript?.candidate && event.message?.content?.some((c: any) => c.type === 'text' && c.text?.trim()) && run.view.accessMode === 'plan') run.view.planReady = true;
    if (event.type === 'queue_update' && !run.stopUnconfirmed) {
      const prev = (run.view.queue ?? []).slice(0, (run.view.queue?.length ?? 0) - run.deferredQueue.length);
      const usedPrev = new Set<number>(), usedStaged = new Set<number>();
      // 先清掉过期暂存（从未被任何 queue_update 确认的陈旧登记），防止漏配给后来的同文项。
      const now = Date.now();
      run.queueImages = run.queueImages.filter(s => now - s.at < QUEUE_IMAGE_STAGE_TTL);
      run.view.queue = (['steering','followUp'] as const).flatMap(kind => (Array.isArray(event[kind]) ? event[kind] : []).map((item: any) => {
        const text = typeof item === 'string' ? item : String(item.text ?? item.message ?? '');
        const behavior = kind === 'steering' ? 'steer' as const : 'followUp' as const;
        // pi 的 queue_update 只回文本。图片按 文本+behavior+出现次序 接回：先在旧视图项里
        // 续接已关联的图（重复文本按第几次出现一一对应），没有再消费 prompt 时的暂存登记；
        // 都不命中保持纯文本——pi 改写过的文本安全落空，绝不把图错配给文本不同的排队项。
        let images: PiImage[] | undefined;
        const pi = prev.findIndex((q, i) => !usedPrev.has(i) && !!q.images?.length && q.text === text && q.behavior === behavior);
        if (pi >= 0) {
          usedPrev.add(pi); images = prev[pi].images;
          if (prev[pi].pendingSync) {
            // 乐观入队项的图在暂存池里还有一份成双登记，一并消费，避免重复配给后到的同文项。
            const si = run.queueImages.findIndex((s, i) => !usedStaged.has(i) && s.text === text && s.behavior === behavior);
            if (si >= 0) usedStaged.add(si);
          }
        } else {
          const si = run.queueImages.findIndex((s, i) => !usedStaged.has(i) && s.text === text && s.behavior === behavior);
          if (si >= 0) { usedStaged.add(si); images = run.queueImages[si].images; }
        }
        return images?.length ? { text, behavior, images } : { text, behavior };
      }));
      if (usedStaged.size) run.queueImages = run.queueImages.filter((_, i) => !usedStaged.has(i));
      run.view.queue.push(...run.deferredQueue);
      run.view.pending = run.view.queue.length;
    }
    // Event-level subagent persistence: works for ANY subagent implementation
    // (official, npm pi-subagents, custom) by observing RPC events, not extension internals.
    if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(event.type) && event.toolName === 'subagent') {
      persistSubagentEvent(this.env.agentDir, key, String(event.toolCallId ?? ''), event);
      // 子代理 start/update/end 都与「这个会话还有没有子代理在跑」相关：顺手把该会话的
      // 运行中计数算进 run view 并广播。侧栏会话行的菊花据此在主 run 结束后继续转
      // （用户 2026-10-17：不然会以为任务已结束）。主 run 通常正在 running，这里只是
      // 给 view 补一个字段，不引入新事件类型。
      this.refreshRunningSubagents(key);
    }
    // 第三方 ask 桥接：暂存问卷入参（不可桥接时为 undefined，原生请求走通用对话框降级）。
    // 校验失败没有 UI 请求直接 end：stash 未消费即被下面清理，不留悬挂状态。
    // 取消态残留的旧桥必须先丢弃（in-process subagent 可在旧工具收尾期并发新问卷），
    // 否则新问卷首个请求会被旧桥的 cancelled 分支吞掉——用户没见卡片，模型却收到「拒绝」。
    // 未取消且未答的旧桥不动：并发时新请求走 fail-open 通用对话框（见 bridgeAskUiRequest）。
    if (run.thirdPartyAsk && event.type === 'tool_execution_start' && event.toolName === 'ask_user_question') {
      if (run.askBridge?.cancelled) run.askBridge = undefined;
      const questions = bridgeableQuestions(event.args);
      run.pendingAskArgs = questions ? { toolCallId: String(event.toolCallId ?? ''), questions } : undefined;
    }
    if (run.thirdPartyAsk && event.type === 'tool_execution_end') {
      const toolCallId = String(event.toolCallId ?? '');
      if (toolCallId && run.pendingAskArgs?.toolCallId === toolCallId) run.pendingAskArgs = undefined;
      if (toolCallId && run.askBridge?.toolCallId === toolCallId) {
        const id = run.askBridge.requestId;
        const dialog = run.dialogs.get(id);
        if (dialog) {
          clearTimeout(dialog.timer); run.dialogs.delete(id);
          this.emit({ type: 'rpc', key, generation, event: { type: 'ui-expired', id } });
        }
        run.askBridge = undefined;
      }
    }
    // Preserve the CLI boundary for diagnostics without advertising a final Desktop
    // settlement to automation/notifications while an outer retry is pending.
    // 纠正保持期的结算以「中间态」形状转发：自动化不认作步骤完成、徽标/移动端不报完结，
    // 渲染层照常退休本轮工具步骤并刷新历史（desktop_retry_group_wait 的既有语义）。
    this.emit({ type: 'rpc', key, generation, event: intermediateSettlement || workflowHold ? { type: 'desktop_retry_group_wait', retryGroup: run.view.retryGroup } : event });
    // message_update / tool_execution_update 逐 delta 到达（每秒几十个），上面的分支
    // 不会在它们上改 view；逐条重发完整 run 视图只会让渲染层每秒白渲染几十次。
    if (event.type !== 'message_update' && event.type !== 'tool_execution_update') this.emit({ type: 'run', run: { ...run.view } });
    this.maybeRefreshModels(run);
  }
  private clearSettlement(run: Running) {
    if (run.settlement) clearTimeout(run.settlement.timer);
    run.settlement = undefined;
  }
  private ensureSettlement(run: Running) {
    if (run.settlement) return;
    const token = randomUUID(), epoch = run.stopEpoch;
    const current = () => this.active.get(run.view.key) === run && run.stopEpoch === epoch && run.settlement?.token === token;
    const fail = (error: unknown) => {
      if (!current()) return;
      this.clearSettlement(run);
      run.retryUncertain = true;
      run.retry.fail(error);
    };
    // Native settlement normally arrives in the same event drain. Only ask the
    // command bridge if it did not; never infer settlement from agent_end/state.
    const timer = setTimeout(() => {
      if (!current()) return;
      if (!run.retryReady) { fail(new Error('运行时缺少安全空闲确认扩展，无法自动续接；请重新发送任务以恢复。')); return; }
      // 一次回执丢失不等于运行时异常：token 幂等（回执按 token 匹配），同一确认命令
      // 最多探测 3 次（10s RPC 超时 + 5s 间隔，总窗口约 45s），期间运行时恢复空闲即
      // 正常续接；仍无回执才降级为手动恢复。进程死亡由 current() 收敛。
      let attempts = 0;
      const probe = () => {
        if (!current() || run.view.status === 'stopping') return;
        attempts++;
        const next = () => {
          if (!current()) return;
          if (attempts >= 3) { fail(new Error('多次确认运行时空闲失败，已暂停自动续接；请重新发送任务以恢复。')); return; }
          run.settlement!.timer = setTimeout(probe, 5_000);
          run.settlement!.timer.unref?.();
        };
        void run.client.request('prompt', { message: `/desktop-retry-${run.view.generation}-settle ${JSON.stringify({ generation: run.view.generation, sessionFile: run.input.file, token })}` }, 10_000).then(() => {
          // RPC 完成但尚未见到 desktop-retry-settled 回执：确认可能仍在路上，间隔复查。
          if (current()) next();
        }).catch(next);
      };
      probe();
    }, 250);
    timer.unref?.();
    run.settlement = { token, timer };
  }
  private async continueRetryGroup(run: Running) {
    const { key, generation } = run.view;
    const epoch = run.stopEpoch;
    const failedEntryId = run.retryEntryId;
    run.retryEntryId = undefined;
    const current = () => this.active.get(key) === run && run.stopEpoch === epoch && run.view.status !== 'stopping';
    if (!current()) return;
    if (!run.retryReady) throw new Error('Desktop 安全续接扩展未就绪，未自动重放任务。');
    // Read the persisted active branch tip, not the last UI message or abandoned leaves.
    // 异步 owner 读：定时器触发时同样可能镜像落后（与 onEvent 同源），且本函数本就是 async。
    const entry = [...await this.index.branchTailAsync(fileKey(run.input.file), 8)].reverse().find(e => e.type === 'message' || e.type === 'custom_message');
    if (!current()) return;
    if (!failedEntryId || entry?.id !== failedEntryId || entry.message?.role !== 'assistant' || entry.message.stopReason !== 'error') throw new Error('重试上下文已变化，未自动重放任务。');
    const state = await run.client.request('get_state', {}, 5_000);
    if (!current()) return;
    if (state?.isStreaming || state?.isCompacting || state?.pendingMessageCount > 0) throw new Error('pi 尚未完全空闲，未重复分发重试。');
    if (!current()) return;
    this.checkProjectPair(run);
    const stateAtDispatch = run.retry.state;
    try {
      await run.client.request('prompt', { message: `/desktop-retry-${generation} ${JSON.stringify({ generation, sessionFile: run.input.file, entryId: entry.id, group: run.view.retryGroup!.group })}` }, 10_000);
    } catch (error) {
      if (!current()) return;
      // Observable progress is stronger evidence than an old/missing ACK. Do not
      // cancel a later group's timer (or a fresh task) because this ACK was late.
      if (run.retry.state !== stateAtDispatch) return;
      run.retryUncertain = true;
      throw error; // stop outer dispatch, but retain a cancellable running view
    }
  }
  private dispatchDeferred(run: Running, explicit = false) {
    if (!run.deferredQueue.length || run.view.status === 'stopping' || run.stopUnconfirmed || run.retryUncertain) return;
    const epoch = run.stopEpoch;
    const retryState = run.retry.state;
    // Run after the current settled notification has been delivered; never dispatch
    // inside the callback that consumes it, and never send an item twice on timeout.
    queueMicrotask(() => {
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch || run.retry.state !== retryState || run.view.status !== 'idle' || (!explicit && run.view.retryGroup?.phase !== 'completed')) return;
      const item = run.deferredQueue.shift();
      if (!item) return;
      run.view.queue = [...run.deferredQueue]; run.view.pending = run.deferredQueue.length;
      void this.prompt(run.view.key, item.text, item.behavior, item.images, true).catch(error => {
        if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return;
        // Acceptance may be unknown. Surface the error, never put the sent item back.
        run.view.error = String(error instanceof Error ? error.message : error);
        this.emit({ type: 'run', run: { ...run.view } });
      });
    });
  }
  async prompt(key: string, text: string, behavior: 'steer' | 'followUp', images?: import('../../shared/composer').PiImage[], dispatchDeferred = false, firstPrompt?: ModelIdentity & { generation: string }): Promise<string | undefined> {
    if (!text.trim() || text.length > 200_000) throw new Error('输入为空或超过 200000 字符');
    const run = this.get(key); this.assertModelsUnlocked(run);
    if (run.orchestrator) {
      if (run.pairInvalidated && !dispatchDeferred && run.view.status === 'idle' && !run.pairStop && !run.stopUnconfirmed && !run.deferredQueue.length && !run.orchestrator.dispatching) {
        const pair = this.projectPairFor(run.input.cwd);
        if (!pair) throw new Error('Orchestrator 配对不可用，请重新配置项目或全局配对。');
        run.projectOverride = !!(this.dataDir && readProjectOrchestratorPair(this.dataDir, run.input.cwd));
        run.input.orchestrator = pair;
        run.view.orchestratorPair = pair;
        run.orchestrator.machine = new OrchestratorMachine(pair);
        run.pairInvalidated = false;
      }
      // Resolve an updated pair only for a new explicit task after cancellation.
      // onOrchestratorPreferencesChanged already cancels the old task and reclaims its
      // queue; the next user task re-enters through connect/enable with the new pair.
      this.checkProjectPair(run);
    }
    const expected = run.view.firstPromptModel;
    if (expected || firstPrompt) {
      if (!expected || !firstPrompt || firstPrompt.generation !== run.view.generation || run.firstPromptSending || run.modelSwitching
        || expected.provider !== firstPrompt.provider || expected.id !== firstPrompt.id
        || run.view.model?.provider !== expected.provider || run.view.model.id !== expected.id || run.view.status !== 'idle') {
        throw new Error('首条消息尚未确认会话模型，请检查模型后重试。');
      }
    }
    if (!['idle', 'running'].includes(run.view.status) || run.stopUnconfirmed || run.retryUncertain) throw new Error('当前会话暂不能发送；请先停止确认执行状态');
    // 斜杠分类一次，供三处使用：计划模式拒绝、编排任务活跃时拒绝、编排 idle 跳过 begin。
    const slashDecision = classifySlashInput(text, run.view.commands);
    this.assertPlanSlashAllowed(slashDecision, run.input.permission === 'plan');
    // 编排任务「活跃」时拒绝扩展命令与未入表命令：handler 会以 steer 插入执行者回合，
    // 或（未入表但实为扩展命令时）让命令回合被状态机误认领。活跃 ≠ 仅 status running：
    // forceSettle 自愈会留下「idle + 非终态任务」，批准→派发的 RPC 窗口也是 idle+dispatching。
    // 空闲且无活跃任务时才放行扩展命令（见下方 begin 跳过：编排对该回合保持被动）。
    if (this.orchestratorBlocksSlash(run, slashDecision)) {
      throw new Error(orchestratorSlashBlockMessage(slashDecision.commandName));
    }
    if (images !== undefined && !Array.isArray(images)) throw new Error('图片格式无效');
    if (images?.length) {
      if (!Array.isArray(images) || images.length > 10 || images.some(i => !i || i.type !== 'image' || !['image/png','image/jpeg','image/webp','image/gif'].includes(i.mimeType) || typeof i.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(i.data)) || images.reduce((n,i)=>n+i.data.length,0) > 10*1024*1024) throw new Error('图片格式无效或总大小超过 10 MiB，请减少图片。');
      if (run.view.model?.input && !run.view.model.input.includes('image')) throw new Error('当前模型不支持图片，请选择支持图片的模型。');
    }
    if (!dispatchDeferred && run.view.status === 'idle' && run.deferredQueue.length > 0) throw new Error('上次任务未恢复，追问已保留；请先停止取回，或在队列中选择立即发送。');
    if (!dispatchDeferred && (run.retry.holding || run.deferredQueue.length > 0)) {
      const item = { text, behavior, ...(images?.length ? { images } : {}) };
      run.deferredQueue.push(item);
      run.view.queue = [...(run.view.queue ?? []), item]; run.view.pending = run.view.queue.length;
      this.emit({ type: 'run', run: { ...run.view } });
      return;
    }
    const startsGroup = run.view.status === 'idle';
    if (startsGroup) { ++run.promptSequence; run.retryEntryId = undefined; run.workflowScript = undefined; run.retry.begin(); run.view.error = undefined; }
    // Orchestrator：空闲时的用户发送开启新任务，首回合固定由规划者处理（纯问答也只走规划者）。
    // 例外：扩展命令（如 pi-goal-x 的 /goal）——它自管回合流（sendUserMessage 起引导式回合），
    // 内核回 disposition='handled' 且不由本条 prompt 产生正常回合。若仍 begin，不产生回合的
    // 命令会让任务挂在 planning 永久等待（旧设计的挂死根因）。跳过 begin：编排不认领该回合
    // （无 taskId → advanceOrchestrator 直接 return），命令回合作为普通回合运行；随后的普通
    // 输入照常开启任务，编排状态机零侵入。
    if (startsGroup && run.orchestrator && slashDecision.kind !== 'extension-command') {
      const epoch = run.stopEpoch;
      run.orchestrator.awaitingRevision = undefined;
      // 编排相位不得改写用户的访问模式（用户实报：内部切 plan 会让策略扩展收窄工具表并
      // 对扩展工具弹审批，完全访问被静默降级）。只有用户自己选了计划模式才走 plan 流程。
      if (run.orchestrator.userMode === 'plan') {
        await this.setEffectiveMode(key, 'plan');
        if (this.active.get(key) !== run || run.stopEpoch !== epoch) throw new Error('编排任务已停止');
      }
      const task = run.orchestrator.machine.begin(`${run.view.key}-${run.promptSequence}`);
      run.orchestrator.taskId = task.taskId; run.orchestrator.planToolCalls = 0; run.orchestrator.answeredToolCallId = undefined; run.orchestrator.dispatching = false;
      try {
        await this.applyRole(run, 'planner');
      } catch (error) {
        if (this.active.get(key) === run && run.stopEpoch === epoch && run.orchestrator.taskId === task.taskId) {
          run.orchestrator.machine.cancel(task.taskId);
          run.retry.cancel();
          await this.setEffectiveMode(key, run.orchestrator.userMode);
          this.emitOrchestrator(run);
        }
        throw error;
      }
      if (this.active.get(key) !== run || run.stopEpoch !== epoch || run.orchestrator.taskId !== task.taskId) throw new Error('编排任务已停止');
      this.emitOrchestrator(run);
    }
    const promptEpoch = run.stopEpoch, promptSequence = run.promptSequence, activity = run.activity;
    // 运行中发送 = 排队：先把图片登记进 sidecar（pi 的 queue_update 只回文本，权威队列到达后
    // 按 文本+behavior+出现次序 接回），并乐观进入 view.queue，让队列管理（撤回/删除/立即）
    // 在 queue_update 到达前就能按索引命中。RPC 失败则暂存与乐观项一并撤回，不留残渣。
    const queued = run.view.status === 'running';
    let staged: StagedQueueImage | undefined;
    let optimisticEntry: NonNullable<PiRun['queue']>[number] | undefined;
    if (queued) {
      if (images?.length) { staged = { text, behavior, images, at: Date.now() }; run.queueImages.push(staged); }
      optimisticEntry = { text, behavior, ...(images?.length ? { images } : {}), pendingSync: true };
      run.view.queue = [...(run.view.queue ?? []), optimisticEntry];
      run.view.pending = run.view.queue.length;
      this.emit({ type: 'run', run: { ...run.view } });
    }
    try {
      this.checkProjectPair(run);
      if (expected) run.firstPromptSending = true;
      const answer = await run.client.request('prompt', { message: text, streamingBehavior: behavior, ...(images?.length ? {images} : {}) }, 300_000) as { disposition?: string } | undefined;
      if (expected && this.active.get(key) === run) {
        this.firstPromptModels.delete(key);
        run.view.firstPromptModel = undefined;
        this.emit({ type: 'run', run: { ...run.view } });
      }
      // 白名单：问题 runtime 乱回 disposition 时不误撤正常发送（老 runtime 无字段 → started）
      const rawDisposition = answer?.disposition;
      const disposition = rawDisposition === 'handled' || rawDisposition === 'queued' ? rawDisposition : 'started';
      if (disposition === 'handled') {
        // pi 对 / 开头的输入先执行扩展命令（如 /plan 是无参 toggle）并把全部参数吞掉：
        // disposition='handled' 意味着不会有任何 run/事件——若这是运行中排队发送，乐观队列
        // 条目必须撤回，否则 UI 永远等一条不会到的 queue_update。
        if (staged) run.queueImages = run.queueImages.filter(s => s !== staged);
        if (optimisticEntry && run.view.queue?.includes(optimisticEntry)) {
          run.view.queue = run.view.queue.filter(q => q !== optimisticEntry);
          run.view.pending = run.view.queue.length;
          this.emit({ type: 'run', run: { ...run.view } });
        }
        if (startsGroup) run.retry.cancel();
        return 'handled';
      }
      return disposition;
    } catch (error) {
      if (this.active.get(key) !== run || run.stopEpoch !== promptEpoch) throw error;
      // Some runtimes/commands defer prompt's response; a transport timeout is
      // not a task deadline. Once events prove acceptance, do not reject the UI's
      // send or cancel this (possibly now >5-minute) retry budget.
      if (startsGroup && (run.activity !== activity || run.promptSequence !== promptSequence)) return;
      if (startsGroup && /超时|timeout|timed out/i.test(String(error))) {
        run.view.error = '发送确认超时，执行状态未知；未自动重发，请停止后确认。';
        run.retryUncertain = true; run.view.status = 'running';
        this.emit({ type: 'run', run: { ...run.view } });
        return;
      }
      if (startsGroup) run.retry.cancel();
      if (staged) run.queueImages = run.queueImages.filter(s => s !== staged);
      if (optimisticEntry && run.view.queue?.includes(optimisticEntry)) {
        run.view.queue = run.view.queue.filter(q => q !== optimisticEntry);
        run.view.pending = run.view.queue.length;
        this.emit({ type: 'run', run: { ...run.view } });
      }
      throw error;
    } finally {
      if (expected) run.firstPromptSending = false;
    }
  }
  /**
   * 编辑已发送消息的前半步：pi 的 fork RPC 把会话树截断回该条目（被改写轮之后的
   * 分支仍留在文件里，TUI /tree 可回访）。截断成功后渲染层重发编辑文本，等价
   * ZCode 的「重置对话并发送」。运行中/有待审批时拒绝，与 refresh 同一口径。
   */
  /** 编排会话是否应拒绝该斜杠输入（R-collab-08）：仅当任务「活跃」且输入是扩展命令或
   *  未入表命令时拒绝。活跃 = status 非 idle，或正在派发（dispatching），或 taskId 对应
   *  任务仍非终态（forceSettle 自愈/历史遗留会留下 idle+非终态）。未入表命令在活跃期
   *  fail-closed：命令表可能陈旧，真扩展命令会被误分为 unknown 而透传插入执行者回合。
   *  空闲且无活跃任务时不拒：扩展命令走 begin-跳过被动路径，unknown 按普通文本 begin。 */
  private orchestratorBlocksSlash(run: Running, decision: SlashInputDecision): boolean {
    const o = run.orchestrator;
    if (!o || (decision.kind !== 'extension-command' && decision.kind !== 'unknown-command')) return false;
    if (run.view.status !== 'idle' || o.dispatching) return true;
    if (!o.taskId) return false;
    const phase = o.machine.task(o.taskId)?.phase ?? '';
    return !['done', 'blocked', 'cancelled'].includes(phase);
  }

  /** 计划模式的斜杠命令守卫（R-collab-08）：技能与 prompt 模板是纯文本展开，放行；
   *  扩展命令自管回合（disposition=handled），与计划模式只读研究的契约冲突，拒绝。
   *  编排模式不在此拒绝——扩展命令改走「跳过 begin、编排被动」（见 prompt()），
   *  未知命令原文透传内核按普通文本处理（编排下正常 begin 任务）。 */
  private assertPlanSlashAllowed(decision: SlashInputDecision, plan: boolean): void {
    if (!plan || decision.kind === 'plain' || decision.kind === 'text-expansion') return;
    throw new Error('计划模式不运行斜杠命令，请使用普通输入研究项目。');
  }

  /** 发送前置校验（不触达 RPC）：fork 重发前先判定，避免截断后才被拒的半提交态。
   *  与 prompt() 的入口校验保持同口径（空/超长/计划模式斜杠/不可发送状态）。 */
  private assertResendable(run: Running, text: string): void {
    if (!text.trim() || text.length > 200_000) throw new Error('输入为空或超过 200000 字符');
    if (!['idle', 'running'].includes(run.view.status) || run.stopUnconfirmed || run.retryUncertain) throw new Error('当前会话暂不能发送；请先停止确认执行状态');
    if (run.input.permission === 'plan') this.assertPlanSlashAllowed(classifySlashInput(text, run.view.commands), true);
    // 与 prompt() 同口径：编排任务活跃时拒绝扩展/未入表命令，避免 fork 截断后才被拒的半提交态。
    const decision = classifySlashInput(text, run.view.commands);
    if (this.orchestratorBlocksSlash(run, decision)) {
      throw new Error(orchestratorSlashBlockMessage(decision.commandName));
    }
  }

  /** 编辑重发：fork 截断到该条目后重发新文本。发送侧可判定的校验先做
   *  （半提交防护：fork 是不可逆截断，不能等 prompt 才拒）。 */
  async editResend(key: string, entryId: string, text: string): Promise<void> {
    const run = this.get(key); this.assertModelsUnlocked(run);
    this.assertResendable(run, text);
    await this.forkTo(key, entryId);
    try {
      await this.prompt(key, text, 'followUp');
    } catch (error) {
      // 半提交：fork 已成功（历史已截断到该条目），消息没发出去。错误必须带
      // 阶段标记，远控 UI 才能明示「已回退但未发送」并引导恢复，而不是让
      // 用户以为编辑整体失败、对着旧 entry 反复重试（reviewer P2 实证缺口）。
      const marked = new Error(String((error as Error)?.message ?? error)) as Error & { editResendStage?: string };
      marked.editResendStage = 'forked-send-failed';
      throw marked;
    }
  }

  async forkTo(key: string, entryId: string): Promise<string> {
    if (typeof entryId !== 'string' || !entryId) throw new Error('消息条目无效');
    const run = this.get(key); this.assertModelsUnlocked(run);
    if (['starting', 'running', 'stopping'].includes(run.view.status) || run.view.pending > 0) throw new Error('请先停止当前任务再编辑历史消息');
    if (this.hasPendingDialogs(key)) throw new Error('等待交互完成后再编辑');
    const result = await run.client.request('fork', { entryId }, 30_000) as { text?: unknown; cancelled?: unknown } | undefined;
    if (result?.cancelled) throw new Error('回退已取消');
    // pi fork 后把后续对话写进新 session 文件（旧文件成为只读快照）。记录延续关系：
    // 点击旧条目时重定向到链尾（历史完整），侧栏合并为一条，避免出现同名新会话。
    try {
      const state = await run.client.request('get_state', {}, 10_000) as { sessionFile?: string } | undefined;
      const next = state?.sessionFile;
      if (this.dataDir && typeof next === 'string' && next && canonical(next) !== canonical(run.input.file)) {
        saveContinuations(this.dataDir, recordContinuation(loadContinuations(this.dataDir), run.input.file, next));
        // 二次编辑重发必须喂链尾（否则 record 会用过期链头产生断链映射）。
        if (readSessionOrchestratorFlag(this.dataDir, fileKey(run.input.file))) writeSessionOrchestratorFlag(this.dataDir, fileKey(canonical(next)), true);
        run.input.file = canonical(next);
        run.view.historyKey = fileKey(run.input.file);
        this.onContinuation?.(key, fileKey(run.input.file));
      }
    } catch { /* 记录失败不影响 fork 本身；下次编辑重发会再记 */ }
    void this.refreshContextUsage(run);
    this.emit({ type: 'run', run: { ...run.view } });
    return typeof result?.text === 'string' ? result.text : '';
  }
  async stop(key: string, retainQueue = false) {
    const run = this.get(key);
    const stopEpoch = ++run.stopEpoch;
    this.clearSettlement(run);
    run.retry.cancel(); run.retryEntryId = undefined; run.workflowScript = undefined; // cancel timer before the first RPC/await
    run.stopUnconfirmed = true;
    if (run.orchestrator?.taskId) { run.orchestrator.awaitingRevision = undefined; run.view.planReady = false; run.orchestrator.machine.cancel(run.orchestrator.taskId); this.emitOrchestrator(run); }
    run.outputPerformance.clear(); // abort：中止路径可能没有 message_end，未决采样不能悬空到下一轮
    const deferred = [...run.deferredQueue];
    const snapshot = run.stopQueueSnapshot ?? [...(run.view.queue ?? [])];
    run.view.status = 'stopping'; this.emit({ type: 'run', run: { ...run.view } });
    // Resolve dialogs first; extension commands can otherwise block the RPC handler.
    if (run.askBridge) run.askBridge.cancelled = true;
    for (const id of run.dialogs.keys()) run.client.send({ type: 'extension_ui_response', id, cancelled: true });
    this.clearDialogs(run);
    // Send clear_queue and abort in wire order without waiting for clear_queue's
    // response: a stalled request must not postpone cancelling the model/retry.
    const cleared = run.client.request('clear_queue');
    const aborted = run.client.request('abort', {}, 30_000);
    const [clearResult, abortResult] = await Promise.allSettled([cleared, aborted]);
    if (this.active.get(key) !== run || run.stopEpoch !== stopEpoch) {
      // 被更新的一次 stop（或已退出的 run）顶替：结果由后者接管，静默退出。
      // 抛错只会把良性的重复点击变成红色报错（用户在长工具执行期间重复点停止是常态）。
      return { steering: [], followUp: [] };
    }
    if (clearResult.status === 'rejected' || abortResult.status === 'rejected') {
      run.stopQueueSnapshot = snapshot;
      // Keep host-owned inputs until BOTH operations succeed. If clear succeeded,
      // its returned remote inputs are now host-owned too (retain image sidecars).
      if (clearResult.status === 'fulfilled') {
        const remote = clearResult.value ?? { steering: [], followUp: [] };
        const available = snapshot.slice(0, snapshot.length - deferred.length);
        run.deferredQueue = (['steering', 'followUp'] as const).flatMap(kind => (remote[kind] ?? []).map((text: string) => {
          const behavior = kind === 'steering' ? 'steer' as const : 'followUp' as const;
          const at = available.findIndex(q => q.text === text && q.behavior === behavior);
          return at >= 0 ? available.splice(at, 1)[0] : { text, behavior };
        })).concat(deferred);
        run.view.queue = [...run.deferredQueue];
      } else run.view.queue = snapshot;
      run.view.pending = run.view.queue!.length;
      run.view.status = 'running'; // Stop remains available; sends blocked until confirmed.
      run.view.error = '停止未确认，追问已保留；请再次停止。';
      this.emit({ type: 'run', run: { ...run.view } });
      throw clearResult.status === 'rejected' ? clearResult.reason : (abortResult as PromiseRejectedResult).reason;
    }
    const queue = clearResult.value || { steering: [], followUp: [] };
    if (retainQueue) {
      // An in-flight queue edit owns any entries returned by its earlier clear.
      // Merge only entries returned by this clear with those reclaimed by the edit.
      const available = snapshot.slice(0, snapshot.length - deferred.length);
      run.deferredQueue.unshift(...this.clearedInputs(queue, available));
    } else run.deferredQueue = [];
    run.stopUnconfirmed = false; run.retryUncertain = false;
    for (const item of deferred) (queue[item.behavior === 'steer' ? 'steering' : 'followUp'] ??= []).push(item.text);
    // A rejected clear_queue may already have cleared its remote queue. On a
    // later successful Stop, reconcile retained text by occurrence (not Set),
    // without duplicating items still returned by the runtime. Never auto-send it.
    if (run.stopQueueSnapshot) {
      for (const [kind, behavior] of [['steering', 'steer'], ['followUp', 'followUp']] as const) {
        const unmatched = [...(queue[kind] ?? [])];
        for (const item of run.stopQueueSnapshot.filter(q => q.behavior === behavior)) {
          const at = unmatched.indexOf(item.text);
          if (at >= 0) unmatched.splice(at, 1);
          else (queue[kind] ??= []).push(item.text);
        }
      }
    }
    run.stopQueueSnapshot = undefined;
    run.queueImages = [];
    if (run.view.timing && run.view.timing.endedAt === undefined) run.view.timing = { ...run.view.timing, endedAt: Date.now() };
    run.view.status = 'idle'; run.view.queue = [...run.deferredQueue]; run.view.pending = run.view.queue.length; this.refreshRunningSubagents(key); this.emit({ type: 'run', run: { ...run.view } });
    if (run.orchestrator) await this.setEffectiveMode(key, run.orchestrator.userMode);
    return queue || { steering: [], followUp: [] };
  }
  /**
   * 手动压缩上下文：pi RPC 有专用 compact 命令，但 get_commands 不含内置斜杠命令，
   * 所以 Desktop 拦截 /compact 路由到这里（TUI interactive-mode 的同款能力）。
   * 压缩只发 compaction_start/end、不发 agent_settled，完成后需在此复位状态。
   */
  /** 按需重拉斜杠命令列表：补全面板发现列表为空时可调用；有新增则更新并广播。 */
  /** Save and manual refresh share one versioned, generation-bound local reload path. */
  async refreshModels(key: string): Promise<PiModelRefresh> {
    const run = this.get(key);
    run.modelRefreshRevision = (run.modelRefreshRevision ?? 0) + 1;
    if (run.modelRefreshTask) return run.modelRefreshTask;
    if (run.modelRefreshUncertain) throw new Error('模型刷新状态未确认，请断开后重连会话。');
    if (!this.modelsSafe(run)) return this.publishModelRefresh(run, { status: 'pending', message: '模型配置待刷新：将在任务、交互和队列结束后的安全空闲时生效。' });
    // Install the lock before the first await; prompt/model/thinking/compact cannot race it.
    const task = this.performModelRefresh(run);
    run.modelRefreshTask = task;
    try { return await task; }
    finally { if (run.modelRefreshTask === task) run.modelRefreshTask = undefined; }
  }
  private modelsSafe(run: Running) {
    return this.active.get(run.view.key) === run && run.view.status === 'idle' && !run.view.compacting
      && !run.view.pending && !run.view.queue?.length && !run.dialogs.size && !run.askBridge
      && !run.stopUnconfirmed && !run.retryUncertain && !run.settlement && !run.retry.tracking
      && !run.deferredQueue.length && !run.modelSwitching && !run.view.pendingModel && !run.view.pendingThinking;
  }
  private assertModelsUnlocked(run: Running) {
    if (run.modelRefreshUncertain) throw new Error('模型刷新状态未确认，请断开后重连会话。');
    if (run.modelRefreshTask) throw new Error('正在刷新模型配置，请稍后再试。');
    if (run.view.modelRefresh?.status === 'error') throw new Error('模型配置刷新失败，请刷新模型列表或断开后重连。');
  }
  private publishModelRefresh(run: Running, result: PiModelRefresh) {
    if (this.active.get(run.view.key) === run) {
      run.view.modelRefresh = result;
      this.emit({ type: 'run', run: { ...run.view } });
    }
    return result;
  }
  private maybeRefreshModels(run: Running) {
    if (run.view.modelRefresh?.status !== 'pending' || run.modelRefreshTask || !this.modelsSafe(run)) return;
    void this.refreshModels(run.view.key).catch(() => { /* view.modelRefresh holds actionable, sanitized failure. */ });
  }
  /** Saving a provider affects every connected registry (including sessions currently on other providers). */
  async refreshModelConfiguration() {
    const results = await Promise.all([...this.active.keys()].map(async key => {
      try { return (await this.refreshModels(key)).status; } catch { return 'error'; }
    }));
    return { refreshed: results.filter(s => s === 'refreshed').length, pending: results.filter(s => s === 'pending').length, failed: results.filter(s => s === 'error').length };
  }
  private async performModelRefresh(run: Running): Promise<PiModelRefresh> {
    const { key, generation } = run.view;
    const current = () => this.active.get(key) === run && run.view.generation === generation;
    const fail = (code?: string): never => {
      const message = code === 'closed' ? '模型刷新期间会话已关闭。'
        : code === 'timeout' ? '模型刷新超时，状态未确认；请断开后重连会话。'
        : code === 'missing' ? '当前运行时缺少模型热刷新命令，请断开后重连会话加载扩展。'
        : code === 'removed' ? '当前模型已被移除；请选择仍可用的模型或修复模型配置后刷新。'
        : code === 'auth' ? '模型配置已读取，但当前模型鉴权不可用；请检查凭据后刷新。'
        : '模型配置刷新失败，请检查 models.json / 鉴权后刷新模型列表，或断开后重连。';
      this.publishModelRefresh(run, { status: 'error', message });
      throw new Error(message);
    };
    try {
      while (current()) {
        const revision = run.modelRefreshRevision ?? 0;
        this.publishModelRefresh(run, { status: 'refreshing' });
        // An advertised ready signal AND command registration are required before prompt dispatch.
        if (!run.modelRefreshReady) return fail('missing');
        const commands = await run.client.request('get_commands', {}, 10_000);
        if (!current()) return fail('closed');
        const command = `desktop-model-refresh-${generation}`;
        if (!commands?.commands?.some((c: any) => c.name === command)) return fail('missing');
        if (!this.modelsSafe(run)) return this.publishModelRefresh(run, { status: 'pending', message: '模型配置待刷新：等待安全空闲。' });
        const token = randomUUID();
        const deadline = Date.now() + 25_000;
        // Receipt, not RPC prompt acceptance, is authoritative. Always settle on close/timeout.
        const result = await new Promise<{ status: string; code?: string }>(resolve => {
          const timer = setTimeout(() => { run.modelRefreshUncertain = true; finish({ status: 'error', code: 'timeout' }); }, 30_000);
          const finish = (value: { status: string; code?: string }) => {
            if (run.modelRefreshWork?.token !== token) return;
            clearTimeout(timer); run.modelRefreshWork = undefined; resolve(value);
          };
          run.modelRefreshWork = { token, finish };
          void run.client.request('prompt', { message: `/${command} ${JSON.stringify({ generation, sessionFile: run.input.file, token, deadline })}` }, 30_000).catch(() => {
            // Rejected/ambiguous ACK does not prove the async command stopped.
            run.modelRefreshUncertain = true; finish({ status: 'error', code: 'timeout' });
          });
        });
        if (!current()) return fail('closed');
        if (result.status === 'pending') return this.publishModelRefresh(run, { status: 'pending', message: '模型配置待刷新：运行时尚未安全空闲，将在下次空闲时重试。' });
        if (result.status !== 'refreshed') return fail(result.code);
        const activity = run.activity, epoch = run.stopEpoch;
        const state = await run.client.request('get_state', {}, 10_000);
        const models = await run.client.request('get_available_models', {}, 10_000);
        const thinking = await run.client.request('get_available_thinking_levels', {}, 10_000);
        if (!current()) return fail('closed');
        if (activity !== run.activity || epoch !== run.stopEpoch || !this.modelsSafe(run) || state?.isStreaming || state?.isCompacting || state?.pendingMessageCount) {
          return this.publishModelRefresh(run, { status: 'pending', message: '模型刷新回读期间会话状态变化，等待安全空闲后再次确认。' });
        }
        if (!Array.isArray(models?.models) || !Array.isArray(thinking?.levels) || !THINKING_LEVELS.includes(state?.thinkingLevel)) return fail();
        const clean = (m: any) => ({ id: String(m.id), name: String(m.name || m.id), provider: String(m.provider), reasoning: !!m.reasoning, input: Array.isArray(m.input) ? m.input.filter((i: unknown) => typeof i === 'string') : undefined });
        run.view.models = models.models.map(clean);
        run.view.model = state.model ? clean(state.model) : undefined;
        // 防御性兜底（原 refreshModels 同款）：get_state 报的模型若不在刷新后的可用列表里，
        // 清掉选择，避免 UI 显示一个下拉里不存在的模型。
        if (run.view.model && !run.view.models.some(m => m.provider === run.view.model!.provider && m.id === run.view.model!.id)) run.view.model = undefined;
        run.view.thinkingLevel = state.thinkingLevel;
        run.view.thinkingLevels = thinking.levels.filter((l: ThinkingLevel) => THINKING_LEVELS.includes(l));
        run.modelRefreshDone = revision;
        if (revision !== run.modelRefreshRevision) continue; // Save while awaiting refresh/readback: reload newest disk once more.
        return this.publishModelRefresh(run, { status: 'refreshed', count: run.view.models.length });
      }
      return fail('closed');
    } catch (error) {
      if (run.view.modelRefresh?.status === 'error') throw error;
      return fail();
    }
  }

  async refreshCommands(key: string): Promise<number> {
    const run = this.get(key);
    if (run.view.status === 'error') return run.view.commands.length;
    const result = await run.client.request('get_commands', {}, 15_000);
    const view = run.view;
    const list = ((result?.commands || []) as any[]).filter((c: any) => !String(c.name).startsWith('desktop-retry-') && !String(c.name).startsWith('desktop-model-refresh-'))
      .map((c: any) => ({ name: String(c.name), description: c.description, source: c.source, path: c.path ?? String(c.sourceInfo?.path ?? '') }));
    if (list.length > view.commands.length) {
      view.commands = list;
      this.emit({ type: 'run', run: { ...view } });
    }
    return view.commands.length;
  }

  /** 内置 /reload（pi CLI interactive-mode 同款）：RPC 协议没有 reload 命令，Desktop 等价实现 =
   *  重启 pi 重连同一会话，资源（扩展/skills/prompts/主题/上下文文件）全量重载、历史完整保留。
   *  委托 refresh（资源页「重载会话」同一条路径）：guard（idle/pending/dialogs）与
   *  executionMode/计时保留全部继承，避免双轨语义分叉。 */
  async reloadSession(key: string) {
    if (!this.active.has(key)) throw new Error('会话未连接；请从侧栏重新打开后再重载。');
    return this.refresh(key);
  }

  async compact(key: string, customInstructions?: string, timeoutMs = 180_000) {
    const run = this.get(key); this.assertModelsUnlocked(run);
    this.checkProjectPair(run);
    if (run.input.orchestrator) {
      const model = run.view.model;
      if (!model || ![run.input.orchestrator.planner, run.input.orchestrator.executor].some(ref => ref.provider === model.provider && ref.modelId === model.id)) throw new Error('请先使用当前编排配对发送消息，再压缩上下文。');
    }
    if (run.view.status !== 'idle') throw new Error('请在任务空闲时压缩上下文');
    if (run.dialogs.size) throw new Error('请先处理待确认操作，再压缩上下文。');
    // 压缩是对整段上下文的模型调用，耗时不可预测，超时放宽到 3 分钟。
    let result;
    try {
      result = await run.client.request('compact', customInstructions ? { customInstructions } : {}, timeoutMs);
    } catch (error) {
      // 匹配对象是 pi 内核 getSummarizationFailure 的固定模板（stopReason=length 分支），内核升级需复查。
      const raw = String((error as Error)?.message ?? error);
      // 只有「明确失败响应」（内核已回绝）才收口：compaction_start 已把状态置 running，
      // 不收口会假转圈（重试/发送/重载全被 guard 拒绝）。超时例外——rpc-client 的
      // 超时不取消内核里仍在执行的压缩，此时收口会把 running 误置 idle 并放行重试，
      // 造成同一会话两个压缩并发；保持忙碌直到 compaction_end 到达或后端自愈核实。
      // rpc-client 的超时文案是中文「…超时；…」（拼写见 request()），匹配需含中文「超时」。
      const settled = !/timed? ?out|超时/i.test(raw);
      if (settled) this.settleAfterCompact(key, run);
      if (/hit the token cap|summary is incomplete/i.test(raw)) {
        throw new Error(settled
          ? '压缩失败：摘要生成达到模型输出上限被截断。可重试并附加自定义指令要求更精简的摘要（如「300 字以内，只列关键决定」）；仍失败建议新开会话继续工作。'
          : '压缩仍在进行（或状态未知）：内核未在 3 分钟内返回。请等待「正在压缩」指示消失后再重试；卡住时可重载会话恢复。');
      }
      if (!settled) throw new Error('压缩仍在进行（或状态未知）：内核未在 3 分钟内返回。请等待「正在压缩」指示消失后再重试；卡住时可重载会话恢复。');
      throw error;
    }
    this.refreshContextUsage(run);
    this.settleAfterCompact(key, run);
    return result;
  }
  /** 压缩结束（成功或失败）的统一状态收口：compaction_start 已把状态置为 running
   *  （TS 看不到事件改写，故宽化比较）；排队中的消息不动。失败路径同样必须收口，
   *  否则状态永久停留 running（假转圈），重试/发送/重载全被 guard 拒绝。 */
  private settleAfterCompact(key: string, run: Running) {
    const view = run.view;
    const statusAfter = view.status as string;
    if (statusAfter === 'running' && !view.pending && !view.queue?.length) {
      view.status = 'idle';
      // 压缩路径明确不发 agent_settled，这是第 4 个「会话转空闲」的点。子代理计数
      // 必须在这里也重算：否则「结算时后台子代理在跑（计数 N）→ 后台静默完成（无
      // RPC 事件）→ 手动 /compact」会让侧栏菊花停在 N 直到下一次子代理事件。
      this.refreshRunningSubagents(key);
      if (view.timing && view.timing.endedAt === undefined) view.timing = { ...view.timing, endedAt: Date.now() };
      this.emit({ type: 'run', run: { ...view } });
    }
  }
  /**
   * Mutate the follow-up queue of a running session. pi only exposes
   * clear_queue, so editing one item = clear + re-queue the rest (and for
   * 'now', steer the chosen item into the current run immediately).
   */
  async queueEdit(key: string, op: import('../../shared/pi').PiQueueOp) {
    const run = this.get(key);
    // Fail closed before any remote clear_queue: a changed/unavailable project pair must
    // never let a queue edit wipe pi's remote inputs and lose the other follow-ups.
    this.checkProjectPair(run);
    if (run.view.status !== 'running' && run.view.status !== 'starting' && !(run.view.status === 'idle' && run.deferredQueue.length)) throw new Error('仅在任务运行中可以管理追问队列');
    if (run.retry.holding || run.deferredQueue.length) {
      const remoteCount = (run.view.queue?.length ?? 0) - run.deferredQueue.length;
      const index = op.index - remoteCount;
      if (!Number.isInteger(index) || index < 0 || index >= run.deferredQueue.length) throw new Error('恢复期间仅可管理 Desktop 暂存的追问');
      if (op.type === 'edit') {
        const text = String(op.text ?? '').trim();
        if (!text || text.length > 200_000) throw new Error('内容为空或超过 200000 字符');
        run.deferredQueue[index] = { ...run.deferredQueue[index], text };
      } else {
        const [item] = run.deferredQueue.splice(index, 1);
        if (op.type === 'now') run.deferredQueue.unshift({ ...item, behavior: 'steer' });
      }
      run.view.queue = [...(run.view.queue ?? []).slice(0, remoteCount), ...run.deferredQueue];
      run.view.pending = run.view.queue.length;
      this.emit({ type: 'run', run: { ...run.view } });
      if (op.type === 'now' && run.view.status === 'idle') this.dispatchDeferred(run, true);
      return;
    }
    const editEpoch = run.stopEpoch;
    const original = [...(run.view.queue ?? [])];
    const items = original.map(item => ({ ...item }));
    if (!Number.isInteger(op.index) || op.index < 0 || op.index >= items.length) throw new Error('队列项不存在');
    if (op.type === 'edit') {
      const text = String(op.text ?? '').trim();
      if (!text || text.length > 200_000) throw new Error('内容为空或超过 200000 字符');
      items[op.index].text = text;
    }
    // 'edit' keeps the item in place; 'remove' drops it; 'now' steers it into the run.
    const target = op.type === 'edit' ? undefined : items.splice(op.index, 1)[0];
    // clear + 重排会推翻现有队列：旧暂存登记一并作废，剩余项的图在重发时重新暂存，
    // 避免旧登记漏给后来同文本的纯文本排队项。
    run.queueImages = [];
    const cleared = await run.client.request('clear_queue');
    if (this.active.get(key) !== run) return;
    try { this.checkProjectPair(run); }
    catch (error) {
      run.deferredQueue.unshift(...this.clearedInputs(cleared, original));
      run.view.queue = [...run.deferredQueue]; run.view.pending = run.view.queue.length;
      this.emit({ type: 'run', run: { ...run.view } });
      throw error;
    }
    if (run.stopEpoch !== editEpoch) return;
    // pi 的 prompt 响应依赖 preflight 回调，回合边界期可能长时间不回（消息其实
    // 已进入 agent 队列）——不能同步等待，否则「立即」在 UI 上像没反应。
    // 重发的 prompt body 必须携带图片附件（pi 自己不会记住 queue_update 之外的图），
    // 并重新暂存，让随后的 queue_update 能把图接回视图。
    const fire = (text: string, behavior: 'steer' | 'followUp', images?: PiImage[]) => {
      this.checkProjectPair(run);
      let staged: StagedQueueImage | undefined;
      if (images?.length) { staged = { text, behavior, images, at: Date.now() }; run.queueImages.push(staged); }
      void run.client.request('prompt', { message: text, streamingBehavior: behavior, ...(images?.length ? { images } : {}) }, 30_000)
        .catch(() => { if (staged) run.queueImages = run.queueImages.filter(s => s !== staged); });
    };
    if (op.type === 'now' && target) fire(target.text, 'steer', target.images ?? op.images);
    for (const item of items) fire(item.text, item.behavior, item.images);
  }
  private emitOrchestrator(run: Running) {
    const task = run.orchestrator?.taskId ? run.orchestrator.machine.task(run.orchestrator.taskId) : undefined;
    run.view.orchestrator = task && { ...task, planRevision: run.orchestrator?.awaitingRevision ?? task.planRevision, handoffs: [...task.handoffs] };
    this.emit({ type: 'run', run: { ...run.view } });
  }
  /** Only the pending revision of this task may resume an explicit plan. */
  async approveOrchestratorPlan(key: string, taskId: string, revision: number, feedback?: string) {
    const run = this.get(key), o = run.orchestrator;
    if (!o || !Number.isInteger(revision) || o.awaitingRevision !== revision || o.taskId !== taskId ||
        run.view.status !== 'idle' || !run.view.planReady || run.dialogs.size || o.dispatching ||
        !['planning', 'reviewing'].includes(o.machine.task(taskId)?.phase ?? '')) throw new Error('计划已变更，请重新核对后批准');
    if (feedback !== undefined && (typeof feedback !== 'string' || feedback.length > 10000)) throw new Error('审批意见无效');
    o.awaitingRevision = undefined;
    run.view.planReady = false;
    await this.advanceOrchestrator(run, { feedback });
  }
  private clearedInputs(remote: { steering?: string[]; followUp?: string[] } | undefined, available: QueuedInput[]): QueuedInput[] {
    return (['steering', 'followUp'] as const).flatMap(kind => (remote?.[kind] ?? []).map(text => {
      const behavior = kind === 'steering' ? 'steer' as const : 'followUp' as const;
      const at = available.findIndex(q => q.text === text && q.behavior === behavior);
      return at < 0 ? { text, behavior } : available.splice(at, 1)[0];
    }));
  }
  private checkProjectPair(run: Running) {
    if (run.input.orchestrator && run.pairInvalidated) throw new Error('项目编排配对已更改，请重新发送任务。');
    if (!run.input.orchestrator) return;
    // 无 dataDir 的测试/内嵌 backend 没有持久化配对：默认信任 connect 传入的配对，
    // 但测试可通过 projectPairFor 注入 override 来验证 fail-closed。
    const configured = this.projectPairFor(run.input.cwd);
    if (!configured) {
      if (this.dataDir) throw new Error('Orchestrator 配对不可用，请重新配置项目或全局配对。');
      return;
    }
    if (!samePair(configured, run.input.orchestrator)) throw new Error('项目编排配对已更改，请重新发送任务。');
  }
  private async applyRole(run: Running, role: 'planner' | 'executor') {
    this.checkProjectPair(run);
    const model = run.input.orchestrator![role];
    await this.applyModel(run, model.provider, model.modelId);
    if (model.thinkingLevel) await this.applyThinking(run, model.thinkingLevel);
  }
  private wfGuard(run: Running): WorkflowScriptGuardState {
    return (run.workflowScript ??= { errorSeen: false, candidate: false, corrected: false, evaluated: false });
  }

  /** 孤儿 workflow 脚本结算守卫：同一回合（forceSettle 与 agent_settled）幂等只判定一次。
   *  首次命中 → 下发一次隐藏纠正指令并返回 'corrected'：调用方必须保持结算（hold），
   *  把结算权交给纠正回合——纠正回合收口时本守卫判定 'none'，流水线照常推进；
   *  纠正回合仍命中 → 升级为明确错误卡，返回 'escalated'（脚本从未执行）；
   *  未命中 → 恢复纠正预算并退役哨兵，返回 'none'。 */
  private workflowScriptGuard(run: Running): WorkflowGuardOutcome {
    if (run.view.status === 'stopping' || run.stopUnconfirmed) return 'none';
    const g = run.workflowScript;
    if (!g) return 'none';
    if (g.evaluated) return g.last ?? 'none';
    g.evaluated = true;
    if (!g.candidate) {
      g.corrected = false;
      g.last = 'none';
      if (g.timer) { clearTimeout(g.timer); g.timer = undefined; }
      g.pendingCorrection = undefined;
      return 'none';
    }
    g.candidate = false;
    run.view.planReady = false;
    if (g.corrected) {
      g.corrected = false;
      g.last = 'escalated';
      g.held = false;
      run.view.error = ORPHAN_WORKFLOW_SCRIPT_ERROR;
      // 错误必须先于完成判定外发：调用方随后会把本轮结算转发给自动化/通知，
      // 谁先看到「完成」谁就把这次未交付记成成功（实测两步工作流复现）。
      this.emit({ type: 'run', run: { ...run.view } });
      return 'escalated';
    }
    g.corrected = true;
    g.last = 'corrected';
    g.held = true;
    const token = `${run.view.generation}:${++this.workflowGuardSeq}`;
    // 派发动作推到微任务：守卫是在结算处理的中途被调用的，若同步失败收口（如桥未就绪），
    // 失败信号会抢在调用方的「本轮结算已扣下」事件之前外发，下游看到的是倒序状态。
    g.pendingCorrection = token;
    const guardEpoch = run.stopEpoch;
    g.timer = setTimeout(() => {
      // 纠正被运行时吞掉（无回合、无报错）时唯一兜底：按超时失败收口，绝不悬挂。
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== guardEpoch) return;
      if (run.workflowScript?.pendingCorrection !== token) return;
      void this.failWorkflowScriptCorrection(run, `纠正回合未在 ${this.workflowGuardTimeoutMs}ms 内开始`);
    }, this.workflowGuardTimeoutMs);
    g.timer.unref?.();
    queueMicrotask(() => { void this.dispatchWorkflowScriptCorrection(run, token); });
    return 'corrected';
  }

  private async dispatchWorkflowScriptCorrection(run: Running, token: string): Promise<void> {
    const key = run.view.key, epoch = run.stopEpoch, generation = run.view.generation;
    if (this.active.get(key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation
      || run.view.status === 'stopping' || run.stopUnconfirmed) return;
    // 内部命令由 retry-continuation 扩展注册。桥没就绪时这条 /desktop-retry-… 不会被识别，
    // pi 会把它当成普通用户输入喂给模型（既泄露内部指令、又等于凭空多跑一轮），必须先拒。
    if (!run.retryReady) {
      await this.failWorkflowScriptCorrection(run, '运行时未就绪（缺少安全续接扩展），未自动纠正');
      return;
    }
    try {
      ++run.promptSequence;
      run.retryEntryId = undefined;
      run.retry.begin();
      const payload = { generation, sessionFile: run.input.file, token, content: ORPHAN_WORKFLOW_SCRIPT_CORRECTION };
      await run.client.request('prompt', { message: `/desktop-retry-${generation}-workflow-script ${JSON.stringify(payload)}` }, 10_000);
    } catch (error) {
      if (this.active.get(key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation) return;
      // 回执失败必须仍属于「尚未启动的那次纠正」：纠正回合已经跑起来了（agent_start 会清
      // pendingCorrection），迟到的超时/拒绝不能再把正常回合判死。
      if (run.workflowScript?.pendingCorrection !== token) return;
      await this.failWorkflowScriptCorrection(run, String((error as Error).message || error));
    }
  }

  private async failWorkflowScriptCorrection(run: Running, detail: string): Promise<void> {
    const key = run.view.key, epoch = run.stopEpoch;
    if (this.active.get(key) !== run) return;
    const g = run.workflowScript;
    if (g?.timer) { clearTimeout(g.timer); g.timer = undefined; }
    if (g) {
      g.pendingCorrection = undefined;
      g.corrected = false;
      g.candidate = false;
      g.last = 'escalated';
      g.suppressDeferred = true; // 失败收口不自动派发排队追问：原因留在用户面前，队列保留给用户
    }
    run.view.planReady = false;
    run.view.error = `${ORPHAN_WORKFLOW_SCRIPT_ERROR}（自动纠正失败：${detail}）`;
    // 本回合以「失败收口」终结：状态机与编排任务先落终态，再广播。
    // 守卫缓存必须失效——否则随后补发的合成结算会读到缓存的 'corrected' 再次保持。
    if (g) { g.evaluated = false; g.last = undefined; g.held = false; }
    if (run.orchestrator?.taskId) {
      run.orchestrator.planToolCalls = 0;
      run.orchestrator.answeredToolCallId = undefined;
      run.orchestrator.awaitingRevision = undefined;
      run.orchestrator.machine.cancel(run.orchestrator.taskId);
      // 权限恢复失败不得吞掉收口：错误卡与取消状态必须照常广播，且把没恢复成功这件事告诉用户
      // （恢复可由用户稍后手动完成，静默失败会让人以为已回到原模式）。
      try { await this.setEffectiveMode(key, run.orchestrator.userMode); } catch (error) {
        run.view.error = `${run.view.error}（访问模式未恢复：${String((error as Error).message || error)}）`;
      }
      if (this.active.get(key) !== run || run.stopEpoch !== epoch) return;
      this.emitOrchestrator(run);
    }
    // 显式终态收口，不重入 onEvent 的 agent_settled 分支（那里的 orch.ended 消费闸门
    // 只认真实回合结束，合成事件会被 early-return 吞掉，run 永远悬在 running）。
    if (run.view.status === 'running' && !run.stopUnconfirmed && this.active.get(key) === run && run.stopEpoch === epoch) {
      if (run.view.timing && run.view.timing.endedAt === undefined) run.view.timing = { ...run.view.timing, endedAt: Date.now() };
      run.view.queue = [...run.deferredQueue]; run.view.pending = run.deferredQueue.length; run.queueImages = [];
      run.view.status = 'idle';
      this.refreshRunningSubagents(key);
      this.refreshContextUsage(run);
    }
    // 错误必须先经 run 事件到达（自动化据此记录真实失败原因），再发结算信号：
    // 挂起的自动化步骤以失败收尾，而不是被静默判成成功。
    this.emit({ type: 'run', run: { ...run.view } });
    this.emit({ type: 'rpc', key, generation: run.view.generation, event: { type: 'agent_settled', source: 'desktop-workflow-script-fail' } });
  }

  private async advanceOrchestrator(run: Running, approval?: { feedback?: string }, guard: WorkflowGuardOutcome = 'none') {
    const o = run.orchestrator; if (!o || !o.taskId || o.dispatching) return;
    const epoch = run.stopEpoch, generation = run.view.generation, taskId = o.taskId;
    const before = o.machine.task(taskId); if (!before || ['done', 'blocked', 'cancelled'].includes(before.phase)) { this.emitOrchestrator(run); return; }
    // 孤儿 workflow 脚本拦截：纠正中暂停推进（保持当前 phase 等纠正回合）；升级失败取消任务并还原模式。
    if (guard === 'corrected') {
      o.answeredToolCallId = undefined;
      run.view.planReady = false;
      this.emitOrchestrator(run);
      return;
    }
    if (guard === 'escalated') {
      o.planToolCalls = 0;
      o.answeredToolCallId = undefined;
      o.awaitingRevision = undefined;
      o.machine.cancel(taskId);
      run.view.planReady = false;
      try {
        await this.setEffectiveMode(run.view.key, o.userMode);
      } catch (error) {
        // 模式没恢复也要照常收口，但原因必须可见。
        run.view.error = `${run.view.error ?? ORPHAN_WORKFLOW_SCRIPT_ERROR}（访问模式未恢复：${String((error as Error).message || error)}）`;
      }
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return;
      this.emitOrchestrator(run);
      return;
    }
    // 接管阶段的回合结算走专用护栏路径（不再进 reviewing 的修订/派发逻辑）。
    if (before.phase === 'diagnosing') {
      const settled = o.machine.recordTakeoverTurn(taskId, { planToolCalls: o.planToolCalls });
      o.planToolCalls = 0;
      this.emitOrchestrator(run);
      if (!settled || ['done', 'blocked', 'cancelled'].includes(settled.phase)) {
        run.view.planReady = false;
        await this.setEffectiveMode(run.view.key, o.userMode);
        this.emitOrchestrator(run);
        return;
      }
      // 仍在接管且又改了清单：继续以执行权限派发下一轮接管回合。
      o.dispatching = true;
      try {
        if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation) return;
        const executionMode = o.userMode === 'plan' ? run.view.executionMode ?? 'ask' : o.userMode;
        if (o.userMode === 'plan' && run.view.accessMode !== executionMode) { await this.setEffectiveMode(run.view.key, executionMode); if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return; }
        if (run.view.status !== 'idle') return;
        ++run.promptSequence;
        run.retryEntryId = undefined;
        run.retry.begin();
        this.checkProjectPair(run);
        await run.client.request('prompt', { message: '/desktop-retry-' + generation + '-handoff ' + JSON.stringify({ sessionFile: run.input.file, taskId, role: 'planner', planRevision: settled.planRevision, reason: 'planner-takeover', content: '继续接管：按上一轮清单继续完成未达标项并取证；全部达标后直接回复结论，不要改写清单。' }) });
      } catch (error) {
        run.view.error = `Orchestrator 续跑失败：${String((error as Error).message || error)}`;
        if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return;
        o.machine.cancel(taskId);
        run.view.planReady = false;
        await this.setEffectiveMode(run.view.key, o.userMode);
        this.emitOrchestrator(run);
      } finally { o.dispatching = false; }
      return;
    }
    if (o.turnError) {
      o.machine.cancel(taskId);
      run.view.error = o.turnError;
      run.view.planReady = false;
      await this.setEffectiveMode(run.view.key, o.userMode);
      this.emitOrchestrator(run);
      return;
    }
    // 「已答完」优先于计划审批：用户在计划模式下仍然要先看到答案。规划者同回合既写了
    // 清单又声明答完时（R-plan-02 允许的「顺手记笔记」形状），旧行为先过这道审批门→
    // 永远停在 planReady 等用户点「按计划执行」，而不是按 answered 收口（纯问答被卡死）。
    const answered = before.phase === 'planning' && before.activeRole === 'planner'
      && !!o.answeredToolCallId;
    if (o.userMode === 'plan' && !answered && before.activeRole === 'planner' && o.planToolCalls > 0 && !approval) {
      o.awaitingRevision = before.planRevision + 1;
      run.view.planReady = true;
      this.emitOrchestrator(run);
      return;
    }
    const next = o.machine.onSettled(taskId, { planToolCalls: o.planToolCalls, answered });
    o.planToolCalls = 0; o.answeredToolCallId = undefined;
    this.emitOrchestrator(run);
    if (!next || ['done', 'blocked', 'cancelled'].includes(next.phase)) {
      run.view.planReady = false;
      await this.setEffectiveMode(run.view.key, o.userMode);
      this.emitOrchestrator(run);
      return;
    }
    // 返工耗尽 → 决策模型接管：目标明确时任务不得停在 blocked。
    // planning 的自动批准门只属于交付新计划；接管回合不再等待审批，
    // 直接带执行权限续跑（护栏与停止约束不变）。
    const takeover = next.phase === 'diagnosing';
    if (takeover) { o.awaitingRevision = undefined; run.view.planReady = false; this.emitOrchestrator(run); }
    o.dispatching = true;
    try {
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation) return;
      const executionMode = o.userMode === 'plan' ? run.view.executionMode ?? 'ask' : o.userMode;
      // 阶段 ↔ 权限联动（设计 §4.4：用户选定的访问模式是上限）：执行/接管阶段恢复用户批准的
      // 执行权限（写工具由策略扩展同步恢复），规划/复核阶段回到只读 plan。
      // 接管阶段角色仍是 planner，但它在亲自执行剩余项，必须与 executor 同权限。
      // 用户未选计划模式时，相位与权限彻底解耦：内部规划/复核不再降级用户权限，
      // 规划者的只读纪律由随会话注入的角色守则（ORCHESTRATOR_GUIDANCE）承担。
      const wantMode: AccessMode = o.userMode !== 'plan' ? o.userMode
        : next.phase === 'executing' || next.phase === 'diagnosing' ? executionMode : 'plan';
      if (run.view.accessMode !== wantMode) { await this.setEffectiveMode(run.view.key, wantMode); if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return; }
      await this.applyRole(run, next.activeRole);
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch || run.view.generation !== generation) return;
      if (run.view.status !== 'idle') return;
      const instruction = takeover
        ? `返工次数已用尽（执行者连续 ${before.reworks} 次修订后仍无法满足你的验收标准）。现在由你亲自完成剩余项：先列出未达标项清单，逐项实施并用测试/构建结果取证；全部达标后直接回复结论，不要改写清单。若确有阻塞，说明具体卡点后结束。`
        : next.phase === 'concluding' ? '执行结果已验收通过。现在给用户写最终结论：直接回答用户最初的问题，给出关键结论与证据；不要输出验收表、复验过程或角色说明，不要调用任何工具。'
        : next.activeRole === 'executor' ? '按计划执行；完成后停下等待复核。' : '只读复核执行结果：需要修订就更新清单，验收通过则直接回复。';
      // reason 取状态机刚记录的交接（避免与状态机的判定逻辑分叉漂移）。
      const handoffReason = before.handoffs.at(-1)?.reason;
      const payload = { sessionFile: run.input.file, taskId, role: next.activeRole, planRevision: next.planRevision,
        ...(handoffReason ? { reason: handoffReason } : {}),
        content: approval?.feedback ? instruction + '\n' + approval.feedback : instruction };
      ++run.promptSequence;
      run.retryEntryId = undefined;
      run.retry.begin();
      this.checkProjectPair(run);
      await run.client.request('prompt', { message: '/desktop-retry-' + generation + '-handoff ' + JSON.stringify(payload) });
    } catch (error) {
      run.view.error = `Orchestrator 续跑失败：${String((error as Error).message || error)}`;
      if (this.active.get(run.view.key) !== run || run.stopEpoch !== epoch) return;
      o.machine.cancel(taskId);
      run.view.planReady = false;
      await this.setEffectiveMode(run.view.key, o.userMode);
      this.emitOrchestrator(run);
    } finally { o.dispatching = false; }
  }
  async setAccessMode(key: string, mode: AccessMode): Promise<PiRun> {
    const run = this.get(key), o = run.orchestrator;
    if (o?.dispatching || (o?.taskId && !['done','blocked','cancelled'].includes(o.machine.task(o.taskId)?.phase ?? ''))) throw new Error('请先完成或停止编排任务，再切换权限');
    // 模式菜单显示用户的选择而非编排相位：先写 view 再走内部相位切换。
    run.view.userMode = o ? mode : undefined;
    const result = await this.setEffectiveMode(key, mode);
    if (o) o.userMode = mode;
    return result;
  }
  private async setEffectiveMode(key: string, mode: AccessMode): Promise<PiRun> {
    if (!isAccessMode(mode)) throw new Error('无效访问模式');
    const run = this.get(key);
    if (run.dialogs.size) throw new Error('请先处理待确认操作，再切换访问模式。');
    if (run.input.permission === mode && run.view.accessMode === mode) return { ...run.view };
    // Rewrite the control file; the policy extension picks it up on the next
    // tool call — including while a task is running. No restart needed.
    const modeFile = path.join(this.ownedRoot, `.mode-${key}`);
    fs.mkdirSync(this.ownedRoot, { recursive: true });
    fs.writeFileSync(modeFile, mode, 'utf8');
    const previous = run.view.accessMode ?? run.input.permission;
    run.input.permission = mode;
    run.view.accessMode = mode;
    if (mode === 'plan') run.view.executionMode = previous === 'plan' ? run.view.executionMode ?? 'ask' : previous;
    else if (previous === 'plan') run.view.executionMode = mode;
    this.emit({ type: 'run', run: { ...run.view } });
    return { ...run.view };
  }
  /** Reopen the same transcript to load the handoff extension and its role-specific tool policy. */
  async enableOrchestrator(key: string, generation: string, pair: OrchestratorPair): Promise<PiRun> {
    if (!isOrchestratorPair(pair)) throw new Error('Orchestrator 配对无效');
    const run = this.get(key);
    const assertIdle = () => {
      if (this.active.get(key) !== run || generation !== run.view.generation) throw new Error('会话已重新连接，请重试。');
      this.assertModelsUnlocked(run);
      if (!this.modelsSafe(run) || run.view.planReady || run.firstPromptSending || run.view.runningSubagents || run.view.sidecarOf !== undefined)
        throw new Error('请等会话任务、审批和子代理结束后再切换 Orchestrator。');
    };
    assertIdle();
    if (run.orchestrator) return { ...run.view };
    pair = this.projectPairFor(run.input.cwd) ?? pair;
    for (const model of [pair.planner, pair.executor]) {
      if (!run.view.models.some(m => m.provider === model.provider && m.id === model.modelId)) throw new Error('配对模型不可用，请重新配置 Orchestrator。');
    }
    const sequence = run.promptSequence, epoch = run.stopEpoch;
    const state = await run.client.request('get_state');
    assertIdle();
    if (!state || state.isStreaming || state.isCompacting || state.pendingMessageCount || run.promptSequence !== sequence || run.stopEpoch !== epoch)
      throw new Error('会话状态已变化，请在空闲时重试。');
    const original = { ...run.input, executionMode: run.view.executionMode };
    const firstModel = this.firstPromptModels.get(key);
    this.close(key);
    this.firstPromptModels.delete(key);
    try {
      return await this.launch({ ...original, orchestrator: pair }, key);
    } catch (error) {
      if (!this.active.has(key)) {
        if (firstModel) this.firstPromptModels.set(key, firstModel);
        const model = run.view.model;
        await this.launch({ ...original, model: model ? `${model.provider}/${model.id}` : original.model }, key);
      }
      throw error;
    }
  }
  async model(key: string, provider: string, modelId: string, generation?: string) {
    const run = this.get(key); this.assertModelsUnlocked(run);
    if (generation !== undefined && run.view.generation !== generation) throw new Error('会话已重新连接，请重试。');
    if (run.view.firstPromptModel) {
      if (run.firstPromptSending || run.modelSwitching || run.view.status !== 'idle') throw new Error('正在确认首条消息的模型，请稍后再试。');
      run.view.firstPromptModel = { provider, id: modelId };
      this.firstPromptModels.set(key, run.view.firstPromptModel);
    }
    const model = run.view.models.find(m => m.provider === provider && m.id === modelId);
    if (!model) throw new Error('模型不在 pi 可用列表中');
    const o = run.orchestrator;
    if (o && (run.view.status !== 'idle' || o.dispatching || (o.taskId && !['done','blocked','cancelled'].includes(o.machine.task(o.taskId)?.phase ?? '')))) throw new Error('请先结束编排，再切换模型');
    // 运行中不直接下发：pi 的 set_model 会立即改写状态（并顺带重置思考等级），
    // 挂起到下一次模型调用的边界（assistant message_end）再统一切换。
    if (run.view.status === 'running' || run.view.status === 'starting') {
      if (run.view.model?.provider === provider && run.view.model?.id === modelId) return { ...run.view };
      run.view.pendingModel = { provider, id: modelId };
      this.emit({ type: 'run', run: { ...run.view } });
      return { ...run.view };
    }
    if (run.view.status !== 'idle') throw new Error('请在空闲时切换模型');
    run.view.pendingModel = undefined;
    await this.applyModel(run, provider, modelId);
    if (o) {
      await this.setEffectiveMode(key, o.userMode);
      run.orchestrator = undefined;
      run.input.orchestrator = undefined;
      run.view.orchestratorPair = undefined;
      run.view.orchestrator = undefined;
      run.view.userMode = undefined;
      if (this.dataDir) { try { writeSessionOrchestratorFlag(this.dataDir, fileKey(run.input.file), false); } catch { /* 内存已退出编排，不阻塞 */ } }
      this.emit({ type: 'run', run: { ...run.view } });
    }
    return { ...run.view };
  }
  async thinking(key: string, level: ThinkingLevel) {
    const run = this.get(key); this.assertModelsUnlocked(run);
    // 只校验等级名本身；能力钳制交给 pi（set_thinking_level 内部 clampThinkingLevel），
    // 实际生效值由 get_state 回读，绝不显示与运行不一致的等级。
    if (!THINKING_LEVELS.includes(level)) throw new Error('未知的思考等级。');
    if (run.view.status === 'running' || run.view.status === 'starting') {
      if (run.view.thinkingLevel === level) return { ...run.view };
      run.view.pendingThinking = level;
      this.emit({ type: 'run', run: { ...run.view } });
      return { ...run.view };
    }
    if (run.view.status !== 'idle') throw new Error('请在任务空闲时切换思考等级。');
    run.view.pendingThinking = undefined;
    await this.applyThinking(run, level);
    return { ...run.view };
  }
  private async applyModel(run: Running, provider: string, modelId: string) {
    run.modelSwitching = (run.modelSwitching ?? 0) + 1;
    try {
    const model = run.view.models.find(m => m.provider === provider && m.id === modelId);
    if (!model) throw new Error('模型不在 pi 可用列表中');
    run.view.model = undefined;
    await run.client.request('set_model', { provider, modelId });
    const state = await run.client.request('get_state');
    if (this.active.get(run.view.key) !== run) throw new Error('会话已重新连接，请重试。');
    run.view.model = run.view.models.find(m => m.provider === state?.model?.provider && m.id === state?.model?.id);
    if (state?.model?.provider !== provider || state.model.id !== modelId) {
      this.emit({ type: 'run', run: { ...run.view } });
      throw new Error(`pi 未确认模型 ${provider}/${modelId}，当前模型 ${state?.model ? `${state.model.provider}/${state.model.id}` : '未知'}。`);
    }
    run.view.thinkingLevel = state?.thinkingLevel ?? 'off';
    run.view.thinkingLevels = (await run.client.request('get_available_thinking_levels').catch(() => ({levels: []})))?.levels ?? [];
    this.emit({ type: 'run', run: { ...run.view } });
    } finally { --run.modelSwitching; this.maybeRefreshModels(run); }
  }
  private async applyThinking(run: Running, level: ThinkingLevel) {
    run.modelSwitching = (run.modelSwitching ?? 0) + 1;
    try {
    if (!THINKING_LEVELS.includes(level)) throw new Error('未知的思考等级。');
    await run.client.request('set_thinking_level', {level});
    const state = await run.client.request('get_state');
    run.view.thinkingLevel = state.thinkingLevel;
    this.emit({type:'run',run:{...run.view}});
    } finally { --run.modelSwitching; this.maybeRefreshModels(run); }
  }
  /**
   * Pending model/thinking switches taken while a task runs are pushed to pi at
   * the next boundary: an assistant message_end (one model call just finished,
   * the next one has not started) or agent_settled (task over, direct switch).
   */
  private async flushPendingSwitches(key: string) {
    const run = this.active.get(key);
    if (!run) return;
    const model = run.view.pendingModel, thinking = run.view.pendingThinking;
    if (!model && !thinking) return;
    run.view.pendingModel = undefined; run.view.pendingThinking = undefined;
    try {
      if (model) await this.applyModel(run, model.provider, model.id);
      if (thinking) await this.applyThinking(run, thinking);
    } catch (error) {
      run.view.error = String((error as Error).message || error);
      this.emit({ type: 'run', run: { ...run.view } });
    }
  }
  respond(key: string, generation: string, response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }) {
    const run = this.get(key);
    if (run.view.generation !== generation) throw new Error('交互请求已过期');
    // 第三方 ask 桥接卡片：JSON 答案 → 逐题 plan，当前题立即应答原生请求，其余由事件层自动推进。
    const bridge = run.thirdPartyAsk ? run.askBridge : undefined;
    if (bridge && !bridge.answered && !bridge.cancelled && response.id === bridge.requestId && run.dialogs.has(response.id)) {
      let answers: Array<{ answers: string[] }> = [];
      if (!response.cancelled) {
        try {
          const parsed: unknown = JSON.parse(String(response.value ?? ''));
          if (!Array.isArray(parsed) || parsed.length !== bridge.questions.length || parsed.some(a =>
            !a || !Array.isArray(a.answers) || a.answers.some((value: unknown) => typeof value !== 'string'))) throw new Error();
          answers = parsed as Array<{ answers: string[] }>;
        } catch { throw new Error('问卷答案格式无效'); }
      }
      clearTimeout(run.dialogs.get(response.id)?.timer); run.dialogs.delete(response.id);
      if (response.cancelled) {
        // 卡片取消 → 原生 DECLINE；rpiv 收到 cancelled 会自行终止整个问卷，
        // 若仍有残余请求，bridgeAskUiRequest 会按 bridge.cancelled 自动补 cancelled。
        bridge.cancelled = true;
        run.client.send({ type: 'extension_ui_response', id: response.id, cancelled: true });
      } else {
        bridge.plan = bridge.questions.map((_, i) => planAnswer(bridge.questions, i, answers[i].answers));
        const first = bridge.plan[0];
        run.client.send({ type: 'extension_ui_response', id: response.id, value: first.value });
        if (first.kind === 'sentinel') bridge.awaitingSentinelInput = true;
        else bridge.currentQuestionIndex = 1;
        if (bridge.currentQuestionIndex >= bridge.questions.length) bridge.answered = true;
      }
      this.emit({ type: 'rpc', key, generation, event: { type: 'ui-resolved', id: response.id } });
      return;
    }
    if (!run.dialogs.has(response.id)) throw new Error('交互请求已过期');
    clearTimeout(run.dialogs.get(response.id)?.timer); run.dialogs.delete(response.id);
    run.client.send({ type: 'extension_ui_response', id: response.id, ...(typeof response.value === 'string' ? { value: response.value } : {}), ...(typeof response.confirmed === 'boolean' ? { confirmed: response.confirmed } : {}), ...(typeof response.cancelled === 'boolean' ? { cancelled: response.cancelled } : {}) });
    // 多端同步：桌面端已本地移除卡片，远控页（可能多台）靠此事件同步消失。
    this.emit({ type: 'rpc', key, generation, event: { type: 'ui-resolved', id: response.id } });
  }
  private clearDialogs(run: Running) {
    for (const [id, d] of run.dialogs) {
      clearTimeout(d.timer);
      this.emit({type:'rpc',key:run.view.key,generation:run.view.generation,event:{type:'ui-expired',id}});
    }
    run.dialogs.clear();
    // 第三方 ask 桥接状态一并清：stop()/close()/agent_settled 后不留悬挂问卷。
    run.pendingAskArgs = undefined;
    run.askBridge = undefined;
  }
  /**
   * 第三方 ask 问卷桥（run.thirdPartyAsk 时的 select/input 拦截）。返回 true 表示已消费：
   *  - 活动桥且问卷未完：按 plan 自动应答后续原生请求（不发 UI，多端补 ui-resolved 同步）；
   *  - 桥已取消：后续同问卷请求自动 cancelled；
   *  - 有 stash 无桥：消费 stash，把首个原生请求改写成 desktop-ask 形状的合成卡片
   *    （同一 id、method input、title desktop-ask）——渲染层 isAskDialog 按这三样识别，零渲染改动。
   * 显式假设：extension_ui_request 不携带 toolCallId，故 stash 消费按「ask 工具 start 后的首个
   * select/input 即属于该问卷」的时序归属（插件逐题阻塞串行，事件间隙插入他人请求的概率极低；
   * 真发生时最坏是把无关请求改写成卡片——排查从这条假设入手）。
   */
  private bridgeAskUiRequest(run: Running, req: PiUiRequest): boolean {
    const { key, generation } = run.view;
    const bridge = run.askBridge;
    if (bridge) {
      const replyNative = (body: { value?: string; cancelled?: boolean }) => {
        run.client.send({ type: 'extension_ui_response', id: req.id, ...body });
        // 被桥接的原生请求没进 dialogs、没 emit 原样 UI；多端同步改为显式宣告终结。
        this.emit({ type: 'rpc', key, generation, event: { type: 'ui-resolved', id: req.id } });
      };
      if (bridge.cancelled) { replyNative({ cancelled: true }); return true; }
      if (!bridge.answered && bridge.plan.length > 0 && bridge.currentQuestionIndex < bridge.questions.length) {
        const entry = bridge.plan[bridge.currentQuestionIndex];
        let value: string;
        if (bridge.awaitingSentinelInput) {
          // 哨兵编号选中后的自由文本收尾：回 plan 记住的 custom 文本，本题完结。
          value = entry.custom ?? '';
          bridge.awaitingSentinelInput = false;
          bridge.currentQuestionIndex += 1;
        } else if (entry.kind === 'sentinel') {
          value = entry.value;
          bridge.awaitingSentinelInput = true; // 下一请求是同题的自由文本 input，不推进题号
        } else {
          value = entry.value;
          bridge.currentQuestionIndex += 1;
        }
        if (bridge.currentQuestionIndex >= bridge.questions.length) bridge.answered = true;
        replyNative({ value });
        return true;
      }
      // 桥在但 plan 未就绪（卡片还没答）：协议上不会发生（插件逐题阻塞等待应答），
      // 放行走通用对话框兜底，宁可多弹一次也不要吞掉真实交互。
    }
    // Never consume a second stash while another questionnaire bridge is active.
    if (bridge) return false;
    const stash = run.pendingAskArgs;
    // 有 stash → 正常建桥（下面的合成逻辑）。
    // 无 stash 且形态上是第三方 ask 的原生问卷（options 编号列表 / 自由文本收尾）：
    // 插件内部协议，不是用户交互。放进通用 dialogs 会被手机远控页渲染成「需要你的
    // 确认」+ 空白输入框（placeholder 里是内部 JSON，2026-11-02 CCR 会话反复弹），
    // 且点了也没用——主进程不会真的应答它。明确取消，让插件的 input 立刻返回。
    // 判据刻意保守：认不出的一律继续走通用对话框，宁可多弹也不吞真实交互
    // （既有测试 Native input 无 options 必须仍走通用对话框）。
    if (!stash) {
      if (isThirdPartyAskNative(req)) {
        run.client.send({ type: 'extension_ui_response', id: req.id, cancelled: true });
        this.emit({ type: 'rpc', key: run.view.key, generation: run.view.generation, event: { type: 'ui-resolved', id: req.id } });
        return true;
      }
      return false;
    }
    run.pendingAskArgs = undefined;
    run.askBridge = { questions: stash.questions, requestId: req.id, toolCallId: stash.toolCallId, plan: [], answered: false, cancelled: false, currentQuestionIndex: 0, awaitingSentinelInput: false };
    const timeout = typeof req.timeout === 'number' && Number.isFinite(req.timeout) && req.timeout > 0 ? req.timeout : undefined;
    const synthesized: PiUiRequest = { id: req.id, method: 'input', title: 'desktop-ask', placeholder: JSON.stringify({ v: 1, questions: stash.questions }), ...(timeout !== undefined ? { timeout } : {}) };
    const timer = timeout !== undefined ? setTimeout(() => {
      run.dialogs.delete(req.id);
      if (run.askBridge?.requestId === req.id) run.askBridge.cancelled = true;
      this.emit({ type: 'rpc', key, generation, event: { type: 'ui-expired', id: req.id } });
    }, Math.max(0, timeout)) : undefined;
    run.dialogs.set(req.id, { timer, method: 'input', request: synthesized });
    this.emit({ type: 'ui', key, generation, request: synthesized });
    return true;
  }
  close(key: string) { const run = this.active.get(key); if (!run) return; this.active.delete(key); this.index.unsubscribe(key); run.modelRefreshWork?.finish({ status: 'error', code: 'closed' }); ++run.stopEpoch; if (run.recheckTimer) { clearTimeout(run.recheckTimer); run.recheckTimer = undefined; } this.clearSettlement(run); run.retry.dispose(); run.deferredQueue = []; this.clearDialogs(run); run.client.close(); // 同步删 mode 文件：close 后立即 launch（/reload、资源页刷新）时异步 rm 会晚于重写到达，把新写的文件删掉
  fs.rmSync(path.join(this.ownedRoot, `.mode-${key}`), { force: true }); this.emit({ type: 'closed', key, generation: run.view.generation, ...(run.input.sidecarOf !== undefined ? { sidecarOf: run.input.sidecarOf } : {}) }); }
  async refresh(key: string) { const run = this.get(key); this.assertModelsUnlocked(run); if (!this.modelsSafe(run) || run.view.pending || run.dialogs.size) throw new Error('会话仍在运行或等待交互，请完成或停止后刷新。'); const input = run.input; const executionMode = run.view.executionMode; const timing = run.view.timing; this.close(key); await this.launch(input); const active = this.get(key); active.view.executionMode = executionMode; active.view.timing = timing; this.emit({ type: 'run', run: { ...active.view } }); return { ...active.view }; }
  /** connect 首帧预算：会话文件越大加载越久（实测 40MB/700 条含截图会话 >60s）。
   *  小会话保持 60s，大会话按 5s/MB 放宽（40MB→210s，上限 5 分钟）。 */
  private startupBudget(file: string): number {
    try {
      const bytes = fs.statSync(file).size;
      // 增量按整 MB 计：小会话（<10MB）一律 60s 基线，之后每 MB +5s，封顶 5 分钟。
      const mb = Math.floor(bytes / 1_048_576);
      if (mb < 10) return 60_000;
      return Math.min(300_000, 60_000 + (mb - 10) * 5_000);
    } catch { return 60_000; }
  }
  /** 重新打开窗口/连接后的扫描生命周期：清掉 dispose 前的 in-flight 状态并启动定时器。 */
  private ensureSubagentTimer() {
    if (this.subagentTimer) return;
    this.subagentTimer = setInterval(() => { void this.refreshAsyncSubagents(); }, 3000);
    this.subagentTimer.unref?.();
    void this.refreshAsyncSubagents();
  }
  /** 周期哨兵：只在有活动 run 时启动一次，进程级共享，无 run 时空转成本可忽略。 */
  private ensureWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => this.stuckScan(), STUCK_WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
    this.ensureSubagentTimer();
  }
  /** 扫描当前活动 run：只有长时间无任何 pi 事件的 running 才值得向 pi 本体核实。
   *  重试链持有期（holding：等待续接/已进入续接）正常由 agent_settled 收口，但结算事件
   *  一样可能丢失（实测第 4/10 组模型已回、横幅永续"等待模型响应"）——用更宽的静默窗
   *  纳入巡逻（get_state 核实对真实在跑/等待期均无副作用）；结算桥进行中仍不打扰。
   *  普通轮次（group=1 phase=running）用基础阈值。 */
  private stuckScan() {
    const now = Date.now();
    for (const run of this.active.values()) {
      if (run.verifying) continue;
      if (run.stopUnconfirmed || run.retryUncertain || run.settlement) continue;
      if (run.dialogs.size > 0) continue;
      if (run.view.status === 'running') {
        const silence = run.retry.holding ? RETRY_HOLDING_SILENCE_MS : STUCK_SILENCE_MS;
        if (now - run.lastEventAt < silence) continue;
        void this.verifyStuckRun(run);
        continue;
      }
      // 假 idle 对账（2026-11-11 用户实报）：agent_start 事件丢失后 run 卡 idle 整个回合——
      // 侧栏无菊花、计时/停止全失效，而假 running 方向早有自愈，idle 方向是盲区。
      // 只探测「会话文件仍在增长」的 idle run（pi 活跃时才会写转写）；get_state 权威判据
      // isStreaming 覆盖工具执行全程（长 bash 期间也为 true），不会误伤真空闲。
      if (run.view.status === 'idle') {
        try { if (now - fs.statSync(run.input.file).mtimeMs >= STUCK_SILENCE_MS) continue; }
        catch { continue; }
        void this.verifyStuckRun(run);
      }
    }
  }
  /** 一个 Desktop 进程共用一条审批桥；按请求里的 mode 文件解析该会话的访问模式。 */
  private agyBridge?: AgyApprovalBridge;
  private async ensureAgyBridge(): Promise<AgyApprovalBridge> {
    if (this.agyBridge) return this.agyBridge;
    const bridge = new AgyApprovalBridge({
      accessMode: (modeFile) => {
        // 读不到就按最严格的 ask 处理，绝不因为缺信息而放宽权限。
        if (!modeFile) return 'ask';
        try {
          const value = fs.readFileSync(modeFile, 'utf8').trim();
          return value === 'plan' || value === 'ask' || value === 'autoEdit' || value === 'fullAccess' ? value : 'ask';
        } catch { return 'ask'; }
      },
      requestApproval: async (request) => {
        const ask = this.agyApproval;
        if (!ask) return 'deny';
        return ask(request);
      },
      socketDir: this.ownedRoot,
    });
    await bridge.start();
    this.agyBridge = bridge;
    return bridge;
  }
  dispose() {
    this.agyBridge?.stop();
    this.agyBridge = undefined;
    this.subagentGeneration += 1;
    this.subagentScanInFlight = false;
    this.asyncActivity = { counts: {}, legacyCounts: {}, observedCalls: new Set() };
    if (this.subagentTimer) { clearInterval(this.subagentTimer); this.subagentTimer = undefined; }
    for (const key of this.active.keys()) this.close(key);
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = undefined; }
  }
}
