import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AgyApprovalBridge, agyProfileContent, detectAgy, ensureAgyProfile } from '../src/main/pi/agy-service';
import type { AccessMode } from '../src/shared/access-mode';

const tempDirs: string[] = [];
const bridges: AgyApprovalBridge[] = [];
afterEach(() => {
  while (bridges.length) bridges.pop()!.stop();
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function dir(prefix = 'agy-svc-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function ask(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = '';
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index >= 0) { socket.destroy(); resolve(JSON.parse(buffer.slice(0, index))); }
    });
  });
}

describe('agy agent profile', () => {
  it('installs a profile that runs the shipped ACP runner through external-cli', () => {
    const agentDir = dir();
    const result = ensureAgyProfile(agentDir, '/ext/desktop-agy/acp-runner.cjs');
    expect(result.written).toBe(true);
    const text = fs.readFileSync(path.join(agentDir, 'agents', 'agy-headless.md'), 'utf8');
    expect(text).toContain('name: agy-headless');
    expect(text).toContain('type: external-cli');
    expect(text).toContain('/ext/desktop-agy/acp-runner.cjs');
    expect(text).toContain('promptDelivery: stdin');
    expect(text).not.toContain('--login');
    expect(text).not.toContain('dangerously-skip-permissions');
  });

  it('is idempotent and repairs a stale runner path', () => {
    const agentDir = dir();
    ensureAgyProfile(agentDir, '/old/acp-runner.cjs');
    expect(ensureAgyProfile(agentDir, '/old/acp-runner.cjs').written).toBe(false);
    expect(ensureAgyProfile(agentDir, '/new/acp-runner.cjs').written).toBe(true);
    expect(fs.readFileSync(path.join(agentDir, 'agents', 'agy-headless.md'), 'utf8')).toContain('/new/acp-runner.cjs');
  });

  it('never overwrites a user-authored agent with the same name', () => {
    const agentDir = dir();
    const file = path.join(agentDir, 'agents', 'agy-headless.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '---\nname: agy-headless\n---\nmy own agent\n');
    expect(ensureAgyProfile(agentDir, '/ext/acp-runner.cjs')).toEqual({ written: false, skipped: 'foreign' });
    expect(fs.readFileSync(file, 'utf8')).toContain('my own agent');
  });

  it('spawns the runner by path instead of baking in a node binary', () => {
    // process.execPath in Desktop main is the Electron binary, and pi-subagents
    // validates external-cli args as string[]. Both broke a real launch.
    const text = agyProfileContent('/ext/desktop-agy/acp-runner.cjs');
    expect(text).not.toContain('args:');
    expect(text).not.toContain('execPath');
    expect(text).toContain('command: /ext/desktop-agy/acp-runner.cjs');
  });

  it('keeps a spaced install path parseable as a plain YAML scalar', () => {
    const text = agyProfileContent('/Applications/PI Desktop.app/Contents/Resources/desktop-agy/acp-runner.cjs');
    const line = text.split('\n').find(l => l.trimStart().startsWith('command: '))!;
    expect(line).toBeDefined();
    expect(line.trimEnd().endsWith('acp-runner.cjs')).toBe(true);
    expect(line).not.toMatch(/: .*: /);
  });
});

describe('detectAgy', () => {
  it('reports unavailable when the binary does not exist', async () => {
    expect(await detectAgy(path.join(dir(), 'no-agy'))).toEqual({ available: false });
  });

  it('reports the version of a working CLI', async () => {
    const d = dir();
    const shim = path.join(d, 'agy');
    fs.writeFileSync(shim, '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
    expect(await detectAgy(shim)).toMatchObject({ available: true, version: '9.9.9' });
  });

  it('treats a non-zero exit as unavailable', async () => {
    const d = dir();
    const shim = path.join(d, 'agy');
    fs.writeFileSync(shim, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    expect((await detectAgy(shim)).available).toBe(false);
  });
});

describe('AgyApprovalBridge', () => {
  async function startBridge(mode: AccessMode, requestApproval?: (r: unknown) => Promise<'allow' | 'deny'>) {
    const seen: unknown[] = [];
    const answer = requestApproval ?? (async () => 'deny' as const);
    const bridge = new AgyApprovalBridge({
      accessMode: () => mode,
      // mode file resolution is covered by the backend wiring test
      requestApproval: async (r) => { seen.push(r); return answer(r); },
      socketDir: dir('agy-sock-'),
    });
    bridges.push(bridge);
    const socketPath = await bridge.start();
    return { bridge, socketPath, seen };
  }

  const permission = (token: string, cwd: string, kind = 'edit') => ({
    token, kind: 'permission', cwd,
    request: { toolCall: { kind, title: 'Write file', locations: [{ path: path.join(cwd, 'a.ts') }] } },
  });

  it('approves without prompting under fullAccess', async () => {
    const { bridge, socketPath, seen } = await startBridge('fullAccess');
    expect(await ask(socketPath, permission(bridge.token, '/w'))).toEqual({ decision: 'allow' });
    expect(seen).toHaveLength(0);
  });

  it('asks the user under ask mode and honours the answer', async () => {
    const { bridge, socketPath, seen } = await startBridge('ask', async () => 'allow');
    expect(await ask(socketPath, permission(bridge.token, '/w'))).toEqual({ decision: 'allow' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ title: 'Write file', cwd: '/w' });
  });

  it('denies when the user rejects', async () => {
    const { bridge, socketPath } = await startBridge('ask', async () => 'deny');
    expect(await ask(socketPath, permission(bridge.token, '/w'))).toEqual({ decision: 'deny' });
  });

  it('auto-approves in-workspace edits under autoEdit but asks for execution', async () => {
    const { bridge, socketPath, seen } = await startBridge('autoEdit', async () => 'deny');
    expect(await ask(socketPath, permission(bridge.token, '/w'))).toEqual({ decision: 'allow' });
    expect(seen).toHaveLength(0);
    expect(await ask(socketPath, permission(bridge.token, '/w', 'execute'))).toEqual({ decision: 'deny' });
    expect(seen).toHaveLength(1);
  });

  it('rejects a wrong token, an unknown kind and malformed input', async () => {
    const { bridge, socketPath } = await startBridge('fullAccess');
    expect(await ask(socketPath, permission('wrong-token', '/w'))).toEqual({ decision: 'deny' });
    expect(await ask(socketPath, { token: bridge.token, kind: 'other' })).toEqual({ decision: 'deny' });
    const raw = await new Promise((resolve) => {
      const socket = net.createConnection(socketPath);
      let buffer = '';
      socket.on('connect', () => socket.write('not json\n'));
      socket.on('data', (c) => { buffer += c.toString(); if (buffer.includes('\n')) { socket.destroy(); resolve(JSON.parse(buffer.trim())); } });
    });
    expect(raw).toEqual({ decision: 'deny' });
  });

  it('fails closed when the approval UI throws', async () => {
    const { bridge, socketPath } = await startBridge('ask', async () => { throw new Error('ui gone'); });
    expect(await ask(socketPath, permission(bridge.token, '/w'))).toEqual({ decision: 'deny' });
  });

  it('removes its socket directory on stop', async () => {
    const { bridge, socketPath } = await startBridge('fullAccess');
    const parent = path.dirname(socketPath);
    expect(fs.existsSync(parent)).toBe(true);
    bridge.stop();
    expect(fs.existsSync(parent)).toBe(false);
  });
});
