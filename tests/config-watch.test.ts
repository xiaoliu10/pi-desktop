import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigWatcher, MODEL_FILES, RESOURCE_FILES, configStamps } from '../src/main/pi/config-watch';

/**
 * R-model-05 回归：模型配置文件变更必须自动上报，Orchestrator 配对下拉不再依赖手动刷新。
 * 破坏点：把 models.json 从 MODEL_FILES 移除、或把 models-changed 上报删掉，本测试即红。
 */
let root: string, agent: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-config-watch-')); agent = path.join(root, 'agent'); fs.mkdirSync(agent); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

let clock = Date.now() / 1000;
const touch = (file: string, content = '{}') => { const p = path.join(agent, file); fs.writeFileSync(p, content); clock += 5; fs.utimesSync(p, clock, clock); };

describe('config watcher', () => {
  it('watches the model files that external writers update', () => {
    expect(MODEL_FILES).toEqual(expect.arrayContaining(['models.json', 'models-store.json', 'auth.json']));
    expect(RESOURCE_FILES).toContain('settings.json');
  });

  it('reports models-changed when models.json is rewritten externally', async () => {
    touch('models.json', '{"providers":{}}');
    const events: string[] = [];
    const w = new ConfigWatcher(() => [agent], e => events.push(e.type));
    await w.tick();
    expect(events).toEqual([]);
    touch('models.json', '{"providers":{"ccr-project-x":{"models":[{"id":"ccr-opus"}]}}}');
    await w.tick();
    expect(events).toEqual(['models-changed']);
  });

  it('reports models-changed for models-store.json and auth.json too', async () => {
    for (const file of ['models-store.json', 'auth.json']) {
      touch(file);
      const events: string[] = [];
      const w = new ConfigWatcher(() => [agent], e => events.push(e.type));
      await w.tick();
      touch(file, '{"changed":true}');
      await w.tick();
      expect(events, file).toEqual(['models-changed']);
    }
  });

  it('keeps resource changes separate from model changes', async () => {
    fs.mkdirSync(path.join(agent, 'skills'));
    const events: string[] = [];
    const w = new ConfigWatcher(() => [agent], e => events.push(e.type));
    await w.tick();
    const t = Date.now() / 1000 + 9; fs.utimesSync(path.join(agent, 'skills'), t, t);
    await w.tick();
    expect(events).toEqual(['resources-changed']);
  });

  it('stays silent when nothing changed', async () => {
    touch('models.json');
    const events: string[] = [];
    const w = new ConfigWatcher(() => [agent], e => events.push(e.type));
    await w.tick(); await w.tick(); await w.tick();
    expect(events).toEqual([]);
  });

  it('model stamp ignores project resource dirs (global config only)', async () => {
    const project = path.join(root, 'proj', '.pi'); fs.mkdirSync(project, { recursive: true });
    touch('models.json');
    const before = await configStamps([agent, project]);
    fs.writeFileSync(path.join(project, 'settings.json'), '{}');
    const after = await configStamps([agent, project]);
    expect(after.models).toBe(before.models);
    expect(after.resources).not.toBe(before.resources);
  });
});
