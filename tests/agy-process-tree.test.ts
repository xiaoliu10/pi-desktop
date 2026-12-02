import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '..', 'extensions', 'desktop-agy', 'acp-runner.cjs');
const fakeAgent = path.resolve(here, 'fixtures', 'fake-acp-agent.cjs');

/** 列出某个父进程当前仍存活的子孙 PID（pgrep -P 递归一层即可：shim→node fake-agent）。 */
function descendants(pid: number): number[] {
  const walk = (parent: number): number[] => {
    let out: string;
    try {
      out = execSync(`pgrep -P ${parent}`, { encoding: 'utf8' }).trim();
    } catch {
      return [];
    }
    if (!out) return [];
    const kids = out.split('\n').filter(Boolean).map(Number);
    return kids.flatMap(k => [k, ...walk(k)]);
  };
  return walk(pid);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('runner process-tree teardown', () => {
  it('leaves no runner or agy child process after SIGTERM', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tree-cwd-'));
    // 每个用例独立的 bin 目录，shim 只服务本次 runner，避免全局进程名匹配串台。
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tree-bin-'));
    const shimPath = path.join(binDir, 'agy');
    fs.writeFileSync(shimPath, `#!/bin/sh\nexec env FAKE_ACP_MODE=hang "${process.execPath}" "${fakeAgent}" "$@"\n`, { mode: 0o755 });

    const child = spawn(process.execPath, [runner], {
      cwd,
      env: { PATH: '/usr/bin:/bin', PI_DESKTOP_AGY_BIN: shimPath, PI_DESKTOP_AGY_TIMEOUT_MS: '30000' },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const runnerPid = child.pid!;
    child.stdin.end('long task');

    // 等子 agy（shim → node fake-agent）真正起来：runner 的子孙进程非空。
    let tree: number[] = [];
    for (let i = 0; i < 30; i++) {
      tree = descendants(runnerPid);
      if (tree.length) break;
      await new Promise(r => setTimeout(r, 100));
    }
    expect(tree.length).toBeGreaterThan(0); // 取消前确实有 agy 子进程
    const spawnedTree = [...tree];

    child.kill('SIGTERM');
    await new Promise(r => child.on('exit', r));
    // 等 runner 的兜底 SIGKILL/收割（finish 内 200ms + 余量）。
    await new Promise(r => setTimeout(r, 1000));

    expect(alive(runnerPid)).toBe(false);
    // 只核对本次启动的进程树，不碰其他测试文件的 fake-agent 进程。
    const leftover = spawnedTree.filter(alive);
    expect(leftover).toEqual([]);

    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }, 30000);
});
