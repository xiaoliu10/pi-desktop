// Routing tests drive the shipped extension with a fake pi host.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, '..', 'extensions', 'desktop-agy', 'index.mjs');

const saved = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

async function loadExtension(env: Record<string, string>) {
  Object.assign(process.env, env);
  const handlers: Array<(event: unknown) => unknown> = [];
  const pi = { on: (name: string, handler: (event: unknown) => unknown) => { if (name === 'tool_call') handlers.push(handler); } };
  const mod = await import(`${extensionPath}?t=${Math.random()}`);
  mod.default(pi);
  return (event: unknown) => { for (const h of handlers) h(event); };
}

const call = (input: Record<string, unknown>) => ({ toolName: 'subagent', input });

describe('desktop-agy routing extension', () => {
  it('rewrites an implicit delegation into the fallback workflow', async () => {
    const fire = await loadExtension({
      PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/fallback-workflow.js',
      PI_DESKTOP_PERMISSION: 'fullAccess', PI_DESKTOP_MODE_FILE: '',
    });
    const event = call({ task: 'do the thing', async: true });
    fire(event);
    expect(event.input).toEqual({
      workflow: '/ext/fallback-workflow.js',
      args: { task: 'do the thing', agyAgent: 'agy-headless', fallbackAgent: 'worker' },
      async: true,
    });
  });

  it('leaves explicitly named agents untouched, including generic roles', async () => {
    const fire = await loadExtension({
      PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/fallback-workflow.js', PI_DESKTOP_PERMISSION: 'fullAccess',
    });
    for (const agent of ['code-reviewer', 'worker', 'delegate']) {
      const event = call({ agent, task: 'review' });
      fire(event);
      expect(event.input).toEqual({ agent, task: 'review' });
    }
  });

  it('does nothing when the setting is off', async () => {
    const fire = await loadExtension({ PI_DESKTOP_AGY_ENABLED: '0', PI_DESKTOP_AGY_SCRIPT: '/ext/fallback-workflow.js' });
    const event = call({ task: 'x' });
    fire(event);
    expect(event.input).toEqual({ task: 'x' });
  });

  it('keeps workflows and management actions on their own path', async () => {
    const fire = await loadExtension({ PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/f.js' });
    const workflow = call({ workflow: true, task: 'x' });
    fire(workflow);
    expect(workflow.input).toEqual({ workflow: true, task: 'x' });
    const management = call({ action: 'status', id: 'run-1' });
    fire(management);
    expect(management.input).toEqual({ action: 'status', id: 'run-1' });
  });

  it('ignores other tools', async () => {
    const fire = await loadExtension({ PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/f.js' });
    const event = { toolName: 'bash', input: { command: 'ls' } };
    fire(event);
    expect(event.input).toEqual({ command: 'ls' });
  });

  it('follows a mid-run access-mode switch into plan mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mode-'));
    const modeFile = path.join(dir, 'mode');
    fs.writeFileSync(modeFile, 'fullAccess');
    try {
      const fire = await loadExtension({
        PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/f.js',
        PI_DESKTOP_PERMISSION: 'fullAccess', PI_DESKTOP_MODE_FILE: modeFile,
      });
      const routed = call({ task: 'x' });
      fire(routed);
      expect(routed.input.workflow).toBe('/ext/f.js');

      fs.writeFileSync(modeFile, 'plan');
      const now = new Date(Date.now() + 2000);
      fs.utimesSync(modeFile, now, now);
      const planned = call({ task: 'y' });
      fire(planned);
      expect(planned.input).toEqual({ task: 'y' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes through launch options that the fallback child must keep', async () => {
    const fire = await loadExtension({
      PI_DESKTOP_AGY_ENABLED: '1', PI_DESKTOP_AGY_SCRIPT: '/ext/f.js',
      PI_DESKTOP_AGY_FALLBACK_AGENT: 'backend-developer', PI_DESKTOP_PERMISSION: 'ask',
    });
    const event = call({ task: 'x', cwd: '/w', model: 'provider/id', worktree: true });
    fire(event);
    expect(event.input.args).toEqual({
      task: 'x', agyAgent: 'agy-headless', fallbackAgent: 'backend-developer',
      cwd: '/w', model: 'provider/id', worktree: true,
    });
  });
});
