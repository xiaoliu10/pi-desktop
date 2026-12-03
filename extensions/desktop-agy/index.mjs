/**
 * Desktop → Antigravity (agy) delegation routing.
 *
 * When the user enables "prefer agy subagents", an implicit `subagent` call
 * (no explicitly named agent) is rewritten into the shipped fallback workflow:
 * the task first runs through the local Antigravity CLI over ACP, and only an
 * infrastructure failure re-runs it through a normal Pi child agent.
 *
 * Explicitly named agents are never overridden. Plan mode stays on the Pi
 * path. Nothing here starts a login flow or touches credentials.
 */
import fs from 'node:fs';

const MODES = ['plan', 'ask', 'autoEdit', 'fullAccess'];

export default function desktopAgy(pi) {
  const enabled = process.env.PI_DESKTOP_AGY_ENABLED === '1';
  const script = process.env.PI_DESKTOP_AGY_SCRIPT || '';
  const agyAgent = process.env.PI_DESKTOP_AGY_AGENT || 'agy-headless';
  const fallbackAgent = process.env.PI_DESKTOP_AGY_FALLBACK_AGENT || 'worker';
  if (!enabled || !script) return;

  const modeFile = process.env.PI_DESKTOP_MODE_FILE || '';
  let cache = { mtimeMs: -1, mode: process.env.PI_DESKTOP_PERMISSION || 'ask' };
  const currentMode = () => {
    const initial = process.env.PI_DESKTOP_PERMISSION || 'ask';
    if (!modeFile) return initial;
    try {
      const stat = fs.statSync(modeFile);
      if (stat.mtimeMs === cache.mtimeMs) return cache.mode;
      const next = fs.readFileSync(modeFile, 'utf8').trim();
      cache = { mtimeMs: stat.mtimeMs, mode: MODES.includes(next) ? next : cache.mode };
      return cache.mode;
    } catch {
      return cache.mode;
    }
  };

  pi.on('tool_call', (event) => {
    if (event.toolName !== 'subagent') return;
    const input = event.input;
    if (!input || typeof input !== 'object') return;
    // Only plain single-child delegations. Workflows, management actions and
    // resumes keep their own explicit semantics.
    if (input.workflow !== undefined || input.action !== undefined) return;
    if (typeof input.task !== 'string' || !input.task.trim()) return;
    if (typeof input.agent === 'string' && input.agent.trim()) return;
    if (currentMode() === 'plan') return;

    const args = { task: input.task, agyAgent, fallbackAgent };
    for (const key of ['cwd', 'model', 'worktree', 'timeoutMs', 'artifacts']) {
      if (input[key] !== undefined) args[key] = input[key];
    }
    const async = input.async;
    for (const key of Object.keys(input)) delete input[key];
    input.workflow = script;
    input.args = args;
    if (async !== undefined) input.async = async;
  });
}
