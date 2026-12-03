// 端到端契约：真实 runner（假 agy 驱动四类失败）的退出码 → 真实 fallback-workflow
// 的回退判定。不依赖真模型或真 pi 子进程：runner 是真进程，workflow 是随包脚本原文，
// 中间用「external-cli 非零退出 = runs.run 解析为 ok:false」这一 pi-subagents 契约连接。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.resolve(here, '..', 'extensions', 'desktop-agy', 'acp-runner.cjs');
const fakeAgent = path.resolve(here, 'fixtures', 'fake-acp-agent.cjs');
const workflowScript = fs.readFileSync(
  path.resolve(here, '..', 'extensions', 'desktop-agy', 'fallback-workflow.js'), 'utf8');

const cleanups: Array<() => void> = [];
function workspace(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-'));
  cleanups.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
function fakeBinary(dir: string, mode: string): string {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-bin-'));
  cleanups.push(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const shim = path.join(binDir, 'agy');
  fs.writeFileSync(shim,
    `#!/bin/sh\nexec env FAKE_ACP_MODE=${mode} "${process.execPath}" "${fakeAgent}" "$@"\n`,
    { mode: 0o755 });
  return shim;
}
function runRunner(cwd: string, bin: string, timeoutMs = 20000): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner], {
      cwd,
      env: { PATH: '/usr/bin:/bin', PI_DESKTOP_AGY_BIN: bin, PI_DESKTOP_AGY_TIMEOUT_MS: String(timeoutMs) },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stdin.end('create out.txt');
    const guard = setTimeout(() => child.kill('SIGKILL'), 25000);
    child.on('error', () => { clearTimeout(guard); resolve(null); });
    child.on('exit', (code) => { clearTimeout(guard); resolve(code); });
  });
}

/** pi-subagents external-cli 契约：非零退出 → 该子运行 ok:false（带退出码事实）。 */
function externalCliResult(exitCode: number | null) {
  return exitCode === 0
    ? { ok: true, output: 'ALL DONE' }
    : { ok: false, output: '', error: `external-cli exited ${exitCode}` };
}

async function workflowDecision(agyResult: { ok: boolean; output: string; error?: string }) {
  const calls: string[] = [];
  const runs = {
    run: async (key: string) => {
      calls.push(key);
      if (key === 'agy') return agyResult;
      return { ok: true, output: 'pi child completed the same task' };
    },
  };
  const args = { task: 'do the thing', agyAgent: 'agy-headless', fallbackAgent: 'worker', cwd: '/w' };
  const result = await new Function('runs', 'args', `return (async () => { ${workflowScript} })();`)(runs, args);
  return { calls, result };
}

describe('agy failure-class → runner exit code → workflow fallback (end-to-end contract)', () => {
  it.each([
    ['unavailable (missing binary)', 'ENOENT', 10],
    ['startup/auth failure', 'auth-required', 11],
    ['non-zero prompt failure', 'prompt-error', 12],
    ['timeout', 'hang', 13],
  ])('routes %s through a non-zero runner exit into a Pi fallback', async (_label, mode, expectedExit) => {
    const cwd = workspace();
    const bin = mode === 'ENOENT' ? path.join(cwd, 'missing-agy') : fakeBinary(cwd, mode);
    const exit = await runRunner(cwd, bin, mode === 'hang' ? 700 : 20000);
    expect(exit).toBe(expectedExit);

    const { calls, result } = await workflowDecision(externalCliResult(exit));
    expect(calls).toEqual(['agy', 'pi']); // 四类失败都触发同一任务的 Pi 回退
    expect(result.output).toContain('已回退到 Pi 子代理');
    expect(result.output).toContain(`exited ${expectedExit}`);
  });

  it('keeps a zero-exit agy run on the agy path with no Pi child', async () => {
    const cwd = workspace();
    const exit = await runRunner(cwd, fakeBinary(cwd, 'success'));
    expect(exit).toBe(0);
    const { calls, result } = await workflowDecision(externalCliResult(exit));
    expect(calls).toEqual(['agy']); // 正常完成不回退
    expect(result.output).toBe('ALL DONE');
  });

  it('treats a model refusal (still exit 0) as a normal completion with no fallback', async () => {
    const cwd = workspace();
    const exit = await runRunner(cwd, fakeBinary(cwd, 'refusal'));
    expect(exit).toBe(0);
    const { calls } = await workflowDecision(externalCliResult(exit));
    expect(calls).toEqual(['agy']); // 显式拒绝是正常结束，不重试
  });
});
