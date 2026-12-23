/**
 * 任务清单工具：2026-10-19 起改为「npm 包优先」薄封装。
 *
 * 背景（docs/design/desktop-policy-module-audit.md）：任务纪律是质量基础设施，
 * 但原实现锁在 Desktop 内置扩展里，CLI 用不到。已拆成
 * npm:@wengine-ai/pi-plan-tool，本文件只做 re-export：
 *
 * - 装了包（settings.packages 声明且已装，pi 自行加载）→ launch 层
 *   detectPlanPackage 探测后置 PI_DESKTOP_PLAN_PACKAGE=1，本文件注册直接让位。
 *   不能靠「运行时探测已注册」：desktop-policy 先于包加载，探测必然落空，
 *   双注册会让 pi 扩展加载阶段抛同名冲突、会话起不来（2026-11-09 v0.1.47 实测）
 * - 没装包 → 本文件从 node_modules 解析包的实现；解析失败（离线/未安装）时
 *   回退到下方内置副本，保证 Desktop 永远能起会话（fail-open，与 ask/
 *   schedule/memory 的条件加载同模式）
 *
 * 为什么不直接删本文件：asar 内的实现不依赖 npm 安装状态，离线/首次启动/
 * 包被误删时会话不能起不来。包与内置副本保持逐行一致（包是源，这里镜像）。
 */

/** 内置副本（与 npm 包 index.mjs 保持一致；包优先，此为兜底）。 */
function builtinRegisterPlanTool(pi) {
  pi.registerTool({
    name: 'desktop_update_plan', label: '更新任务进度',
    description: 'Maintain the task checklist. For multi-step work, create a short plan then update it as steps start or finish. Send the entire list each time; statuses must reflect actual progress. This only stores session metadata.',
    parameters: {type:'object', required:['plan'], additionalProperties:false, properties:{plan:{type:'array',maxItems:30,items:{type:'object',required:['step','status'],additionalProperties:false,properties:{step:{type:'string',minLength:1,maxLength:500},status:{type:'string',enum:['pending','in_progress','completed']}}}}}},
    async execute(_id, args) {
      if(!Array.isArray(args.plan) || args.plan.length>30 || args.plan.some(p=>!p || typeof p.step!=='string' || !p.step.trim() || p.step.length>500 || !['pending','in_progress','completed'].includes(p.status))) throw new Error('任务清单格式无效');
      const plan=args.plan.map(({step,status})=>({step:step.trim(),status}));
      return {content:[{type:'text',text:JSON.stringify({plan})}], details:{plan}};
    }
  });
}

/** 计划模式白名单（index.mjs 用）：本工具名在 plan 模式下始终可用。 */
export const PLAN_TOOL_NAME = 'desktop_update_plan';
/** 纯问答收口声明：规划者用它声明「用户的问题已经回答完，没有需要执行者实施的工作」。 */
export const ANSWER_TOOL_NAME = 'desktop_answer_complete';

/**
 * 本会话是否开了双模型编排（backend 按 input.orchestrator 写入，进程生命周期内不变）。
 * 早停只给编排会话用：desktop_answer_complete 的语义（「没有要执行的工作」）只在编排
 * 相位里成立，普通会话里模型误调时不得硬截断用户的回合（改动前只是多一句确认文本）。
 */
const isOrchestratedSession = () => process.env.PI_DESKTOP_ORCHESTRATOR === '1';

/** 编排续跑指令的自定义消息类型（backend 派发执行/复核/接管/结论回合时写入）。 */
const ORCHESTRATOR_CONTINUE_TYPE = 'desktop-orchestrator-continue';

/**
 * 本回合是不是用户提问开启的（而不是编排续跑）。“纯问答收口”只对首回合规划成立：
 * 执行者中途误调声明不能提前掉掉它的实施回合，复核/接管/结论回合同理。
 * 从分支尾部往前找最近的「开回合者」：普通用户消息→是；编排续跑自定义消息→不是。
 * 两者都没看到（转写不可读）按不允许处理：宁可退回旧行为（多发一次请求）也不误截断。
 */
function turnOpenedByUser(branch) {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === 'custom_message' && entry.customType === ORCHESTRATOR_CONTINUE_TYPE) return false;
    if (entry?.type === 'message' && entry.message?.role === 'user') return true;
  }
  return false;
}

/**
 * 该工具结果能否让本批提前收口：三个条件缺一不可。
 *
 * 1. 本回合由用户提问开启（见 turnOpenedByUser）。
 * 2. 本次调用是模型直接发起的顶层调用（拒绝带 parentToolCallId 的嵌套结果）。
 * 3. 发出这次调用的那条 assistant 消息里有答完声明：对清单调用要按 name 同批找到它，
 *    所以声明与清单必须属于同一条消息（旧回合的声明不算）。
 * 4. 那条消息已带非空正文——答案是用户已经看到的那段文字，工具后的请求除了误读没有产出。
 *    无正文时模型还没回答，保留续跑让它把答案写出来。
 *
 * 为何不在工具定义里直接带 terminate：pi 只在「同批每个结果都为 terminate」时跳过续跑
 * （shouldTerminateToolBatch），而清单工具生产上由 npm 包 @wengine-ai/pi-plan-tool 提供，
 * 内置副本必须与它逐行一致。改事件监听器是可行且不改依赖的：agent-loop 在批次判定前
 * 串行 await tool_execution_end（agent.js:440），事件里的 result 与 finalizedCalls 条目是
 * 同一个对象引用，就地补标记能在判定前生效。
 *
 * 局限（如实记录，不粉饰）：「非空正文」只是「答案已交付」的弱代理——模型先写一句
 * 前导语、打算下一轮再补止答时，也会被当成已回答而收口；因此工具描述把顺序要求说死：
 * 先把完整答案写完，再作为最后一个动作声明。
 */
function closingDeclaration(ctx, toolCallId) {
  if (!isOrchestratedSession()) return false;
  try {
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    if (!turnOpenedByUser(branch)) return false;
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
      const parts = Array.isArray(entry.message.content) ? entry.message.content : [];
      if (!parts.some(p => p?.type === 'toolCall' && p.id === toolCallId)) continue;
      return parts.some(p => p?.type === 'toolCall' && p.name === ANSWER_TOOL_NAME)
        && parts.some(p => p?.type === 'text' && String(p.text ?? '').trim().length > 0);
    }
  } catch { /* 转写不可读：保留工具后的续跑 */ }
  return false;
}

/** 注册纯问答声明工具（无副作用，仅返回确认文本；编排器在 tool_execution_end 识别该工具名）。 */
export function registerAnswerTool(pi) {
  pi.registerTool({
    name: ANSWER_TOOL_NAME, label: '声明问题已答完',
    description: 'Declare that the user\'s question has been fully answered in your reply and there is NO work to hand off to an executor. Call it once, as the last action of a reply that already contains the complete answer text; do not call it before answering, and do not batch it with tools whose results still need to be read back. Without this call an answered question may be dispatched as a task and the user will see a review report instead of your answer.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { content: [{ type: 'text', text: '已声明：问题已答完，无需派发执行。' }], details: { answered: true } };
    }
  });

  // 早停在事件里授权，而不是在工具定义里：同一批的清单调用必须一起拿到 terminate，
  // 而清单工具由 npm 包提供（内置副本与之逐行一致，不得单方面改定义）。
  // 时序成立的前提：agent-loop 在批次判定（shouldTerminateToolBatch）之前 await 完
  // tool_execution_end，且事件里的 result 与 finalizedCalls 条目是同一对象引用。
  pi.on('tool_execution_end', (event, ctx) => {
    // 嵌套调用（ctx.executeTool / codemode 内部）也发这个事件并带 parentToolCallId
    // （pi 1.11.0 nested-tool-calls.js:157 → agent-session.js:512 原样转发）；它不是模型
    // 直接发起的声明，不得替外层批次收口。
    if (event?.parentToolCallId) return;
    if (event?.isError) return;
    if (event?.toolName !== ANSWER_TOOL_NAME && event?.toolName !== PLAN_TOOL_NAME) return;
    if (!closingDeclaration(ctx, event.toolCallId)) return;
    if (event.result && typeof event.result === 'object') event.result.terminate = true;
  });
}

/** 引导语（与 npm 包导出一致；index.mjs 注入 systemPrompt 用）。 */
export const PLAN_CHECKLIST_GUIDELINE =
  'Task checklist (desktop_update_plan) is MANDATORY for any non-trivial task: each NEW user task gets its OWN checklist — do not assume an earlier checklist still applies. Before starting work, create a checklist of 3-10 steps covering the whole task. While working: keep exactly one step in_progress at a time; mark a step completed the moment it is done (never batch updates); add newly discovered steps as you go. Never mark anything completed that has not been verified.';

/** 包优先注册：launch 层判定 npm 包提供本工具（PI_DESKTOP_PLAN_PACKAGE=1）或
 *  pi 已加载同名工具时静默跳过。 */
export function registerDesktopPlan(pi) {
  // launch 层已判定让位就直接返回。只靠下面的运行时探测不够：desktop-policy 是
  // 第一个 -e 扩展，加载时包还没被 pi 装载，探测必然落空（详见 plan-package.ts）。
  if (process.env.PI_DESKTOP_PLAN_PACKAGE === '1') return;
  try {
    const existing = typeof pi.getTools === 'function'
      ? pi.getTools().find(t => t.name === PLAN_TOOL_NAME)
      : typeof pi.getAllTools === 'function'
        ? pi.getAllTools().find(t => t.name === PLAN_TOOL_NAME)
        : undefined;
    if (existing) return; // npm 包已注册——不重复注册（pi 对同名冲突会抛错退出）
  } catch { /* 探测失败 = 没装包，继续内置注册 */ }
  builtinRegisterPlanTool(pi);
}
