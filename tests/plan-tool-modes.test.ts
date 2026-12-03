import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PiBackend } from '../src/main/pi/backend';
import { SessionIndex } from '../src/main/pi/session-index';
import type { PiEvent } from '../src/shared/pi';
import { PiRpcClient } from '../src/main/pi/rpc-client';

// plan 冷启动不再传 --tools 硬白名单（进程级 allowlist 会让离开 plan 后写工具无法恢复，
// 切片 0/1 实测 "Tool write not found"）：只读边界由 desktop-policy 扩展收窄 active 集
// 承担（tests/plan-loadout-restore.test.ts 验证收窄与恢复）。任何模式都不传 --tools，
// 调用方显式列出 tools 的场景仍尊重其选择。
const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true })); });

async function launchWith(permission: 'plan' | 'ask' | 'autoEdit' | 'fullAccess', tools?: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-tools-')); roots.push(root);
  const owned = path.join(root, 'desktop'); fs.mkdirSync(owned);
  const events: PiEvent[] = [];
  const backend = new PiBackend(
    { executable: process.execPath, supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] },
    new SessionIndex([owned], owned), owned,
    path.resolve('extensions/desktop-policy/index.mjs'), event => events.push(structuredClone(event)),
  );
  let launchArgs: string[] = [];
  backend.clientFactory = (_command, args, cwd, env) => {
    launchArgs = args;
    return new PiRpcClient(process.execPath, [path.resolve('tests/fixtures/fake-pi.mjs'), ...args], cwd, env);
  };
  await backend.connect({ cwd: root, trustProject: false, permission, ...(tools ? { tools } : {}) });
  return launchArgs;
}

describe('task checklist tool availability', () => {
  it('no permission mode passes a --tools hard whitelist', async () => {
    // plan 也不再硬白名单：--tools 是进程级 allowlist，排除的内置工具连注册表都不进，
    // 离开 plan 后无法恢复（write 报 "Tool write not found"）。只读边界由策略扩展承担。
    for (const permission of ['plan', 'ask', 'autoEdit', 'fullAccess'] as const) {
      const args = await launchWith(permission);
      expect(args, permission).not.toContain('--tools');
    }
  });

  it('explicit tool lists are still respected (checklist appended once)', async () => {
    const args = await launchWith('ask', ['read', 'bash']);
    const tools = args[args.indexOf('--tools') + 1]!.split(',');
    expect(tools).toEqual(['read', 'bash', 'desktop_update_plan']);
  });
});
