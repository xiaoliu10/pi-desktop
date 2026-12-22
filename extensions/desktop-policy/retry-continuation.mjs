/** Desktop-only continuation bridge. No private AgentSession access or invented RPC commands.
 * Host owns exhaustion detection, backoff and budget; this command validates the live
 * context then uses the supported custom-message API. It never replays a user prompt.
 */
export default function retryContinuation(pi) {
  const generation = process.env.PI_DESKTOP_GENERATION;
  if (!generation) return;
  const command = `desktop-retry-${generation}`;
  let sessionFile;
  let live = false;
  const consumed = new Set();
  pi.on('session_start', (_event, ctx) => {
    sessionFile = ctx.sessionManager.getSessionFile();
    live = true;
    ctx.ui.setStatus('desktop-retry-ready', generation);
  });
  pi.on('session_shutdown', () => { live = false; consumed.clear(); });
  // Compatibility handshake for runtimes without a native agent_settled RPC event.
  // waitForIdle is a command-only API: never call it from agent_end (deadlock).
  pi.registerCommand(`${command}-settle`, {
    description: 'Desktop internal settled handshake',
    handler: async (args, ctx) => {
      const request = JSON.parse(args);
      if (!live || request.generation !== generation || request.sessionFile !== sessionFile)
        throw new Error('Stale Desktop settlement request');
      if (typeof ctx.waitForIdle !== 'function') throw new Error('Desktop runtime lacks safe waitForIdle capability');
      await ctx.waitForIdle();
      if (!live || ctx.sessionManager.getSessionFile() !== sessionFile || !ctx.isIdle() || ctx.hasPendingMessages())
        throw new Error('Desktop settlement could not be confirmed');
      ctx.ui.setStatus('desktop-retry-settled', JSON.stringify({ generation, token: request.token }));
    },
  });
  if (process.env.PI_DESKTOP_ORCHESTRATOR === '1') pi.registerCommand(command + '-handoff', {
    description: 'Desktop internal role handoff',
    handler: (args, ctx) => {
      let payload;
      try { payload = JSON.parse(args); } catch { throw new Error('Invalid Desktop handoff'); }
      const { sessionFile: file, taskId, role, planRevision, content } = payload;
      if (!live || file !== sessionFile || ctx.sessionManager.getSessionFile() !== file || !ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Stale Desktop handoff');
      if (typeof taskId !== 'string' || !['planner', 'executor'].includes(role) || !Number.isSafeInteger(planRevision) || typeof content !== 'string') throw new Error('Invalid Desktop handoff');
      // 去重键必须含 reason：返工耗尽后的 planner-takeover 与上一轮 executor-done
      // 同 taskId/role/planRevision，只按三元组会被旧键吞掉，接管回合永不派发（实测卡死）。
      const id = JSON.stringify([taskId, role, planRevision, typeof payload.reason === 'string' ? payload.reason : '']);
      if (consumed.has(id)) throw new Error('Desktop handoff already dispatched');
      consumed.add(id);
      pi.sendMessage({ customType: 'desktop-orchestrator-continue', display: false, content,
        details: { taskId, role, planRevision, ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}) } }, { triggerTurn: true });
    },
  });
  pi.registerCommand(`${command}-workflow-script`, {
    description: 'Desktop internal orphan workflow script correction (not a user prompt)',
    handler: (args, ctx) => {
      let request;
      try { request = JSON.parse(args); } catch { throw new Error('Invalid Desktop workflow-script correction'); }
      if (!live || request.generation !== generation || request.sessionFile !== sessionFile
        || ctx.sessionManager.getSessionFile() !== sessionFile) throw new Error('Stale Desktop workflow-script correction');
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Desktop workflow-script correction requires a settled, empty queue');
      const token = typeof request.token === 'string' ? request.token.trim() : '';
      const content = typeof request.content === 'string' ? request.content.trim() : '';
      if (!token || !content) throw new Error('Invalid Desktop workflow-script correction');
      const last = [...ctx.sessionManager.getBranch()].reverse().find(e => e.type === 'message');
      const contentBlocks = Array.isArray(last?.message?.content) ? last.message.content : [];
      // stop|length 都算收口：length（截断）回合同样没有交付，与 backend 判定保持一致。
      if (!last || last.message?.role !== 'assistant' || !['stop', 'length'].includes(last.message.stopReason)
        || contentBlocks.some(b => b && b.type === 'toolCall')) {
        throw new Error('Desktop workflow-script context changed');
      }
      const dedupeKey = `workflow-script:${token}`;
      if (consumed.has(dedupeKey)) throw new Error('Desktop workflow-script correction already dispatched');
      consumed.add(dedupeKey);
      pi.sendMessage({
        customType: 'desktop-retry-continuation', display: false,
        content,
        details: { generation, reason: 'orphan-workflow-script', token },
      }, { triggerTurn: true });
    },
  });
  pi.registerCommand(command, {
    description: 'Desktop internal retry continuation (not a user prompt)',
    handler: (args, ctx) => {
      const request = JSON.parse(args);
      if (!live || request.generation !== generation || request.sessionFile !== sessionFile
        || ctx.sessionManager.getSessionFile() !== sessionFile) throw new Error('Stale Desktop retry session');
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Desktop retry requires a settled, empty queue');
      if (!Number.isInteger(request.group) || request.group < 2 || request.group > 10) throw new Error('Invalid Desktop retry group');
      const last = [...ctx.sessionManager.getBranch()].reverse().find(e => e.type === 'message' || e.type === 'custom_message');
      if (!last || last.id !== request.entryId || last.message?.role !== 'assistant'
        || last.message.stopReason !== 'error') throw new Error('Desktop retry context changed');
      if (consumed.has(last.id)) throw new Error('Desktop retry already dispatched');
      // No await between validation and dispatch. Consume before sending: even an
      // ambiguous host RPC timeout must never dispatch this failed entry twice.
      consumed.add(last.id);
      pi.sendMessage({
        customType: 'desktop-retry-continuation', display: false,
        content: 'The upstream request failed after its internal retries. Continue the unfinished task from the existing conversation and recorded tool results. Do not repeat completed tool operations; do not restart the original request.',
        details: { group: request.group, generation, failedEntryId: last.id },
      }, { triggerTurn: true });
    },
  });
}
