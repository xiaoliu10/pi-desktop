import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { executionTurns } from '../src/renderer/replica/chat/execution';
import { ChatView, TurnArticle, ExecutionGroup } from '../src/renderer/replica/chat/ChatView';
import { conversationMessages, historyToMessages, liveToMessages } from '../src/renderer/pi/adapter';
import type { PiEntry } from '../src/shared/pi';
import type { ToolPart } from '../src/renderer/replica/contracts';
const branch: PiEntry[] = [
  { id:'u1',type:'message',message:{role:'user',content:'修复问题'} },
  { id:'a1',type:'message',message:{role:'assistant',timestamp:10,content:[{type:'thinking',thinking:'先检查相关源码。'},{type:'text',text:'我先读取文件。'},{type:'toolCall',id:'call-1',name:'read',arguments:{path:'app.ts'}}]} },
  { id:'r1',type:'message',message:{role:'toolResult',toolCallId:'call-1',toolName:'read',content:[{type:'text',text:'file contents'}]} },
  { id:'a2',type:'message',message:{role:'assistant',timestamp:20,content:[{type:'thinking',thinking:'发现了问题，接下来执行检查。'},{type:'toolCall',id:'call-2',name:'bash',arguments:{command:'pnpm test'}}]} },
  { id:'r2',type:'message',message:{role:'toolResult',toolCallId:'call-2',toolName:'bash',isError:true,content:'test failed'} },
  { id:'a3',type:'message',message:{role:'assistant',timestamp:30,content:[{type:'text',text:'最终回复保持直接可见。'}]} },
];
describe('nested execution transcript',()=>{
  it('pairs requests and results once, preserves reasoning and ordering, keeps final reply outside',()=>{
    const turns=executionTurns(historyToMessages(branch));expect(turns).toHaveLength(2);
    const turn=turns[1];expect(turn.steps.map(p=>p.kind)).toEqual(['thinking','text','tool','thinking','tool']);
    const tools=turn.steps.filter(p=>p.kind==='tool') as ToolPart[];expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({callId:'call-1',phase:'result',detailLines:['file contents'],argumentsText:JSON.stringify({path:'app.ts'},null,2)});
    expect(tools[1].status).toBe('error');
    // 过程叙述保持时间线原位（ZCode 同款），只有结论直接可见。
    expect(turn.answer.map(p=>(p as {text:string}).text)).toEqual(['最终回复保持直接可见。']);
    expect((turn.steps[1] as {text:string}).text).toBe('我先读取文件。');
  });
  it('never merges across user turns or merges calls by name alone',()=>{
    const more=[...branch,{id:'u2',type:'message',message:{role:'user',content:'再试一次'}},{id:'a4',type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'call-1',name:'read',arguments:{path:'other'}}]}}];
    const turns=executionTurns(historyToMessages(more));expect(turns).toHaveLength(4);expect(turns[1].id).not.toBe(turns[3].id);expect(turns[3].steps).toHaveLength(1);
  });
  it('deduplicates persisted streaming messages and prefers results over late progress',()=>{
    const messages=conversationMessages(branch,{'10':branch[1].message!,'30':branch[5].message!},[{toolCallId:'call-2',name:'bash',text:'old partial',status:'running'}]);
    const turn=executionTurns(messages)[1];expect(turn.steps.filter(p=>p.kind==='thinking')).toHaveLength(2);
    const tool=turn.steps.find(p=>p.kind==='tool'&&p.callId==='call-2') as ToolPart;expect(tool.status).toBe('error');expect(tool.detailLines).toEqual(['test failed']);expect(turn.answer.map(p=>p.kind)).toEqual(['text']);
  });
  it('keeps turn and tool ids stable when a streaming call is saved',()=>{
    const streamed=executionTurns([...historyToMessages(branch.slice(0,1)),...liveToMessages({'10':branch[1].message!},[{toolCallId:'call-1',name:'read',text:'partial',status:'running'}])])[1];
    const saved=executionTurns(historyToMessages(branch.slice(0,3)))[1];expect(streamed.id).toBe(saved.id);expect(streamed.steps.find(p=>p.kind==='tool')?.id).toBe(saved.steps.find(p=>p.kind==='tool')?.id);expect(streamed.steps[0].id).toBe(saved.steps[0].id);
  });
  it('orders segments chronologically: an interim conclusion splits the tool trace',()=>{
    // tools → text (conclusion) → more tools → final text
    const turns=executionTurns(historyToMessages(branch));
    const turn=turns[1];
    expect(turn.segments.map((s)=>s.kind)).toEqual(['steps','text']);
    expect(turn.segments[0].parts[0]).toMatchObject({kind:'thinking'});
    // 过程叙述留在组内时间线原位（不再折进思考块）
    expect(turn.segments[0].parts.some((p)=>p.kind==='text'&&(p as {text:string}).text==='我先读取文件。')).toBe(true);
    expect(turn.segments[1].parts[0]).toMatchObject({kind:'text',text:'最终回复保持直接可见。'});
    // the merged group still holds the failing bash call
    expect(turn.segments[0].parts.some((p)=>p.kind==='tool'&&(p as ToolPart).status==='error')).toBe(true);
  });
  it('displays native mcp__ tools as server / tool with the plug icon',()=>{
    const labels={you:'你',assistant:'pi',simulatedRun:'演示',toolRunning:'运行中',toolDone:'完成',toolError:'失败',details:'详情',queued:'排队',working:'执行中'};
    const messages=[{id:'u',role:'user' as const,parts:[]},{id:'a',role:'assistant' as const,parts:[{id:'t',kind:'tool',tool:'mcp__filesystem__read_file',status:'done',phase:'result',summary:'x'} as never]}];
    // 组展开态（running 使执行组强制展开）：详情子树按需渲染（perf 契约），折叠态不含工具行
    const markup=renderToStaticMarkup(createElement(ChatView,{messages,running:true,queued:0,demo:false,labels,onJumpToMessage:()=>{}}));
    expect(markup).toContain('filesystem / read_file');
  });
  it('renders mid-turn narration as visible commentary paragraphs inside the execution group',()=>{
    const labels={you:'你',assistant:'pi',simulatedRun:'演示',toolRunning:'运行中',toolDone:'完成',toolError:'失败',details:'详情',queued:'排队',working:'执行中'};
    // 完成态组展开路径（expanded）：组级按需渲染下，steps（含 commentary）只在展开时进 DOM；
    // 运行中（liveSegments）叙述按设计移出组外，commentary 类只在完成态组里出现。
    const turn=executionTurns(historyToMessages(branch) as never).find(t=>t.steps.length>0)!;
    const markup=renderToStaticMarkup(createElement(ExecutionGroup,{turn,parts:turn.steps,expanded:true,labels} as never));
    expect(markup).toContain('pi-execution__commentary');
    expect(markup).toContain('我先读取文件。');
    // 折叠组不渲染 steps（perf 契约）
    const collapsed=renderToStaticMarkup(createElement(ExecutionGroup,{turn,parts:turn.steps,labels} as never));
    expect(collapsed).not.toContain('pi-execution__commentary');
    // 文字回复在组外，折叠态也直接可见
    const chat=renderToStaticMarkup(createElement(ChatView, {messages:historyToMessages(branch),running:false,queued:0,demo:false,labels,onJumpToMessage:()=>{}}));
    expect(chat).toContain('最终回复保持直接可见。');
  });
  it('renders two collapsed disclosure levels with visible failure summary and normal text-only responses',()=>{
    const labels={you:'你',assistant:'pi',simulatedRun:'演示',toolRunning:'运行中',toolDone:'完成',toolError:'失败',details:'详情',queued:'排队',working:'执行中'};
    const markup=renderToStaticMarkup(createElement(ChatView, {messages:historyToMessages(branch),running:false,queued:0,demo:false,labels,onJumpToMessage:()=>{}}));
    expect(markup).not.toContain('2 次工具调用');expect(markup).not.toContain('2 段思考');expect(markup).toContain('1 项失败');expect(markup).not.toMatch(/<details[^>]*\sopen(?:[=>\s])/);expect(markup).not.toContain('调用参数');expect(markup).not.toContain('执行输出');
    const plain=executionTurns([{id:'hello',role:'assistant',parts:[{id:'text',kind:'text',text:'Hi'}]}])[0];expect(plain.steps).toEqual([]);expect(plain.answer[0].kind).toBe('text');
  });
});

describe('execution elapsed time', () => {
  it('uses persisted completion time instead of assistant request time and isolates turns', () => {
    const messages = historyToMessages([
      { type: 'message', id: 'u1', timestamp: '2026-09-20T00:00:00Z', message: { role: 'user', content: 'first' } },
      { type: 'message', id: 'a1', timestamp: '2026-09-20T00:01:05Z', message: { role: 'assistant', timestamp: Date.parse('2026-09-20T00:00:01Z'), content: 'done' } },
      { type: 'message', id: 'u2', timestamp: '2026-09-20T01:00:00Z', message: { role: 'user', content: 'second' } },
      { type: 'message', id: 'a2', timestamp: '2026-09-20T01:00:03Z', message: { role: 'assistant', content: 'done' } },
    ]);
    const turns = executionTurns(messages);
    expect(turns[1].endedAt! - turns[1].startedAt!).toBe(65000);
    expect(turns[3].endedAt! - turns[3].startedAt!).toBe(3000);
    const html = renderToStaticMarkup(createElement(ChatView, { messages, running: false, queued: 0, demo: false, labels: { you: '你' } as any, onJumpToMessage: () => {} }));
    expect(html).toContain('1分钟 5秒');
    expect(html).toContain('用时');
    expect(html).toContain('3秒');
  });
  it('does not fabricate elapsed time for legacy messages without timestamps', () => {
    const html = renderToStaticMarkup(createElement(ChatView, { messages: [{ id: 'u', role: 'user', parts: [] }, { id: 'a', role: 'assistant', parts: [{ kind: 'text', id: 't', text: 'done' }] }], running: false, queued: 0, demo: false, labels: { you: '你' } as any, onJumpToMessage: () => {} }));
    expect(html).not.toContain('用时');
  });
});

it('opens only the active execution group while working and collapses it on completion', () => {
 const messages=historyToMessages([...branch,
  {id:'u2',type:'message',message:{role:'user',content:'continue'}},
  {id:'a4',type:'message',message:{role:'assistant',content:[{type:'toolCall',id:'next',name:'read',arguments:{path:'next.ts'}}]}}
 ]);
 const render=(running:boolean)=>renderToStaticMarkup(createElement(ChatView,{messages,running,queued:0,demo:false,labels:{you:'你'} as any,onJumpToMessage:()=>{}}));
 const active=render(true);
 expect(active.match(/<details[^>]*\sopen=""/g)).toHaveLength(1);
 expect(active).toMatch(/<details open="" class="pi-execution pi-execution--running/);
 expect(render(false)).not.toMatch(/<details[^>]*\sopen=""/);
});

it('marks a running group as bold thinking while the model streams reasoning', () => {
 const messages=historyToMessages([...branch,
  {id:'u2',type:'message',message:{role:'user',content:'继续'}},
  {id:'a5',type:'message',message:{role:'assistant',content:[{type:'thinking',thinking:'分析问题…'}]}}
 ]);
 const render=(running:boolean)=>renderToStaticMarkup(createElement(ChatView,{messages,running,queued:0,demo:false,labels:{you:'你'} as any,onJumpToMessage:()=>{}}));
 expect(render(true)).toContain('正在思考');
 expect(render(false)).not.toContain('正在思考');
});

describe('final answer stays visible after trailing tools', () => {
  it('keeps the last text as the visible answer even when tools run after it', () => {
    // agent 常在总结后又跑收尾工具：严格按「最后一个工具之后的文本才算结论」会把总结折进
    // 过程折叠块（用户要点开才能看结果）。最后一个 text 恒为结论直接可见。
    const branch: PiEntry[] = [
      { id:'dep-u1',type:'message',message:{role:'user',content:'部署并总结'} },
      { id:'dep-a1',type:'message',message:{role:'assistant',timestamp:10,content:[{type:'toolCall',id:'call-1',name:'bash',arguments:{command:'deploy'}}]} },
      { id:'dep-r1',type:'message',message:{role:'toolResult',toolCallId:'call-1',toolName:'bash',content:'deployed'} },
      { id:'dep-a2',type:'message',message:{role:'assistant',timestamp:20,content:[{type:'text',text:'部署完成，最终结果如下。'}]} },
      { id:'dep-a3',type:'message',message:{role:'assistant',timestamp:30,content:[{type:'toolCall',id:'call-2',name:'bash',arguments:{command:'verify'}}]} },
      { id:'dep-r2',type:'message',message:{role:'toolResult',toolCallId:'call-2',toolName:'bash',content:'verified'} },
    ];
    const turn = executionTurns(historyToMessages(branch))[1];
    expect(turn.answer.map(p => (p as {text?:string}).text)).toEqual(['部署完成，最终结果如下。']);
    // 尾随工具仍在过程组内
    expect(turn.steps.filter(p => p.kind === 'tool')).toHaveLength(2);
  });

  it('blank trailing text does not steal the conclusion slot; pure-tool turn has empty answer', () => {
    const branch: PiEntry[] = [
      { id:'bt-u1',type:'message',message:{role:'user',content:'总结'} },
      { id:'bt-a1',type:'message',message:{role:'assistant',timestamp:10,content:[{type:'toolCall',id:'bt-c1',name:'bash',arguments:{command:'x'}}]} },
      { id:'bt-r1',type:'message',message:{role:'toolResult',toolCallId:'bt-c1',toolName:'bash',content:'ok'} },
      { id:'bt-a2',type:'message',message:{role:'assistant',timestamp:20,content:[{type:'text',text:'真结论。'}]} },
      { id:'bt-a3',type:'message',message:{role:'assistant',timestamp:30,content:[{type:'toolCall',id:'bt-c2',name:'bash',arguments:{command:'y'}}]} },
      { id:'bt-r2',type:'message',message:{role:'toolResult',toolCallId:'bt-c2',toolName:'bash',content:'ok'} },
      { id:'bt-a4',type:'message',message:{role:'assistant',timestamp:40,content:[{type:'text',text:''}]} },
    ];
    const turn = executionTurns(historyToMessages(branch))[1];
    expect(turn.answer.map(p => (p as {text?:string}).text)).toEqual(['真结论。']);
    // 纯工具 turn：无结论文本，answer 为空（折叠块照旧）
    const toolOnly = executionTurns(historyToMessages([branch[0]!, { id:'bt-a5',type:'message',message:{role:'assistant',timestamp:50,content:[{type:'toolCall',id:'bt-c3',name:'bash',arguments:{command:'z'}}]} }, { id:'bt-r3',type:'message',message:{role:'toolResult',toolCallId:'bt-c3',toolName:'bash',content:'ok'} }]))[1];
    expect(toolOnly.answer).toEqual([]);
  });

  it('renders the visible conclusion after the collapsed group in completed mode', () => {
    const labels={you:'你',assistant:'pi',simulatedRun:'演示',toolRunning:'运行中',toolDone:'完成',toolError:'失败',details:'详情',queued:'排队',working:'执行中'};
    const markup = renderToStaticMarkup(createElement(ChatView,{messages: historyToMessages(branch), running:false, queued:0, demo:false, labels, onJumpToMessage:()=>{}}));
    const group = markup.indexOf('pi-execution');
    const conclusion = markup.indexOf('最终回复保持直接可见。');
    expect(group).toBeGreaterThanOrEqual(0);
    expect(conclusion).toBeGreaterThan(group); // 结论在过程组之后直接可见（完成态合并渲染）
  });
});

describe('live segments keep narration in place while running', () => {
  const multi: PiEntry[] = [
    { id: 'lv-u1', type: 'message', message: { role: 'user', content: '做三步' } },
    { id: 'lv-a1', type: 'message', message: { role: 'assistant', timestamp: 10, content: [{ type: 'toolCall', id: 'lv-c1', name: 'bash', arguments: { command: 'step1' } }] } },
    { id: 'lv-r1', type: 'message', message: { role: 'toolResult', toolCallId: 'lv-c1', toolName: 'bash', content: 'ok' } },
    { id: 'lv-a2', type: 'message', message: { role: 'assistant', timestamp: 20, content: [{ type: 'text', text: '叙述一。' }] } },
    { id: 'lv-a3', type: 'message', message: { role: 'assistant', timestamp: 30, content: [{ type: 'toolCall', id: 'lv-c2', name: 'bash', arguments: { command: 'step2' } }] } },
    { id: 'lv-r2', type: 'message', message: { role: 'toolResult', toolCallId: 'lv-c2', toolName: 'bash', content: 'ok' } },
    { id: 'lv-a4', type: 'message', message: { role: 'assistant', timestamp: 40, content: [{ type: 'text', text: '叙述二。' }] } },
    { id: 'lv-a5', type: 'message', message: { role: 'assistant', timestamp: 50, content: [{ type: 'toolCall', id: 'lv-c3', name: 'bash', arguments: { command: 'step3' } }] } },
    { id: 'lv-r3', type: 'message', message: { role: 'toolResult', toolCallId: 'lv-c3', toolName: 'bash', content: 'done' } },
    { id: 'lv-a6', type: 'message', message: { role: 'assistant', timestamp: 60, content: [{ type: 'text', text: '最终结论。' }] } },
  ];

  it('running: narration stays visible in place; completed: only the final text stays outside', () => {
    const turns = executionTurns(historyToMessages(multi));
    const turn = turns[1]!;
    // 完成态：叙述折进过程，最后文本是唯一结论（lastTextIndex 规则）
    expect(turn.segments.map(s => s.kind)).toEqual(['steps', 'text']);
    expect(turn.segments[0].parts.some(p => p.kind === 'text' && (p as { text: string }).text === '叙述一。')).toBe(true);
    expect(turn.answer.map(p => (p as { text: string }).text)).toEqual(['最终结论。']);
    // 运行中：文本全部按时间线原位直接可见——否则流式期间 lastText 移动会让已见文本反复跳进折叠块
    expect(turn.liveSegments.map(s => s.kind)).toEqual(['steps', 'text', 'steps', 'text', 'steps', 'text']);
    expect(turn.liveSegments[1].parts[0]).toMatchObject({ kind: 'text', text: '叙述一。' });
    expect(turn.liveSegments[3].parts[0]).toMatchObject({ kind: 'text', text: '叙述二。' });
  });

  it('renders running narration as answer blocks, not in-group commentary', () => {
    const labels = { you: '你', assistant: 'pi', simulatedRun: '演示', toolRunning: '运行中', toolDone: '完成', toolError: '失败', details: '详情', queued: '排队', working: '执行中' };
    const partial = multi.slice(0, 7); // 到叙述二为止（仍在运行、无最终结论）
    const markup = renderToStaticMarkup(createElement(ChatView, { messages: historyToMessages(partial), running: true, queued: 0, demo: false, labels, onJumpToMessage: () => {} }));
    expect(markup).not.toContain('pi-execution__commentary'); // 运行中叙述不进组内段落
    expect(markup).toContain('叙述一。');
    expect(markup).toContain('叙述二。');
  });
});

describe('running head pinned to the top of the live turn', () => {
  const labels = { you: '你', assistant: 'pi', simulatedRun: '演示', toolRunning: '运行中', toolDone: '完成', toolError: '失败', details: '详情', queued: '排队', working: '执行中' };
  // [steps, text(中间叙述), steps(尾随工具)]：#72 后结论文本会插在过程之间，计时不得跟着尾段下移
  const splitBranch: PiEntry[] = [
    { id: 'rh-u1', type: 'message', timestamp: '2026-10-09T00:00:00Z', message: { role: 'user', content: '继续任务' } },
    { id: 'rh-a1', type: 'message', message: { role: 'assistant', timestamp: 10, content: [{ type: 'thinking', thinking: '先查一下。' }, { type: 'toolCall', id: 'rh-c1', name: 'bash', arguments: { command: 'ls' } }] } },
    { id: 'rh-r1', type: 'message', message: { role: 'toolResult', toolCallId: 'rh-c1', toolName: 'bash', content: 'ok' } },
    { id: 'rh-a2', type: 'message', message: { role: 'assistant', timestamp: 20, content: [{ type: 'text', text: '中间叙述：已列出文件，继续处理。' }] } },
    { id: 'rh-a3', type: 'message', message: { role: 'assistant', timestamp: 30, content: [{ type: 'toolCall', id: 'rh-c2', name: 'bash', arguments: { command: 'wc -l' } }] } },
    { id: 'rh-r2', type: 'message', message: { role: 'toolResult', toolCallId: 'rh-c2', toolName: 'bash', content: 'done' } },
  ];

  it('shows exactly one running head above all assistant content; group headers yield', () => {
    const messages = historyToMessages(splitBranch);
    const markup = renderToStaticMarkup(createElement(ChatView, { messages, running: true, queued: 0, demo: false, labels, onJumpToMessage: () => {} }));
    // 唯一顶部运行头，带计时
    expect(markup.match(/pi-msg__runninghead/g)).toHaveLength(1);
    const head = markup.indexOf('pi-msg__runninghead');
    const firstGroup = markup.indexOf('<details');
    expect(head).toBeGreaterThanOrEqual(0);
    expect(firstGroup).toBeGreaterThan(head); // 计时头在本轮所有过程内容之前
    expect(markup.slice(head, head + 700)).toContain('已工作');
    // 全文只有头部一处「已工作」（各组 headerChrome=false 让位，不再随尾段下移）
    expect(markup.match(/已工作/g)).toHaveLength(1);
    // 组头退化为步数标题（不再显示「正在工作」文案，避免与顶部头重复）
    expect(markup).toContain('执行过程 ·');
    // 组头不再重复「正在工作」；运行语义归顶部 Spinner（role=status，播报一次）
    expect(markup).not.toContain('正在工作');
    expect(markup.match(/运行中/g)).toHaveLength(1);
  });

  it('keeps the head above content when the turn is text-tailed (no trailing tools yet)', () => {
    const tail = [...splitBranch.slice(0, 5)]; // 到中间叙述为止（末段是 text）
    const messages = historyToMessages(tail);
    const markup = renderToStaticMarkup(createElement(ChatView, { messages, running: true, queued: 0, demo: false, labels, onJumpToMessage: () => {} }));
    expect(markup.match(/pi-msg__runninghead/g)).toHaveLength(1);
    expect(markup.indexOf('pi-msg__runninghead')).toBeLessThan(markup.indexOf('<details'));
    expect(markup.match(/已工作/g)).toHaveLength(1);
  });

  it('while retrying: no top head (RetryStatus owns it) and the group header carries the elapsed time', () => {
    // 停止/重试后：顶部运行头让位（RetryStatus 显示状态），组头恢复「用时」——分割线上面是计时，下面是过程内容
    const messages = executionTurns(historyToMessages(splitBranch));
    const markup = renderToStaticMarkup(createElement(TurnArticle, { m: messages[1]!, liveTurn: true, retrying: true, labels, onJumpToMessage: () => {} } as never));
    expect(markup).not.toContain('pi-msg__runninghead');
    // 多段 [steps,text,steps]：组头「用时」只出现一处（最后一个过程段），不重复 N 处同一轮总时长
    // （文本「用时」还会出现在思考行「思考 · 用时 N 秒」，以 elapsed 节点计数为准）
    expect(markup.match(/pi-execution__elapsed/g)).toHaveLength(1);
  });
});

describe('running turn pins the newest narration below trailing tools (R-render-13)', () => {
  const labels = { you: '你', assistant: 'pi', simulatedRun: '演示', toolRunning: '运行中', toolDone: '完成', toolError: '失败', details: '详情', queued: '排队', working: '执行中' };
  // 复刻 2026-12-15 用户截图：扩展留痕 + 模型正文之后，又跑了 26 步工具（贴底看不到正文）。
  const trailing: PiEntry[] = Array.from({ length: 26 }, (_, i) => {
    const callId = `lap-c${i}`;
    const name = i % 2 ? 'read' : 'bash';
    return [
      // entry id 不得与正文条目 lap-a0 冲突：adapter 的 messageCache 按 entry.id 缓存，
      // 撞 id 会把同一条消息塞进两个位置（正文重复渲染）。
      { id: `lap-t${i}`, type: 'message', message: { role: 'assistant', timestamp: 100 + i, content: [{ type: 'toolCall', id: callId, name, arguments: i % 2 ? { path: `f${i}.ts` } : { command: `step ${i}` } }] } },
      { id: `lap-out${i}`, type: 'message', message: { role: 'toolResult', toolCallId: callId, toolName: name, content: `out ${i}` } },
    ];
  }).flat();
  const narration = '我会继续核对客户端的委托和成交两个页签。';
  const branch: PiEntry[] = [
    { id: 'lap-u1', type: 'message', message: { role: 'user', content: '继续核对' } },
    { id: 'lap-x1', type: 'custom', customType: 'codemode-store', timestamp: 50 } as never,
    { id: 'lap-a0', type: 'message', message: { role: 'assistant', timestamp: 60, content: [{ type: 'text', text: narration }] } },
    ...trailing,
  ];

  it('live turn renders the newest narration after the trailing tool group, keeping the audit notice in place', () => {
    const turn = executionTurns(historyToMessages(branch))[1]!;
    expect(turn.liveSegments.map((s) => s.kind)).toEqual(['text', 'steps']);
    const markup = renderToStaticMarkup(createElement(TurnArticle, { m: turn, liveTurn: true, labels } as never));
    const tools = markup.indexOf('pi-execution__steps');
    expect(tools).toBeGreaterThanOrEqual(0);
    expect(markup.indexOf(narration)).toBeGreaterThan(tools); // 贴底先看到正文
    expect(markup.split(narration).length - 1).toBe(1); // 不重复渲染
    expect(markup.indexOf('扩展记录 · codemode-store')).toBeLessThan(tools); // 留痕仍在工具之前
  });

  it('does not pin when the narration is already the last segment, and keeps earlier narration in place', () => {
    // [text, steps, text]：末段就是正文 → 不钉；早期叙述仍在工具之前（只钉最新一段）
    const mid: PiEntry[] = [
      { id: 'lpm-u1', type: 'message', message: { role: 'user', content: '做两步' } },
      { id: 'lpm-a1', type: 'message', message: { role: 'assistant', timestamp: 10, content: [{ type: 'text', text: '早期叙述。' }] } },
      { id: 'lpm-a2', type: 'message', message: { role: 'assistant', timestamp: 20, content: [{ type: 'toolCall', id: 'lpm-c1', name: 'bash', arguments: { command: 'x' } }] } },
      { id: 'lpm-r1', type: 'message', message: { role: 'toolResult', toolCallId: 'lpm-c1', toolName: 'bash', content: 'ok' } },
      { id: 'lpm-a3', type: 'message', message: { role: 'assistant', timestamp: 30, content: [{ type: 'text', text: '最新叙述。' }] } },
    ];
    const turn = executionTurns(historyToMessages(mid))[1]!;
    expect(turn.liveSegments.map((s) => s.kind)).toEqual(['text', 'steps', 'text']);
    const markup = renderToStaticMarkup(createElement(TurnArticle, { m: turn, liveTurn: true, labels } as never));
    expect(markup.indexOf('早期叙述。')).toBeLessThan(markup.indexOf('pi-execution__steps'));
    expect(markup.indexOf('最新叙述。')).toBeGreaterThan(markup.indexOf('pi-execution__steps'));
  });

  it('completed mode keeps the conclusion after the collapsed group', () => {
    const turn = executionTurns(historyToMessages(branch))[1]!;
    const done = renderToStaticMarkup(createElement(TurnArticle, { m: turn, liveTurn: false, labels } as never));
    expect(done.indexOf(narration)).toBeGreaterThan(done.indexOf('pi-execution__steps'));
  });
});
