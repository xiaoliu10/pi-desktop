#!/usr/bin/env node
import fs from 'node:fs';
let file = process.argv[process.argv.indexOf('--session') + 1];
if (process.argv.includes('--session') && !fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type:'session',version:3,id:'fake',cwd:process.cwd(),timestamp:new Date().toISOString() })+'\n');
const send = obj => process.stdout.write(JSON.stringify(obj)+'\n');
let pendingUi, queue = {steering:[],followUp:[]};
// Native questionnaire RPC fixture: one request at a time, with sentinel follow-ups.
let askScenario, askResponses = [], allUiResponses = [];
function nextAskRequest() {
 const q = askScenario.questions[askScenario.index];
 const id = `ask-${askScenario.callId}-${askScenario.index}${askScenario.custom ? '-custom' : ''}`;
 askScenario.requestId = id;
 send({type:'extension_ui_request', id, method:q.multiSelect || askScenario.custom ? 'input' : 'select',
  title:askScenario.custom ? `${q.question}\nType your answer:` : q.question,
  ...(q.multiSelect ? {placeholder:'1,3'} : askScenario.custom ? {placeholder:''} :
   {options:[...q.options.map((o,i)=>`${i+1}. ${o.label} — ${o.description ?? ''}`), `${q.options.length+1}. Type something.`]}),
  ...(askScenario.timeout ? {timeout:askScenario.timeout} : {})});
}
function finishAsk() {
 // Real RPC tool_execution_end need not repeat toolName; match by toolCallId.
 send({type:'tool_execution_end',toolCallId:askScenario.callId,result:{}});
 askScenario = undefined;
}
let promptLog = [];
let commandFetches = 0;
let retryReadySent = false;
let orphanMode = null; // 'once' | 'always' | 'always-no-tool' | 'reject' | 'stall' | 'delay'
let correctionSettled = false; // 'delay' 场景：纠正成功回合是否已结算（自动化两步回归的时序闸）
let model = { provider: 'global', id: 'fake-model' };
let policySent = false;
let streaming = false;
let thinking = 'medium';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; let i; while ((i = input.indexOf('\n')) >= 0) { const line = input.slice(0,i); input = input.slice(i+1); if(line) handle(JSON.parse(line)); } });
function handle(r) {
 const ok = data => send({type:'response',id:r.id,success:true,data});
 switch(r.type) {
 case 'get_state':
  if(!policySent){ policySent=true; send({type:'extension_ui_request',id:'policy',method:'setStatus',statusKey:'desktop-policy',statusText:'工具权限：逐次确认'}); }
  // retry-continuation 扩展在 session_start 上报桥就绪（真实行为）：连接期即可见，之后的
  // 「桥未就绪」场景由测试直接覆盖 run 状态，不再依赖环境变量开关。
  if(!retryReadySent){ retryReadySent=true; send({type:'extension_ui_request',id:'retry-ready',method:'setStatus',statusKey:'desktop-retry-ready',statusText:process.env.PI_DESKTOP_GENERATION ?? 'g'}); }
  return ok({model,sessionFile:file,isStreaming:streaming,thinkingLevel:thinking,isCompacting:false,pendingMessageCount:0});
 case 'get_available_models': return ok({models:[{id:'fake-model',provider:'test',name:'Test model',apiKey:'DO NOT EXPOSE'}]});
 case 'get_commands': { // 第 2 次起返回更多命令：验证迟加载自愈（连接后复检 / refreshCommands）。
   commandFetches += 1;
   const list = commandFetches >= 2
     ? [{name:'hello',source:'extension',path:'/tmp/test.mjs'},{name:'goal',source:'extension',path:'/tmp/goal.ts'},{name:'goal-list',source:'extension',path:'/tmp/goal.ts'},{name:'goal-resume',source:'extension',path:'/tmp/goal.ts'},{name:'skill:demo',source:'skill',path:'/tmp/demo'},{name:'desktop-retry-x',source:'extension',path:'/tmp/retry.mjs'}]
     : [{name:'hello',source:'extension',path:'/tmp/test.mjs'}];
   return ok({commands:list});
 }
 case 'set_model': model = { provider: r.provider, id: r.modelId }; return ok(model);
 case 'set_thinking_level': thinking = r.level ?? thinking; return ok({});
 case 'get_available_thinking_levels': return ok({levels:['off','minimal','low','medium','high','xhigh','max']});
 case 'get_session_stats': return ok({tokens:{input:1000,output:200,cacheRead:1000,cacheWrite:1000,total:3200},cost:0.01,contextUsage:{tokens:1200,contextWindow:200000,percent:1}});
 case 'get_messages': return ok({messages:[{role:'system',content:'base prompt',timestamp:1,sections:{tools:'- read: file reader\n- bash: shell',skills:'Skill: demo'}},{role:'user',content:'hello',timestamp:2},{role:'assistant',content:[{type:'text',text:'hi'}],timestamp:3},{role:'system',content:'',timestamp:4,toolsAdded:[{name:'mcp_demo_search',description:'demo mcp tool',inputSchema:{type:'object'}},{name:'read',description:'built-in reader',inputSchema:{type:'object'}}]}]});
 case 'echo': return setTimeout(()=>ok(r.value), r.delay || 0);
 case 'never': return;
 case 'exit': return process.exit(7);
 case 'noise': process.stdout.write('plugin log\n'); return ok('fine');
 case 'unicode': { const data = Buffer.from(JSON.stringify({type:'response',id:r.id,success:true,data:'中文\u2028\u2029'})+'\n'); const pos=data.indexOf(Buffer.from('中'))+1; process.stdout.write(data.subarray(0,pos)); setTimeout(()=>process.stdout.write(data.subarray(pos)),5); return; }
 case 'compact': if(r.customInstructions === 'TIMEOUT') { send({type:'compaction_start'}); return; } // 永不回：模拟 rpc-client 超时
 if(r.customInstructions === 'CAP') { send({type:'compaction_start'}); send({type:'compaction_end',reason:'manual',aborted:false,errorMessage:'Summarization failed: generation hit the token cap and the summary is incomplete'}); return send({type:'response',id:r.id,success:false,error:'Summarization failed: generation hit the token cap and the summary is incomplete'}); } return ok({summary:'fake summary',tokensBefore:123456});
 case 'prompt_log': return ok(promptLog);
 case 'ask_responses': return ok(askResponses);
 case 'emit_events': for (const event of r.events) send(event); return ok({});
 case 'ask_scenario':
  askResponses = [];
  askScenario = {questions:r.questions,index:0,custom:false,callId:r.callId ?? 'third-party-ask',timeout:r.timeout};
  send({type:'tool_execution_start',toolName:'ask_user_question',toolCallId:askScenario.callId,args:{questions:r.questions}});
  if (r.noUi) finishAsk(); else nextAskRequest();
  return ok({});
 case 'prompt':
  promptLog.push({message:r.message, behavior:r.streamingBehavior, images:r.images ?? null});
  if(r.message === 'history-target-followup') fs.appendFileSync(file, JSON.stringify({type:'message',id:'sent-to-tip',message:{role:'user',content:r.message}})+'\n');
  if(r.message === '/failprompt') return send({type:'response',id:r.id,success:false,error:'injected prompt failure'});
  // pi-goal-x 的 /goal 语义：扩展命令吞掉输入（disposition=handled）但经 sendUserMessage
  // 异步起真回合（引导式起草）。用于验证编排 idle 下扩展命令放行、编排被动不认领任务。
  if(r.message.startsWith('/goal ')) { ok({disposition:'handled'}); setTimeout(()=>{ send({type:'agent_start'}); send({type:'agent_end',willRetry:true}); setTimeout(()=>send({type:'agent_settled'}), 80); }, 30); return; }
  // 纯 notify 类扩展命令：handled 且不产生任何回合（验证编排不 begin、无任务残留）。
  if(r.message === '/goal-list') return ok({disposition:'handled'});
  // disposition='handled'：扩展命令吞掉全部文字，无 run 无事件（pi /plan toggle 真实语义）
  if(r.message.startsWith('/swallow')) return ok({disposition:'handled'});
  if(r.message === '/crash') return process.exit(7);
  if(r.message === '/dialog') { pendingUi=r; send({type:'extension_ui_request',id:'dialog',method:'confirm',title:'Confirm?'}); return; }
  // #243 编排自愈场景：规划者写清单并正常结算（planToolCalls=1 → executing）。
  if(r.message === '/planwrite') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_start',toolName:'desktop_update_plan',toolCallId:'plan-1',args:{plan:[{step:'x',status:'in_progress'}]}});
    send({type:'tool_execution_end',toolName:'desktop_update_plan',toolCallId:'plan-1',result:{}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 孤儿 workflow 脚本场景：subagent 工具报错 → 下一条 assistant 只打印 js workflow 代码块
  // （无任何 toolCall）→ 正常 stop 收口。复现 2026-12-22 实报：模型把内部协议脚本当交付。
  // 'always' 用于验证纠正回合再次出现同一形态时必须升级报错，而不是无限自动纠正。
  const emitOrphanScript = (done, opts = {}) => {
    streaming = true;
    send({type:'agent_start'});
    if (!opts.skipSubagentError) {
      send({type:'tool_execution_start',toolName:'subagent',toolCallId:'sub-orphan',args:{workflow:'true'}});
      send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-orphan',isError:true,result:{content:[{type:'text',text:'workflow: true needs one fenced block in the same reply as the tool call, opened with the exact line "```js workflow" and closed with "```"; found 0. Or write the script to a file and pass its path, such as workflow: "./script.js".'}]}});
    }
    send({type:'message_end',message:{role:'assistant',stopReason:opts.stopReason || 'stop',content:[{type:'text',text:'```js workflow\nconst results = await runs.all([\n  { key: "p1-final-review", label: "复核", agent: "code-reviewer", task: "只读审查" },\n]);\nreturn results;\n```'}]}});
    send({type:'agent_end',messages:[]});
    if (opts.dropSettled) {
      streaming = false;
      done();
      return;
    }
    setTimeout(()=>{ streaming = false; send({type:'agent_settled'}); done(); }, 30);
  };
  if(r.message === '/orphanscript' || r.message === '/orphanscript-always'
    || r.message === '/orphanscript-always-notool' || r.message === '/orphanscript-aborted'
    || r.message === '/orphanscript-nosettle' || r.message === '/orphanscript-stall'
    || r.message === '/orphanscript-reject'
    || r.message.includes('ORPHAN-SCRIPT-CASE') || r.message.includes('ORPHAN-REJECT-CASE')
    || r.message.includes('ORPHAN-ALWAYS-CASE') || r.message.includes('ORPHAN-FORCE-OK-CASE')
    || r.message.includes('ORPHAN-FORCE-BAD-CASE')) {
    ok({});
    orphanMode = (r.message === '/orphanscript-always' || r.message.includes('ORPHAN-ALWAYS-CASE')) ? 'always'
      : r.message === '/orphanscript-always-notool' ? 'always-no-tool'
      : (r.message.includes('ORPHAN-REJECT-CASE') || r.message === '/orphanscript-reject') ? 'reject'
      : r.message.includes('ORPHAN-FORCE-OK-CASE') ? 'force-ok'
      : r.message.includes('ORPHAN-FORCE-BAD-CASE') ? 'force-bad'
      : r.message === '/orphanscript-stall' ? 'stall' : 'once';
    // 'delay'：纠正成功回合延迟 500ms 才结算——两步自动化回归用它区分
    // 「纠正结算前就放行第二步」（修前缺陷）与「等纠正收口再推进」（修复后）。
    if(r.message.includes('ORPHAN-SCRIPT-CASE')) orphanMode = 'delay';
    emitOrphanScript(()=>{}, {
      stopReason: r.message === '/orphanscript-aborted' ? 'aborted' : 'stop',
      dropSettled: r.message === '/orphanscript-nosettle',
    });
    return;
  }
  // 误报反例 D：subagent 报的是非 workflow 协议错误（agent 不可用）——不属于本缺陷形态。
  if(r.message === '/orphanscript-plainerr') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-plain',isError:true,result:{content:[{type:'text',text:'agent unavailable: reviewer'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'```js workflow\nconst r = await runs.all([]);\nreturn r;\n```'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 误报反例 E：workflow 协议报错后改用独立调用并成功，末条贴脚本只是说明——本回合已交付。
  if(r.message === '/orphanscript-recovered-script') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-wf',isError:true,result:{content:[{type:'text',text:'workflow: true needs one fenced block; found 0.'}]}});
    send({type:'tool_execution_start',toolName:'subagent',toolCallId:'sub-ok2',args:{agent:'code-reviewer'}});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-ok2',result:{content:[{type:'text',text:'reviewer started'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'```js workflow\nconst r = await runs.all([]);\nreturn r;\n```'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 误报反例 C：本回合 subagent 先失败后成功，最终回复是干净正文——不得纠正。
  if(r.message === '/orphanscript-recovered') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-fail',isError:true,result:{content:[{type:'text',text:'agent unavailable'}]}});
    send({type:'tool_execution_start',toolName:'subagent',toolCallId:'sub-retry',args:{agent:'code-reviewer'}});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-retry',result:{content:[{type:'text',text:'ok'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'重试后子代理已成功完成，结论如下。'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 误报反例 A：脚本块之外还有完整说明文字（形状不合格），即使本回合子代理报过错。
  // 两步自动化回归的第二步：纠正未结算就被放行 = 修前缺陷，本回合必须显式失败。
  if(r.message.includes('总结') && orphanMode === 'delay' && !correctionSettled) {
    ok({});
    send({type:'agent_start'});
    send({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'STEP2-EARLY: 第二步在纠正收口前被放行'}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  if(r.message === '/orphanscript-prose') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-orphan',isError:true,result:{content:[{type:'text',text:'workflow: true needs one fenced block; found 0.'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'这个任务的调研结论是：守卫逻辑应当放在宿主侧，因为它掌握完整的事件流与编排状态机；放在插件里只能看到单次调用，无法判断回合是否已经交付。下面是我建议的实现片段，供你参考改法：\n\n```js workflow\nconst r = await runs.all([]);\nreturn r;\n```\n\n如果你同意这个方向，我就按它开 PR，并把回归测试一起补上。'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 误报反例：子代理报错，但最终回复是普通 JS 代码块（无 workflow 标签 / runs.* 调用）——不是协议脚本。
  if(r.message === '/orphanscript-plainjs') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-err',isError:true,result:{content:[{type:'text',text:'agent unavailable'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'```js\nexport const answer = 42;\n```'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 误报反例 B：本回合子代理调用成功，最终回复只贴脚本（没有协议失败，不该纠正）。
  if(r.message === '/orphanscript-ok') {
    ok({});
    send({type:'agent_start'});
    send({type:'tool_execution_start',toolName:'subagent',toolCallId:'sub-ok',args:{agent:'code-reviewer'}});
    send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-ok',result:{content:[{type:'text',text:'started'}]}});
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'```js workflow\nconst r = await runs.all([]);\nreturn r;\n```'}]}});
    send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  // 编排 handoff 消息按角色分流：执行者回合丢失 agent_settled（假 running，等 forceSettle
  // 自愈推进状态机）；规划者复核/结论回合正常结算，让 forceSettle 后流水线能自己跑完。
  if(r.message.startsWith('/desktop-retry-')) {
    // 结算握手（retry-continuation 真实语义）：streaming 中 handler 抛错 → extension_error
    // 事件 + handled 返回，绝不产生回合。否则握手命令会被当成普通 prompt 起新回合，
    // 让「真在跑不收口」这类用例被合成结算拉直成 idle（测试环境失真）。
    if(r.message.includes('-settle {')) {
      if(streaming) {
        const gen = (/^\/desktop-retry-([^\s/]+)-settle /.exec(r.message) || [])[1] || 'g';
        send({type:'extension_error',extensionPath:'command:desktop-retry-'+gen+'-settle',event:'command',error:'Desktop settlement could not be confirmed'});
        return ok({disposition:'handled'});
      }
      return ok({disposition:'handled'});
    }
    // 孤儿脚本纠正命令：'always' 场景下纠正回合再次打印脚本（验证升级报错），
    // 其余场景视为纠正成功（普通结算，不再出现孤儿形态）。
    if(r.message.includes('-workflow-script')) {
      // 'reject'：模拟真实 pi 的命令拒绝契约（core/agent-session.js:1878-1894）——handler 抛错
      // 时发 extension_error 事件，RPC 仍以 handled 成功返回，backend 的 catch 不触发。
      if(orphanMode === 'reject') {
        const gen = (/^\/desktop-retry-([^\s/]+)-workflow-script /.exec(r.message) || [])[1] || 'g';
        send({type:'extension_error',extensionPath:'command:desktop-retry-'+gen+'-workflow-script',event:'command',error:'Desktop workflow-script context changed'});
        return ok({disposition:'handled'});
      }
      ok({});
      if(orphanMode === 'stall') return; // 纠正命令被吞：回合永不开始（超时哨兵必须兜底）
      if(orphanMode === 'delay') {
        // 延迟结算的成功纠正回合：用于两步自动化回归的时序判定。
        setTimeout(()=>{
          streaming = true;
          send({type:'agent_start'});
          send({type:'tool_execution_start',toolName:'desktop_update_plan',toolCallId:'plan-corrected',args:{plan:[{step:'实际派发子代理',status:'in_progress'}]}});
          send({type:'tool_execution_end',toolName:'desktop_update_plan',toolCallId:'plan-corrected',result:{}});
          send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'已改为实际发起子代理调用。'}]}});
          send({type:'agent_end',messages:[]});
          setTimeout(()=>{ streaming = false; correctionSettled = true; send({type:'agent_settled'}); }, 30);
        }, 500);
        return;
      }
      if(orphanMode === 'always') { emitOrphanScript(()=>{}); return; }
      if(orphanMode === 'always-no-tool') { emitOrphanScript(()=>{}, { skipSubagentError: true }); return; }
      // 纠正回合再次只贴脚本且 agent_settled 丢失：bare agent_end，等 verifyStuckRun → forceSettle。
      if(orphanMode === 'force-bad') {
        streaming = true;
        send({type:'agent_start'});
        send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-orphan-2',isError:true,result:{content:[{type:'text',text:'workflow: true needs one fenced block; found 0.'}]}});
        send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'```js workflow\nconst r = await runs.all([]);\nreturn r;\n```'}]}});
        send({type:'agent_end',messages:[]});
        streaming = false;
        return;
      }
      // 纠正成功但 agent_settled 丢失：bare agent_end，等 verifyStuckRun → forceSettle 补发终态。
      if(orphanMode === 'force-ok') {
        streaming = true;
        send({type:'agent_start'});
        send({type:'tool_execution_start',toolName:'subagent',toolCallId:'sub-ok-correction',args:{agent:'reviewer'}});
        send({type:'tool_execution_end',toolName:'subagent',toolCallId:'sub-ok-correction',result:{content:[{type:'text',text:'review complete'}]}});
        send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'子代理已完成复核，结果如下。'}]}});
        send({type:'agent_end',messages:[]});
        streaming = false;
        return;
      }
      // 纠正成功：规划者改为真正干活（写出计划清单），状态机应正常推进到 executing。
      streaming = true;
      send({type:'agent_start'});
      send({type:'tool_execution_start',toolName:'desktop_update_plan',toolCallId:'plan-corrected',args:{plan:[{step:'实际派发子代理',status:'in_progress'}]}});
      send({type:'tool_execution_end',toolName:'desktop_update_plan',toolCallId:'plan-corrected',result:{}});
      send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'已改为实际发起子代理调用。'}]}});
      send({type:'agent_end',messages:[]});
      setTimeout(()=>{ streaming = false; correctionSettled = true; send({type:'agent_settled'}); }, 30);
      return;
    }
    ok({});
    const isExecutor = r.message.includes('"role":"executor"');
    if(isExecutor) { streaming=true; send({type:'agent_start'}); return; }
    send({type:'agent_start'}); send({type:'agent_end',messages:[]});
    setTimeout(()=>send({type:'agent_settled'}), 30);
    return;
  }
  if(r.message === '/long') { ok({}); streaming=true; send({type:'agent_start'}); return; }
  if(r.message === '/endlong') { streaming=false; send({type:'agent_settled'}); return ok({}); }
  // 假 running：agent_start 后既不结算也不 streaming（pi 循环已结束但 Desktop 没收到事件），
  // 用于验证后端 get_state 核实拉直。
  if(r.message === '/stuck') { ok({}); send({type:'agent_start'}); return; }
  // agent_end 正常到达但 agent_settled 丢失（streaming 已假）：验证后端凭 agent_end
  // 主动 get_state 核实后立即收口，不再干等 120s watchdog。
  if(r.message === '/endnosettle') { ok({}); send({type:'agent_start'}); send({type:'agent_end',messages:[]}); return; }
  // 一次模型调用的结束边界：常用于验证挂起的模型/思考切换在此下发。
  if(r.message === '/boundary') { send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'step done'}]}}); return ok({}); }
  if(r.message === '/compact-start') { ok({}); streaming=true; send({type:'compaction_start'}); return; }
  if(r.message === '/compact-end') { streaming=false; send({type:'compaction_end'}); send({type:'agent_settled'}); return ok({}); }
  if(r.message === '/compact-end-noentry') {
   // 压缩有 result 但留痕条目缺失（桌面策略扩展写入失败/被裁剪的形状）：主进程必须
   // fail-closed 不发记录，而不是伪造 at=now / contextWindow=0。
   streaming=false;
   send({type:'compaction_end',reason:'threshold',aborted:false,willRetry:false,result:{summary:'ok',firstKeptEntryId:'x',tokensBefore:615000,estimatedTokensAfter:35000}});
   send({type:'agent_settled'}); return ok({});
  }
  if(r.message === '/compact-end-result') {
    streaming=false;
    // 模拟 desktop-policy 扩展的留痕（session_compact 先于 compaction_end 落盘）。
    const at = Date.now();
    fs.appendFileSync(file, JSON.stringify({type:'custom',customType:'desktop-compaction',data:{at,durationMs:1000,tokensBefore:615000,contextWindow:400000}})+'\n');
    send({type:'compaction_end',reason:'threshold',aborted:false,willRetry:false,result:{summary:'ok',firstKeptEntryId:'x',tokensBefore:615000,estimatedTokensAfter:35000}});
    send({type:'agent_settled'});
    return ok({});
  }
  if(streaming) {
   const kind = r.streamingBehavior === 'steer' ? 'steering' : 'followUp';
   queue[kind].push(r.message);
   send({type:'queue_update', steering:[...queue.steering], followUp:[...queue.followUp]});
   return ok({});
  }
  ok({}); send({type:'agent_start'}); send({type:'agent_end',willRetry:true});
  setTimeout(()=>send({type:'agent_settled'}), 80); return;
 case 'sent_ui_responses': return ok(allUiResponses);
 case 'extension_ui_response':
  allUiResponses.push(r);
  if (askScenario && r.id === askScenario.requestId) {
   askResponses.push(r);
   if (r.cancelled) { finishAsk(); return; }
   const q = askScenario.questions[askScenario.index];
   if (!q.multiSelect && !askScenario.custom && parseInt(r.value,10) === q.options.length+1) {
    askScenario.custom = true; nextAskRequest(); return;
   }
   askScenario.custom = false;
   askScenario.index++;
   if (askScenario.index < askScenario.questions.length) nextAskRequest(); else finishAsk();
   return;
  }
  if(pendingUi) { send({type:'response',id:pendingUi.id,success:true}); pendingUi=null; } return;
 case 'fork':
  if(r.entryId === 'history-target-fork') {
   const previous = file; file = file.replace(/\.jsonl$/, '-tip.jsonl');
   const lines = fs.readFileSync(previous,'utf8').trimEnd().split('\n');
   lines[0] = JSON.stringify({...JSON.parse(lines[0]),id:'continued',parentSession:previous});
   lines.push(JSON.stringify({type:'message',id:'latest-tip',message:{role:'assistant',content:'latest-tip'}}));
   fs.writeFileSync(file,lines.join('\n')+'\n');
  }
  return ok({text:'forked text',cancelled:false});
 case 'clear_queue': { const old=queue; queue={steering:[],followUp:[]}; ok(old); send({type:'queue_update', steering:[], followUp:[]}); return; }
 case 'abort': streaming=false; send({type:'agent_settled'}); return ok({});
 default: return send({type:'response',id:r.id,success:false,error:'unsupported'});
 }
}
