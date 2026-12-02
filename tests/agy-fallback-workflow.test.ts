// 回退编排：直接执行随包发布的 workflow 脚本，用假 runs 驱动四类失败与正常结束。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = fs.readFileSync(path.resolve(here, '..', 'extensions', 'desktop-agy', 'fallback-workflow.js'), 'utf8');

interface Child { ok: boolean; output: string; error?: string; stopped?: boolean; interrupted?: boolean }

async function runWorkflow(agyResult: Child, piResult: Child = { ok: true, output: 'pi finished the task' }) {
  const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
  const runs = {
    run: async (key: string, params: Record<string, unknown>) => {
      calls.push({ key, params });
      return key === 'agy' ? agyResult : piResult;
    },
  };
  const args = { task: 'do the thing', agyAgent: 'agy-headless', fallbackAgent: 'worker', cwd: '/w' };
  const fn = new Function('runs', 'args', `return (async () => { ${script} })();`);
  const result = await fn(runs, args);
  return { result, calls };
}

describe('agy fallback workflow', () => {
  it('accepts a successful agy run without launching a Pi child', async () => {
    const { result, calls } = await runWorkflow({ ok: true, output: 'agy done' });
    expect(calls.map(c => c.key)).toEqual(['agy']);
    expect(result.output).toBe('agy done');
  });

  it('accepts a model refusal as a normal completion', async () => {
    const { calls } = await runWorkflow({ ok: true, output: 'I cannot help with that.' });
    expect(calls.map(c => c.key)).toEqual(['agy']);
  });

  it.each([
    ['unavailable', 'agy binary not found (exit 10)'],
    ['startup_failed', 'Authentication required (exit 11)'],
    ['nonzero_exit', 'tool exploded (exit 12)'],
    ['timeout', 'print timeout (exit 13)'],
  ])('falls back to the Pi child on %s and states the reason', async (_label, error) => {
    const { result, calls } = await runWorkflow({ ok: false, output: '', error });
    expect(calls.map(c => c.key)).toEqual(['agy', 'pi']);
    expect(calls[1].params.agent).toBe('worker');
    expect(calls[1].params.task).toBe('do the thing');
    expect(result.output).toContain('已回退到 Pi 子代理');
    expect(result.output).toContain(error);
    expect(result.output).toContain('pi finished the task');
  });

  it('never retries a user-stopped or interrupted run', async () => {
    for (const flag of [{ stopped: true }, { interrupted: true }]) {
      const { calls } = await runWorkflow({ ok: false, output: 'stopped', ...flag });
      expect(calls.map(c => c.key)).toEqual(['agy']);
    }
  });

  it('falls back when the agy launch rejects instead of returning a result', async () => {
    // A missing/invalid agent profile throws out of runs.run rather than
    // resolving ok:false, and previously killed the whole delegation.
    const calls: Array<{ key: string; params: Record<string, unknown> }> = [];
    const runs = {
      run: async (key: string, params: Record<string, unknown>) => {
        calls.push({ key, params });
        if (key === 'agy') throw new TypeError("Agent 'agy-headless' external-cli runner args must be an array of strings.");
        return { ok: true, output: 'pi finished after a launch failure' };
      },
    };
    const args = { task: 'do the thing', agyAgent: 'agy-headless', fallbackAgent: 'worker' };
    const script = fs.readFileSync(path.resolve(here, '..', 'extensions', 'desktop-agy', 'fallback-workflow.js'), 'utf8');
    const result = await new Function('runs', 'args', `return (async () => { ${script} })();`)(runs, args);
    expect(calls.map(c => c.key)).toEqual(['agy', 'pi']);
    expect(result.output).toContain('已回退到 Pi 子代理');
    expect(result.output).toContain('must be an array of strings');
    expect(result.output).toContain('pi finished after a launch failure');
  });

  it('passes the same launch options to both children', async () => {
    const { calls } = await runWorkflow({ ok: false, output: '', error: 'boom' });
    expect(calls[0].params.cwd).toBe('/w');
    expect(calls[1].params.cwd).toBe('/w');
  });

  it('surfaces a Pi fallback failure instead of hiding it', async () => {
    const { result } = await runWorkflow({ ok: false, output: '', error: 'agy boom' }, { ok: false, output: 'pi boom' });
    expect(result.ok).toBe(false);
    expect(result.output).toContain('pi boom');
  });
});
