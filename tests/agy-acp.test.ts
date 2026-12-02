import { describe, expect, it } from 'vitest';
import { AGY_AGENT_NAME, decideAcpPermission } from '../src/shared/agy-acp';

// 路由判据与权限选项选择住在随包扩展里（.mjs/.cjs 无法 import TS），
// 因此它们的回归在 tests/agy-routing.test.ts 与 tests/agy-acp-runner.test.ts
// 直接打真实生产代码；这里只测主进程实际消费的共享契约。

describe('AGY_AGENT_NAME', () => {
  it('is the profile name Desktop installs and the extension routes to', () => {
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

