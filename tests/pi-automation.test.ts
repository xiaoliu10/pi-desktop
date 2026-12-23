import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import { AutomationService, nextSchedule, validateWorkflow } from '../src/main/pi/automation-service';
import { workflowPrompts } from '../src/shared/automation';
import type { AutomationTask, SavedWorkflow } from '../src/shared/automation';
import type { PiBackend } from '../src/main/pi/backend';
import type { SessionIndex } from '../src/main/pi/session-index';
const roots:string[]=[];const services:AutomationService[]=[];
afterEach(()=>{services.splice(0).forEach(s=>s.dispose());roots.splice(0).forEach(r=>fs.rmSync(r,{recursive:true,force:true}));});
function setup(indexOverride?:unknown){const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-auto-'));roots.push(root);let now=Date.parse('2026-09-21T00:00:00Z');let seq=0;let service:AutomationService;
 const backend={connect:vi.fn(async()=>({key:`run-${++seq}`})),thinking:vi.fn(async()=>{}),prompt:vi.fn(async()=>{}),close:vi.fn(),stop:vi.fn(async()=>{}),runs:()=>[],hasPendingDialogs:vi.fn(()=>false)};
 const index=(indexOverride??{scan:()=>[]}) as unknown as SessionIndex;
 service=new AutomationService(path.join(root,'automation.json'),()=>backend as unknown as PiBackend,()=>index,()=>{},()=>now);services.push(service);
 const task=(overrides:Partial<AutomationTask>={})=>service.saveTask({id:'',name:'Daily check',cwd:root,prompt:'Check only',args:{},permission:'plan',schedule:{kind:'interval',minutes:1},enabled:true,runCount:0,updatedAt:0,...overrides});
 const workflow=(overrides:Partial<SavedWorkflow>={})=>service.saveWorkflow({id:'',name:'Review',description:'Review changes',whenToUse:'Before commit',scope:'project',cwd:root,parameters:[{name:'target',type:'string',required:true,description:'Target'}],steps:[{id:'1',name:'Inspect',prompt:'Inspect {{target}}'},{id:'2',name:'Summarize',prompt:'Summarize findings'}],updatedAt:0,...overrides});
 // 真实流程里 agent_settled 前必有本回合的 agent_start：助手按同一事件序喂入（结算归属依赖它）。
 const settle=(key:string)=>{service.onPiEvent({type:'rpc',key,generation:'g',event:{type:'agent_start'}} as never);service.onPiEvent({type:'rpc',key,generation:'g',event:{type:'agent_settled'}} as never);};
 return {root,service,backend,task,workflow,settle,now:()=>now,advance:(ms:number)=>{now+=ms;}};
}
it('validates dates, intervals, five-field cron and computes the next future occurrence',()=>{
 const now=Date.parse('2026-09-21T00:00:00Z');expect(nextSchedule({kind:'interval',minutes:5},now)).toBe(now+300000);
 expect(nextSchedule({kind:'once',at:now-1},now)).toBeUndefined();expect(()=>nextSchedule({kind:'interval',minutes:0},now)).toThrow();
 expect(nextSchedule({kind:'cron',expression:'*/15 * * * *'},now)).toBe(now+900000);expect(()=>nextSchedule({kind:'cron',expression:'bad'},now)).toThrow();
});
it('validates typed workflow arguments and undefined references without executing code',()=>{
 const h=setup(),w=h.workflow();expect(workflowPrompts(w,{target:'src/'})).toEqual(['Inspect src/','Summarize findings']);
 expect(()=>workflowPrompts(w,{})).toThrow('target');expect(()=>validateWorkflow({...w,steps:[{id:'x',name:'X',prompt:'{{missing}}'}]})).toThrow('未声明');
 const numbers={...w,parameters:[{name:'target',type:'number' as const,description:'',required:true}]};expect(()=>workflowPrompts(numbers,{target:'oops'})).toThrow('数字');
});
it('runs workflow steps sequentially in one isolated pi session and persists outcome',async()=>{
 const h=setup(),w=h.workflow();const run=h.service.runWorkflow({id:w.id,cwd:h.root,args:{target:'README'},permission:'ask'});
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));expect(h.backend.connect).toHaveBeenCalledWith(expect.objectContaining({permission:'ask',trustProject:false}));
 expect(h.backend.prompt.mock.calls[0][1]).toContain('Inspect README');h.settle('run-1');
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(2));expect(h.backend.prompt.mock.calls[1][0]).toBe('run-1');h.settle('run-1');
 await vi.waitFor(()=>expect(h.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h.service.snapshot().runs[0].steps.map(s=>s.status)).toEqual(['succeeded','succeeded']);expect(h.backend.close).toHaveBeenCalledWith('run-1');
 expect(JSON.parse(fs.readFileSync(path.join(h.root,'automation.json'),'utf8')).runs[0].id).toBe(run.id);
});
it('reuse mode (default): prefers a live session, then the most recent project session, and never closes it',async()=>{
 // 1) live run 复用：backend.runs 返回同 cwd 的 idle 会话 → connect 不被调用、结束不 close
 const h=setup();
 const runsSpy = vi.fn(() => [{ key: 'live-1', cwd: h.root, status: 'idle', timing: { startedAt: 1 } }]);
 (h.backend as unknown as { runs: unknown }).runs = runsSpy;
 const w1=h.workflow();h.service.runWorkflow({id:w1.id,cwd:h.root,args:{target:'X'},permission:'ask'});
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));h.settle('live-1');
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(2));h.settle('live-1');
 await vi.waitFor(()=>expect(h.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h.backend.connect).not.toHaveBeenCalled();
 expect(h.service.snapshot().runs[0].sessionKey).toBe('live-1');
 expect(h.service.snapshot().runs[0].reusedSession).toBe(true);
 expect(h.backend.close).not.toHaveBeenCalledWith('live-1');

 // 2) 无 live run：按 updatedAt 取最近的会话文件走 sourceKey 连接
 const files:string[]=[];for(let i=0;i<2;i++){const f=path.join(h.root,`s${i}.jsonl`);fs.writeFileSync(f,JSON.stringify({type:'session',version:3,id:`s${i}`,cwd:h.root,timestamp:new Date().toISOString()})+'\n');files.push(f);}
 fs.utimesSync(files[0],new Date(Date.now()-60000),new Date(Date.now()-60000)); // 更旧
 const h2=setup({ scan: () => files.map((f,i) => ({ key: `k${i}`, path: f, cwd: h2.root, updatedAt: Date.now()-i*1000, name: `s${i}`, size: 10, parentSession: undefined, owned: true })) });
 const w2=h2.workflow();h2.service.runWorkflow({id:w2.id,cwd:h2.root,args:{target:'Y'},permission:'ask'});
 await vi.waitFor(()=>expect(h2.backend.prompt).toHaveBeenCalledTimes(1));h2.settle('run-1');
 await vi.waitFor(()=>expect(h2.backend.prompt).toHaveBeenCalledTimes(2));h2.settle('run-1');
 await vi.waitFor(()=>expect(h2.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h2.backend.connect).toHaveBeenCalledWith(expect.objectContaining({sourceKey:'k0'})); // 最近更新的 Desktop 自建文件
 expect(h2.backend.close).not.toHaveBeenCalled(); // 复用的会话不 close

 // 2b) 外部 CLI 文件（owned:false）不复用：connect 会 fork 副本，产出不在原会话 → 新建
 const h2b=setup({ scan: () => files.map((f,i) => ({ key: `k${i}`, path: f, cwd: h2b.root, updatedAt: Date.now()-i*1000, name: `s${i}`, size: 10, parentSession: undefined, owned: false })) });
 const w2b=h2b.workflow();h2b.service.runWorkflow({id:w2b.id,cwd:h2b.root,args:{target:'Y2'},permission:'ask'});
 await vi.waitFor(()=>expect(h2b.backend.prompt).toHaveBeenCalledTimes(1));h2b.settle('run-1');
 await vi.waitFor(()=>expect(h2b.backend.prompt).toHaveBeenCalledTimes(2));h2b.settle('run-1');
 await vi.waitFor(()=>expect(h2b.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h2b.backend.connect).not.toHaveBeenCalledWith(expect.objectContaining({sourceKey:'k0'}));
 expect(h2b.backend.close).toHaveBeenCalledWith('run-1');

 // 2c) busy live run（running）：投递进该会话排队（单次触发单投递，不另开新会话）；
 // 步骤结算只认本步骤回合——用户自己回合的 settle 不得误结算排队中的步骤
 const h2c=setup();
 (h2c.backend as unknown as { runs: unknown }).runs = vi.fn(() => [{ key: 'busy-1', cwd: h2c.root, status: 'running', timing: { startedAt: 1 } }]);
 const w2c=h2c.workflow();h2c.service.runWorkflow({id:w2c.id,cwd:h2c.root,args:{target:'Y3'},permission:'ask'});
 await vi.waitFor(()=>expect(h2c.backend.prompt).toHaveBeenCalledTimes(1));
 expect(h2c.backend.connect).not.toHaveBeenCalled(); // 不另开新会话
 expect(h2c.backend.prompt.mock.calls[0][0]).toBe('busy-1');
 h2c.settle('busy-1'); // 用户自己回合的 settle：不得误结算
 await new Promise(r=>setTimeout(r,0));
 expect(h2c.service.snapshot().runs[0].steps[0].status).toBe('running');
 expect(h2c.backend.prompt).toHaveBeenCalledTimes(1);
 // 本步骤 prompt 的 user message_start（文本匹配）到达后才认 settle
 const arm2c=(n:number)=>h2c.service.onPiEvent({type:'rpc',key:'busy-1',generation:'g',event:{type:'message_start',message:{role:'user',content:h2c.backend.prompt.mock.calls[n][1]}}});
 arm2c(0);h2c.settle('busy-1');
 await vi.waitFor(()=>expect(h2c.backend.prompt).toHaveBeenCalledTimes(2));
 arm2c(1);h2c.settle('busy-1');
 await vi.waitFor(()=>expect(h2c.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h2c.backend.connect).not.toHaveBeenCalled();

 // 2d) 同 cwd 已有自动化在跑：投进同一会话串行排队（默认复用语义；旧实现直接新建
 // 隔离会话，2026-10-23 实测产生「一个接原会话 + 一个独立会话」两份执行）。waiter/
 // stepGuard 每会话单槽由会话锁保护：前一个 run 的步骤全部收尾后才轮到本 run 投递。
 const h2d=setup();
 (h2d.backend as unknown as { runs: unknown }).runs = vi.fn(() => [{ key: 'live-x', cwd: h2d.root, status: 'idle', timing: { startedAt: 1 } }]);
 const t2d=h2d.task();h2d.advance(61000);h2d.service.tick();
 await vi.waitFor(()=>expect(h2d.backend.prompt).toHaveBeenCalledTimes(1)); // 任务步骤1 已投递 live-x
 expect(h2d.backend.connect).not.toHaveBeenCalled();
 const w2d=h2d.workflow();h2d.service.runWorkflow({id:w2d.id,cwd:h2d.root,args:{target:'Y4'},permission:'ask'});
 await vi.waitFor(()=>expect(h2d.service.snapshot().runs.find(r=>r.workflowId===w2d.id)?.sessionKey).toBeDefined());
 const wf=h2d.service.snapshot().runs.find(r=>r.workflowId===w2d.id)!;
 expect(wf.sessionKey).toBe('live-x'); // 复用同一会话，不新建隔离
 expect(wf.reusedSession).toBe(true);
 await new Promise(r=>setTimeout(r,10));
 expect(h2d.backend.prompt).toHaveBeenCalledTimes(1); // 会话锁未释放，workflow 步骤不得抢投
 expect(h2d.backend.connect).not.toHaveBeenCalled();
 h2d.settle('live-x'); // 任务步骤1 结算 → 任务收尾并释放会话锁
 await vi.waitFor(()=>expect(h2d.backend.prompt).toHaveBeenCalledTimes(2)); // workflow 步骤1 此时才投递
 expect(h2d.backend.prompt.mock.calls[1][0]).toBe('live-x');
 const arm2d=(n:number)=>h2d.service.onPiEvent({type:'rpc',key:'live-x',generation:'g',event:{type:'message_start',message:{role:'user',content:h2d.backend.prompt.mock.calls[n][1]}}});
 arm2d(1);h2d.settle('live-x');
 await vi.waitFor(()=>expect(h2d.backend.prompt).toHaveBeenCalledTimes(3));
 arm2d(2);h2d.settle('live-x');
 await vi.waitFor(()=>expect(h2d.service.snapshot().runs.find(r=>r.workflowId===w2d.id)!.status).toBe('succeeded'));
 expect(h2d.backend.connect).not.toHaveBeenCalled(); // 全程未新建会话

 // 2e) busy 会话的文件恰是「最近会话文件」（活跃对话 mtime 最新）：仍投递进该 busy 会话
 // 排队，不走 sourceKey、不新建
 const h2e=setup({ scan: () => [{ key: 'k-owned', path: path.join(h2e.root, 'busy-owned.jsonl'), cwd: h2e.root, updatedAt: Date.now(), name: 'busy-owned', size: 10, parentSession: undefined, owned: true }] });
 (h2e.backend as unknown as { runs: unknown }).runs = vi.fn(() => [{ key: 'busy-attached', cwd: h2e.root, status: 'running', timing: { startedAt: 1 } }]);
 const w2e=h2e.workflow();h2e.service.runWorkflow({id:w2e.id,cwd:h2e.root,args:{target:'Y5'},permission:'ask'});
 await vi.waitFor(()=>expect(h2e.backend.prompt).toHaveBeenCalledTimes(1));
 expect(h2e.backend.connect).not.toHaveBeenCalled();
 expect(h2e.backend.prompt.mock.calls[0][0]).toBe('busy-attached');
 const arm2e=(n:number)=>h2e.service.onPiEvent({type:'rpc',key:'busy-attached',generation:'g',event:{type:'message_start',message:{role:'user',content:h2e.backend.prompt.mock.calls[n][1]}}});
 arm2e(0);h2e.settle('busy-attached');
 await vi.waitFor(()=>expect(h2e.backend.prompt).toHaveBeenCalledTimes(2));
 arm2e(1);h2e.settle('busy-attached');
 await vi.waitFor(()=>expect(h2e.service.snapshot().runs[0].status).toBe('succeeded'));
 expect(h2e.service.snapshot().runs[0].sessionKey).toBe('busy-attached');
 expect(h2e.service.snapshot().runs[0].reusedSession).toBe(true);

 // 3) fresh：任务显式选「独立新会话」→ runTask 端到端新建并回收（P0-1 回归）
 const h3=setup();
 const t3=h3.task({sessionMode:'fresh'});
 h3.service.runTask(t3.id);
 await vi.waitFor(()=>expect(h3.backend.prompt).toHaveBeenCalledTimes(1));h3.settle('run-1');
 await vi.waitFor(()=>expect(h3.service.snapshot().runs[0].status).toBe('succeeded'));
 const c=(v:string)=>fs.realpathSync(v);
 expect(h3.backend.connect).toHaveBeenCalledWith(expect.objectContaining({cwd:c(h3.root),trustProject:false}));
 expect(h3.backend.close).toHaveBeenCalledWith('run-1'); // 自己新建的会话照旧回收
});

it('排队中的自动化步骤被用户移除：立即失败结算，不静默挂死',async()=>{
 const h=setup();
 (h.backend as unknown as {runs:unknown}).runs=vi.fn(()=>[{key:'user-1',cwd:h.root,status:'running',timing:{startedAt:1}}]);
 const task=h.task();h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 const stepText=h.backend.prompt.mock.calls[0][1] as string;
 // 队列已无本步骤文本（用户撤回/改写）→ waiter 拒绝结算，任务不变砖
 h.service.onPiEvent({type:'rpc',key:'user-1',generation:'g',event:{type:'queue_update',steering:[],followUp:[]}});
 await vi.waitFor(()=>expect(h.service.snapshot().runs.some(r=>r.status==='failed')).toBe(true), { timeout: 1000 });
 // 队列仍含本步骤文本 → 保持未武装、不结算
 const h2=setup();
 (h2.backend as unknown as {runs:unknown}).runs=vi.fn(()=>[{key:'user-1',cwd:h2.root,status:'running',timing:{startedAt:1}}]);
 h2.task();h2.advance(61000);h2.service.tick();
 await vi.waitFor(()=>expect(h2.backend.prompt).toHaveBeenCalledTimes(1));
 h2.service.onPiEvent({type:'rpc',key:'user-1',generation:'g',event:{type:'queue_update',steering:[],followUp:[stepText]}});
 h2.settle('user-1');await new Promise(r=>setTimeout(r,0));
 expect(h2.service.snapshot().runs[0].status).toBe('running');
});

it('busy 原会话 + 定时触发：只向用户会话投递一次（双执行回归），重复触发记 skipped',async()=>{
 const h=setup();
 (h.backend as unknown as {runs:unknown}).runs=vi.fn(()=>[{key:'user-1',cwd:h.root,status:'running',timing:{startedAt:1}}]);
 const task=h.task();h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 // 目标明确：投递进用户正在用的 busy 会话，没有新建「自动化：…」会话
 expect(h.backend.prompt.mock.calls[0][0]).toBe('user-1');
 expect(h.backend.connect).not.toHaveBeenCalled();
 // 用户自己回合的 settle 不误结算排队中的步骤（run 保持 live，重复入口被 guard 挡住）
 h.settle('user-1');await new Promise(r=>setTimeout(r,0));
 expect(h.service.snapshot().runs[0].status).toBe('running');
 // 同一窗口的重复触发被去重：run 仍 live → 手动抛错 / 定时记 skipped，均不二次投递
 expect(()=>h.service.runTask(task.id)).toThrow('已有运行');
 h.advance(60000);h.service.tick();
 expect(h.backend.prompt).toHaveBeenCalledTimes(1);
 expect(h.service.snapshot().runs.some(r=>r.status==='skipped')).toBe(true);
 // 本步骤回合开始（user message_start 文本匹配）后 settle 才生效
 h.service.onPiEvent({type:'rpc',key:'user-1',generation:'g',event:{type:'message_start',message:{role:'user',content:h.backend.prompt.mock.calls[0][1]}}});
 h.settle('user-1');
 await vi.waitFor(()=>expect(h.service.snapshot().runs.find(r=>r.sessionKey==='user-1')?.status).toBe('succeeded'));
 expect(h.backend.prompt).toHaveBeenCalledTimes(1);
});
it('claims scheduled occurrences once, blocks overlap, and retains phase-aligned interval times',async()=>{
 const h=setup(),task=h.task();h.advance(61000);h.service.tick();h.service.tick();await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 expect(h.service.snapshot().tasks[0].nextRunAt).toBe(Date.parse('2026-09-21T00:02:00Z'));
 expect(()=>h.service.runTask(task.id)).toThrow('已有运行');h.advance(60000);h.service.tick();expect(h.service.snapshot().runs[0].status).toBe('skipped');
 h.settle('run-1');await vi.waitFor(()=>expect(h.service.snapshot().runs.find(r=>r.sessionKey==='run-1')?.status).toBe('succeeded'));
});
it('skips missed one-shot runs and does not replay them after restart',()=>{
 const h=setup();h.task({schedule:{kind:'once',at:h.now()+60000}});h.advance(180000);h.service.tick();expect(h.service.snapshot().runs[0].status).toBe('skipped');expect(h.service.snapshot().tasks[0].enabled).toBe(false);h.service.tick();expect(h.service.snapshot().runs).toHaveLength(1);
 const next=new AutomationService(path.join(h.root,'automation.json'),()=>h.backend as unknown as PiBackend,()=>{},h.now);services.push(next);next.tick();expect(next.snapshot().runs).toHaveLength(1);
});
it('pauses schedules and enforces run limits',async()=>{
 const h=setup(),task=h.task({maxRuns:1});h.service.toggle(task.id);h.advance(120000);h.service.tick();expect(h.backend.connect).not.toHaveBeenCalled();h.service.toggle(task.id);h.advance(60000);h.service.tick();await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));expect(h.service.snapshot().tasks[0].enabled).toBe(false);
 expect(()=>h.service.toggle(task.id)).toThrow('上限');h.settle('run-1');
});

// R-automation-03：运行中的任务可删除——先标记 pendingDelete（停止后续触发、本轮自然跑完），
// run 收尾后自动真正移除；不再抛「请先停止此任务的运行」。
it('marks a running task pending-delete; the current run finishes and the task is then removed',async()=>{
 const h=setup(),task=h.task();
 h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 const result=h.service.deleteTask(task.id);
 expect(result).toEqual({pending:true});
 const snap=h.service.snapshot();
 expect(snap.tasks.find(t=>t.id===task.id)?.pendingDelete).toBe(true);
 expect(snap.tasks.find(t=>t.id===task.id)?.enabled).toBe(false);
 // 本轮不受影响：不停止运行中的会话，步骤正常结算
 expect(h.backend.stop).not.toHaveBeenCalled();
 h.settle('run-1');
 await vi.waitFor(()=>expect(h.service.snapshot().runs.find(r=>r.sessionKey==='run-1')?.status).toBe('succeeded'));
 // 收尾：任务真正移除，运行记录保留
 await vi.waitFor(()=>expect(h.service.snapshot().tasks.find(t=>t.id===task.id)).toBeUndefined());
 expect(h.service.snapshot().runs.some(r=>r.taskId===task.id)).toBe(true);
});

it('pending-delete is idempotent and cannot be revived via toggle/saveTask/runTask',async()=>{
 const h=setup(),task=h.task();
 h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 expect(h.service.deleteTask(task.id)).toEqual({pending:true});
 expect(h.service.deleteTask(task.id)).toEqual({pending:true}); // 幂等，不报错
 expect(()=>h.service.toggle(task.id)).toThrow('已标记删除');
 expect(()=>h.service.runTask(task.id)).toThrow('已标记删除');
 const marked=h.service.snapshot().tasks.find(t=>t.id===task.id)!;
 expect(()=>h.service.saveTask({...marked})).toThrow('已标记删除');
 expect(h.service.snapshot().tasks.find(t=>t.id===task.id)?.pendingDelete).toBe(true);
 h.settle('run-1');
 await vi.waitFor(()=>expect(h.service.snapshot().tasks.find(t=>t.id===task.id)).toBeUndefined());
});

it('removes the task when a pending-delete run is stopped manually',async()=>{
 const h=setup(),task=h.task();
 h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 h.service.deleteTask(task.id);
 const runId=h.service.snapshot().runs.find(r=>r.taskId===task.id)!.id;
 await h.service.stop(runId);
 await vi.waitFor(()=>expect(h.service.snapshot().tasks.find(t=>t.id===task.id)).toBeUndefined());
 expect(h.service.snapshot().runs.find(r=>r.id===runId)?.status).toBe('stopped');
});

it('deleting an idle task removes it immediately (unchanged behavior)',()=>{
 const h=setup(),task=h.task();
 expect(h.service.deleteTask(task.id)).toEqual({pending:false});
 expect(h.service.snapshot().tasks.find(t=>t.id===task.id)).toBeUndefined();
});

it('sweeps pending-delete tasks whose runs were interrupted by a restart',async()=>{
 const h=setup(),task=h.task();
 h.advance(61000);h.service.tick();
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 h.service.deleteTask(task.id);
 // 不结算本轮，直接从落盘文件恢复：构造器把 live run 置 interrupted → 标记任务必须被清扫
 const next=new AutomationService(path.join(h.root,'automation.json'),()=>h.backend as unknown as PiBackend,()=>{},h.now);services.push(next);
 expect(next.snapshot().runs[0].status).toBe('interrupted');
 expect(next.snapshot().tasks.find(t=>t.id===task.id)).toBeUndefined();
});
it('stops an approval-waiting workflow without dispatching the next step',async()=>{
 const h=setup(),w=h.workflow();const run=h.service.runWorkflow({id:w.id,cwd:h.root,args:{target:'src'},permission:'ask'});
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));h.service.onPiEvent({type:'ui',key:'run-1',generation:'g',request:{id:'approve',method:'confirm'}});expect(h.service.snapshot().runs[0].status).toBe('waiting');
 await h.service.stop(run.id);await vi.waitFor(()=>expect(h.backend.close).toHaveBeenCalledWith('run-1'));expect(h.service.snapshot().runs[0].status).toBe('stopped');expect(h.backend.prompt).toHaveBeenCalledTimes(1);
});
it('records startup failure and marks crashed runs interrupted without replay',async()=>{
 const h=setup(),task=h.task();h.backend.connect.mockRejectedValueOnce(Error('missing pi'));h.service.runTask(task.id);await vi.waitFor(()=>expect(h.service.snapshot().runs[0].status).toBe('failed'));
 h.service.runTask(task.id);await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));const snapshot=h.service.snapshot();
 const file=path.join(h.root,'crash.json');fs.writeFileSync(file,JSON.stringify(snapshot));const recovered=new AutomationService(file,()=>h.backend as unknown as PiBackend);services.push(recovered);expect(recovered.snapshot().runs[0].status).toBe('interrupted');
});
it('protects project-scoped workflows and references, supports global promotion',()=>{
 const h=setup(),w=h.workflow();h.task({workflowId:w.id,prompt:'',args:{target:'src'}});expect(()=>h.service.deleteWorkflow(w.id)).toThrow('引用');
 const other=fs.mkdtempSync(path.join(os.tmpdir(),'pi-auto-other-'));roots.push(other);expect(()=>h.service.runWorkflow({id:w.id,cwd:other,args:{target:'src'},permission:'plan'})).toThrow('所属项目');
 h.service.saveWorkflow({...w,scope:'global'});expect(h.service.snapshot().workflows[0].cwd).toBe('');
});

it('waits through native model retries and fails only when pi settles with an error',async()=>{
 const h=setup(),w=h.workflow();h.service.runWorkflow({id:w.id,cwd:h.root,args:{target:'src'},permission:'plan'});
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(1));
 h.service.onPiEvent({type:'rpc',key:'run-1',generation:'g',event:{type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'temporary'}}});
 expect(h.service.snapshot().runs[0].status).toBe('running');
 h.service.onPiEvent({type:'rpc',key:'run-1',generation:'g',event:{type:'message_end',message:{role:'assistant',stopReason:'stop'}}});h.settle('run-1');
 await vi.waitFor(()=>expect(h.backend.prompt).toHaveBeenCalledTimes(2));
 h.service.onPiEvent({type:'rpc',key:'run-1',generation:'g',event:{type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'final failure'}}});h.settle('run-1');
 await vi.waitFor(()=>expect(h.service.snapshot().runs[0].status).toBe('failed'));expect(h.service.snapshot().runs[0].error).toBe('final failure');
});

// ── automation bridge: cancel by id or by name ───────────────────────────────

import { runAutomationBridge } from '../src/main/pi/automation-bridge';
import type { AutomationBridgeContext, AutomationBridgeService } from '../src/main/pi/automation-bridge';

function bridgeContext(cwd: string): AutomationBridgeContext {
  return { cwd, permission: 'full', stopping: false } as AutomationBridgeContext;
}

it('cancels a scheduled task by name when the caller only knows the name', () => {
  const h = setup();
  const t = h.task({ name: 'litellm RDS 切库窗口轮询（22:00-05:00，门禁）' });
  expect(h.service.snapshot().tasks).toHaveLength(1);

  const res = runAutomationBridge(h.service as unknown as AutomationBridgeService, bridgeContext(h.root),
    JSON.stringify({ action: 'cancel', id: t.name }));

  expect(res.ok).toBe(true);
  expect(res.removed).toEqual({ id: t.id, name: t.name });
  expect(h.service.snapshot().tasks).toHaveLength(0);
});

it('still cancels by the real id', () => {
  const h = setup();
  const t = h.task();
  const res = runAutomationBridge(h.service as unknown as AutomationBridgeService, bridgeContext(h.root),
    JSON.stringify({ action: 'cancel', id: t.id }));
  expect(res.ok).toBe(true);
  expect(h.service.snapshot().tasks).toHaveLength(0);
});

it('reports an error instead of a silent success when nothing matches', () => {
  const h = setup();
  h.task({ name: 'keep me' });
  const res = runAutomationBridge(h.service as unknown as AutomationBridgeService, bridgeContext(h.root),
    JSON.stringify({ action: 'cancel', id: 'does not exist' }));
  expect(res.ok).toBe(false);
  expect(String(res.error)).toContain('does not exist');
  expect(h.service.snapshot().tasks).toHaveLength(1);
});

it('refuses to guess when a name matches several tasks', () => {
  const h = setup();
  h.task({ name: 'same name', cwd: h.root, prompt: 'a' });
  h.task({ name: 'same name', cwd: h.root, prompt: 'b' });
  const res = runAutomationBridge(h.service as unknown as AutomationBridgeService, bridgeContext(h.root),
    JSON.stringify({ action: 'cancel', id: 'same name' }));
  expect(res.ok).toBe(false);
  expect(String(res.error)).toContain('2');
  expect(Array.isArray(res.candidates)).toBe(true);
  expect(h.service.snapshot().tasks).toHaveLength(2);
});

it('list exposes enabled so callers can tell live tasks from stopped ones', () => {
  const h = setup();
  const t = h.task();
  h.service.toggle(t.id);
  const res = runAutomationBridge(h.service as unknown as AutomationBridgeService, bridgeContext(h.root),
    JSON.stringify({ action: 'list' }));
  expect(res.ok).toBe(true);
  const listed = (res.tasks as Array<Record<string, unknown>>)[0];
  expect(listed.id).toBe(t.id);
  expect(listed.enabled).toBe(false);
});

// ── 2026-12-22 复核修订：结算与错误必须归属到等待中的步骤 ──────────────────────
// 迟到/上一步的真实 agent_settled（无 source、且武装后没有新回合）不得替武装中的步骤
// 收尾；否则上一步纠正回合的补发结算会把下一步误判完成并提前投递（#249 复核实证）。
it('a late source-less settlement without a fresh turn cannot finish the armed step', async () => {
  const h = setup();
  (h.backend as unknown as { runs: unknown }).runs = vi.fn(() => [{ key: 'run-1', cwd: h.root, status: 'idle', timing: { startedAt: 1 } }]);
  const w = h.workflow();
  h.service.runWorkflow({ id: w.id, cwd: h.root, args: { target: 'X' }, permission: 'ask' });
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(1));
  // 迟到结算先到：本步骤必须仍在等待。
  h.service.onPiEvent({ type: 'rpc', key: 'run-1', generation: 'g', event: { type: 'agent_settled' } } as never);
  await new Promise(r => setTimeout(r, 0));
  expect(h.service.snapshot().runs[0].steps[0].status).toBe('running');
  expect(h.backend.prompt).toHaveBeenCalledTimes(1);
  // 本步骤自己的回合（新 agent_start 之后）正常结算。
  h.service.onPiEvent({ type: 'rpc', key: 'run-1', generation: 'g', event: { type: 'agent_start' } } as never);
  h.service.onPiEvent({ type: 'rpc', key: 'run-1', generation: 'g', event: { type: 'agent_settled' } } as never);
  await vi.waitFor(() => expect(h.service.snapshot().runs[0].steps[0].status).toBe('succeeded'));
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(2));
});

// backend 会反复重放 run 视图（view.error 可能仍是旧错误）：武装时已存在的历史错误、
// 与武装时相同错误的重放都不得归因当前步骤；只有新错误才能让步骤失败。
it('replayed historical run errors do not fail the armed step; a genuinely new error still does', async () => {
  const h = setup();
  (h.backend as unknown as { runs: unknown }).runs = vi.fn(() => [{ key: 'run-1', cwd: h.root, status: 'idle', timing: { startedAt: 1 }, error: 'historical error' }]);
  const w = h.workflow();
  h.service.runWorkflow({ id: w.id, cwd: h.root, args: { target: 'X' }, permission: 'ask' });
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(1));
  // 与基线相同的历史错误重放：不归因。
  h.service.onPiEvent({ type: 'run', run: { key: 'run-1', status: 'running', error: 'historical error' } as never });
  h.service.onPiEvent({ type: 'rpc', key: 'run-1', generation: 'g', event: { type: 'agent_settled', source: 'desktop-force-settle' } } as never);
  await vi.waitFor(() => expect(h.service.snapshot().runs[0].steps[0].status).toBe('succeeded'));
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(2));
  // 新错误（不同于基线）仍必须让步骤失败并传播真实原因。
  h.service.onPiEvent({ type: 'run', run: { key: 'run-1', status: 'running', error: 'fresh failure' } as never });
  h.service.onPiEvent({ type: 'rpc', key: 'run-1', generation: 'g', event: { type: 'agent_settled', source: 'desktop-workflow-script-fail' } } as never);
  await vi.waitFor(() => expect(h.service.snapshot().runs[0].status).toBe('failed'));
  expect(h.service.snapshot().runs[0].error).toContain('fresh failure');
});

// 错误基线必须在**投递前**取样：真实 backend 进入新回合时会先清空 view.error
// （backend.ts 的 startsGroup 分支），prompt 返回 'started' 之后才重读就只能拿到
// undefined——历史错误失去基线，它的重放会被误归因到当前步骤（2026-12-22 复核实证）。
// 上面那条用例的桩返回 undefined（不走 started 分支），恰好绕过了重读代码，因此抓不到
// 这个时序缺陷；本用例按真实时序补桩（返回 started 前清空错误）把它坐实。
it('keeps the historical error baseline across the prompt-time view reset', async () => {
  const h = setup();
  const view: { key: string; cwd: string; status: string; timing: { startedAt: number }; error?: string } =
    { key: 'live-1', cwd: h.root, status: 'idle', timing: { startedAt: 1 }, error: 'historical error' };
  (h.backend as unknown as { runs: unknown }).runs = vi.fn(() => [view]);
  (h.backend as unknown as { prompt: unknown }).prompt = vi.fn(async () => { view.error = undefined; return 'started'; });
  const w = h.workflow();
  h.service.runWorkflow({ id: w.id, cwd: h.root, args: { target: 'X' }, permission: 'ask' });
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(1));
  // 投递后 backend 重放仍带历史错误的 run 视图：与基线相同 → 不归因，步骤正常推进。
  h.service.onPiEvent({ type: 'run', run: { ...view, status: 'running', error: 'historical error' } as never });
  h.service.onPiEvent({ type: 'rpc', key: 'live-1', generation: 'g', event: { type: 'agent_settled', source: 'desktop-force-settle' } } as never);
  await vi.waitFor(() => expect(h.service.snapshot().runs[0].steps[0].status).toBe('succeeded'));
  await vi.waitFor(() => expect(h.backend.prompt).toHaveBeenCalledTimes(2));
  // 基线仍要能分辨真错误：下一步的新错误必须让步骤失败并传播原因。
  h.service.onPiEvent({ type: 'run', run: { ...view, status: 'running', error: 'fresh failure' } as never });
  h.service.onPiEvent({ type: 'rpc', key: 'live-1', generation: 'g', event: { type: 'agent_settled', source: 'desktop-force-settle' } } as never);
  await vi.waitFor(() => expect(h.service.snapshot().runs[0].status).toBe('failed'));
  expect(h.service.snapshot().runs[0].error).toContain('fresh failure');
});
