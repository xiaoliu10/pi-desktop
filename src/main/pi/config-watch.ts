/** 配置文件巡检：资源变更与模型目录变更分开上报。
 *
 * models.json / models-store.json / auth.json 由外部写入（CCR 的项目级 provider、
 * pi CLI 登录写 models-store、用户手改）。旧版巡检只看 settings.json/extensions/
 * skills/prompts/themes，模型目录因此永远停在启动快照——Orchestrator 配对下拉
 * 必须手动点「刷新模型目录」才出现新模型（用户实测）。
 *
 * 沿用旧巡检的性能约束：异步 stat、30s 粒度、上一拍未完成就跳过（绝不叠拍）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const RESOURCE_FILES = ['settings.json', 'extensions', 'skills', 'prompts', 'themes'];
export const MODEL_FILES = ['models.json', 'models-store.json', 'auth.json'];
export type ConfigChange = { type: 'resources-changed' } | { type: 'models-changed' };

const stampOf = async (p: string) => { try { return (await fs.promises.stat(p)).mtimeMs; } catch { return 0; } };

/** 资源 stamp 覆盖每个目录；模型 stamp 只看 agentDir（dirs[0]）——模型配置是全局的。 */
export async function configStamps(dirs: string[]): Promise<{ resources: string; models: string }> {
  const resources = (await Promise.all(dirs.map(async dir => {
    try { return [dir, await stampOf(dir), ...await Promise.all(RESOURCE_FILES.map(f => stampOf(path.join(dir, f))))].join(':'); }
    catch { return dir; }
  }))).join('|');
  const root = dirs[0];
  const models = root ? [root, ...await Promise.all(MODEL_FILES.map(f => stampOf(path.join(root, f))))].join(':') : '';
  return { resources, models };
}

export class ConfigWatcher {
  private timer?: ReturnType<typeof setInterval>;
  private inFlight = false;
  private prev?: { resources: string; models: string };
  constructor(private dirs: () => string[], private emit: (e: ConfigChange) => void, private intervalMs = 30_000) {}
  /** 一拍巡检；首拍只建基线不上报（避免启动即刷一次）。 */
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const next = await configStamps(this.dirs());
      const prev = this.prev;
      this.prev = next;
      if (!prev) return;
      if (prev.resources !== next.resources) this.emit({ type: 'resources-changed' });
      if (prev.models !== next.models) this.emit({ type: 'models-changed' });
    } catch { /* 巡检失败不影响主流程 */ }
    finally { this.inFlight = false; }
  }
  start() { if (this.timer) return; this.timer = setInterval(() => void this.tick(), this.intervalMs); this.timer.unref?.(); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
