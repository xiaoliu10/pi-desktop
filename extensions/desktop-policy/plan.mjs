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

/**
 * 该声明能不能直接收口本回合：只有「发出这次调用的那条 assistant 消息已带正文」才成立。
 *
 * pi 把工具结果喂回模型是 agent-loop 的默认行为（`hasMoreToolCalls = !terminate`），而
 * `terminate` 只在「同批每个工具结果都为 true」时生效（shouldTerminateToolBatch）。实测一个
 * 超长上下文的编排会话：答完一题并声明后，那轮多余请求把会话里更早的图片消息当成了本轮
 * 输入（模型 thinking 原文即「用户发了空消息 + 图片」），于是重写了已完成的旧任务清单，
 * 又补了一段不相干的回复（2026-12-23 用户实报）。
 *
 * 有正文时答案是用户已经看到的那段文字，工具后的请求除了误读没有别的产出 → 终止。
 * 无正文时模型还没回答，保留续跑让它把答案写出来；读不到转写同样保留（fail-safe，
 * 宁多一次请求也不丢回答）。
 *
 * 局限（如实记录，不粉饰）：
 * - 「非空正文」只是「答案已交付」的弱代理：模型先写一句前导语、打算下一轮再补止答时，
 *   也会被当成已回答而收口。因此工具描述把顺序要求说死：先把完整答案写完，再作为最后一个
 *   动作声明。
 * - 同一批调用里混进清单工具时整批不会早停（清单结果不带 terminate），此时仍会多一次请求；
 *   但编排器依旧据 answered 收口，不派发执行者、不进复核。清单工具生产上由 npm 包
 *   @wengine-ai/pi-plan-tool 提供，内置副本必须与它逐行一致，所以不在本仓单方面给它加终止语义。
 */
function declarationHasFinalText(ctx, toolCallId) {
  try {
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry?.type !== 'message' || entry.message?.role !== 'assistant') continue;
      const parts = Array.isArray(entry.message.content) ? entry.message.content : [];
      if (!parts.some(p => p?.type === 'toolCall' && p.id === toolCallId)) continue;
      return parts.some(p => p?.type === 'text' && String(p.text ?? '').trim().length > 0);
    }
  } catch { /* 转写不可读：按无正文处理，保留工具后的续跑 */ }
  return false;
}

/** 注册纯问答声明工具（无副作用，仅返回确认文本；编排器在 tool_execution_end 识别该工具名）。 */
export function registerAnswerTool(pi) {
  pi.registerTool({
    name: ANSWER_TOOL_NAME, label: '声明问题已答完',
    description: 'Declare that the user\'s question has been fully answered in your reply and there is NO work to hand off to an executor. Call it ONCE, as your last action, AFTER the complete answer text is written — never before answering, and never batched together with other tool calls in the same reply. Without this call an answered question may be dispatched as a task and the user will see a review report instead of your answer.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(toolCallId, _args, _signal, _onUpdate, ctx) {
      return { content: [{ type: 'text', text: '已声明：问题已答完，无需派发执行。' }], details: { answered: true }, terminate: isOrchestratedSession() && declarationHasFinalText(ctx, toolCallId) };
    }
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
