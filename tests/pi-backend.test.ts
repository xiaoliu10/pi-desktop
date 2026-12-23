import { afterEach, expect, it, vi } from 'vitest';
import * as childProcess from 'node:child_process';
vi.mock('node:child_process', async importOriginal => {
 const actual = await importOriginal<typeof import('node:child_process')>();
 return { ...actual, spawn: vi.fn(actual.spawn) };
});
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import { PiBackend } from '../src/main/pi/backend';import { SessionIndex } from '../src/main/pi/session-index';import type { PiEvent, PiRun } from '../src/shared/pi';
import { AutomationService } from '../src/main/pi/automation-service';
const roots:string[]=[],backends:PiBackend[]=[];const automationServices:AutomationService[]=[];
afterEach(()=>{vi.unstubAllEnvs();automationServices.splice(0).forEach(s=>{try{s.dispose();}catch{/* 收尾互不拖累 */}});backends.splice(0).forEach(b=>b.dispose());roots.splice(0).forEach(p=>fs.rmSync(p,{recursive:true,force:true}));});
function setup(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-backend-'));roots.push(root);const owned=path.join(root,'desktop');fs.mkdirSync(owned,{recursive:true});const index=new SessionIndex([root,owned],owned);const events:PiEvent[]=[];const backend=new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root,sessionDirs:[root],diagnostics:[]},index,owned,path.resolve('extensions/desktop-policy/index.mjs'),e=>events.push(structuredClone(e)));backends.push(backend);return{root,owned,index,events,backend};}
/** 包一层代理统计 branchTail/branchTailAsync 的调用：事件时刻的消费方必须走异步 owner 读。 */
function setupWithReadCounting(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pi-backend-'));roots.push(root);
 const owned=path.join(root,'desktop');fs.mkdirSync(owned,{recursive:true});
 const index=new SessionIndex([root,owned],owned);
 const calls={syncMirror:0,ownerAsync:0};
 const counting=new Proxy(index,{
  get(target,prop,receiver){
   if(prop==='branchTail')return(...args:unknown[])=>{calls.syncMirror+=1;return(target.branchTail as unknown as (...a:unknown[])=>unknown)(...args);};
   if(prop==='branchTailAsync')return(...args:unknown[])=>{calls.ownerAsync+=1;return(target.branchTailAsync as unknown as (...a:unknown[])=>unknown)(...args);};
   return Reflect.get(target,prop,receiver);
  },
 });
 const events:PiEvent[]=[];
 const backend=new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root,sessionDirs:[root],diagnostics:[]},counting,owned,path.resolve('extensions/desktop-policy/index.mjs'),e=>events.push(structuredClone(e)));
 backends.push(backend);
 return{root,owned,index,calls,events,backend};
}
it('keeps sidebar activity live after async launch returns and updates without parent RPC events', async () => {
 const {root,backend,events}=setup();
 const asyncParent=path.join(root,'async'); vi.stubEnv('PI_SUBAGENTS_TEMP_ROOT',asyncParent);
 try {
  const view=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
  const dir=path.join(asyncParent,'async-subagent-runs','detached'); fs.mkdirSync(dir,{recursive:true});
  const write=(state:string)=>fs.writeFileSync(path.join(dir,'status.json'),JSON.stringify({mode:'single',runId:'detached',toolCallId:'detached-call',sessionId:view.file,state,startedAt:Date.now()-1000,lastUpdate:Date.now()}));
  write('running');
  await vi.waitFor(()=>expect(backend.runs()[0].runningSubagents).toBe(1),{timeout:7000,interval:100});
  expect(backend.runs()[0].status).toBe('idle');
  const before=events.length; write('complete');
  await vi.waitFor(()=>expect(backend.runs()[0].runningSubagents).toBe(0),{timeout:7000,interval:100});
  expect(events.slice(before).some(e=>e.type==='run'&&e.run.runningSubagents===0)).toBe(true);
 } finally { vi.unstubAllEnvs(); }
},20000);

it('shares one activity scan and drops late results after disconnect/dispose', async () => {
 const {root,backend,events}=setup(); const view=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 const internals=backend as any;
 await vi.waitFor(()=>expect(internals.subagentScanInFlight).toBe(false));
 let resolve!: (value:unknown)=>void;
 const scan=vi.spyOn(internals.subagentActivity,'scan').mockImplementation(()=>new Promise(r=>{resolve=r;}));
 const first=internals.refreshAsyncSubagents(); await internals.refreshAsyncSubagents();
 expect(scan).toHaveBeenCalledTimes(1);
 backend.close(view.key); const before=events.length; backend.dispose();
 resolve({counts:{[view.key]:2},legacyCounts:{},observedCalls:new Set()}); await first;
 expect(events.slice(before).filter((e:PiEvent)=>e.type==='run')).toEqual([]);
 expect(internals.subagentTimer).toBeUndefined();
});

it('reactivates async activity after window-all-closed dispose and reconnect', async () => {
 const {root,backend}=setup();
 const first=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 const internals=backend as any;
 backend.dispose(first.key);
 expect(internals.subagentGeneration).toBe(1);
 const scan=vi.spyOn(internals.subagentActivity,'scan').mockImplementation(async (_root:unknown, sessions:Array<{key:string}>) => ({counts:{[sessions[0].key]:1},legacyCounts:{},observedCalls:new Set()}));
 const reopened=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 expect(internals.subagentTimer).toBeDefined();
 expect(internals.subagentGeneration).toBe(1);
 await vi.waitFor(()=>expect(backend.runs().find((r:PiRun)=>r.key===reopened.key)?.runningSubagents).toBe(1));
 expect(scan).toHaveBeenCalledTimes(1);
 await internals.refreshAsyncSubagents(0);
 expect(scan).toHaveBeenCalledTimes(1);
 scan.mockRestore();
});

it('launch injects the session project cwd and memory directory into the child environment', async () => {
 const { root, backend } = setup();
 backend.memoryOptions = () => ({ enabled: true, dir: path.join(root, 'memory') });
 const spawn = vi.mocked(childProcess.spawn);
 spawn.mockClear();
 try {
  await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  const options = spawn.mock.calls[0][2] as childProcess.SpawnOptions;
  expect(options.env).toMatchObject({ PI_DESKTOP_MEMORY: '1', PI_DESKTOP_MEMORY_DIR: path.join(root, 'memory'), PI_DESKTOP_MEMORY_CWD: root });
  // Project session: pi-memory 0.4.2 per-project root + qmd reindex/search off (names per plugin README).
  expect(options.env).toMatchObject({ PI_MEMORY_DIR: path.join(root, '.pi', 'memory'), PI_MEMORY_QMD_UPDATE: 'off', PI_MEMORY_NO_SEARCH: '1' });
 } finally { spawn.mockClear(); }
});
it('project launch replaces stale inherited PI_MEMORY_* scope with the recomputed project root', async () => {
 const { root, backend } = setup();
 backend.memoryOptions = () => ({ enabled: true, dir: path.join(root, 'memory') });
 vi.stubEnv('PI_MEMORY_DIR', '/stale-global-memory'); vi.stubEnv('PI_MEMORY_QMD_UPDATE', 'background'); vi.stubEnv('PI_MEMORY_NO_SEARCH', '1');
 const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
 try {
  await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  const options = spawn.mock.calls[0][2] as childProcess.SpawnOptions;
  expect(options.env?.PI_MEMORY_DIR).toBe(path.join(root, '.pi', 'memory'));
  expect(options.env?.PI_MEMORY_QMD_UPDATE).toBe('off');
  expect(options.env?.PI_MEMORY_NO_SEARCH).toBe('1');
 } finally { vi.unstubAllEnvs(); spawn.mockClear(); }
});
it('memory launch clears inherited enable/scope variables when disabled', async () => {
 const { root, backend } = setup();
 vi.stubEnv('PI_DESKTOP_MEMORY', '1'); vi.stubEnv('PI_DESKTOP_MEMORY_CWD', '/other-project'); vi.stubEnv('PI_DESKTOP_MEMORY_DIR', '/other-memory');
 vi.stubEnv('PI_MEMORY_DIR', '/stale-global-memory'); vi.stubEnv('PI_MEMORY_QMD_UPDATE', 'background'); vi.stubEnv('PI_MEMORY_NO_SEARCH', '1');
 const spawn = vi.mocked(childProcess.spawn); spawn.mockClear();
 try {
  await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  const options = spawn.mock.calls[0][2] as childProcess.SpawnOptions;
  expect(options.env?.PI_DESKTOP_MEMORY).toBeUndefined();
  expect(options.env?.PI_DESKTOP_MEMORY_CWD).toBeUndefined();
  expect(options.env?.PI_DESKTOP_MEMORY_DIR).toBeUndefined();
  // Disabled memory: pi-memory vars stay unset too — the plugin must fall back to its global default.
  expect(options.env?.PI_MEMORY_DIR).toBeUndefined();
  expect(options.env?.PI_MEMORY_QMD_UPDATE).toBeUndefined();
  expect(options.env?.PI_MEMORY_NO_SEARCH).toBeUndefined();
  expect(spawn.mock.calls[0][1]).not.toContain(path.resolve('extensions/desktop-memory/index.mjs'));
 } finally { vi.unstubAllEnvs(); spawn.mockClear(); }
});
it('opens a new copy and never writes the external CLI session; redacts model metadata',async()=>{
 const {root,index,backend}=setup(),file=path.join(root,'cli.jsonl');const original=JSON.stringify({type:'session',version:3,id:'cli',cwd:root})+'\n';fs.writeFileSync(file,original);
 const session=index.scan()[0];const run=await backend.connect({sourceKey:session.key,trustProject:false,permission:'ask'});
 expect(run.file).not.toBe(file);expect(fs.readFileSync(file,'utf8')).toBe(original);expect(JSON.stringify(run)).not.toContain('DO NOT EXPOSE');expect(JSON.parse(fs.readFileSync(run.file,'utf8').split('\n')[0]).parentSession).toBe(fs.realpathSync(file));
});
it('re-attaches to an already connected session instead of double-opening the file',async()=>{
 const{root,index,backend}=setup();const file=path.join(root,'cli.jsonl');fs.writeFileSync(file,JSON.stringify({type:'session',version:3,id:'cli',cwd:root})+'\n');
 const session=index.scan()[0];const run=await backend.connect({sourceKey:session.key,trustProject:false,permission:'ask'});
 const again=await backend.connect({sourceKey:session.key,trustProject:false,permission:'ask'});
 expect(again.key).toBe(run.key);expect(again.generation).toBe(run.generation);expect(backend.runs().length).toBe(1);
});
it('forks an external CLI session once, then resumes the Desktop copy in place',async()=>{
 const{root,index,backend}=setup();const file=path.join(root,'cli.jsonl');fs.writeFileSync(file,JSON.stringify({type:'session',version:3,id:'cli',cwd:root})+'\n');
 const session=index.scan()[0];const copy=await backend.connect({sourceKey:session.key,trustProject:false,permission:'ask'});
 await backend.prompt(copy.key,'hi','followUp');await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('idle'));
 // Drop the run (crash path), then continue from the Desktop copy: same file, no new fork.
 await expect(backend.prompt(copy.key,'/crash','followUp')).rejects.toThrow('退出');
 await vi.waitFor(()=>expect(backend.runs()).toEqual([]));
 const resumed=await backend.connect({sourceKey:copy.key,trustProject:false,permission:'ask'});
 expect(resumed.file).toBe(copy.file);
 expect(index.scan().filter(s=>s.cwd===root).length).toBe(2); // 原件 + 副本，不再增多
});
it('reports context usage from connect onward and refreshes after each settled turn', async () => {
 const {root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await vi.waitFor(()=>expect(backend.runs()[0].contextUsage).toEqual({tokens:1200,contextWindow:200000,percent:1}));
 await backend.prompt(run.key,'hi','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('idle'));
 expect(backend.runs()[0].contextUsage).toEqual({tokens:1200,contextWindow:200000,percent:1});
});
it('computes proportional breakdown and cache hit rate from the active transcript', async () => {
 const {root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await vi.waitFor(()=>expect(backend.runs()[0].contextDetails?.breakdown.length).toBeGreaterThan(0));
 const details=backend.runs()[0].contextDetails!;
 expect(details.method).toBe('active-transcript-chars');
 const by=Object.fromEntries(details.breakdown.map(b=>[b.category,b.chars]));
 expect(by.messages).toBeGreaterThan(0);
 expect(by.systemPrompt).toBeGreaterThanOrEqual(by.skills);
 expect(details.cacheHitRate).toBeCloseTo(1000/3000*100, 5); // 1000/(1000+0+2000)
});
it('clears stale context usage and ignores out-of-order statistics', async () => {
 const {root,backend}=setup();const view=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await vi.waitFor(()=>expect(backend.runs()[0].contextUsage).toBeDefined());
 const internals=backend as any, run=internals.active.get(view.key);
 const pending:Array<(data:unknown)=>void>=[];
 const spy=vi.spyOn(run.client,'request').mockImplementation(()=>new Promise(resolve=>pending.push(resolve)));
 try {
  internals.refreshContextUsage(run);internals.refreshContextUsage(run);
  pending[1]({contextUsage:{tokens:null,contextWindow:200000,percent:null}});
  await vi.waitFor(()=>expect(backend.runs()[0].contextUsage).toBeUndefined());
  pending[0]({contextUsage:{tokens:100000,contextWindow:200000,percent:50}});
  await Promise.resolve();expect(backend.runs()[0].contextUsage).toBeUndefined();
 } finally {spy.mockRestore();}
});
it('does not consider agent_end final while retries are pending',async()=>{const{root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});await backend.prompt(run.key,'hi','followUp');await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('idle'));});
it('routes UI only to the matching generation and resolves it during stop',async()=>{
 const{root,backend,events}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 const pending=backend.prompt(run.key,'/dialog','followUp');await vi.waitFor(()=>expect(events.some(e=>e.type==='ui' && e.request.id==='dialog')).toBe(true));
 expect(()=>backend.respond(run.key,'old',{id:'dialog',confirmed:true})).toThrow('过期');
 await backend.stop(run.key);await pending;expect(backend.runs()[0].status).toBe('idle');
 expect(events.some(e=>e.type==='rpc'&&e.key===run.key&&e.generation===run.generation&&e.event.type==='ui-expired'&&e.event.id==='dialog')).toBe(true);
 expect(()=>backend.respond(run.key,run.generation,{id:'dialog',confirmed:true})).toThrow('过期');
});
it('rejects refresh with an unanswered dialog',async()=>{const{root,backend,events}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});const pending=backend.prompt(run.key,'/dialog','followUp');await vi.waitFor(()=>expect(events.some(e=>e.type==='ui' && e.request.id==='dialog')).toBe(true));await expect(backend.refresh(run.key)).rejects.toThrow('等待交互');backend.respond(run.key,run.generation,{id:'dialog',cancelled:true});await pending;});

it('snapshots pending dialogs with generation and full request, and emits ui-resolved on respond',async()=>{
 const{root,backend,events}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 expect(backend.pendingDialogs(run.key)).toEqual([]);
 const pending=backend.prompt(run.key,'/dialog','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='ui' && e.request.id==='dialog')).toBe(true));
 const snapshot=backend.pendingDialogs(run.key);
 expect(snapshot).toEqual([{generation:run.generation,request:expect.objectContaining({id:'dialog',method:'confirm',title:'Confirm?'})}]);
 expect(backend.pendingDialogs('nope')).toEqual([]);
 backend.respond(run.key,run.generation,{id:'dialog',confirmed:true});
 expect(events.some(e=>e.type==='rpc'&&e.key===run.key&&e.generation===run.generation&&e.event.type==='ui-resolved'&&e.event.id==='dialog')).toBe(true);
 await pending;
 expect(backend.pendingDialogs(run.key)).toEqual([]);
});

it('forks back to an entry only while idle and without pending dialogs (edit-and-resend)',async()=>{
 const{root,backend,events}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 expect(backend.forkTo(run.key,'')).rejects.toThrow('消息条目无效');
 await expect(backend.forkTo(run.key,'entry-1')).resolves.toBe('forked text');
 // 运行中拒绝编辑
 const long=backend.prompt(run.key,'/long','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));
 await expect(backend.forkTo(run.key,'entry-1')).rejects.toThrow('请先停止当前任务');
 await backend.stop(run.key);await long;
 // 待审批对话阻塞编辑
 const pending=backend.prompt(run.key,'/dialog','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='ui'&&e.request.id==='dialog')).toBe(true));
 await expect(backend.forkTo(run.key,'entry-1')).rejects.toThrow('等待交互');
 backend.respond(run.key,run.generation,{id:'dialog',cancelled:true});await pending;
});

it('shows compacting during compaction and repairs wiped package registrations on launch',async()=>{
 const{root,index,owned}=setup();
 // 模拟 pi 会话写回旧副本：期望列表里有 pi-goal-x，settings.json 里被抹掉
 const dataDir=path.join(root,'desktop-data');fs.mkdirSync(dataDir,{recursive:true});
 fs.writeFileSync(path.join(dataDir,'pi-desktop.json'),JSON.stringify({piPackages:['npm:pi-memory','npm:pi-goal-x']}));
 fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({theme:'x',packages:['npm:pi-memory']}));
 const backend2=new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root,sessionDirs:[root],diagnostics:[]},index,owned,path.resolve('extensions/desktop-policy/index.mjs'),()=>{},dataDir);backends.push(backend2);
 const run=await backend2.connect({cwd:root,trustProject:false,permission:'ask'});
 const packages=JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8')).packages;
 expect(packages).toContain('npm:pi-goal-x');expect(packages).toContain('npm:pi-memory');
 // 压缩指示：compaction_start → compacting=true（状态 running），end → false
 await backend2.prompt(run.key,'/compact-start','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0]?.compacting).toBe(true));
 expect(backend2.runs()[0]?.status).toBe('running');
 await backend2.prompt(run.key,'/compact-end','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0]?.compacting).toBe(false));
 await vi.waitFor(()=>expect(backend2.runs()[0]?.status).toBe('idle'));
});

it('compact: success settles normally; token-cap failure collapses the fake running state and rethrows an actionable message',async()=>{
 const{root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 // 成功：直接调用 RPC compact（状态本就 idle，收口无副作用）
 await expect(backend.compact(run.key)).resolves.toMatchObject({summary:'fake summary'});
 // 失败：真实链路——idle 时发起 compact，pi 发 compaction_start（状态转 running）后摘要截断拒绝，
 // 收口必须把状态拉回 idle（否则假转圈：重试/发送/重载全被 guard 拒绝）
 await expect(backend.compact(run.key,'CAP')).rejects.toThrow('压缩失败：摘要生成达到模型输出上限被截断');
 expect(backend.runs()[0]?.status).toBe('idle');
 expect(backend.runs()[0]?.compacting).toBe(false);
 // 收口后重试不再被「请在任务空闲时压缩」guard 拒绝（guard 直接放行到 fake 的成功分支）
 await expect(backend.compact(run.key)).resolves.toMatchObject({summary:'fake summary'});
});

it('compact RPC timeout keeps the session busy: no premature idle, no concurrent retry',async()=>{
 // 真实超时场景：idle 时发起 compact，内核发 compaction_start（状态转 running）后挂住不回，
 // 180s 超时只拒绝 Promise、不取消内核压缩。此时若收口会把 running 误置 idle、guard 放行重试
 // → 同会话两个压缩并发。用 200ms 注入超时驱动这条真实路径。
 const{root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await expect(backend.compact(run.key,'TIMEOUT',200)).rejects.toThrow('压缩仍在进行');
 expect(backend.runs()[0]?.status).toBe('running'); // 未收口：保持忙碌
 expect(backend.runs()[0]?.compacting).toBe(true);
 await expect(backend.compact(run.key)).rejects.toThrow('请在任务空闲时压缩上下文'); // 重试仍被 guard 拒绝
 // 内核随后真的结束：compaction_end 到达后状态回落 idle（结束事件是权威收口源）
 await backend.prompt(run.key,'/compact-end','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0]?.status).toBe('idle'));
});

it('fails closed when the mandatory policy extension is missing',async()=>{const {root,index,owned}=setup();const backend=new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root,sessionDirs:[root],diagnostics:[]},index,owned,path.join(root,'missing.mjs'),()=>{});backends.push(backend);await expect(backend.connect({cwd:root,trustProject:false,permission:'ask'})).rejects.toThrow('权限扩展缺失');expect(backend.runs()).toEqual([]);});

it('releases ownership when pi unexpectedly exits',async()=>{const{root,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});await expect(backend.prompt(run.key,'/crash','followUp')).rejects.toThrow('退出');await vi.waitFor(()=>expect(backend.runs()).toEqual([]));});

it('keeps one start time through retries and freezes elapsed time only when settled', async () => {
 const { root, backend, events } = setup();
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
 await backend.prompt(run.key, 'hi', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].timing?.endedAt).toBeTypeOf('number'));
 const snapshots = events.filter((e): e is Extract<PiEvent, { type: 'run' }> => e.type === 'run' && !!e.run.timing);
 const timing = backend.runs()[0].timing!;
 expect(new Set(snapshots.map(e => e.run.timing!.startedAt)).size).toBe(1);
 expect(snapshots.filter(e => e.run.status === 'running').every(e => e.run.timing!.endedAt === undefined)).toBe(true);
 expect(timing.endedAt!).toBeGreaterThanOrEqual(timing.startedAt);
});

it('switches policy with a new runtime generation and preserves session and execution mode', async () => {
 const {root,backend}=setup();
 const run=await backend.connect({cwd:root,trustProject:false,permission:'autoEdit'});
 const plan=await backend.setAccessMode(run.key,'plan');
 expect(plan.generation).toBe(run.generation); expect(plan.file).toBe(run.file);
 expect(plan.accessMode).toBe('plan'); expect(plan.executionMode).toBe('autoEdit');
 await expect(backend.prompt(plan.key,'/command','followUp')).rejects.toThrow('斜杠命令');
 const refreshed=await backend.refresh(plan.key); expect(refreshed.executionMode).toBe('autoEdit');
 const execute=await backend.setAccessMode(plan.key,refreshed.executionMode!); expect(execute.accessMode).toBe('autoEdit');
});
it('applies mode changes live while a task is running and persists them across restarts',async()=>{
 const {root,backend,events}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'hi','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));
 const changed=await backend.setAccessMode(run.key,'fullAccess');
 expect(changed.accessMode).toBe('fullAccess');
 expect(backend.runs()[0].accessMode).toBe('fullAccess');
 expect(events.some(e=>e.type==='run'&&e.run.accessMode==='fullAccess')).toBe(true);
 // restart path keeps the new mode
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('idle'));
 const refreshed=await backend.refresh(run.key);
 expect(refreshed.accessMode).toBe('fullAccess');
 await backend.stop(run.key);
});
it('rejects mode changes while awaiting approval and rejects invalid modes',async()=>{
 const {root,backend,events}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 const pending=backend.prompt(run.key,'/dialog','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='ui'&&e.request.id==='dialog')).toBe(true));
 await expect(backend.setAccessMode(run.key,'fullAccess')).rejects.toThrow('待确认');
 backend.respond(run.key,run.generation,{id:'dialog',cancelled:true}); await pending;
 await expect(backend.setAccessMode(run.key,'invalid' as any)).rejects.toThrow('无效');
 expect(backend.runs()[0].accessMode).toBe('ask');
});
it('surfaces queued follow-ups from queue_update while a task is running',async()=>{
 const {root,backend,events}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/long','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));
 await backend.prompt(run.key,'第二条追问','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].pending).toBe(1));
 expect(backend.runs()[0].queue).toEqual([{text:'第二条追问',behavior:'followUp'}]);
 expect((events.filter(e=>e.type==='run').at(-1)).run.pending).toBe(1);
 await backend.stop(run.key);
 expect(backend.runs()[0].pending).toBe(0);
});
it('queueEdit removes, edits and promotes queued follow-ups via clear + re-queue',async()=>{
 const {root,backend}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/long','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));
 await backend.prompt(run.key,'第一条','followUp'); await backend.prompt(run.key,'第二条','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].pending).toBe(2));
 // 删除第一条
 await backend.queueEdit(run.key,{type:'remove',index:0});
 await vi.waitFor(()=>expect(backend.runs()[0].queue).toEqual([{text:'第二条',behavior:'followUp'}]));
 // 编辑剩下的那条
 await backend.queueEdit(run.key,{type:'edit',index:0,text:'第二条（改）'});
 await vi.waitFor(()=>expect(backend.runs()[0].queue).toEqual([{text:'第二条（改）',behavior:'followUp'}]));
 // 立即：转为 steer 注入当前运行，其余重新排队
 await backend.prompt(run.key,'第三条','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].pending).toBe(2));
 await backend.queueEdit(run.key,{type:'now',index:1});
 await vi.waitFor(()=>expect(backend.runs()[0].queue).toEqual([{text:'第三条',behavior:'steer'},{text:'第二条（改）',behavior:'followUp'}]));
 // 非法操作
 await expect(backend.queueEdit(run.key,{type:'remove',index:9})).rejects.toThrow('队列项不存在');
 await expect(backend.queueEdit(run.key,{type:'edit',index:0,text:'  '})).rejects.toThrow('内容为空');
 await backend.stop(run.key);
});
it('rejects queueEdit before clearing the remote queue when the project pair changed', async () => {
 const root2 = fs.mkdtempSync(path.join(os.tmpdir(),'queue-pair-')); roots.push(root2);
 const owned2 = path.join(root2,'desktop'); fs.mkdirSync(owned2,{recursive:true});
 const dataDir = path.join(root2,'data'); fs.mkdirSync(dataDir,{recursive:true});
 const pairA = { planner:{provider:'test',modelId:'fake-model'}, executor:{provider:'test',modelId:'fake-model'}, reworkLimit:0 };
 const pairB = { planner:{provider:'other',modelId:'gone'}, executor:{provider:'other',modelId:'gone'}, reworkLimit:0 };
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify({ orchestratorProjectPairs:{ [fs.realpathSync(root2)]: pairA } }));
 const index2 = new SessionIndex([root2,owned2],owned2);
 const backend2 = new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root2,sessionDirs:[root2],diagnostics:[]},index2,owned2,path.resolve('extensions/desktop-policy/index.mjs'),()=>{},dataDir); backends.push(backend2);
 const run = await backend2.connect({cwd:root2,trustProject:false,permission:'ask',orchestrator:pairA});
 const long = backend2.prompt(run.key,'开始任务','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0].status).toBe('running'));
 await backend2.prompt(run.key,'q1','followUp'); await backend2.prompt(run.key,'q2','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0].pending).toBe(2));
 const client = (backend2 as any).active.get(run.key).client;
 const request = vi.spyOn(client, 'request');
 // 只改磁盘偏好、不触发全局冻结通知：queueEdit 自身必须在任何远端操作前 fail-closed。
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify({ orchestratorProjectPairs:{ [fs.realpathSync(root2)]: pairB } }));
 await expect(backend2.queueEdit(run.key,{type:'edit',index:0,text:'changed'})).rejects.toThrow('配对');
 // 前置拒绝：clear_queue 绝不能在配对校验之前发出，否则远端队列已被清空、追问丢失。
 expect(request.mock.calls.filter(([cmd]) => cmd === 'clear_queue')).toHaveLength(0);
 await long; backend2.stop(run.key);
});

it('reads back xhigh, max and off from the CLI after switching',async()=>{
 const {root,backend}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 for (const level of ['xhigh','max','off'] as const) {
  const updated=await backend.thinking(run.key,level);
  expect(updated.thinkingLevel).toBe(level);
  expect(backend.runs()[0].thinkingLevel).toBe(level);
 }
});
it('model and thinking switches made while running queue up and apply at the next message boundary',async()=>{
 const {root,backend}=setup(); const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/long','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('running'));
 // 运行中切换 → 挂起为待生效，不直接下发
 const queuedModel = await backend.model(run.key,'test','fake-model');
 expect(queuedModel.pendingModel).toEqual({provider:'test',id:'fake-model'});
 expect(backend.runs()[0].status).toBe('running');
 await backend.thinking(run.key,'high');
 expect(backend.runs()[0].pendingThinking).toBe('high');
 // 无效模型仍然立即报错
 await expect(backend.model(run.key,'test','nope')).rejects.toThrow('可用列表');
 await expect(backend.thinking(run.key,'bogus' as any)).rejects.toThrow('未知的思考等级');
 // 一次模型调用结束（assistant message_end 边界）→ 挂起项统一下发
 await backend.prompt(run.key,'/boundary','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].pendingModel).toBeUndefined());
 await vi.waitFor(()=>expect(backend.runs()[0].pendingThinking).toBeUndefined());
 await vi.waitFor(()=>expect(backend.runs()[0].model?.id).toBe('fake-model'));
 await vi.waitFor(()=>expect(backend.runs()[0].thinkingLevel).toBe('high'));
 expect(backend.runs()[0].status).toBe('running');
 // 运行结束（agent_settled 边界）也能应用剩余的挂起项
 await backend.thinking(run.key,'low');
 await backend.prompt(run.key,'/endlong','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0].status).toBe('idle'));
 await vi.waitFor(()=>expect(backend.runs()[0].thinkingLevel).toBe('low'));
 // 空闲时切换保持原有直发路径
 const direct = await backend.model(run.key,'test','fake-model');
 expect(direct.pendingModel).toBeUndefined();
 expect(backend.runs()[0].pendingThinking).toBeUndefined();
});
it('reuses the active writer when opening a Desktop-owned session by file key',async()=>{
 const {root,index,backend}=setup();const run=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 fs.writeFileSync(run.file,JSON.stringify({type:'session',version:3,id:'desktop',cwd:root})+'\n');
 const selected=index.scan().find(s=>s.key===run.key)!;expect(selected).toBeDefined();
 const again=await backend.connect({sourceKey:selected.key,trustProject:false,permission:'ask'});
 expect(again.generation).toBe(run.generation);expect(backend.runs()).toHaveLength(1);
});

it('slash commands: initial fetch is filtered; connect schedules one late-load recheck', async () => {
 const spy = vi.spyOn(global, 'setTimeout');
 try {
  const { backend } = setup();
  await backend.connect({ cwd: '/', trustProject: false, permission: 'ask' });
  // 初次：1 条（fake 第 1 次）。
  expect(backend.runs()[0].commands.map(c => c.name)).toEqual(['hello']);
  // 连接完成时调度了迟加载复检定时器（8s 档）。
  expect(spy.mock.calls.some(([, delay]) => delay === 8000)).toBe(true);
 } finally { spy.mockRestore(); }
});

it('slash commands: refreshCommands re-pulls on demand, never shrinks, and dedupes repeat broadcasts', async () => {
 const { backend, events } = setup();
 const run = await backend.connect({ cwd: '/', trustProject: false, permission: 'ask' });
 expect(backend.runs()[0].commands.map(c => c.name)).toEqual(['hello']);
 // 第 2 次拉取（fake 迟加载列表）：4 条 + desktop-retry 被滤 → 4 条。
 expect(await backend.refreshCommands(run.key)).toBe(5);
 expect(backend.runs()[0].commands.map(c => c.name)).toEqual(['hello', 'goal', 'goal-list', 'goal-resume', 'skill:demo']);
 // 第 3 次拉取结果不再多于当前：不广播、不回退。
 const namesBefore = backend.runs()[0].commands.map(c => c.name);
 expect(await backend.refreshCommands(run.key)).toBe(5);
 // 不回退：重复拉取后命令集合保持稳定（迟加载复检/按需拉取幂等）。
 expect(backend.runs()[0].commands.map(c => c.name)).toEqual(namesBefore);
 expect(backend.runs()[0].commands.map(c => c.name)).toEqual(['hello', 'goal', 'goal-list', 'goal-resume', 'skill:demo']);
 void run;
});
it('compaction_end with result emits compaction-record (after tokens backfill anchor)',async()=>{
 const {backend,events}=setup();
 const run=await backend.connect({cwd:process.cwd(),trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/compact-end-result','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='compaction-record')).toBe(true));
 const record=events.find(e=>e.type==='compaction-record') as Extract<PiEvent,{type:'compaction-record'}>;
 expect(record.tokensAfter).toBe(35000);
 expect(record.contextWindow).toBe(400000);
 // 渲染层契约：at 必须等于留痕 entry 的 data.at（不是 fallback 的 Date.now()）——±15s 匹配窗口靠它。
 const line=fs.readFileSync(run.file,'utf8').split('\n').find(l=>l.includes('desktop-compaction'));
 expect(record.at).toBe(Number(JSON.parse(line!).data.at));
});
it('compaction_end without result (aborted) does NOT emit compaction-record',async()=>{
 const {backend,events}=setup();
 const run=await backend.connect({cwd:process.cwd(),trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/compact-end','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0]?.compacting).toBe(false));
 await new Promise(r=>setTimeout(r,300));
 expect(events.some(e=>e.type==='compaction-record')).toBe(false);
});

it('P0-2 压缩留痕在事件时刻走异步 owner 读（branchTailAsync），不读同步镜像',async()=>{
 const {backend,events,calls}=setupWithReadCounting();
 const run=await backend.connect({cwd:process.cwd(),trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/compact-end-result','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='compaction-record')).toBe(true),{timeout:7000});
 // 事件时刻（compaction_end / agent_settled）的镜像必然落后一条：同步镜像读在压缩
 // 路径上要么找不到留痕要么命中上一次的旧留痕。必须全部走 branchTailAsync。
 expect(calls.syncMirror).toBe(0);
 expect(calls.ownerAsync).toBeGreaterThan(0);
});

it('P0-2 上一轮留痕不能冒充本次缺失留痕',async()=>{
 const {backend,events}=setup();
 const run=await backend.connect({cwd:process.cwd(),trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/compact-end-result','followUp');
 await vi.waitFor(()=>expect(events.some(e=>e.type==='compaction-record')).toBe(true));
 events.length=0;
 await new Promise(r=>setTimeout(r,10));
 await backend.prompt(run.key,'/compact-end-noentry','followUp');
 await new Promise(r=>setTimeout(r,100));
 expect(events.some(e=>e.type==='compaction-record')).toBe(false);
});

it('P0-2 拿不到留痕条目就不发 compaction-record（不伪造 at/contextWindow）',async()=>{
 const {backend,events}=setup();
 const run=await backend.connect({cwd:process.cwd(),trustProject:false,permission:'ask'});
 await backend.prompt(run.key,'/compact-end-noentry','followUp');
 await vi.waitFor(()=>expect(backend.runs()[0]?.compacting).toBe(false));
 await new Promise(r=>setTimeout(r,400));
 // 旧代码 fallback at=Date.now()/contextWindow=0：渲染层 ±15s 匹配失败或匹配到旧值。
 expect(events.some(e=>e.type==='compaction-record')).toBe(false);
 void run;
});

/** 退出补注册：pi 进程退出（含 Desktop 主动断开）时会把它内存里的旧 settings.json 副本
 *  整包写回，抹掉之后发生的包注册（2026-11-09 实测：用户手动注册 11 个包，15:28:52 被退出的
 *  长跑会话整包写回抹成 0）。child exit（-> closed）在 pi 落盘之后才触发——此刻必须补一次
 *  repairPackages 关掉「退出后窗口」，否则「注册→退出→被抹」循环往复。 */
it('re-registers wiped package registrations after the pi process exits', async () => {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pi-backend-exit-'))); roots.push(root);
 const owned=path.join(root,'desktop'); fs.mkdirSync(owned,{recursive:true});
 const dataDir=path.join(root,'data'); fs.mkdirSync(dataDir,{recursive:true});
 // 期望列表 + npm 依赖齐全（register-only 路径，不触发 pi install spawn）
 const required=['npm:pi-web-access','npm:@wengine-ai/pi-subagents@^0.79.1','npm:@wengine-ai/pi-scoped-memory','npm:@wengine-ai/pi-quality-prompt','npm:@wengine-ai/pi-quality-gates@^0.1.0','npm:@wengine-ai/pi-session-handoff@^0.1.4','npm:@wengine-ai/pi-plan-tool@^0.0.1'];
 fs.writeFileSync(path.join(dataDir,'pi-desktop.json'),JSON.stringify({piPackages:required}));
 fs.mkdirSync(path.join(root,'npm'),{recursive:true});
 fs.writeFileSync(path.join(root,'npm','package.json'),JSON.stringify({dependencies:{'pi-web-access':'^1.0.0','@wengine-ai/pi-subagents':'^0.79.1','@wengine-ai/pi-scoped-memory':'^0.1.0','@wengine-ai/pi-quality-prompt':'^0.1.0','@wengine-ai/pi-quality-gates':'^0.1.0','@wengine-ai/pi-session-handoff':'^0.1.4','@wengine-ai/pi-plan-tool':'^0.0.1'}}));
 fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({packages:required}));
 const index=new SessionIndex([root,owned],owned);
 const events:PiEvent[]=[];
 const backend=new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root,sessionDirs:[root],diagnostics:[]},index,owned,path.resolve('extensions/desktop-policy/index.mjs'),e=>events.push(structuredClone(e)),dataDir);
 backends.push(backend);
 const view=await backend.connect({cwd:root,trustProject:false,permission:'ask'});
 // 模拟 pi 退出时整包写回旧副本（packages 丢失）
 fs.writeFileSync(path.join(root,'settings.json'),JSON.stringify({theme:'light'}));
 backend.close(view.key);
 // child exit -> closed -> repairPackages 必须把注册补回
 await vi.waitFor(()=>{const s=JSON.parse(fs.readFileSync(path.join(root,'settings.json'),'utf8'));expect(s.packages).toContain('npm:pi-web-access');},{timeout:5000,interval:100});
});

it('freezes an in-flight orchestration and reclaims queued follow-ups when the project pair changes', async () => {
 const root2 = fs.mkdtempSync(path.join(os.tmpdir(),'pair-change-')); roots.push(root2);
 const owned2 = path.join(root2,'desktop'); fs.mkdirSync(owned2,{recursive:true});
 const dataDir = path.join(root2,'data'); fs.mkdirSync(dataDir,{recursive:true});
 const pairA = { planner:{provider:'test',modelId:'fake-model'}, executor:{provider:'test',modelId:'fake-model'}, reworkLimit:0 };
 const pairB = { planner:{provider:'test',modelId:'fake-model'}, executor:{provider:'other',modelId:'gone'}, reworkLimit:1 };
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify({ orchestratorProjectPairs: { [fs.realpathSync(root2)]: pairA } }));
 const index2 = new SessionIndex([root2,owned2],owned2);
 const backend2 = new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root2,sessionDirs:[root2],diagnostics:[]},index2,owned2,path.resolve('extensions/desktop-policy/index.mjs'),()=>{},dataDir); backends.push(backend2);
 const run = await backend2.connect({cwd:root2,trustProject:false,permission:'ask',orchestrator:pairA});
 const internalsBefore = (backend2 as any).active.get(run.key);
 const request = vi.spyOn(internalsBefore.client, 'request');
 const long = backend2.prompt(run.key,'开始任务','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0].status).toBe('running'));
 await backend2.prompt(run.key,'排队追问-唯一标记','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0].pending).toBe(1));
 request.mockClear();
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify({ orchestratorProjectPairs: { [fs.realpathSync(root2)]: pairB } }));
 backend2.onOrchestratorPreferencesChanged();
 await long;
 // clear_queue 被调用来回收 pi 远端队列，但旧端点不再收到任何 prompt（含排队追问）。
 await vi.waitFor(()=>expect(request.mock.calls.filter(([cmd]) => cmd === 'clear_queue')).not.toHaveLength(0));
 expect(request.mock.calls.filter(([cmd]) => cmd === 'prompt')).toHaveLength(0);
 expect(backend2.runs()[0].queue?.map(q=>q.text)).toContain('排队追问-唯一标记');
 expect(backend2.runs()[0].orchestrator?.phase).toBe('cancelled');
});

it('cancels the active task when a project override is removed, instead of continuing the old handoff', async () => {
 const root2 = fs.mkdtempSync(path.join(os.tmpdir(),'pair-remove-')); roots.push(root2);
 const owned2 = path.join(root2,'desktop'); fs.mkdirSync(owned2,{recursive:true});
 const dataDir = path.join(root2,'data'); fs.mkdirSync(dataDir,{recursive:true});
 const pairA = { planner:{provider:'test',modelId:'fake-model'}, executor:{provider:'test',modelId:'fake-model'}, reworkLimit:0 };
 const global = { planner:{provider:'global',modelId:'g'}, executor:{provider:'global',modelId:'g'}, reworkLimit:2 };
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify({ orchestratorPair: global, orchestratorProjectPairs: { [fs.realpathSync(root2)]: pairA } }));
 const index2 = new SessionIndex([root2,owned2],owned2);
 const backend2 = new PiBackend({executable:path.resolve('tests/fixtures/fake-pi.mjs'),version:'0.85.1',supported:true,agentDir:root2,sessionDirs:[root2],diagnostics:[]},index2,owned2,path.resolve('extensions/desktop-policy/index.mjs'),()=>{},dataDir); backends.push(backend2);
 const run = await backend2.connect({cwd:root2,trustProject:false,permission:'ask',orchestrator:pairA});
 const long = backend2.prompt(run.key,'开始任务','followUp');
 await vi.waitFor(()=>expect(backend2.runs()[0].status).toBe('running'));
 const prefs = JSON.parse(fs.readFileSync(path.join(dataDir,'desktop-preferences.json'),'utf8'));
 delete prefs.orchestratorProjectPairs[fs.realpathSync(root2)];
 fs.writeFileSync(path.join(dataDir,'desktop-preferences.json'), JSON.stringify(prefs));
 backend2.onOrchestratorPreferencesChanged();
 await long;
 expect(backend2.runs()[0].orchestrator?.phase).toBe('cancelled');
});

it('gates ordinary Desktop first prompts against the RPC model without trusting project resources', async () => {
 const { root, backend } = setup();
 fs.mkdirSync(path.join(root, '.pi'));
 fs.writeFileSync(path.join(root, '.pi/settings.json'), JSON.stringify({ defaultProvider: 'test', defaultModel: 'fake-model' }));
 const view = await backend.connectInteractive({ cwd: root, permission: 'ask', trustProject: false });
 expect(view.firstPromptModel).toEqual({ provider: 'test', id: 'fake-model' });
 expect(vi.mocked(childProcess.spawn).mock.lastCall?.[1]).toContain('--no-approve');
 await expect(backend.prompt(view.key, 'bypass', 'followUp')).rejects.toThrow();
 const client = (backend as any).get(view.key).client;
 const request = client.request.bind(client);
 const spy = vi.spyOn(client, 'request').mockImplementation((cmd, ...args) => cmd === 'get_state' ? Promise.resolve({ model: { provider: 'wrong', id: 'fake-model' } }) : request(cmd, ...args));
 await expect(backend.model(view.key, 'test', 'fake-model', view.generation)).rejects.toThrow();
 expect(await request('prompt_log')).toEqual([]);
 spy.mockRestore();
 // 正路径：set_model + get_state 回读一致 → model() 成功，prompt 带 firstPrompt 放行并清除要求。
 const switched = await backend.model(view.key, 'test', 'fake-model', view.generation);
 expect(switched.model).toMatchObject({ provider: 'test', id: 'fake-model' });
 expect(await backend.prompt(view.key, 'go', 'followUp', undefined, false, { provider: 'test', id: 'fake-model', generation: view.generation })).toBe('started');
 expect(backend.runs().find(r => r.key === view.key)?.firstPromptModel).toBeUndefined();
 expect((await request('prompt_log')).at(-1).message).toBe('go');
 // 要求清除后，普通 prompt 不再需要 firstPrompt 参数。
 await backend.prompt(view.key, 'second', 'followUp');
 expect((await request('prompt_log')).at(-1).message).toBe('second');
});

it('keeps the unsent first-prompt model requirement across eviction and reconnect, and never attaches it to existing history', async () => {
 const { root, index, backend } = setup();
 fs.mkdirSync(path.join(root, '.pi'));
 fs.writeFileSync(path.join(root, '.pi/settings.json'), JSON.stringify({ defaultProvider: 'test', defaultModel: 'fake-model' }));
 const view = await backend.connectInteractive({ cwd: root, permission: 'ask', trustProject: false });
 expect(view.firstPromptModel).toEqual({ provider: 'test', id: 'fake-model' });
 backend.close(view.key);
 // 腾位/断开后重连同一未发送会话：要求仍在，取消确认不能靠重连绕过。
 const reopened = await backend.connectInteractive({ sourceKey: view.key, cwd: root, permission: 'ask', trustProject: false });
 expect(reopened.firstPromptModel).toEqual({ provider: 'test', id: 'fake-model' });
 expect(reopened.key).toBe(view.key);
 backend.close(reopened.key);
 // 已有历史的会话不获得要求：项目有默认 ≠ 每个旧会话都要确认。
 const cli = path.join(root, 'cli.jsonl');
 fs.writeFileSync(cli, JSON.stringify({ type: 'session', version: 3, id: 'cli', cwd: root }) + '\n' + JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'history' } }) + '\n');
 const session = index.scan().find(s => s.path === fs.realpathSync(cli))!;
 const plain = await backend.connectInteractive({ sourceKey: session.key, cwd: root, permission: 'ask', trustProject: false });
 expect(plain.firstPromptModel).toBeUndefined();
 await backend.prompt(plain.key, 'plain send', 'followUp');
});

// R-collab-08：编排/计划模式对斜杠命令分类放行——技能与模板是纯文本展开（内核在回合前
// 展开成 <skill> 文本，对编排状态机透明），放行；扩展命令自启动回合（disposition=handled，
// 编排 begin 后等不到回合会挂死），仍拒绝；未知命令 fail-closed 拒绝（迟加载命令不可借
// 道绕过受限模式）。
it('orchestrator sessions accept skill commands and run them as plain text', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 // 修前：抛「编排模式请使用普通输入」。修后：原文透传给 pi，编排任务正常开启。
 await backend.prompt(run.key, '/skill:demo 识别', 'followUp');
 const internals = (backend as any).active.get(run.key);
 const request = internals.client.request.bind(internals.client);
 await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.taskId).toBeTruthy());
 expect((await request('prompt_log')).at(-1).message).toBe('/skill:demo 识别');
 await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'));
});

it('orchestrator sessions run no-turn extension commands without claiming them as tasks', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 // 纯 notify 类扩展命令（handled，不产生任何回合）：放行且编排不 begin —— 旧设计
 // （begin 先于 disposition）会把任务挂在 planning 永久等待（挂死根因）。
 await backend.prompt(run.key, '/goal-list', 'followUp');
 expect(backend.runs()[0].orchestrator?.taskId).toBeUndefined();
 expect(backend.runs()[0].status).toBe('idle');
 // 随后普通输入仍可正常发起编排任务（状态机零侵入）。
 await backend.prompt(run.key, '普通任务', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'));
});

it('orchestrator sessions run turn-starting extension commands passively (goal drafting flow)', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 // /goal 语义：handled + sendUserMessage 异步起真回合（fake-pi 延时起回合模拟）。
 // 编排不认领（无 taskId），回合作为普通回合跑完，会话回到 idle。
 await backend.prompt(run.key, '/goal 做一个工作台', 'followUp');
 expect(backend.runs()[0].orchestrator?.taskId).toBeUndefined();
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('idle'));
 expect(backend.runs()[0].orchestrator?.taskId).toBeUndefined();
 // 后续普通输入照常 begin，编排状态机不受命令回合影响。
 await backend.prompt(run.key, '普通任务', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'));
});

it('orchestrator running task rejects extension commands that would steer the executor turn', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 await backend.prompt(run.key, '/stuck', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'));
 // 任务运行中扩展命令会插入执行者回合 → 明确拒绝，不排队不透传。
 await expect(backend.prompt(run.key, '/goal 中途插话', 'steer')).rejects.toThrow('编排任务进行中');
 await backend.stop(run.key);
 await vi.waitFor(() => expect(['idle','stopping'].includes(backend.runs()[0].status)).toBe(true));
 // 假 running 自愈/停止后任务不再卡死：后续普通输入可正常开任务。
 await backend.prompt(run.key, '普通任务', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].orchestrator?.phase).toBe('done'));
});

it('orchestrator idle with a leftover non-terminal task rejects extension commands (no phantom handoff)', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 // #243 语义修正（2026-12-21）：forceSettle 是「pi get_state 确认非流式」后的合成结算，
 // 与真实 agent_settled 同语义——必须推进编排状态机。旧契约「置 idle 但不推进」会把任务
 // 永远留在非终态：扩展命令被拒到用户手点停止为止（用户实报：模型空闲 15 分钟后
 // /goal-resume 仍被拦），且之后的普通 prompt 被当作旧任务的 continue。
 // 旧缺陷（命令回合 settle 被误认领 → 幻影 handoff）的入口已被 orchestratorBlocksSlash
 // fail-closed 堵住；推进后任务到终态，本测试继续守住「无幻影派发」。
 await backend.prompt(run.key, '/stuck', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'));
 const internals = (backend as any).active.get(run.key);
 await (backend as any).forceSettle(internals);
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('idle'));
 expect(internals.orchestrator.taskId).toBeTruthy();
 // 合成结算推进状态机：planning 阶段无清单（planToolCalls=0）→ done（no-plan）。
 await vi.waitFor(() => expect(internals.orchestrator.machine.task(internals.orchestrator.taskId).phase).toBe('done'));
 expect(internals.orchestrator.machine.task(internals.orchestrator.taskId).handoffs.at(-1)?.reason).toBe('no-plan');
 const request = internals.client.request.bind(internals.client);
 // 任务终态：扩展命令走「跳过 begin、编排被动」路径，不被拒。
 await backend.prompt(run.key, '/goal-list', 'followUp');
 const log = (await request('prompt_log')).map((e: any) => e.message);
 // 无幻影派发：命令回合的 settle 不得被旧任务认领 → 不得出现凭空的 handoff 消息；
 // 任务到终态后命令也不再新建任务。
 expect(log.some((m: string) => m.startsWith('/desktop-retry-'))).toBe(false);
 expect(backend.runs()[0].orchestrator?.taskId).toBe(internals.orchestrator.taskId);
 // 新任务：普通文本在终态后 begin 新任务（先等命令回合的 run 视图落回 idle；
 // internals.orchestrator.taskId 会被 begin 就地更新，先存旧值再比较）。
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('idle'));
 const previousTaskId = internals.orchestrator.taskId;
 await backend.prompt(run.key, '继续做点别的', 'followUp');
 expect(internals.orchestrator.taskId).not.toBe(previousTaskId);
 expect(internals.orchestrator.machine.task(previousTaskId)?.phase).toBe('done'); // 旧任务仍是终态
});

it('#243 forceSettle heals a stalled executor turn: machine advances, pipeline completes, slash commands unblock', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 // 规划者写清单并结算（fixture /planwrite：plan tool 事件 + settled）→ 任务进入 executing，
 // 随后派发执行者；fixture 对 executor handoff 走 /long 语义（agent_start 后不结算）→
 // 复现 issue #243 的「执行者回合丢失 agent_settled，任务卡 executing」。
 await backend.prompt(run.key, '/planwrite', 'followUp');
 const internals = (backend as any).active.get(run.key);
 const taskOf = () => internals.orchestrator.machine.task(internals.orchestrator.taskId);
 // 规划者回合真实结算（清单写入 → executing）后，executor handoff 派发并开始假 running。
 await vi.waitFor(() => expect(taskOf()?.phase).toBe('executing'), { timeout: 8000 });
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'), { timeout: 8000 });
 // 活跃任务期间扩展命令被拒（fail-closed，现状行为不变）。
 await expect(backend.prompt(run.key, '/goal-resume', 'followUp')).rejects.toThrow('编排任务进行中');
 // 自愈：forceSettle 合成结算 → 状态机推进（executing → reviewing）→ 规划者复核回合
 // （fixture 对 planner handoff 正常结算）→ review-passed → concluding → done。
 await (backend as any).forceSettle(internals);
 await vi.waitFor(() => expect(taskOf()?.phase).toBe('done'), { timeout: 8000 });
 expect(taskOf()!.handoffs.map((h: any) => h.reason)).toEqual(['plan-written', 'executor-done', 'review-passed', 'concluded']);
 // 任务终态后扩展命令不再被编排拦截：fake-pi 对 /goal-resume 无扩展处理，走普通回合
 // 正常启动（resolve 即解锁证明——修前这里是「编排任务进行中」拒绝）。
 await expect(backend.prompt(run.key, '/goal-resume', 'followUp')).resolves.toBeDefined();
});

it('orchestrator dispatching window (idle but task non-terminal) rejects extension commands', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 await backend.refreshCommands(run.key);
 await backend.prompt(run.key, '/stuck', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'));
 const internals = (backend as any).active.get(run.key);
 await (backend as any).forceSettle(internals);
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('idle'));
 // 模拟批准计划→派发执行者的 RPC 窗口：status 仍 idle、dispatching=true、任务非终态。
 internals.orchestrator.dispatching = true;
 await expect(backend.prompt(run.key, '/goal 窗口插话', 'followUp')).rejects.toThrow('编排任务进行中');
 internals.orchestrator.dispatching = false;
});

it('orchestrator active task rejects unknown slash commands fail-closed (stale command table)', async () => {
 const { root, backend } = setup();
 const pair = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 // 故意不 refreshCommands：命令表只有 hello，/goal 未入表 → 分类 unknown。
 await backend.prompt(run.key, '/stuck', 'followUp');
 await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'));
 // 修前：unknown 透传 → steer 插进执行者回合（fail-open）。修后：活跃期 unknown 也拒绝。
 await expect(backend.prompt(run.key, '/goal 中途插话', 'steer')).rejects.toThrow('编排任务进行中');
 await backend.stop(run.key);
});

it('plan mode accepts skill commands but still rejects extension and unknown slash commands', async () => {
 const { root, backend } = setup();
 const run = await backend.connect({ cwd: root, trustProject: false, permission: 'plan' });
 await backend.refreshCommands(run.key);
 // 修前：抛「计划模式不运行斜杠命令」。修后：技能展开类放行。
 await backend.prompt(run.key, '/skill:demo 识别', 'followUp');
 const internals = (backend as any).active.get(run.key);
 const request = internals.client.request.bind(internals.client);
 expect((await request('prompt_log')).at(-1).message).toBe('/skill:demo 识别');
 await expect(backend.prompt(run.key, '/goal x', 'followUp')).rejects.toThrow('计划模式不运行斜杠命令');
 await expect(backend.prompt(run.key, '/unknown-cmd', 'followUp')).rejects.toThrow('计划模式不运行斜杠命令');
});

// 编排配对跨重启保持：Desktop 重启后打开既有编排会话，自动重挂配对并把模型切回 planner。
function setupOrchestratorResume() {
 const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-orch-resume-')));
 roots.push(root);
 const owned = path.join(root, 'desktop'); fs.mkdirSync(owned, { recursive: true });
 const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir, { recursive: true });
 // 生产开启编排的前提是配置了项目或全局配对（checkProjectPair 按此 fail-closed）。
 fs.writeFileSync(path.join(dataDir, 'desktop-preferences.json'), JSON.stringify({ orchestratorPair: ORCH_PAIR }));
 const index = new SessionIndex([root, owned], owned);
 const env = { executable: path.resolve('tests/fixtures/fake-pi.mjs'), version: '0.85.1', supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] };
 const policy = path.resolve('extensions/desktop-policy/index.mjs');
 // 用同一个 index 与 dataDir 起第二个 backend 模拟进程重启（内存编排状态清空，落盘标记仍在）。
 const first = new PiBackend(env, index, owned, policy, () => {}, dataDir); backends.push(first);
 const restart = () => { const b = new PiBackend(env, index, owned, policy, () => {}, dataDir); backends.push(b); return b; };
 return { root, owned, dataDir, index, first, restart };
}
const ORCH_PAIR = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };

it('orchestrator session restores pair and planner model when reconnected without pair after restart', async () => {
 const { root, first, restart } = setupOrchestratorResume();
 const run = await first.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: ORCH_PAIR });
 expect(run.orchestratorPair).toBeDefined();
 first.close(run.key);
 // 进程重启后的全新 backend 收到无 pair 的 connect（真实重连路径 prewarmSession）。
 const fresh = restart();
 const reopened = await fresh.connect({ sourceKey: run.key, trustProject: false, permission: 'ask' });
 expect(reopened.orchestratorPair).toBeDefined();
 expect(reopened.model?.provider).toBe('test');
 expect(reopened.model?.id).toBe('fake-model');
 expect(reopened.status).toBe('idle');
 // 恢复后会话可正常开启新编排任务：规划者写清单并结算 → 派发执行者（fixture 对执行者回合
 // 故意不结算以模拟停滞，所以正确断言是推进到 executing，而非一路跑完）。
 await fresh.prompt(reopened.key, '/planwrite', 'followUp');
 const internals = (fresh as any).active.get(reopened.key);
 await vi.waitFor(() => expect(internals.orchestrator.machine.task(internals.orchestrator.taskId)?.phase).toBe('executing'), { timeout: 8000 });
 expect(internals.orchestrator.machine.task(internals.orchestrator.taskId)?.handoffs?.at(-1)?.reason).toBe('plan-written');
});

it('switching back to a plain model clears the persisted orchestrator flag so restart does not re-attach', async () => {
 const { root, first, restart } = setupOrchestratorResume();
 const run = await first.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: ORCH_PAIR });
 await first.model(run.key, 'test', 'fake-model', run.generation);
 expect(backendOrRun(first, run.key).orchestratorPair).toBeUndefined();
 first.close(run.key);
 const reopened = await restart().connect({ sourceKey: run.key, trustProject: false, permission: 'ask' });
 expect(reopened.orchestratorPair).toBeUndefined();
});

it('plain non-orchestrator session never auto-attaches pair after restart', async () => {
 const { root, first, restart } = setupOrchestratorResume();
 const run = await first.connect({ cwd: root, trustProject: false, permission: 'ask' });
 first.close(run.key);
 const reopened = await restart().connect({ sourceKey: run.key, trustProject: false, permission: 'ask' });
 expect(reopened.orchestratorPair).toBeUndefined();
});

it('orchestrator session does not re-attach when global/project pair is removed during restart', async () => {
 const { root, dataDir, first, restart } = setupOrchestratorResume();
 const run = await first.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: ORCH_PAIR });
 first.close(run.key);
 // 重启后配置里的编排配对被移除：标记仍在，但 checkProjectPair 契约要求无配对不重挂（且不崩溃）。
 fs.writeFileSync(path.join(dataDir, 'desktop-preferences.json'), '{}');
 const reopened = await restart().connect({ sourceKey: run.key, trustProject: false, permission: 'ask' });
 expect(reopened.orchestratorPair).toBeUndefined();
 expect(reopened.model?.provider).toBe('global');
});

it('restored orchestrator session uses current project pair (not stale snapshot) after restart', async () => {
 const { root, dataDir, first, restart } = setupOrchestratorResume();
 const pair = { ...ORCH_PAIR, planner: { ...ORCH_PAIR.planner, thinkingLevel: 'high' } };
 const run = await first.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pair });
 first.close(run.key);
 // 重启后项目级配对被改为 thinkingLevel=low（项目覆盖 > 全局，且须用当前配置而非旧快照）。
 const { canonical } = await import('../src/main/pi/session-index');
 const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop-preferences.json'), 'utf8'));
 prefs.orchestratorProjectPairs = { [canonical(root)]: { ...ORCH_PAIR, planner: { ...ORCH_PAIR.planner, thinkingLevel: 'low' } } };
 fs.writeFileSync(path.join(dataDir, 'desktop-preferences.json'), JSON.stringify(prefs));
 const reopened = await restart().connect({ sourceKey: run.key, trustProject: false, permission: 'ask' });
 expect(reopened.orchestratorPair?.planner?.thinkingLevel).toBe('low');
 expect(reopened.model?.provider).toBe('test');
});

function backendOrRun(backend: PiBackend, key: string) {
 return backend.runs().find(r => r.key === key)!;
}

// ── 孤儿 workflow 脚本守卫（2026-12-22 实报）────────────────────────────────
// 缺陷形态：subagent({workflow:true}) 因「同条回复没有围栏代码块」报错，模型随后只把
// js workflow 脚本当回复正文打印（无 toolCall、stopReason=stop）回合正常收口。修前宿主
// 把它当交付：编排任务被 onSettled 判成 done/'no-plan'，且从不纠正。
const pairFixture = { planner: { provider: 'test', modelId: 'fake-model' }, executor: { provider: 'test', modelId: 'fake-model' }, reworkLimit: 0 };
const correctionIn = async (request: (m: string, p?: unknown) => Promise<any>) =>
  ((await request('prompt_log')) as { message: string }[]).filter(e => e.message.includes('-workflow-script'));

it('orphan workflow script triggers one bounded correction instead of being delivered', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  // 修前：没有任何纠正下发，脚本被当最终交付。
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  // 纠正指令必须是隐藏注入（display:false 由扩展负责），内容指向真实发起子代理。
  const payload = JSON.parse((await correctionIn(request))[0].message.split(' ').slice(1).join(' '));
  expect(payload.content).toContain('没有发起任何子代理工具调用');
  // 首次出现不得直接报错（先给一次有界纠正机会）。
  expect(backend.runs()[0].error).toBeUndefined();
  // 纠正回合真正写计划后，状态机照常推进——证明守卫只是拦下这一回合，没有卡死流水线。
  await vi.waitFor(async () => {
    const task = internals.orchestrator.machine.task(internals.orchestrator.taskId);
    expect(task?.phase).toBe('executing');
  }, { timeout: 8000 });
}, 20_000);

it('repeated orphan workflow script escalates to an explicit error and cancels the task', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-always', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(backend.runs()[0].error).toBeTruthy(); }, { timeout: 8000 });
  const error = backend.runs()[0].error!;
  expect(error).toContain('子代理未启动');
  expect(error).toContain('不会被执行');
  // 只纠正一次：第二次出现必须升级，而不是无限自动续跑。
  expect((await correctionIn(request)).length).toBe(1);
  const task = internals.orchestrator.machine.task(internals.orchestrator.taskId);
  expect(task?.phase).toBe('cancelled');
}, 20_000);

it('explained script samples and real subagent launches are never flagged', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  // 反例 A：子代理报错，但回复带完整说明文字——形状不合格（不是「只贴脚本」）。
  await backend.prompt(run.key, '/orphanscript-prose', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => {
    const task = internals.orchestrator.machine.task(internals.orchestrator.taskId);
    expect(task?.phase).not.toBe('planning');
  }, { timeout: 8000 });
  expect((await correctionIn(request))).toEqual([]);
  expect(backend.runs()[0].error).toBeUndefined();
  // 反例 B：子代理报错，但最终回复是普通 JS 代码块——不是协议脚本，不得纠正。
  const plain = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(plain.key);
  await backend.prompt(plain.key, '/orphanscript-plainjs', 'followUp');
  const internalsPlain = (backend as any).active.get(plain.key);
  await vi.waitFor(async () => { expect(internalsPlain.view.status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  expect(((await internalsPlain.client.request('prompt_log')) as { message: string }[]).filter(e => e.message.includes('-workflow-script'))).toEqual([]);
  expect(backend.runs().find(r => r.key === plain.key)!.error).toBeUndefined();
  // 反例 C：最终回复只贴了脚本，但本回合 subagent 调用成功——没有协议失败，不该纠正。
  const second = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(second.key);
  await backend.prompt(second.key, '/orphanscript-ok', 'followUp');
  const internals2 = (backend as any).active.get(second.key);
  const request2 = internals2.client.request.bind(internals2.client);
  await vi.waitFor(async () => { expect(internals2.view.status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  expect(((await request2('prompt_log')) as { message: string }[]).filter(e => e.message.includes('-workflow-script'))).toEqual([]);
  expect(backend.runs().find(r => r.key === second.key)!.error).toBeUndefined();
}, 20_000);

it('non-orchestrator run escalates when correction turn prints orphan script again even without a second subagent error', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-always-notool', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(backend.runs()[0].error).toBeTruthy(); }, { timeout: 8000 });
  expect(backend.runs()[0].error).toContain('子代理未启动');
  expect((await correctionIn(request)).length).toBe(1);
}, 20_000);

it('rejected workflow-script correction command fails closed with an error card and cancels the task', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  const internals = (backend as any).active.get(run.key);
  const realRequest = internals.client.request.bind(internals.client);
  internals.client.request = async (method: string, params?: any, timeout?: number) => {
    if (method === 'prompt' && typeof params?.message === 'string' && params.message.includes('-workflow-script')) {
      throw new Error('Desktop workflow-script context changed');
    }
    return realRequest(method, params, timeout);
  };
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  await vi.waitFor(async () => {
    const error = backend.runs()[0].error;
    expect(error).toContain('子代理未启动');
    expect(error).toContain('自动纠正失败');
    expect(error).toContain('Desktop workflow-script context changed');
  }, { timeout: 8000 });
  const task = internals.orchestrator.machine.task(internals.orchestrator.taskId);
  expect(task?.phase).toBe('cancelled');
  expect(backend.runs()[0].planReady).toBe(false);
}, 20_000);

it('aborted turn with workflow script text is never auto-corrected', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-aborted', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(internals.view.status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  expect(await correctionIn(request)).toEqual([]);
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

it('orphan workflow script guard also intercepts on forceSettle when agent_settled is dropped', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-nosettle', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  // agent_settled 丢失时走 agent_end → verifyStuckRun → forceSettle，同样必须拦截并只纠正一次。
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  await vi.waitFor(async () => {
    const task = internals.orchestrator.machine.task(internals.orchestrator.taskId);
    expect(task?.phase).toBe('executing');
  }, { timeout: 8000 });
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

// ── workflow-guard 修复回归：结算保持 / 真实拒绝契约 / 截断回合 / 迟到事件 ────
const rpcSettleIdx = (evts: PiEvent[]) => evts.findIndex(e => e.type === 'rpc' && (e.event as any)?.type === 'agent_settled');
const errorRunIdx = (evts: PiEvent[]) => evts.findIndex(e => e.type === 'run' && !!e.run.error);

it('workflow-guard: swallowed correction fails closed by the start sentinel instead of settling silently', async () => {
  const { root, backend, events } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  (backend as any).workflowGuardTimeoutMs = 400;
  await backend.prompt(run.key, '/orphanscript-stall', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  // 修前：纠正被吞后回合静默 idle、永远没有错误卡（假交付）。修后：启动哨兵必须收口。
  await vi.waitFor(async () => { expect(backend.runs()[0].error).toContain('自动纠正失败'); }, { timeout: 8000 });
  expect(backend.runs()[0].error).toContain('子代理未启动');
  expect(backend.runs()[0].error).toContain('纠正回合未在');
  expect(backend.runs()[0].status).toBe('idle');
  expect(internals.orchestrator.machine.task(internals.orchestrator.taskId)?.phase).toBe('cancelled');
  // 错误卡必须先于任何 agent_settled 到达：自动化/通知不得在失败确认前看到「成功结算」。
  expect(errorRunIdx(events)).toBeGreaterThanOrEqual(0);
  expect(rpcSettleIdx(events)).toBeGreaterThan(errorRunIdx(events));
  expect((await correctionIn(request)).length).toBe(1);
}, 20_000);

it('workflow-guard: real extension_error rejection (handled + error event) fails closed and cancels', async () => {
  const { root, backend, events } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-reject', 'followUp');
  // fake-pi 按真实 pi 契约回 handled + extension_error（RPC 不抛错），fail-closed 只能靠事件分支。
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  // pi 真实契约（core/agent-session.js:1878-1894）：handler 抛错 → extension_error 事件 + RPC handled。
  await vi.waitFor(async () => { expect(backend.runs()[0].error).toContain('自动纠正失败'); }, { timeout: 8000 });
  expect(backend.runs()[0].error).toContain('Desktop workflow-script context changed');
  expect(internals.orchestrator.machine.task(internals.orchestrator.taskId)?.phase).toBe('cancelled');
  expect(errorRunIdx(events)).toBeGreaterThanOrEqual(0);
  expect(rpcSettleIdx(events)).toBeGreaterThan(errorRunIdx(events));
}, 20_000);

it('workflow-guard: late extension errors after stop do not fabricate an error card', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  await backend.stop(run.key);
  await vi.waitFor(async () => { expect(backend.runs()[0].status).not.toBe('stopping'); }, { timeout: 8000 });
  await request('emit_events', { events: [{ type: 'extension_error', extensionPath: `command:desktop-retry-${internals.view.generation}-workflow-script`, event: 'command', error: 'late rejection' }] });
  await new Promise(r => setTimeout(r, 250));
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

it('workflow-guard: late extension errors after a new user task do not poison it', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect((await correctionIn(request)).length).toBe(1); }, { timeout: 8000 });
  await vi.waitFor(async () => { expect(backend.runs()[0].status).toBe('idle'); }, { timeout: 8000 });
  await backend.prompt(run.key, '完全无关的新任务', 'followUp');
  await request('emit_events', { events: [{ type: 'extension_error', extensionPath: `command:desktop-retry-${internals.view.generation}-workflow-script`, event: 'command', error: 'stale rejection' }] });
  await new Promise(r => setTimeout(r, 250));
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

it('workflow-guard: correction failure still settles visibly when permission restore throws', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  const internals = (backend as any).active.get(run.key);
  internals.orchestrator.taskId = 'wf-t1';
  internals.orchestrator.machine.begin('wf-t1');
  internals.workflowScript = { errorSeen: false, candidate: false, corrected: true, evaluated: true, last: 'corrected', pendingCorrection: 'tok-1' };
  (backend as any).setEffectiveMode = async () => { throw new Error('请先处理待确认操作，再切换访问模式。'); };
  // 修前：这里以 unhandled rejection 失败——任务已取消但 UI 永远看不到收口。
  await (backend as any).failWorkflowScriptCorrection(internals, 'injected');
  expect(internals.workflowScript?.pendingCorrection).toBeUndefined();
  expect(backend.runs()[0].error).toContain('子代理未启动');
  expect(internals.orchestrator.machine.task('wf-t1')?.phase).toBe('cancelled');
}, 20_000);

it('workflow-guard: escalated settlement still emits when permission restore throws', async () => {
  const { root, backend, events } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask', orchestrator: pairFixture });
  const internals = (backend as any).active.get(run.key);
  internals.orchestrator.taskId = 'wf-t2';
  internals.orchestrator.machine.begin('wf-t2');
  (backend as any).setEffectiveMode = async () => { throw new Error('请先处理待确认操作，再切换访问模式。'); };
  await (backend as any).advanceOrchestrator(internals, undefined, 'escalated');
  expect(internals.orchestrator.machine.task('wf-t2')?.phase).toBe('cancelled');
  const lastOrch = [...events].reverse().find(e => e.type === 'run' && e.run.orchestrator);
  expect(lastOrch?.run.orchestrator?.phase).toBe('cancelled');
}, 20_000);

it('workflow-guard: a failed-then-successful subagent turn with a clean answer is never corrected', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-recovered', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(backend.runs()[0].status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  expect(await correctionIn(request)).toEqual([]);
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

// 真实链路里 automation 靠 index.ts broadcast() 订阅 backend 外发通道；测试自建同等接线
// （与 setupWithReadCounting 同风格：自己构造 PiBackend，sink 同时喂 events 与 service）。
function setupWithAutomation() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-auto-be-')); roots.push(root);
  const owned = path.join(root, 'desktop'); fs.mkdirSync(owned, { recursive: true });
  const index = new SessionIndex([root, owned], owned);
  const events: PiEvent[] = [];
  let service: AutomationService | undefined;
  const backend = new PiBackend({ executable: path.resolve('tests/fixtures/fake-pi.mjs'), version: '0.85.1', supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] }, index, owned, path.resolve('extensions/desktop-policy/index.mjs'), e => { events.push(structuredClone(e)); service?.onPiEvent(e); });
  backends.push(backend);
  service = new AutomationService(path.join(root, 'automation.json'), () => backend, () => index, () => {}, () => Date.now());
  automationServices.push(service);
  return { root, owned, index, events, backend, service: service! };
}

// 复用一条活跃会话投递（与线上「自动化跑在用户当前会话」同构）：run 收尾不关会话，
// prompt_log 全程可读，时序判定不靠抢在关闭前轮询。
it('workflow-guard: automation waits for the correction to settle before running the next step', async () => {
  const { root, backend, service } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const log = async () => (await client.request('prompt_log')) as { message: string }[];
  const wf = service.saveWorkflow({ id: '', name: '复核工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-SCRIPT-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  await vi.waitFor(async () => { expect((await log()).some(e => e.message.includes('-workflow-script'))).toBe(true);
 }, { timeout: 8000 });
    // 修前（实测）：孤儿回合一结算宿主就广播完成，第二步在纠正回合开始前被投递、第一步误判成功；
  // fake-pi 对提前的第二步显式回 stopReason=error（STEP2-EARLY），故修前本用例必然失败。
  await vi.waitFor(async () => { expect(run0()?.status).toBe('succeeded'); }, { timeout: 15000 });
  const entries = await log();
  expect(entries.length).toBe(3);
  expect(entries[0].message).toContain('ORPHAN-SCRIPT-CASE');
  expect(entries[1].message).toContain('-workflow-script');
  expect(entries[2].message).toContain('总结');
  expect(run0()?.steps.map(s => s.status)).toEqual(['succeeded', 'succeeded']);
}, 30_000);

it('workflow-guard: automation marks the step failed and stops when the correction is rejected', async () => {
  const { root, backend, service } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const log = async () => (await client.request('prompt_log')) as { message: string }[];
  const wf = service.saveWorkflow({ id: '', name: '拒绝工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-REJECT-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  // 修前：第一步被提前判成功、第二步照常投递（假交付）。修后：明确失败且不推进。
  await vi.waitFor(async () => { expect(run0()?.status).toBe('failed'); }, { timeout: 15000 });
  expect(run0()?.steps.map(s => s.status)).toEqual(['failed', 'pending']);
  expect(run0()?.error).toContain('自动纠正失败');
  const entries = await log();
  expect(entries.length).toBe(2);
  expect(entries[1].message).toContain('-workflow-script');
}, 30_000);

// ── 复核补齐：二次孤儿/丢失结算的自动化时序、纠正归属、桥就绪前提 ──────────
it('workflow-guard: automation never advances when the correction turn prints the script again', async () => {
  const { root, backend, service } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const log = async () => (await client.request('prompt_log')) as { message: string }[];
  const wf = service.saveWorkflow({ id: '', name: '再犯工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-ALWAYS-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  await vi.waitFor(async () => { expect(run0()?.status).toBe('failed'); }, { timeout: 15000 });
  // 修前（实测）：升级错误被后面的成功结算盖掉 → 第一步记 succeeded、第二步照投。
  expect(run0()?.steps.map(s => s.status)).toEqual(['failed', 'pending']);
  expect(run0()?.error).toContain('子代理未启动');
  const entries = await log();
  expect(entries.filter(e => e.message.includes('-workflow-script'))).toHaveLength(1);
  expect(entries.filter(e => e.message.includes('总结'))).toHaveLength(0);
}, 30_000);

it('workflow-guard: automation still finishes when the correction turn loses agent_settled', async () => {
  const { root, backend, service, events } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const wf = service.saveWorkflow({ id: '', name: '丢失结算工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-FORCE-OK-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  // 修前（实测）：被扣下的结算只在真实 agent_settled 时才补发，forceSettle 收尾不发信号 → 永挂 running。
  await vi.waitFor(async () => { expect(run0()?.status).toBe('succeeded'); }, { timeout: 15000 });
  expect(run0()?.steps.map(s => s.status)).toEqual(['succeeded', 'succeeded']);
  const log = (await client.request('prompt_log')) as { message: string }[];
  expect(log.filter(e => e.message.includes('-workflow-script')), 'prompt_log').toHaveLength(1);
  // forceSettle 补发恰好一次：缺发会永挂，重复会双重结算下一步。
  expect(events.filter(e => e.type === 'rpc' && (e.event as any)?.type === 'agent_settled' && (e.event as any).source === 'desktop-force-settle'), 'fs=' + JSON.stringify(events.filter(e=>e.type==='rpc').map(e=>(e.event as any).type+((e.event as any).source?':'+(e.event as any).source:'')))).toHaveLength(1);
}, 30_000);

it('workflow-guard: automation fails cleanly when a repeated orphan turn settles via forceSettle', async () => {
  const { root, backend, service, events } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const wf = service.saveWorkflow({ id: '', name: '强制收口工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-FORCE-BAD-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  await vi.waitFor(async () => { expect(run0()?.status).toBe('failed'); }, { timeout: 15000 });
  expect(run0()?.steps.map(s => s.status)).toEqual(['failed', 'pending']);
  expect(run0()?.error).toContain('子代理未启动');
  const log = (await client.request('prompt_log')) as { message: string }[];
  expect(log.filter(e => e.message.includes('总结'))).toHaveLength(0);
  // 升级失败同样经 forceSettle 恰好补发一次终态信号。
  expect(events.filter(e => e.type === 'rpc' && (e.event as any)?.type === 'agent_settled' && (e.event as any).source === 'desktop-force-settle')).toHaveLength(1);
}, 30_000);

it('workflow-guard: a late settlement from the held turn cannot finish the next automation step', async () => {
  const { root, backend, service, events } = setupWithAutomation();
  const session = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(session.key);
  const client = (backend as any).active.get(session.key).client;
  const log = async () => (await client.request('prompt_log')) as { message: string }[];
  const wf = service.saveWorkflow({ id: '', name: '迟到结算工作流', description: '', whenToUse: '', scope: 'project', cwd: root, parameters: [],
    steps: [{ id: '', name: '复核', prompt: 'ORPHAN-LATESETTLE-CASE 复核子代理产出' }, { id: '', name: '总结', prompt: '总结复核结论' }], updatedAt: 0 });
  service.runWorkflow({ id: wf.id, cwd: root, args: {}, permission: 'ask', sessionMode: 'reuse' });
  const run0 = () => service.snapshot().runs[0];
  // 观察点：无 source 的迟到真实结算到来时，是否直接结算了等待中的第二步。
  // fixture 在第二步回合开始前注入一条上一回合遗留的迟到结算（修前它会把下一步误判完成）。
  let staleSeen = 0; let staleResolvedStep2: boolean | undefined;
  let waiterCount = 0; let step2SettledBy: 'resolve' | 'reject' | undefined;
  const waiters = (service as any).waiters as Map<string, { resolve: () => void; reject: (e: unknown) => void }>;
  const origWaitersSet = waiters.set.bind(waiters);
  waiters.set = (k, v) => {
    waiterCount += 1;
    if (waiterCount === 2) { // 第二个 waiter = 本 run 的第二步
      const origResolve = v.resolve.bind(v); const origReject = v.reject.bind(v);
      v.resolve = () => { step2SettledBy = 'resolve'; origResolve(); };
      v.reject = (e: unknown) => { step2SettledBy = 'reject'; origReject(e); };
    }
    return origWaitersSet(k, v);
  };
  const origOnPi = service.onPiEvent.bind(service);
  service.onPiEvent = (e: Parameters<AutomationService['onPiEvent']>[0]) => {
    if (e.type === 'rpc' && (e.event as any)?.type === 'agent_settled' && !(e.event as any).source && e.key === session.key) {
      staleSeen += 1;
      if (staleSeen === 1) { origOnPi(e); staleResolvedStep2 = step2SettledBy === 'resolve'; return; }
    }
    origOnPi(e);
  };
  await vi.waitFor(() => expect(run0()?.sessionKey).toBe(session.key), { timeout: 8000 });
  await vi.waitFor(async () => { expect(run0()?.status).toBe('succeeded'); }, { timeout: 20000 });
  expect(run0()?.steps.map(s => s.status)).toEqual(['succeeded', 'succeeded']);
  // 修前（实测）：迟到结算直接替第二步收尾。修后它必须被忽略，第二步只由自己的回合结算。
  expect(staleResolvedStep2).toBe(false);
  expect(step2SettledBy).toBe('resolve');
  expect(staleSeen).toBeGreaterThanOrEqual(2); // 迟到结算 + 第二步自己的结算

}, 30_000);

it('workflow-guard: a late RPC failure cannot abort a correction turn that already started', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  const internals = (backend as any).active.get(run.key);
  const orig = internals.client.request.bind(internals.client);
  internals.client.request = async (method: string, params?: any, timeout?: number) => {
    if (method === 'prompt' && typeof params?.message === 'string' && params.message.includes('-workflow-script')) {
      void orig(method, params, timeout); // 命令被接受、纠正回合照常跑
      return new Promise((_res, rej) => setTimeout(() => rej(new Error('发送确认超时')), 150)); // 回执迟到才失败
    }
    return orig(method, params, timeout);
  };
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  const request = orig;
  await vi.waitFor(async () => { expect(((await request('prompt_log')) as { message: string }[]).some(e => e.message.includes('-workflow-script'))).toBe(true); }, { timeout: 8000 });
  await vi.waitFor(async () => { expect(backend.runs()[0].status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 400));
  // 修前（实测）：catch 不看归属，把已在正常执行的纠正回合判成失败并伪造错误卡。
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

it('workflow-guard: without the continuation bridge, correction is not dispatched and the turn fails visibly', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  const internals = (backend as any).active.get(run.key);
  // 桥未就绪：内部命令不会被注册，若仍下发就会被 pi 当成普通用户输入喂给模型。
  // 在首个 prompt 之前标记桥不可用，触发 fail-closed 分支。
  internals.retryReady = false;
  const request = internals.client.request.bind(internals.client);
  await backend.prompt(run.key, '/orphanscript', 'followUp');
  await vi.waitFor(async () => { expect(backend.runs()[0].error).toContain('子代理未启动'); }, { timeout: 8000 });
  expect(backend.runs()[0].error).toContain('未就绪');
  expect(backend.runs()[0].status).toBe('idle');
  expect(await correctionIn(request)).toEqual([]);
}, 20_000);

it('workflow-guard: non-protocol subagent failures never arm the correction', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-plainerr', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(backend.runs()[0].status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  // 修前（实测）：任何 subagent 失败都算「协议失败」，连 agent 不可用也会触发纠正。
  expect(await correctionIn(request)).toEqual([]);
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);

it('workflow-guard: a successful launch later in the turn clears correction eligibility', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  await backend.refreshCommands(run.key);
  await backend.prompt(run.key, '/orphanscript-recovered-script', 'followUp');
  const internals = (backend as any).active.get(run.key);
  const request = internals.client.request.bind(internals.client);
  await vi.waitFor(async () => { expect(backend.runs()[0].status).toBe('idle'); }, { timeout: 8000 });
  await new Promise(r => setTimeout(r, 300));
  // 修前（实测）：协议报错后模型已改用独立调用并成功，末条贴脚本仍被当孤儿纠正。
  expect(await correctionIn(request)).toEqual([]);
  expect(backend.runs()[0].error).toBeUndefined();
}, 20_000);
