import { describe, expect, it } from 'vitest';
import {
  AGY_AGENT_NAME,
  classifyAcpFailure,
  decideAcpPermission,
  parseAcpNotification,
  routeSubagentToAgy,
  selectPermissionOption,
} from '../src/shared/agy-acp';

describe('routeSubagentToAgy', () => {
  it('routes an implicit delegation when enabled', () => {
    expect(routeSubagentToAgy({ enabled: true, agent: undefined, accessMode: 'fullAccess' })).toEqual({ route: true });
    expect(routeSubagentToAgy({ enabled: true, agent: '  ', accessMode: 'ask' })).toEqual({ route: true });
  });
  it('never overrides an explicitly named agent, including generic roles', () => {
    for (const agent of ['code-reviewer', 'worker', 'delegate']) {
      const r = routeSubagentToAgy({ enabled: true, agent, accessMode: 'fullAccess' });
      expect(r.route).toBe(false);
      expect(r.reason).toBe('explicit-agent');
    }
  });
  it('stays on the pi path when disabled or in plan mode', () => {
    expect(routeSubagentToAgy({ enabled: false, agent: undefined, accessMode: 'fullAccess' }).reason).toBe('disabled');
    expect(routeSubagentToAgy({ enabled: true, agent: undefined, accessMode: 'plan' }).reason).toBe('access-mode');
  });
  it('routes ask and autoEdit because ACP can prompt for approval', () => {
    expect(routeSubagentToAgy({ enabled: true, agent: undefined, accessMode: 'ask' }).route).toBe(true);
    expect(routeSubagentToAgy({ enabled: true, agent: undefined, accessMode: 'autoEdit' }).route).toBe(true);
  });
  it('exposes the shipped agent profile name', () => {
    expect(AGY_AGENT_NAME).toBe('agy-headless');
  });
});

describe('decideAcpPermission', () => {
  const req = (kind: string, paths: string[] = []) => ({ toolCall: { kind, locations: paths.map(p => ({ path: p })) } });
  it('fullAccess approves without prompting', () => {
    expect(decideAcpPermission({ accessMode: 'fullAccess', cwd: '/w', request: req('execute') })).toEqual({ decision: 'allow' });
  });
  it('ask always defers to the Desktop approval UI', () => {
    expect(decideAcpPermission({ accessMode: 'ask', cwd: '/w', request: req('edit', ['/w/a.ts']) })).toEqual({ decision: 'ask' });
  });
  it('autoEdit approves in-workspace edits only', () => {
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('edit', ['/w/a.ts']) })).toEqual({ decision: 'allow' });
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('edit', ['/w/sub/a.ts']) })).toEqual({ decision: 'allow' });
  });
  it('autoEdit asks for out-of-workspace edits, execution and unlocated writes', () => {
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('edit', ['/etc/a.ts']) }).decision).toBe('ask');
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('edit', ['/workspace-evil/a.ts']) }).decision).toBe('ask');
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('execute') }).decision).toBe('ask');
    expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req('edit') }).decision).toBe('ask');
  });
  it('autoEdit approves read-only kinds without a prompt', () => {
    for (const kind of ['read', 'search', 'think']) {
      expect(decideAcpPermission({ accessMode: 'autoEdit', cwd: '/w', request: req(kind) }).decision).toBe('allow');
    }
  });
  it('plan mode denies mutating requests instead of silently widening access', () => {
    expect(decideAcpPermission({ accessMode: 'plan', cwd: '/w', request: req('edit', ['/w/a.ts']) }).decision).toBe('deny');
  });
});

describe('selectPermissionOption', () => {
  const options = [
    { optionId: 'a1', kind: 'allow_once' },
    { optionId: 'a2', kind: 'allow_always' },
    { optionId: 'r1', kind: 'reject_once' },
  ];
  it('picks a single-shot allow, never a persistent grant', () => {
    expect(selectPermissionOption(options, 'allow')).toBe('a1');
  });
  it('picks a single-shot reject', () => {
    expect(selectPermissionOption(options, 'deny')).toBe('r1');
  });
  it('returns undefined when the agent offers no matching option', () => {
    expect(selectPermissionOption([{ optionId: 'x', kind: 'allow_always' }], 'deny')).toBeUndefined();
    expect(selectPermissionOption([], 'allow')).toBeUndefined();
  });
});

describe('classifyAcpFailure', () => {
  it('treats missing binary and auth_required as unavailable', () => {
    expect(classifyAcpFailure({ phase: 'spawn', errorCode: 'ENOENT' })).toBe('unavailable');
    expect(classifyAcpFailure({ phase: 'session', errorMessage: 'Authentication required' })).toBe('unavailable');
    expect(classifyAcpFailure({ phase: 'session', errorCode: -32000, errorMessage: 'auth_required' })).toBe('unavailable');
  });
  it('separates startup, prompt failure and timeout', () => {
    expect(classifyAcpFailure({ phase: 'session', errorMessage: 'boom' })).toBe('startup_failed');
    expect(classifyAcpFailure({ phase: 'prompt', errorMessage: 'tool exploded' })).toBe('nonzero_exit');
    expect(classifyAcpFailure({ phase: 'timeout' })).toBe('timeout');
  });
  it('does not fall back on a normal turn end or a model refusal', () => {
    expect(classifyAcpFailure({ phase: 'done', stopReason: 'end_turn' })).toBeUndefined();
    expect(classifyAcpFailure({ phase: 'done', stopReason: 'refusal' })).toBeUndefined();
    expect(classifyAcpFailure({ phase: 'done', stopReason: 'max_tokens' })).toBeUndefined();
  });
  it('does not fall back when the user cancelled the run', () => {
    expect(classifyAcpFailure({ phase: 'cancelled' })).toBeUndefined();
    expect(classifyAcpFailure({ phase: 'done', stopReason: 'cancelled' })).toBeUndefined();
  });
});

describe('parseAcpNotification', () => {
  it('extracts agent text chunks', () => {
    expect(parseAcpNotification({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } }))
      .toEqual({ kind: 'text', text: 'hi' });
  });
  it('extracts tool call progress', () => {
    expect(parseAcpNotification({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write file', kind: 'edit', status: 'pending' } } }))
      .toEqual({ kind: 'tool', toolCallId: 't1', title: 'Write file', toolKind: 'edit', status: 'pending' });
  });
  it('ignores unrelated methods and malformed payloads', () => {
    expect(parseAcpNotification({ method: 'other' })).toBeUndefined();
    expect(parseAcpNotification({ method: 'session/update', params: {} })).toBeUndefined();
    expect(parseAcpNotification(null)).toBeUndefined();
  });
});
