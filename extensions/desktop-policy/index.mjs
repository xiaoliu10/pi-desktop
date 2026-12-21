/** Tool-call policy; trusted extension Node code is outside this boundary. */
import fs from 'node:fs';
import { registerModelRefresh } from './model-refresh.mjs';
import { registerDesktopPlan, registerAnswerTool, PLAN_CHECKLIST_GUIDELINE, ANSWER_TOOL_NAME } from './plan.mjs';
import { installNetworkDiagnostics } from './network-diagnostics.mjs';
import { classify, approvalMessage, approvalMeta, fileRevision, inputDigest, modes } from './policy.mjs';
export default function desktopPolicy(pi) {
  // Local to the Desktop-launched pi process; never propagate a preload to tool subprocesses.
  if (process.env.PI_DESKTOP_PERMISSION) installNetworkDiagnostics();
  registerDesktopPlan(pi);
  registerAnswerTool(pi);
  registerModelRefresh(pi);
  const labels = { plan: '计划模式', ask: '变更前确认', autoEdit: '自动编辑', fullAccess: '完全访问' };
  let mode = process.env.PI_DESKTOP_PERMISSION || 'ask';
  if (!modes.includes(mode)) throw new Error('未知 Desktop 访问模式');
  // Desktop may switch the mode mid-run by rewriting this control file; we
  // poll it per tool call (cheap, cached by mtime) instead of requiring a
  // process restart, which is only possible while the session is idle.
  const modeFile = process.env.PI_DESKTOP_MODE_FILE || '';
  let modeCache = { mtimeMs: -1, mode };
  const readModeFile = ctx => {
    if (!modeFile) return mode;
    try {
      const stat = fs.statSync(modeFile);
      if (stat.mtimeMs === modeCache.mtimeMs) return modeCache.mode;
      const next = fs.readFileSync(modeFile, 'utf8').trim();
      if (!modes.includes(next)) return modeCache.mode;
      modeCache = { mtimeMs: stat.mtimeMs, mode: next };
      if (next !== mode) {
        pi.appendEntry('desktop-policy-audit', { at: Date.now(), mode: next, type: 'mode-change', reason: 'Desktop 运行中切换' });
        syncToolsForMode(next, ctx);
      }
      return mode;
    } catch { return modeCache.mode; }
  };
  const builtin = name => pi.getAllTools().find(t => t.name === name)?.sourceInfo?.source === 'builtin';
  const audit = data => pi.appendEntry('desktop-policy-audit', { at: Date.now(), mode: readModeFile(), ...data });
  // 权限审批五选项（ZCode 同款）：响应值经 RPC select 直传，自定义指引文字不在此列。
  const PERMISSION_OPTIONS = ['允许', '始终允许本项目', '完全访问', '拒绝', '告诉模型接下来应该怎么做'];
  // 「始终允许本项目」的会话级记忆：key = 工具：目标路径；会话结束即失效（不继承历史审批）。
  const approvedTargets = new Set();
  const setMode = next => {
    if (modeFile) { try { fs.writeFileSync(modeFile, next); } catch { /* 写失败则仅内存切换 */ } }
    syncToolsForMode(next);
    modeCache = { mtimeMs: -1, mode: next };
  };
  // 计划模式的只读工具集；进入 plan 时收窄，离开 plan 时按「进入前快照」恢复。
  // 恢复必须走 pi.setActiveTools：--tools 启动参数与会话 transcript 记录的 loadout 都是
  // 收窄集，仅改控制文件（setAccessMode）或重启进程都不会带回写工具（切片 0 实测）。
  // 快照除内存外还持久化进 transcript（desktop-plan-loadout 条目，不发给 LLM）：
  // 进程重启后 pi 内核会重放 toolsRemoved（「Removed tools stay inactive」），内存快照
  // 随进程丢失，若无持久化副本，「策略=fullAccess 但工具表只剩 read 类」的错配将永久
  // 存在（CCR 会话实测：重启后 bash/edit/write 丢失，切模式开关是空操作）。
  const PLAN_READ_ONLY = ['read', 'grep', 'find', 'ls'];
  const LOADOUT_SNAPSHOT = 'desktop-plan-loadout';
  const LOADOUT_RESTORED = 'desktop-plan-restored';
  let toolsBeforePlan;
  // transcript 分支里最后一次快照/恢复标记；返回 { kind, tools }，无记录返回 undefined。
  // 恢复过的快照（后面跟着 restored 标记）不重复应用。
  const loadoutRecord = ctx => {
    let record;
    try {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      for (const entry of branch) {
        if (entry?.type !== 'custom') continue;
        if (entry.customType === LOADOUT_SNAPSHOT) record = { kind: 'snapshot', tools: entry.data?.tools };
        else if (entry.customType === LOADOUT_RESTORED) record = { kind: 'restored' };
      }
    } catch { /* 读不了 transcript 不阻断策略 */ }
    return record;
  };
  // 旧版会话（0.1.62 及之前）收窄时不写快照条目，transcript 里只有系统消息的
  // toolsRemoved/toolsAdded。签名 = toolsAdded 含 desktop_update_plan 且 toolsRemoved 非空
  // —— 这只可能来自本扩展的 plan 收窄（用户/调用方的 loadout 不会把清单工具加进去）。
  // 命中即视为「被 plan 收窄过且未恢复」，把被移除且仍注册的工具加回 active 集。
  const planNarrowSignature = ctx => {
    // pi 记录的是增量 diff：收窄之后的扩展重注册等条目同样匹配签名，但它们的 removed
    // 不含写工具（活体会话实测）。必须跨所有签名条目按名字追踪「最后一次动作」，
    // 恢复最后动作为 removed 的工具；同一条目内 added 覆盖 removed（先删后加=激活）。
    const lastAction = new Map();
    try {
      const branch = ctx?.sessionManager?.getBranch?.() ?? [];
      for (const entry of branch) {
        if (entry?.type !== 'message' || entry.message?.role !== 'system') continue;
        const added = (entry.message.toolsAdded ?? []).map(t => t?.name);
        const removed = (entry.message.toolsRemoved ?? []).map(t => t?.name);
        if (!added.includes('desktop_update_plan') || !removed.length) continue;
        for (const name of removed) lastAction.set(name, 'removed');
        for (const name of added) lastAction.set(name, 'added');
      }
    } catch { /* 读不了 transcript 不阻断策略 */ }
    return [...lastAction].filter(([, action]) => action === 'removed').map(([name]) => name);
  };
  const restoreBySignature = ctx => {
    const removed = planNarrowSignature(ctx);
    if (!removed?.length) return false;
    const registered = new Set(pi.getAllTools().map(t => t.name));
    const names = [...new Set([...pi.getActiveTools(), ...removed.filter(name => registered.has(name))])];
    if (names.length <= pi.getActiveTools().length) return false;
    pi.setActiveTools(names);
    try { pi.appendEntry(LOADOUT_RESTORED, { at: Date.now(), by: 'signature', count: removed.length }); } catch { /* 落盘失败不影响恢复 */ }
    return true;
  };
  const narrowToPlan = ctx => {
    // 重启后以 plan 起步：内核已把收窄集重放进 active 集，transcript 里也已有快照——
    // 不能把重放出的收窄集误存为新快照（否则离开 plan 时恢复的仍是收窄集）。
    const recorded = loadoutRecord(ctx);
    if (recorded?.kind === 'snapshot') { toolsBeforePlan = undefined; return; }
    if (toolsBeforePlan === undefined) {
      toolsBeforePlan = pi.getActiveTools();
      try { pi.appendEntry(LOADOUT_SNAPSHOT, { at: Date.now(), tools: toolsBeforePlan }); } catch { /* 落盘失败不阻断收窄 */ }
    }
    // ask_user_question 无副作用且是 plan 模式澄清需求的主要通道，与只读集一起保留。
    // 用名字列表而非 getActiveTools() 交集：pi 1.7 的默认 active 集不含 grep/find/ls
    // （注册表有但未激活）；旧 --tools 白名单显式列出它们，plan 的只读边界保持同等能力。
    // ask_user_question 由 desktop-ask 扩展注册（Desktop 会话必装载）：plan 模式澄清需求
    // 的主通道；未注册时内核忽略该名字，无害。
    pi.setActiveTools([...PLAN_READ_ONLY.filter(builtin), 'ask_user_question', 'desktop_update_plan', ANSWER_TOOL_NAME]);
  };
  const restoreFromPlan = ctx => {
    if (toolsBeforePlan === undefined) {
      // 进程重启后内存快照丢失：从 transcript 快照恢复（过滤掉已不存在的工具）。
      const recorded = loadoutRecord(ctx);
      if (recorded?.kind !== 'snapshot' || !Array.isArray(recorded.tools)) return;
      const registered = new Set(pi.getAllTools().map(t => t.name));
      const names = recorded.tools.filter(name => registered.has(name));
      if (!names.length) return;
      pi.setActiveTools(names);
      try { pi.appendEntry(LOADOUT_RESTORED, { at: Date.now(), count: names.length }); } catch { /* 落盘失败不影响恢复本身 */ }
      return;
    }
    pi.setActiveTools(toolsBeforePlan);
    toolsBeforePlan = undefined;
    try { pi.appendEntry(LOADOUT_RESTORED, { at: Date.now(), count: toolsBeforePlan?.length ?? undefined }); } catch { /* 落盘失败不影响恢复 */ }
  };
  const syncToolsForMode = (next, ctx) => {
    const wasPlan = mode === 'plan';
    mode = next;
    if (next === 'plan') { if (!wasPlan) narrowToPlan(ctx); }
    else if (wasPlan) { try { restoreFromPlan(ctx); } catch { /* 恢复失败不阻断策略：下次 tool_call 仍按新 mode 判定 */ } }
  };
  pi.on('session_start', (_event, ctx) => {
    if (mode === 'plan') narrowToPlan(ctx);
    else {
      // 重启时策略已是执行模式但 transcript 仍带着未恢复的 plan 收窄：先恢复再干活。
      // 新会话有快照条目；存量旧会话按 toolsRemoved 签名自愈（本缺陷的活体会话）。
      try { restoreFromPlan(ctx); } catch { /* 恢复失败不阻断策略 */ }
      try { restoreBySignature(ctx); } catch { /* 兜底失败不阻断策略 */ }
    }
    audit({ type: 'mode', reason: 'Desktop 启动策略；不继承历史审批' });
    ctx.ui.setStatus('desktop-policy', `工具权限：${labels[mode]}`);
  });
  // 压缩上下文留痕（用户要求：过程记录里留一条压缩记录，含用时与压缩前后 tokens）：
  // session_before_compact → session_compact 之间计时；tokensBefore 取 pi 原生压缩条目，
  // tokensAfter 取压缩后的实时上下文量；以 custom entry 写入会话记录（持久化，重载后仍可见），
  // 渲染端解析 desktop-compaction 并抑制紧邻的 pi 原生占位行，一条压缩只显示一条记录。
  let compactingSince = 0;
  pi.on('session_before_compact', () => { compactingSince = Date.now(); });
  pi.on('session_compact', (event, ctx) => {
    const usage = ctx.getContextUsage?.();
    pi.appendEntry('desktop-compaction', {
      at: Date.now(),
      durationMs: compactingSince ? Date.now() - compactingSince : undefined,
      tokensBefore: event.compactionEntry?.tokensBefore,
      tokensAfter: usage?.tokens,
      contextWindow: usage?.contextWindow,
      reason: event.reason,
    });
    compactingSince = 0;
  });
  pi.on('before_agent_start', event => {
    const current = readModeFile();
    return { systemPrompt: event.systemPrompt + '\n' + PLAN_CHECKLIST_GUIDELINE + (current === 'plan'
      ? '\nDesktop 当前为计划模式。只研究项目并给出实施计划，不修改文件、不执行命令、不调用有副作用的工具。完成计划后等待用户点击“按计划执行”。'
      : `\nDesktop 访问模式：${labels[current]}。被策略拒绝时说明原因，不要通过其他工具绕过权限。`) };
  });
  pi.on('tool_call', async (event, ctx) => {
    const current = readModeFile(ctx);
    if (ctx.ui) ctx.ui.setStatus('desktop-policy', `工具权限：${labels[current]}`);
    const block = reason => { audit({ type: 'tool', tool: event.toolName, callId: event.toolCallId, decision: 'deny', reason }); return { block: true, reason }; };
    if (ctx.signal?.aborted) return block('运行已取消');
    if (event.toolName === 'desktop_update_plan' || event.toolName === ANSWER_TOOL_NAME) return; // metadata-only tools registered above
    const decision = classify({ mode: current, tool: event.toolName, input: event.input, cwd: ctx.cwd, builtin: builtin(event.toolName) });
    if (decision.action === 'deny') return block(decision.reason);
    if (decision.action === 'ask') {
      // 扩展/未知工具没有文件 target（#228 起也走审批），key 必须仍然稳定：
      // 旧版 decision.target 为空时 targetKey=''，去重永不命中、「始终允许本项目」等于没选，
      // 表现为切回非 yolo 模式后同一个扩展工具被反复追问（用户实报「一直不停的问问题」）。
      const targetKey = `${event.toolName}:${decision.target ?? ''}`;
      if (targetKey && approvedTargets.has(targetKey)) {
        audit({ type: 'tool', tool: event.toolName, callId: event.toolCallId, decision: 'allow', reason: '本会话已批准相同目标（始终允许本项目）' });
        return;
      }
      const digest = inputDigest(event.input);
      try {
        const revision = fileRevision(decision.target);
        // ZCode 同款五选项：允许 / 始终允许本项目 / 完全访问 / 拒绝 / 自定义指引文字。
        // RPC select 无 message 通道：工具行元数据与 diff 文档编码在 title 内，由渲染端解析。
        const title = [
          `Desktop 审批 · ${event.toolName}`,
          '[pi-desktop-meta]' + JSON.stringify(approvalMeta(event, decision, ctx.cwd)),
          '[pi-desktop-message]' + approvalMessage(event, decision, ctx.cwd),
        ].join('\n');
        const choice = await ctx.ui.select(title, PERMISSION_OPTIONS, { signal: ctx.signal });
        if (choice === undefined || ctx.signal?.aborted) return block('用户拒绝或运行已取消');
        if (!PERMISSION_OPTIONS.includes(choice)) return block(choice); // 自定义指引：原因回传给模型
        if (choice === '拒绝') return block('用户拒绝本次操作');
        if (choice === '告诉模型接下来应该怎么做') return block('用户未批准本次操作'); // 无文字时按拒绝处理
        if (choice === '始终允许本项目' && targetKey) approvedTargets.add(targetKey);
        if (choice === '完全访问') {
          setMode('fullAccess');
          audit({ type: 'mode', reason: '审批中选择完全访问' });
        }
        const after = readModeFile();
        if (after === 'fullAccess') { audit({ type: 'tool', tool: event.toolName, callId: event.toolCallId, decision: 'allow', reason: choice === '完全访问' ? '审批中切换为完全访问' : '审批期间切换为完全访问' }); return; }
        const currentAfter = classify({ mode: after, tool: event.toolName, input: event.input, cwd: ctx.cwd, builtin: builtin(event.toolName) });
        if (inputDigest(event.input) !== digest || currentAfter.target !== decision.target || currentAfter.action !== 'ask' || fileRevision(currentAfter.target) !== revision) return block('审批期间参数、文件或权限发生变化，请重新发起工具调用');
        audit({ type: 'tool', tool: event.toolName, callId: event.toolCallId, decision: 'allow', reason: choice === '始终允许本项目' ? '已加入本会话目标记忆' : currentAfter.reason });
        return;
      } catch (e) { return block(`无法核对审批：${e.message}`); }
    }
    audit({ type: 'tool', tool: event.toolName, callId: event.toolCallId, decision: 'allow', reason: decision.reason });
  });
}
