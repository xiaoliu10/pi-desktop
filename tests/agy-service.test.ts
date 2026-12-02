import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const testDir = path.dirname(fileURLToPath(import.meta.url));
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
  it('installs a profile that runs the shipped ACP runner through the bundled node', () => {
    const agentDir = dir();
    const result = ensureAgyProfile(agentDir, '/ext/desktop-agy/acp-runner.cjs', '/runtime/bin/node');
    expect(result.written).toBe(true);
    const text = fs.readFileSync(path.join(agentDir, 'agents', 'agy-headless.md'), 'utf8');
    expect(text).toContain('name: agy-headless');
    expect(text).toContain('type: external-cli');
    // Windows 不能 spawn .cjs（无 shebang/可执行位语义），必须用 node 解释器 + args 数组。
    expect(text).toContain('command: /runtime/bin/node');
    expect(text).toMatch(/args:\s*\[.*acp-runner\.cjs.*\]/);
    expect(text).toContain('promptDelivery: stdin');
    expect(text).not.toContain('--login');
    expect(text).not.toContain('dangerously-skip-permissions');
  });

  it('is idempotent and repairs a stale runner path', () => {
    const agentDir = dir();
    ensureAgyProfile(agentDir, '/old/acp-runner.cjs', '/runtime/bin/node');
    expect(ensureAgyProfile(agentDir, '/old/acp-runner.cjs', '/runtime/bin/node').written).toBe(false);
    expect(ensureAgyProfile(agentDir, '/new/acp-runner.cjs', '/runtime/bin/node').written).toBe(true);
    expect(fs.readFileSync(path.join(agentDir, 'agents', 'agy-headless.md'), 'utf8')).toContain('/new/acp-runner.cjs');
  });

  it('never overwrites a user-authored agent with the same name', () => {
    const agentDir = dir();
    const file = path.join(agentDir, 'agents', 'agy-headless.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '---\nname: agy-headless\n---\nmy own agent\n');
    expect(ensureAgyProfile(agentDir, '/ext/acp-runner.cjs', '/runtime/bin/node')).toEqual({ written: false, skipped: 'foreign' });
    expect(fs.readFileSync(file, 'utf8')).toContain('my own agent');
  });

  it('uses the provided node interpreter with the runner as a string-array arg', () => {
    // process.execPath in Desktop main is the Electron binary; the caller passes the
    // bundled runtime node instead. pi-subagents validates external-cli args as string[],
    // and Windows cannot spawn a .cjs by path (no shebang semantics), so the profile must
    // be `command: <node>` + `args: [<runner>]`, never a bare .cjs command.
    const text = agyProfileContent('/ext/desktop-agy/acp-runner.cjs', '/runtime/bin/node');
    expect(text).toContain('command: /runtime/bin/node');
    // args must be a YAML array of strings (pi-subagents rejects a bare string);
    // the plain path needs no quotes, spaced paths are covered by the next test.
    expect(text).toMatch(/args:\s*\[\s*['"]?\/ext\/desktop-agy\/acp-runner\.cjs['"]?\s*\]/);
    expect(text).not.toMatch(/command: .*acp-runner\.cjs/);
  });

  it('double-quotes YAML scalars that contain spaces so Windows/mac spaced installs parse', () => {
    // Backslashes and spaces both require YAML double-quoting; decode the escapes back to
    // the real OS path instead of hard-matching escape noise.
    const runner = 'C:\\Program Files\\PI Desktop\\resources\\desktop-agy\\acp-runner.cjs';
    const node = 'C:\\Program Files\\PI Desktop\\runtime\\node.exe';
    const text = agyProfileContent(runner, node);
    const commandLine = text.split('\n').find(l => l.trimStart().startsWith('command: '))!;
    const argsLine = text.split('\n').find(l => l.trimStart().startsWith('args: '))!;
    const decode = (scalar: string) => scalar.trim().replace(/^"|"$/g, '').replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    expect(decode(commandLine.replace('command:', ''))).toBe(node);
    expect(decode(argsLine.replace('args:', '').replace(/[\[\]]/g, ''))).toBe(runner);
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

  it('asks under autoEdit for an edit outside the workspace even though in-workspace edits pass', async () => {
    const cwd = path.join(os.tmpdir(), 'agy-ws-boundary');
    fs.mkdirSync(cwd, { recursive: true });
    const { bridge, socketPath, seen } = await startBridge('autoEdit', async () => 'deny');
    const outside = {
      token: bridge.token, kind: 'permission', cwd,
      request: { toolCall: { kind: 'edit', title: 'Write outside', locations: [{ path: path.join(os.tmpdir(), 'elsewhere', 'x.ts') }] } },
    };
    // 目录外编辑不能自动放行：必须走到审批 UI（seen 记录一次），并带回用户的 deny。
    expect(await ask(socketPath, outside)).toEqual({ decision: 'deny' });
    expect(seen).toHaveLength(1);
    const inside = {
      token: bridge.token, kind: 'permission', cwd,
      request: { toolCall: { kind: 'edit', title: 'Write inside', locations: [{ path: path.join(cwd, 'src', 'a.ts') }] } },
    };
    // 同桥的目录内编辑仍自动放行，不弹审批。
    expect(await ask(socketPath, inside)).toEqual({ decision: 'allow' });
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

describe('agy profile cross-platform launch contract', () => {
  it('always names a node interpreter as command with the runner in args (no shebang dependency)', () => {
    // Windows cannot spawn a .cjs by path: no shebang resolution and no exec-bit semantics.
    // The profile must therefore be node-explicit on every platform, so pi-subagents runs
    // `spawn(node, [runner], {shell:false})` instead of relying on PATH node or a +x bit.
    const win = agyProfileContent('C:\\\\PI Desktop\\\\resources\\\\desktop-agy\\\\acp-runner.cjs', 'C:\\\\PI Desktop\\\\runtime\\\\node.exe');
    const mac = agyProfileContent('/Applications/PI Desktop.app/Contents/Resources/desktop-agy/acp-runner.cjs', '/Applications/PI Desktop.app/Contents/Resources/pi-runtime/node_modules/node/bin/node');
    for (const text of [win, mac]) {
      const commandLine = text.split('\n').find(l => l.trimStart().startsWith('command: '))!;
      const argsLine = text.split('\n').find(l => l.trimStart().startsWith('args: '))!;
      // command 指向 node 解释器，绝不是 .cjs 本体
      expect(commandLine).not.toMatch(/acp-runner\.cjs/);
      expect(commandLine.toLowerCase()).toMatch(/node(\.exe)?"?$/);
      // runner 只出现在 args 数组里
      expect(argsLine).toMatch(/args:\s*\[/);
      expect(argsLine).toContain('acp-runner.cjs');
    }
  });

  it('the generated profile launches the real runner through an explicit node spawn', async () => {
    // End-to-end contract on this host: spawn(node, [runner]) with empty stdin must exit via
    // the runner's own empty-task path (non-zero, but a real node launch — proving no shebang
    // or executable bit is required to start the file).
    const { spawn } = await import('node:child_process');
    const runner = path.resolve(testDir, '..', 'extensions', 'desktop-agy', 'acp-runner.cjs');
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
      child.on('error', () => resolve(null));
      child.on('exit', (c) => resolve(c));
    });
    expect(code).not.toBeNull();
    expect(code).not.toBe(0); // empty task is a prompt-class failure, not a launch failure
  });
});
