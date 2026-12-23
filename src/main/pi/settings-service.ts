import { isOrchestratorPair, type OrchestratorPair } from '../../shared/orchestrator';
import type { ProjectUpdate } from '../../shared/projects';
import { isAccessMode, type AccessMode } from '../../shared/access-mode';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { PiHost } from './host';
import { canonical, fileKey } from './session-index';
import { repairPackages } from './packages-repair';
import { recordCodemodeDesired, repairCodemode } from './repair-codemode';
import { ARCHIVE_RETENTION_DAYS, AUTO_DELETE_ARCHIVED_DAYS, DEFAULT_ARCHIVE_RETENTION_DAYS, DEFAULT_AUTO_DELETE_ARCHIVED_DAYS, DEFAULT_SHORTCUTS, validShortcut, type DesktopPreferences, type DesktopSettingsPatch, type EditableResource, type ResourceDocument, type ResourceKind, type SettingsSnapshot, type McpServerRow } from '../../shared/settings';
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const revision = (p: string) => fs.existsSync(p) ? hash(fs.readFileSync(p)) : 'missing';
const object = (v: any) => v && typeof v === 'object' && !Array.isArray(v);
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function validDraftMode([owner, enabled]: [string, unknown]): boolean {
  return owner.startsWith('home:') && typeof enabled === 'boolean';
}
function readJson(file: string): any { if (!fs.existsSync(file)) return {}; let value:any;try{value=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error(`${path.basename(file)} 无法解析 JSON，请修复原配置文件`);}if(!object(value))throw new Error(`${path.basename(file)} 必须是 JSON 对象`);return value; }
function safePath(file: string) { let p=path.resolve(file);for(;;){if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw new Error('不支持写入符号链接，请直接管理真实文件');const next=path.dirname(p);if(next===p)break;p=next;} }
function atomic(file: string, text: string, expected?: string) {
  if (Buffer.byteLength(text)>512*1024) throw new Error('编辑内容不能超过 512 KiB');
  safePath(file); if(expected!==undefined&&revision(file)!==expected)throw new Error('文件已被其他程序修改，请刷新后再保存');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  if(fs.existsSync(file))fs.copyFileSync(file,`${file}.desktop-backup-${Date.now()}-${randomUUID().slice(0,6)}`,fs.constants.COPYFILE_EXCL);
  const tmp=`${file}.${randomUUID()}.tmp`;try{fs.writeFileSync(tmp,text,{mode:0o600,flag:'wx'});fs.renameSync(tmp,file);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function mergeJson(file: string, change: (value:any)=>void, expected?:string) { const current=revision(file);if(expected!==undefined&&current!==expected)throw new Error('配置已变化，请刷新后重试');const value=readJson(file);change(value);atomic(file,JSON.stringify(value,null,2)+'\n',current); }
function walk(root:string, depth=0):string[]{if(depth>5)return[];try{return fs.readdirSync(root,{withFileTypes:true}).flatMap(e=>{if(e.isSymbolicLink()||e.name.startsWith('.')||e.name==='node_modules')return[];const p=path.join(root,e.name);return e.isDirectory()?walk(p,depth+1):[p];});}catch{return[];}}
/** Resolve against the actual run directory, including aliases, immediately before dispatch. */
export function readProjectOrchestratorPair(dataDir: string, cwd: string) {
  const pairs = readJson(path.join(dataDir, 'desktop-preferences.json')).orchestratorProjectPairs;
  if (pairs === undefined) return undefined;
  if (!object(pairs)) throw new Error('项目编排配置无效，请重新配置。');
  const key = canonical(cwd);
  if (!Object.hasOwn(pairs, key)) return undefined;
  const pair: unknown = pairs[key];
  if (!isOrchestratorPair(pair)) throw new Error('项目编排配对无效，请重新配置。');
  return pair;
}
/** 会话级编排启用标记（后端自管，key = session fileKey，value = true）。恢复时用当前生效配对而非旧快照，
 *  与 checkProjectPair 的「配对必须与当前项目/全局配置一致」契约保持一致。 */
export function readSessionOrchestratorFlag(dataDir: string, key: string): boolean {
  const map = readJson(path.join(dataDir, 'desktop-preferences.json')).sessionOrchestrator;
  return object(map) && map[key] === true;
}
/** 写入/清除会话编排标记；值未变时不写盘（避免重启/重挂产生无意义备份文件）。 */
export function writeSessionOrchestratorFlag(dataDir: string, key: string, enabled: boolean): void {
  if (readSessionOrchestratorFlag(dataDir, key) === enabled) return;
  mergeJson(path.join(dataDir, 'desktop-preferences.json'), prefs => {
    const map = object(prefs.sessionOrchestrator) ? { ...prefs.sessionOrchestrator } : {};
    map[key] = enabled;
    prefs.sessionOrchestrator = map;
  });
}

/**
 * Effective pair for a run directory: a stored project override (including a
 * symlink alias, resolved through canonical()) wins; otherwise fall back to the
 * global pair. Returns undefined only when neither is configured.
 */
export function readEffectiveOrchestratorPair(dataDir: string, cwd: string): OrchestratorPair | undefined {
  return readProjectOrchestratorPair(dataDir, cwd)
    ?? readJson(path.join(dataDir, 'desktop-preferences.json')).orchestratorPair
    ?? undefined;
}
export class SettingsService {
  constructor(private host: PiHost, private dataDir: string, private policyDir: string) {}
  private get preferencesFile(){return path.join(this.dataDir,'desktop-preferences.json');}
  preferences():DesktopPreferences { const p=readJson(this.preferencesFile);return{
    ...(isOrchestratorPair(p.orchestratorPair) ? { orchestratorPair: p.orchestratorPair } : {}),
    ...(object(p.orchestratorProjectPairs) ? { orchestratorProjectPairs: p.orchestratorProjectPairs } : {}),
    ...(object(p.orchestratorDraftModes) ? { orchestratorDraftModes: Object.fromEntries(Object.entries(p.orchestratorDraftModes).filter(validDraftMode)) as Record<string, boolean> } : {}),
    behavior:p.behavior==='steer'?'steer':'followUp',permission:isAccessMode(p.permission)?p.permission:'ask',shortcuts:{...DEFAULT_SHORTCUTS,...p.shortcuts},projects:Array.isArray(p.projects)?p.projects:[],hiddenProjects:Array.isArray(p.hiddenProjects)?p.hiddenProjects:[],sessionRenames:p.sessionRenames&&typeof p.sessionRenames==='object'&&!Array.isArray(p.sessionRenames)?Object.fromEntries(Object.entries(p.sessionRenames as Record<string,unknown>).filter(([,v])=>typeof v==='string'&&String(v).trim()).slice(0,500)) as Record<string,string>:{},autoArchive:p.autoArchive===true,archiveRetentionDays:(ARCHIVE_RETENTION_DAYS as readonly number[]).includes(p.archiveRetentionDays)?p.archiveRetentionDays:DEFAULT_ARCHIVE_RETENTION_DAYS,autoDeleteArchived:p.autoDeleteArchived===true,autoDeleteArchivedDays:(AUTO_DELETE_ARCHIVED_DAYS as readonly number[]).includes(p.autoDeleteArchivedDays)?p.autoDeleteArchivedDays:DEFAULT_AUTO_DELETE_ARCHIVED_DAYS,defaultThinkingLevel:THINKING_LEVELS.includes(p.defaultThinkingLevel)?p.defaultThinkingLevel:'off',sessionAccessModes:p.sessionAccessModes&&typeof p.sessionAccessModes==='object'&&!Array.isArray(p.sessionAccessModes)?Object.fromEntries(Object.entries(p.sessionAccessModes as Record<string,unknown>).filter(([,v])=>isAccessMode(v as string)).slice(0,500)) as Record<string,AccessMode>:{},openWithApp:typeof p.openWithApp==='string'&&/^[a-z0-9-]{1,40}$/.test(p.openWithApp)?p.openWithApp:undefined,memoryAssist:p.memoryAssist===true,agySubagents:p.agySubagents===true,subagentDismissed:p.subagentDismissed&&typeof p.subagentDismissed==='object'&&!Array.isArray(p.subagentDismissed)?Object.fromEntries(Object.entries(p.subagentDismissed as Record<string,unknown>).filter(([,v])=>Array.isArray(v)).slice(0,500).map(([k,v])=>[k,(v as unknown[]).filter((x):x is string=>typeof x==='string').slice(0,500)])) as Record<string,string[]>:{} }; }
  savePreferences(patch: DesktopSettingsPatch) {
    if(!object(patch)||Object.keys(patch).some(k=>!['behavior','permission','shortcuts','sessionRenames','sessionAccessModes','autoArchive','archiveRetentionDays','autoDeleteArchived','autoDeleteArchivedDays','defaultThinkingLevel','openWithApp','memoryAssist','agySubagents','subagentDismissed','orchestratorPair','orchestratorProjectPair','orchestratorDraftModes'].includes(k)))throw new Error('不支持的设置项');
    if (patch.orchestratorPair != null && !isOrchestratorPair(patch.orchestratorPair)) throw new Error('编排配对无效');
    const project = patch.orchestratorProjectPair;
    if (project !== undefined && (!object(project) || typeof project.cwd !== 'string' || !path.isAbsolute(project.cwd) || project.cwd.includes('\0') || (project.pair !== null && !isOrchestratorPair(project.pair)))) throw new Error('项目编排配对无效');
    if (patch.orchestratorDraftModes !== undefined && (!object(patch.orchestratorDraftModes) || !Object.entries(patch.orchestratorDraftModes).every(validDraftMode))) throw new Error('编排草稿模式无效');
    if(patch.openWithApp!==undefined&&!(typeof patch.openWithApp==='string'&&/^[a-z0-9-]{1,40}$/.test(patch.openWithApp)))throw new Error('无效的外部应用偏好');
    if(patch.memoryAssist!==undefined&&typeof patch.memoryAssist!=='boolean')throw new Error('无效的记忆开关');
    if(patch.agySubagents!==undefined&&typeof patch.agySubagents!=='boolean')throw new Error('无效的 agy 子代理开关');
    if(patch.subagentDismissed!==undefined){const m=patch.subagentDismissed;if(typeof m!=='object'||!m||Array.isArray(m)||Object.values(m).some(v=>!Array.isArray(v)||v.some(x=>typeof x!=='string')))throw new Error('无效的子代理清理记录');}
    if(patch.sessionAccessModes!==undefined){if(!object(patch.sessionAccessModes)||Object.values(patch.sessionAccessModes).some(v=>!isAccessMode(v)))throw new Error('会话访问模式无效');}
    if(patch.autoArchive!==undefined&&typeof patch.autoArchive!=='boolean')throw new Error('无效的自动归档开关');
    if(patch.archiveRetentionDays!==undefined&&!(ARCHIVE_RETENTION_DAYS as readonly number[]).includes(patch.archiveRetentionDays))throw new Error('无效的归档保留时长');
    if(patch.autoDeleteArchived!==undefined&&typeof patch.autoDeleteArchived!=='boolean')throw new Error('无效的自动删除开关');
    if(patch.autoDeleteArchivedDays!==undefined&&!(AUTO_DELETE_ARCHIVED_DAYS as readonly number[]).includes(patch.autoDeleteArchivedDays))throw new Error('无效的自动删除保留时长');
    if(patch.defaultThinkingLevel!==undefined&&!THINKING_LEVELS.includes(patch.defaultThinkingLevel))throw new Error('无效思考等级');
    if(patch.sessionRenames!==undefined){if(!object(patch.sessionRenames)||Object.values(patch.sessionRenames).some(v=>typeof v!=='string'||v.length>200))throw new Error('重命名无效');}
    if(patch.behavior!==undefined&&!['steer','followUp'].includes(patch.behavior))throw new Error('无效输入策略');
    if(patch.permission!==undefined&&!isAccessMode(patch.permission))throw new Error('无效权限');
    if(patch.shortcuts){if(!object(patch.shortcuts)||Object.keys(patch.shortcuts).some(k=>!(k in DEFAULT_SHORTCUTS)))throw new Error('无效快捷键动作');const values=Object.values({...this.preferences().shortcuts,...patch.shortcuts});if(values.some(v=>typeof v!=='string'||!validShortcut(v)))throw new Error('快捷键格式：Mod+Shift+K（Shift、Alt 可选）');if(new Set(values.map(v=>v.toLowerCase())).size!==values.length)throw new Error('快捷键存在冲突');}
    mergeJson(this.preferencesFile, prefs => {
      const { orchestratorPair, orchestratorProjectPair, ...other } = patch;
      if (orchestratorProjectPair) {
        const { cwd, pair } = orchestratorProjectPair;
        const pairs = { ...prefs.orchestratorProjectPairs };
        if (pair === null) delete pairs[canonical(cwd)];
        else pairs[canonical(cwd)] = pair;
        prefs.orchestratorProjectPairs = pairs;
      }
      Object.assign(prefs, other);
      if (orchestratorPair === null) delete prefs.orchestratorPair;
      else if (orchestratorPair !== undefined) prefs.orchestratorPair = orchestratorPair;
    });
  }
  private cwd(cwd?:string):string|undefined { if(!cwd)return undefined;if(!path.isAbsolute(cwd))throw new Error('项目路径必须是绝对路径');const p=canonical(cwd);const known=[...this.preferences().projects.map(p=>p.path),...this.host.index.scan().map(s=>s.cwd),...this.host.backend.runs().map(r=>r.cwd)];if(!known.some(x=>canonical(x)===p))throw new Error('请先添加项目或选择其会话');return p; }
  private roots(cwd?:string){const project=this.cwd(cwd);return[{root:this.host.environment.agentDir,scope:'user' as const},...(project?[{root:path.join(project,'.pi'),scope:'project' as const}]:[])];}
  private settingsPath(){return path.join(this.host.environment.agentDir,'settings.json');}
  /** pi 会话进程（模型切换/退出时）会整包写回 settings.json 的内存旧副本，可能丢掉
   * packages 注册（记忆插件重启后被「排除」的根因）。以 pi-desktop.json 记录的期望
   * 注册列表为准：缺失即补回，并在诊断里说明；包已从 npm 依赖移除的（pi remove）不恢复。 */
  private repairPackages(diagnostics: string[]): void {
    try {
      const missing = repairPackages(this.dataDir, this.host.environment.agentDir);
      if (missing.length) diagnostics.push(`已自动恢复被覆盖的包注册：${missing.join('、')}（pi 会话写回旧设置副本所致）。`);
    } catch { /* 修复失败不影响快照 */ }
  }
  snapshot(cwd?:string):SettingsSnapshot {
    const diagnostics:string[]=[];
    // repair 必须在读 ai 之前：修复写盘后首次快照即反映真实状态（否则 UI 显示关闭、要开两次设置页）
    this.repairPackages(diagnostics);
    if (repairCodemode(this.dataDir, this.host.environment.agentDir)) diagnostics.push('已恢复 codemode 开关（pi 退出抹除后自愈）');
    let ai:any={};try{ai=readJson(this.settingsPath());}catch(e){diagnostics.push(String((e as Error).message));}
    const resources=this.resources(cwd),mcp:McpServerRow[]=[];
    for(const {root,scope}of this.roots(cwd)){const file=path.join(root,'mcp.json');try{const cfg=this.mcpMigrate(file);const seen=new Set<string>();const target=(c:any)=>c.command?path.basename(String(c.command)):(()=>{try{const url=new URL(c.url);return url.origin+url.pathname;}catch{return 'URL 无效';}})();for(const[name,c]of Object.entries(cfg.mcpServers||{}) as [string,any][]){seen.add(name);if(!object(c)){diagnostics.push(`MCP ${name} 配置无效`);continue;}mcp.push({id:hash(file+'\0'+name),name,scope,transport:c.command?'stdio':'Streamable HTTP',target:target(c),enabled:c.enabled!==false,path:file,revision:revision(file)});}}catch(e){diagnostics.push(`${file}：${(e as Error).message}`);}}
    const prefs = this.preferences();
    const normalized = new Map<string, string>();
    const normalize = (p: string) => {
      const cached = normalized.get(p);
      if (cached !== undefined) return cached;
      const resolved = canonical(p);
      normalized.set(p, resolved);
      return resolved;
    };
    // Preserve saved order and the first registered name for paths that resolve to the same directory.
    const projectsByPath = new Map<string, SettingsSnapshot['projects'][number]>();
    for (const project of prefs.projects) {
      const p = normalize(project.path);
      if (!projectsByPath.has(p)) {
        projectsByPath.set(p, { path: p, name: project.name || path.basename(p), registered: true, exists: fs.existsSync(p), sessions: 0 });
      }
    }
    for (const session of this.host.index.scan()) {
      const p = normalize(session.cwd);
      const row = projectsByPath.get(p);
      if (row) row.sessions++;
      else projectsByPath.set(p, { path: p, name: path.basename(p), registered: false, exists: fs.existsSync(p), sessions: 1 });
    }
    const projects = [...projectsByPath.values()];
    // 内置 desktop-subagent 已全删（2026-10-18，用户二选一）：这里只列仍然内置的
    // 三个扩展。子代理能力由用户自选扩展提供，设置页用只读状态 IPC 展示。
    const loadedExtensions=[path.join(this.policyDir,'index.mjs'),path.join(this.policyDir,'mcp-bridge.mjs'),path.join(this.policyDir,'..','desktop-ask','index.mjs'),path.join(this.policyDir,'..','desktop-memory','index.mjs')].map(p=>path.resolve(p)).filter(p=>fs.existsSync(p));
    return {preferences:prefs,ai:{defaultProvider:String(ai.defaultProvider||''),defaultModel:String(ai.defaultModel||''),defaultThinkingLevel:String(ai.defaultThinkingLevel||'off'),autoCompact:ai.compaction?.enabled!==false,retry:ai.retry?.enabled!==false,codemode:Array.isArray(ai.defaultTools)&&(ai.defaultTools as unknown[]).includes('+codemode'),revision:revision(this.settingsPath())},resources,mcp,mcpRevisions:Object.fromEntries(this.roots(cwd).map(r=>[r.scope,revision(path.join(r.root,'mcp.json'))])),diagnostics,projects,loadedExtensions};
  }
  saveAi(value:SettingsSnapshot['ai']) {if(!value||!['off','minimal','low','medium','high','xhigh','max'].includes(value.defaultThinkingLevel)||typeof value.autoCompact!=='boolean'||typeof value.retry!=='boolean'||typeof value.defaultProvider!=='string'||typeof value.defaultModel!=='string'||value.defaultProvider.length>200||value.defaultModel.length>200)throw new Error('AI 设置无效');mergeJson(this.settingsPath(),p=>{for(const k of ['defaultProvider','defaultModel']as const){if(value[k].trim())p[k]=value[k].trim();else delete p[k];}p.defaultThinkingLevel=value.defaultThinkingLevel;p.compaction={...p.compaction,enabled:value.autoCompact};p.retry={...p.retry,enabled:value.retry};},value.revision); }
  setCodemode(enabled:boolean) {
    // 先写 settings.json（可能失败：损坏/revision 冲突），成功后才记期望——
    // 失败时不提交期望，避免「UI 报错回滚、repair 却把未生效状态固化」的不一致。
    mergeJson(this.settingsPath(),p=>{const list=Array.isArray(p.defaultTools)?(p.defaultTools as unknown[]).filter(t=>typeof t==='string'):[];const next=list.filter(t=>t!=='+codemode');if(enabled)next.push('+codemode');if(next.length)p.defaultTools=next;else delete p.defaultTools;});
    recordCodemodeDesired(this.dataDir,enabled);
  }
  resources(cwd?:string):EditableResource[]{const out=new Map<string,EditableResource>();const roots=this.roots(cwd);const add=(file:string,kind:ResourceKind,scope:'user'|'project',status='discovered',detail='本地文件',editable=true)=>{const id=hash(file+'\0'+kind);out.set(id,{id,path:file,name:path.basename(file)==='SKILL.md'?path.basename(path.dirname(file)):path.basename(file),kind,scope,status,detail,editable:editable&&(!fs.existsSync(file)||fs.statSync(file).isFile())});};
    for(const r of this.host.resources(cwd)){if(!['extensions','skills','prompts'].includes(r.kind))continue;const kind=r.kind as ResourceKind;let paths=[r.path];if(fs.existsSync(r.path)&&fs.statSync(r.path).isDirectory())paths=kind==='extensions'?['index.ts','index.js','index.mjs'].map(n=>path.join(r.path,n)).filter(fs.existsSync):walk(r.path).filter(p=>kind==='skills'?path.basename(p)==='SKILL.md':p.endsWith('.md'));for(const p of paths){const editable=roots.some(x=>p.startsWith(path.join(x.root,kind)+path.sep)&&!p.includes(`${path.sep}node_modules${path.sep}`));add(p,kind,r.scope,r.status,r.detail,editable);}}
    for(const {root,scope}of roots){for(const p of walk(path.join(root,'agents')).filter(p=>p.endsWith('.md')))add(p,'subagents',scope);const file=path.join(root,'AGENTS.md');if(scope==='user'&&fs.existsSync(file))add(file,'instructions',scope);}
    const project=this.cwd(cwd);if(project){let dir=project;for(;;){const chosen=['AGENTS.override.md','AGENTS.md','CLAUDE.md'].map(n=>path.join(dir,n)).find(fs.existsSync);if(chosen)add(chosen,'instructions','project','discovered',dir===project?'当前项目指令':'继承的上级目录指令',dir===project);const next=path.dirname(dir);if(next===dir)break;dir=next;}}
    return [...out.values()];
  }
  private resource(id:string,cwd?:string){const r=this.resources(cwd).find(r=>r.id===id)??this.pathResource(id,cwd);if(!r)throw new Error('资源不存在，请刷新');return r;}
  /** renderer 拿到的扩展 id 是 resource-catalog 的路径型 id（`${scope}:${kind}:${绝对路径}`），
   *  而本类的清单 id 是 hash(file+kind)。两者口径不一致时「编辑源码」必然找不到资源——
   *  实测表现：插件页点「编辑源码」窗口一闪即消（ExtensionEditor 读失败即 onClose）。
   *  这里按路径型 id 反查：hash(file) 命中即本类条目；否则用路径构造同构条目
   *  （可编辑性与本类 editable 口径一致：位于 root 下对应 kind 目录、不在 node_modules 内）。 */
  private pathResource(id:string,cwd?:string){if(!id.includes(':'))return undefined;const sep=id.indexOf(':',id.indexOf(':')+1);const file=id.slice(sep+1);if(!file.startsWith(path.sep))return undefined;const roots=this.roots(cwd);const hit=this.resources(cwd).find(r=>r.path===file);if(hit)return hit;const kind=id.slice(id.indexOf(':')+1,sep);if(!['extensions','skills','prompts'].includes(kind))return undefined;const root=roots.find(x=>file.startsWith(path.join(x.root,kind)+path.sep));if(!root||file.includes(`${path.sep}node_modules${path.sep}`))return undefined;return{id,path:file,name:path.basename(file)==='SKILL.md'?path.basename(path.dirname(file)):path.basename(file),kind:kind as ResourceKind,scope:root.scope,status:fs.existsSync(file)?'discovered':'missing',detail:'本地文件',editable:fs.existsSync(file)&&fs.statSync(file).isFile()};}
  resourcePath(id:string,cwd?:string){return this.resource(id,cwd).path;}
  readResource(id:string,cwd?:string):ResourceDocument {const r=this.resource(id,cwd);if(!fs.existsSync(r.path)||!fs.statSync(r.path).isFile())throw new Error('资源不是可读取的文件');if(fs.statSync(r.path).size>512*1024)throw new Error('文件超过 512 KiB，请在外部编辑器查看');return{id,text:fs.readFileSync(r.path,'utf8'),revision:revision(r.path)};}
  saveResource(input:{id:string;text:string;revision:string;cwd?:string}){const r=this.resource(input.id,input.cwd);if(!r.editable)throw new Error('包管理资源或继承指令请在原位置管理');if(typeof input.text!=='string')throw new Error('内容必须是文本');atomic(r.path,input.text,input.revision);}
  createResource(input:{kind:ResourceKind;scope:'user'|'project';name:string;text:string;cwd?:string}){if(!['instructions','skills','prompts','extensions','subagents'].includes(input.kind)||!['user','project'].includes(input.scope))throw new Error('资源类型无效');if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.name))throw new Error('名称仅允许字母、数字、短横线和下划线');const root=this.roots(input.cwd).find(r=>r.scope===input.scope)?.root;if(!root)throw new Error('请先选择项目');if(input.scope==='project'&&!fs.existsSync(path.dirname(root)))throw new Error('项目目录已失效，请重新选择目录');let file:string;
    if(input.kind==='instructions')file=path.join(input.scope==='project'?path.dirname(root):root,'AGENTS.md');else if(input.kind==='skills')file=path.join(root,'skills',input.name,'SKILL.md');else file=path.join(root,input.kind==='subagents'?'agents':input.kind,input.name+(input.kind==='extensions'?'.ts':'.md'));
    atomic(file,input.text,'missing');}
  toggleResource(id:string,enabled:boolean,cwd?:string){const r=this.resource(id,cwd);if(!['extensions','skills','prompts'].includes(r.kind))throw new Error('此资源不支持启停');const root=this.roots(cwd).find(x=>x.scope===r.scope)!.root;mergeJson(path.join(root,'settings.json'),p=>{const current=Array.isArray(p[r.kind])?p[r.kind]:[];p[r.kind]=[...current.filter((x:any)=>x!==r.path&&x!==`-${r.path}`&&x!==`+${r.path}`&&x!==`!${r.path}`),`${enabled?'+':'-'}${r.path}`];});}
  projectSave(value:ProjectUpdate){
    if(!value||typeof value.path!=='string'||!path.isAbsolute(value.path)||typeof value.name!=='string'||value.name.length>120||value.pinned!==undefined&&typeof value.pinned!=='boolean'||value.section!==undefined&&(typeof value.section!=='string'||value.section.length>60))throw new Error('项目参数无效');
    const p=canonical(value.path);
    if(value.remove && this.host.backend.runs().some(r=>canonical(r.cwd)===p && (r.status!=='idle'||r.pending>0||this.host.backend.hasPendingDialogs(r.key))))throw new Error('请先停止项目中运行的任务再移除。');
    if(!value.remove&&!fs.statSync(p).isDirectory())throw new Error('项目目录不存在');
    mergeJson(this.preferencesFile,v=>{
      const projects=Array.isArray(v.projects)?v.projects:[];
      const index=projects.findIndex((x:any)=>canonical(x.path)===p);
      const old=projects[index];
      const hidden=new Set<string>(Array.isArray(v.hiddenProjects)?v.hiddenProjects:[]);
      if(value.remove){hidden.add(p);v.projects=projects.filter((x:any)=>canonical(x.path)!==p);}
      else {
        hidden.delete(p);
        const next={...old,path:p,name:value.name.trim()||path.basename(p),...(value.pinned!==undefined?{pinned:value.pinned}:{}),...(value.section!==undefined?{section:value.section.trim()}: {})};
        // projects[] is the saved order. Only a new pin moves a row to the front.
        if(value.pinned===true&&!old?.pinned)v.projects=[next,...projects.filter((x:any)=>canonical(x.path)!==p)];
        else if(index<0)v.projects=[...projects,next];
        else v.projects=projects.map((x:any,i:number)=>i===index?next:x);
      }
      v.hiddenProjects=[...hidden];
    });
  }
  importFile(file:string){const stat=fs.statSync(file);if(stat.size>64*1024*1024)throw new Error('导入上限为 64 MiB');const raw=fs.readFileSync(file,'utf8');let entries:any[];try{entries=raw.split('\n').filter(l=>l.trim()).map(l=>JSON.parse(l));}catch{throw new Error('JSONL 损坏或含未完成尾行，未导入');}const header=entries[0];if(header?.type!=='session'||typeof header.id!=='string'||!path.isAbsolute(header.cwd||'')||entries.slice(1).some(e=>!object(e)||typeof e.type!=='string'))throw new Error('请选择 pi 原生会话 JSONL（不支持旧 Desktop events.jsonl）');
    const fingerprint=hash(raw),root=path.join(this.host.environment.agentDir,'sessions','desktop'),target=path.join(root,`import_${fingerprint}.jsonl`);if(fs.existsSync(target))return{key:fileKey(target),duplicate:true};fs.mkdirSync(root,{recursive:true});fs.writeFileSync(target,[JSON.stringify({...header,id:randomUUID(),parentSession:canonical(file)}),...entries.slice(1).map(e=>JSON.stringify(e)),''].join('\n'),{flag:'wx',mode:0o600});return{key:fileKey(target),duplicate:false};}
  mcpSave(input:{name:string;scope:'user'|'project';config?:string;enabled?:boolean;remove?:boolean;revision:string;cwd?:string;source?:string}){if(!/^[a-zA-Z0-9][\w.-]{0,63}$/.test(input.name)||!['user','project'].includes(input.scope))throw new Error('MCP 名称或范围无效');const root=this.roots(input.cwd).find(x=>x.scope===input.scope)?.root;if(!root)throw new Error('请先选择项目');if(input.scope==='project'&&!fs.existsSync(path.dirname(root)))throw new Error('项目目录已失效，请重新选择目录');
    // pi ≥0.99 原生 MCP 只认 per-entry `enabled:false`（快照时 mcpMigrate 已把旧覆盖层与
    // imports 物化成真实条目）；本文件是 desktop 与 pi 共同的配置面，启停即写条目标志。
    // revision 必须是本文件的。
    mergeJson(path.join(root,'mcp.json'),p=>{if(!object(p.mcpServers))p.mcpServers={};if(input.remove){delete p.mcpServers[input.name];return;}if(input.config!==undefined){const c=JSON.parse(input.config);if(!object(c)||(!c.command&&!c.url)||(c.command&&c.url))throw new Error('请配置 command 或 url 之一');if(c.command&&(typeof c.command!=='string'||(c.args!==undefined&&(!Array.isArray(c.args)||c.args.some((v:any)=>typeof v!=='string')))))throw new Error('command 必须是字符串，args 必须是字符串数组');if(c.url){const u=new URL(c.url);if(!['http:','https:'].includes(u.protocol))throw new Error('URL 必须为 HTTP(S)');}for(const key of ['env','headers'])if(c[key]!==undefined&&(!object(c[key])||Object.values(c[key]).some(v=>typeof v!=='string')))throw new Error(`${key} 必须是字符串映射`);p.mcpServers[input.name]=c;}if(!p.mcpServers[input.name])throw new Error('配置不存在');if(typeof input.enabled==='boolean')p.mcpServers[input.name].enabled=input.enabled;},input.revision);}
  /** pi ≥0.99 原生 MCP 迁移：把 desktop 旧桥时代的配置改写为 pi 原生语义——
   *  ① per-entry `disabled:true` → `enabled:false`（pi 只认 enabled）；② 顶层
   *  disabledServers/enabledServers 覆盖列表折叠进条目标志；③ `imports` 引用物化为
   *  真实条目（沿用 mcp-imports 的路径解析）。首次改写前备份 .bak-pre099；幂等，
   *  无迁移目标时不落盘。迁移后的文件 pi 与 <0.99 的桥都能正确读取（桥尊重 enabled===false）。 */
  private mcpMigrate(file:string):any{
    const raw=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
    if(!raw.trim())return {};
    const cfg=JSON.parse(raw) as Record<string,unknown>;
    const overlay=(key:string)=>Array.isArray(cfg[key])?(cfg[key] as unknown[]).filter((n):n is string=>typeof n==='string'):[];
    const off=overlay('disabledServers'),on=overlay('enabledServers');
    const imports=Object.keys(cfg).includes('imports')?this.mcpImports(cfg.imports):[];
    const servers=(object(cfg.mcpServers)?cfg.mcpServers:{}) as Record<string,any>;
    const needsFold=Object.values(servers).some(c=>object(c)&&c.disabled===true);
    if(!off.length&&!on.length&&!imports.length&&!needsFold)return cfg;
    if(!fs.existsSync(file+'.bak-pre099'))fs.writeFileSync(file+'.bak-pre099',raw);
    for(const c of Object.values(servers))if(object(c)&&c.disabled===true){c.enabled=false;delete c.disabled;}
    for(const imp of imports)if(!servers[imp.name])servers[imp.name]=imp.config;
    for(const name of off)if(object(servers[name]))servers[name].enabled=false;
    for(const name of on)if(object(servers[name]))servers[name].enabled=true;
    const next:{[k:string]:unknown}={...cfg,mcpServers:servers};
    delete next.disabledServers;delete next.enabledServers;delete next.imports;
    fs.writeFileSync(file,JSON.stringify(next,null,2));
    return next;
  }

  private mcpImports(imports:any):{name:string;config:any;source:string;file:string}[]{try{return (require(path.join(this.policyDir,'mcp-imports.cjs')) as any).resolveImports(imports);}catch{return [];}}
  mcpConfig(id:string,cwd?:string):string{const row=this.snapshot(cwd).mcp.find(x=>x.id===id);if(!row)throw new Error('MCP 配置不存在');let config:any;try{config=readJson(row.path).mcpServers?.[row.name];}catch{}if(!config)throw new Error('MCP 配置不存在或已被移除');return JSON.stringify(config,null,2);}
  async mcpTest(id:string,cwd?:string){const row=this.snapshot(cwd).mcp.find(x=>x.id===id);if(!row)throw new Error('MCP 配置不存在');let config:any;try{config=readJson(row.path).mcpServers?.[row.name];}catch{}if(!config&&row.source)config=this.mcpImports([row.source]).find(e=>e.name===row.name)?.config;if(!config)throw new Error('MCP 配置不存在或无法解析');const {McpClient}=require(path.join(this.policyDir,'mcp-client.cjs'));const childConfig={...config,env:{PATH:[path.dirname(this.host.environment.executable||'/usr/local/bin/pi'),'/opt/homebrew/bin','/usr/local/bin',process.env.PATH||''].join(path.delimiter),...config.env}};const client=new McpClient(childConfig,this.cwd(cwd)||this.host.environment.agentDir,{detached:true});try{await client.connect();const tools=await client.tools();return{tools:tools.map((t:any)=>String(t.name))};}finally{client.close();}}
  async runSubagent(id:string,cwd:string,task:string,parentKey?:string){const r=this.resource(id,cwd);if(r.kind!=='subagents')throw new Error('不是子代理定义');if(!task?.trim()||task.length>100000)throw new Error('请输入任务，最多 100000 字符');const doc=this.readResource(id,cwd);const match=doc.text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);const front=match?.[1]||'';const field=(key:string)=>front.match(new RegExp('^'+key+':\\s*(.+)$','m'))?.[1]?.trim();const tools=field('tools')?.split(',').map(x=>x.trim()).filter(Boolean);if(tools?.some(t=>!['read','bash','edit','write','grep','find','ls'].includes(t)))throw new Error('当前独立子代理只支持 pi 内置工具列表');const model=field('model');const parent=parentKey?this.host.backend.runs().find(r=>r.key===parentKey):undefined;if(parentKey&&!parent)throw new Error('父任务已失效');const run=await this.host.backend.connect({cwd:this.cwd(cwd),trustProject:false,permission:parent?.accessMode??'ask',systemPrompt:doc.text.slice(match?.[0].length||0),tools,model});void this.host.backend.prompt(run.key,task,'followUp').catch(()=>{});return run;}
}
