// Desktop agy delegation with a deterministic fallback.
//
// pi-subagents runs this script when Desktop routes an implicit delegation to
// the local Antigravity CLI. The first child uses the shipped `agy-headless`
// profile (an ACP runner). If that child fails for an infrastructure reason,
// the same task is re-run through a normal Pi child agent, so the fallback
// keeps Pi's own permissions, isolation, transcript and cancellation.
//
// A stopped or interrupted run is a user decision, never a failure to retry.
// A completed run is accepted as-is, including a model refusal in its text.

const passthrough = {};
for (const key of ['cwd', 'model', 'worktree', 'timeoutMs', 'artifacts']) {
  if (args[key] !== undefined) passthrough[key] = args[key];
}

// A launch-time rejection (profile missing, invalid, or the runtime refusing
// to start the child) is infrastructure failure, not a user decision: it must
// fall back the same way a failed run does, instead of losing the delegation.
let attempt;
try {
  attempt = await runs.run('agy', {
    label: 'Antigravity 子代理',
    agent: args.agyAgent,
    task: args.task,
    ...passthrough,
  });
} catch (error) {
  attempt = { ok: false, output: '', error: String((error && error.message) || error) };
}

if (attempt.ok || attempt.stopped || attempt.interrupted) return attempt;

const fallback = await runs.run('pi', {
  label: '回退到 Pi 子代理',
  agent: args.fallbackAgent,
  task: args.task,
  ...passthrough,
});

const reason = String(attempt.error || attempt.output || '未知失败').slice(0, 2000);
return {
  ...fallback,
  output: `【已回退到 Pi 子代理】本机 Antigravity 未能完成该任务，已用 Pi 子代理重跑。\n原因：${reason}\n\n${fallback.output}`,
};
